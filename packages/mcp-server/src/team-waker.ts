/**
 * Waking chats that have team messages (ADR 0113). Every NorthKeep server runs
 * this every 2 s. It reads plain columns first, and needs the vault key only
 * when something is due. Nothing here runs while the vault is locked.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { TEAM_BEAT_MS, deriveTeamKey, isTeamChatId, memzero, teamWakeText, type TeamApp, type TeamMember } from '@northkeep/core';
import { resolveMasterKey } from './key.js';
import { TeamFile, openTeamPlain, teamFilePath, type DueMember, type TeamChat } from './team-store.js';
import type { TeamStamps } from './team-stamps.js';

export const TEAM_TICK_MS = 2000;
const LOCKED_RETRY_MS = 30_000;
const RECHECK_MS = 5 * 60_000;
const SLEEP_GAP_MS = 15_000;
const AFTER_SLEEP_MS = 60_000;
const SEND_TIMEOUT_MS = 10_000;
const HEAD_START_MS = 10_000;
const HEAD_START_MAX_MS = 60_000;

/** Resolves true once the app has taken the wake. Never throws. */
export type WakeSender = (chatId: string, text: string) => Promise<boolean>;
export type WakeSenders = Partial<Record<TeamApp, WakeSender>>;

export const CODEX_PROGRAM = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

export const wakeCodex: WakeSender = (chatId, text) => new Promise((resolve) => {
  if (!isTeamChatId(chatId) || !fs.existsSync(CODEX_PROGRAM)) return resolve(false);
  const env: NodeJS.ProcessEnv = {};
  for (const name of ['HOME', 'USER', 'LOGNAME', 'PATH', 'TMPDIR', 'LANG', 'CODEX_HOME']) if (process.env[name] !== undefined) env[name] = process.env[name];
  execFile(CODEX_PROGRAM, ['queue', '--thread', chatId, '--message', text], { env, timeout: SEND_TIMEOUT_MS, cwd: '/' }, (error) => resolve(error === null));
});

/** This server's own Claude chat, through the inbox that chat gave it. The token goes nowhere else. */
export function claudeInboxSender(own: TeamChat, env: NodeJS.ProcessEnv = process.env): WakeSender {
  return (chatId, text) => new Promise((resolve) => {
    const socketPath = env.CLAUDE_CODE_MESSAGING_SOCKET;
    if (chatId !== own.chat_id || !socketPath) return resolve(false);
    const socket = net.connect(socketPath);
    const finish = (ok: boolean): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), SEND_TIMEOUT_MS);
    socket.on('error', () => finish(false));
    socket.on('data', () => undefined);
    socket.on('connect', () => {
      const token = env.CLAUDE_CODE_MESSAGING_TOKEN;
      const lines = [...(token ? [{ type: 'auth', token }] : []), { type: 'user', message: { role: 'user', content: text } }];
      socket.write(lines.map((line) => `${JSON.stringify(line)}\n`).join(''), () => setTimeout(() => finish(true), 500));
    });
  });
}

/** Opens the team file with the vault's current key, or null when locked or there is no file. */
export function withTeamFile<T>(vaultPath: string, stamps: TeamStamps, fn: (team: TeamFile) => T): T | null {
  const file = teamFilePath(vaultPath);
  if (file === null || !fs.existsSync(file)) return null;
  const resolved = resolveMasterKey(vaultPath);
  if (resolved === null) return null;
  const key = deriveTeamKey(resolved.key);
  memzero(resolved.key);
  let team: TeamFile | null = null;
  try {
    team = TeamFile.open(file, key, stamps, { proven: false });
    return fn(team);
  } finally {
    team?.close();
    memzero(key);
  }
}

export interface TeamWakerOptions {
  vaultPath: string;
  /** Asked again when another vault takes this one's place. */
  stamps: () => TeamStamps;
  serverId: string;
  senders: WakeSenders;
  /** The one chat a Claude server can wake: its own. */
  ownChat?: TeamChat | null;
  /** The Antigravity add-on keeps every Antigravity member's heartbeat. */
  beatsFor?: TeamApp;
  now?: () => number;
}

export class TeamWaker {
  private readonly now: () => number;
  private readonly apps: ReadonlySet<TeamApp>;
  private filePath: string | null = null;
  private stamps: TeamStamps | null = null;
  private lastTick = 0;
  private quietUntil = 0;
  private lockedUntil = 0;
  private lastBeat = 0;
  private known = '';
  private mine = new Set<string>();
  private readonly skip = new Map<string, { change: number | undefined; until: number }>();
  /** Chats this program last failed to wake: how often in a row, and when it may try again. */
  private readonly failed = new Map<string, { count: number; tryAt: number | null }>();
  private running = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly options: TeamWakerOptions) {
    this.now = options.now ?? Date.now;
    this.apps = new Set(Object.keys(options.senders) as TeamApp[]);
  }

  start(): void {
    this.timer = setInterval(() => { void this.tick().catch(() => undefined); }, TEAM_TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    if (this.filePath === null || this.mine.size === 0) return;
    try {
      const plain = openTeamPlain(this.filePath);
      plain?.endBeats(this.options.serverId);
      plain?.close();
    } catch { /* The heartbeat goes stale by itself. */ }
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.look();
    } catch {
      this.lockedUntil = this.now() + LOCKED_RETRY_MS;
    } finally {
      this.running = false;
    }
  }

  private skipped(id: string, change: number | undefined, now: number): boolean {
    const entry = this.skip.get(id);
    return entry !== undefined && entry.change === change && now < entry.until;
  }

  /** The more often a program failed to reach a chat, the longer it lets the others try first. A random part breaks ties. */
  private letOthersFirst(due: DueMember[], now: number): DueMember[] {
    for (const id of this.failed.keys()) if (!due.some((d) => d.member_id === id)) this.failed.get(id)!.tryAt = null;
    return due.filter(({ member_id: id }) => {
      const past = this.failed.get(id);
      if (past === undefined) return true;
      past.tryAt ??= now + Math.min(past.count * HEAD_START_MS, HEAD_START_MAX_MS) + Math.random() * HEAD_START_MS;
      return now >= past.tryAt;
    });
  }

  private async look(): Promise<void> {
    const now = this.now();
    if (now < this.lastTick) {
      // The clock was put back: these were set by the wrong one.
      this.lastBeat = this.quietUntil = this.lockedUntil = 0;
      this.skip.clear();
      this.failed.clear();
    }
    if (this.lastTick !== 0 && now - this.lastTick > SLEEP_GAP_MS) this.quietUntil = now + AFTER_SLEEP_MS;
    this.lastTick = now;
    const filePath = teamFilePath(this.options.vaultPath);
    if (filePath === null) return;
    if (filePath !== this.filePath || this.stamps === null) {
      this.filePath = filePath;
      this.stamps = this.options.stamps();
      this.known = '';
      this.mine = new Set();
      this.lockedUntil = 0;
      this.skip.clear();
      this.failed.clear();
    }
    const stamps = this.stamps;
    const plain = openTeamPlain(filePath);
    if (plain === null) return;
    let due: DueMember[];
    let untold: string[];
    let changes: Map<string, number>;
    try {
      changes = plain.policyChanges();
      const signature = JSON.stringify([...changes]);
      if (signature !== this.known && now >= this.lockedUntil && this.findMine([...changes.keys()], now, stamps)) this.known = signature;
      if (this.mine.size > 0 && now - this.lastBeat >= TEAM_BEAT_MS) {
        for (const id of this.mine) plain.beat(id, this.options.serverId, now);
        this.lastBeat = now;
      }
      if (now < this.lockedUntil) return;
      due = this.letOthersFirst(plain.due(now, this.apps).filter((d) => (d.app !== 'claude-code' || this.mine.has(d.member_id)) && !this.skipped(d.member_id, changes.get(d.project), now)), now);
      untold = now < this.quietUntil ? [] : plain.untold(now).filter((project) => !this.skipped(`tell ${project}`, changes.get(project), now));
    } finally {
      plain.close();
    }
    if (due.length === 0 && untold.length === 0) return;
    const claimed: Array<{ project: string; member: TeamMember }> = [];
    const opened = withTeamFile(this.options.vaultPath, stamps, (team) => {
      for (const project of untold) {
        if (team.tellSenders(project, now) === 0) this.skip.set(`tell ${project}`, { change: changes.get(project), until: now + LOCKED_RETRY_MS });
      }
      for (const d of due) {
        const member = team.claimWake(d, now);
        if (member !== null) claimed.push({ project: d.project, member });
        else this.skip.set(d.member_id, { change: changes.get(d.project), until: now + (team.policy(d.project)?.paused === false ? TEAM_TICK_MS : RECHECK_MS) });
      }
      return true;
    });
    if (opened === null) {
      this.lockedUntil = now + LOCKED_RETRY_MS;
      return;
    }
    await this.deliver(claimed, stamps);
  }

  /** False while the vault is locked, so the next look tries again. */
  private findMine(projects: string[], now: number, stamps: TeamStamps): boolean {
    const { ownChat, beatsFor } = this.options;
    if (!ownChat && beatsFor === undefined) return true;
    const found = withTeamFile(this.options.vaultPath, stamps, (team) => new Set(projects.flatMap((project) =>
      (team.policy(project)?.members ?? [])
        .filter((m) => (beatsFor !== undefined && m.app === beatsFor) || (ownChat && m.app === ownChat.app && m.chat_id === ownChat.chat_id))
        .map((m) => m.id))));
    if (found === null) {
      this.lockedUntil = now + LOCKED_RETRY_MS;
      return false;
    }
    if ([...found].some((id) => !this.mine.has(id))) this.lastBeat = 0;
    this.mine = found;
    return true;
  }

  private async deliver(claimed: ReadonlyArray<{ project: string; member: TeamMember }>, stamps: TeamStamps): Promise<void> {
    await Promise.all(claimed.map(async ({ project, member }) => {
      const send = this.options.senders[member.app];
      const ok = send === undefined ? false : await send(member.chat_id, teamWakeText(project)).catch(() => false);
      if (ok) this.failed.delete(member.id);
      else this.failed.set(member.id, { count: (this.failed.get(member.id)?.count ?? 0) + 1, tryAt: null });
      withTeamFile(this.options.vaultPath, stamps, (team) => team.wakeSent(member.id, ok, this.now()));
    }));
  }
}

/** Wakes these members now, where this server can, instead of at the next look. */
export async function wakeNow(vaultPath: string, stamps: TeamStamps, senders: WakeSenders, project: string, members: ReadonlyArray<{ id: string; app: TeamApp }>, now: number): Promise<void> {
  await Promise.all(members.map(async ({ id, app }) => {
    const send = senders[app];
    // Only a Claude chat's own server can reach its inbox, and it looks every 2 s.
    if (send === undefined || app === 'claude-code') return;
    const member = withTeamFile(vaultPath, stamps, (team) => team.claimWake({ member_id: id, project, app }, now));
    if (member === null) return;
    const ok = await send(member.chat_id, teamWakeText(project)).catch(() => false);
    withTeamFile(vaultPath, stamps, (team) => team.wakeSent(member.id, ok, Date.now()));
  }));
}
