/**
 * The Messages page, and the Messages part of a project page (ADR 0113).
 * Letting a chat in, turning
 * handoffs on and resuming need the vault passphrase, because a program on this
 * Mac can hold a valid session token and is not the user.
 */
import fs from 'node:fs';
import { TeamError, memzero } from '@northkeep/core';
import { TeamFile, TeamKeyMismatchError, chatgptNeedsKeepLoaded, isDamaged, teamFilePath } from '@northkeep/mcp-server';
import type { UiSession } from './session.js';

interface Response { status: number; body: unknown }
const reply = (status: number, body: unknown): Response => ({ status, body });
const invalid = (error: string): Response => reply(400, { error, code: 'invalid_request' });

const SHOWN_MESSAGES = 50;
const FIELDS: Record<string, readonly string[]> = {
  'let-in': ['requests', 'passphrase'],
  decline: ['request'],
  handoffs: ['on', 'passphrase'],
  pause: ['paused', 'passphrase'],
  remove: ['member'],
};

const OFF = { handoffs: false, paused: false };
const EMPTY = { ...OFF, team: null, requests: [], messages: [], set_up_again: false };
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 1024;

function withFile<T>(session: UiSession, proven: boolean, fn: (team: TeamFile) => T): T {
  const key = session.teamKey();
  let team: TeamFile | null = null;
  try {
    team = TeamFile.open(teamFilePath(session.vaultPath)!, key, session.teamStamps, { proven });
    return fn(team);
  } finally {
    team?.close();
    memzero(key);
  }
}

function withTeam<T>(session: UiSession, proven: boolean, project: string, lineage: readonly string[], fn: (team: TeamFile) => T): T {
  return withFile(session, proven, (team) => { team.forProject(project, lineage); return fn(team); });
}

function messages(team: TeamFile, project: string, now: number) {
  return team.history(project, now, SHOWN_MESSAGES).map(({ message, states }) => ({
    id: message.id, from: message.from === null ? null : message.from_name, to: states, text: message.body,
    handoff: message.handoff, created_at: new Date(message.created_at).toISOString(),
  }));
}

function look(team: TeamFile, project: string, now: number) {
  const { members, requests, set_up_again } = team.look(project, now);
  return {
    team: members === null ? null : {
      reconnect_chatgpt: members.some((m) => m.app === 'codex') && chatgptNeedsKeepLoaded(),
      members: members.map((m) => ({ id: m.id, name: m.name, app: m.app, chat: m.chat_id.slice(-4), state: team.waitsInCodex(m, now) ? 'queued' : team.reach(m, now), unread: team.unreadCount(m.id) })),
    },
    requests: requests.map((r) => ({ id: r.id, name: r.name, app: r.app, chat: r.chat_id.slice(-4), asked_at: new Date(r.asked_at).toISOString(), takes_over: r.takes_over !== null,
      still_open: r.takes_over !== null && team.reach({ id: r.takes_over, name: r.name, app: r.app }, now) !== 'closed',
    })),
    set_up_again,
  };
}

const view = (team: TeamFile, project: string, now: number) => ({ ...team.switches(), ...look(team, project, now), messages: messages(team, project, now) });

function parse(body: Buffer, action: string): Record<string, unknown> | null {
  if (body.length > 16 * 1024) return null;
  try {
    const input: unknown = JSON.parse(body.toString('utf8'));
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    return Object.keys(input).every((key) => FIELDS[action]!.includes(key)) ? input as Record<string, unknown> : null;
  } catch { return null; }
}

async function askedPassphrase(session: UiSession, passphrase: unknown): Promise<Response | null> {
  if (!text(passphrase)) return reply(400, { error: 'Type your password first.', code: 'passphrase_needed' });
  return await session.verifyPassphrase(passphrase) ? null : reply(401, { error: 'That password didn\u2019t work.', code: 'passphrase_wrong' });
}
const unconfirmed = (): Response => reply(500, { error: 'Your change was saved, but NorthKeep could not finish checking it. Close this and look at Messages to see where it stands.', code: 'team_unconfirmed' });

async function change(session: UiSession, project: string, action: string, input: Record<string, unknown>): Promise<Response> {
  let apply: (team: TeamFile, now: number) => unknown;
  let needsPassphrase = false;
  if (action === 'let-in') {
    const ids = input.requests;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 10 || !ids.every(text)) return invalid('Choose the chats to let in.');
    needsPassphrase = true;
    apply = (team, now) => team.letIn(project, ids, now);
  } else if (action === 'decline') {
    if (!text(input.request)) return invalid('request is required.');
    const id = input.request;
    apply = (team) => team.decline(project, id);
  } else {
    if (!text(input.member)) return invalid('member is required.');
    const id = input.member;
    apply = (team, now) => team.remove(project, id, now);
  }
  const refused = needsPassphrase ? await askedPassphrase(session, input.passphrase) : null;
  if (refused !== null) return refused;
  // Inside the vault lock, so a project being deleted cannot gain a team on its way out.
  return session.withVault((vault) => {
    const lineage = vault.projectLineage(project);
    if (lineage.length === 0) return reply(404, { error: 'Project not found.', code: 'not_found' });
    return withTeam(session, true, project, lineage, (team) => {
      apply(team, Date.now());
      try {
        const body = view(team, project, Date.now());
        if (team.settled) return reply(200, body);
      } catch { /* The change itself is saved. */ }
      return unconfirmed();
    });
  });
}

export async function handleTeamApi(session: UiSession, method: string, route: string, body: Buffer): Promise<Response | null> {
  const match = /^\/api\/projects\/([a-z0-9-]{1,40})\/team(?:\/(let-in|decline|remove))?$/.exec(route);
  if (!match) return null;
  const project = match[1]!;
  const action = match[2];
  if (method !== (action === undefined ? 'GET' : 'POST')) return reply(405, { error: 'Method not allowed.', code: 'invalid_request' });
  try {
    if (!session.isUnlocked()) return reply(423, { error: 'Vault is locked.', code: 'locked' });
    const file = teamFilePath(session.vaultPath);
    if (file === null) return reply(500, { error: 'The team\'s messages could not be read.', code: 'team_failed' });
    if (action === undefined) {
      const lineage = fs.existsSync(file) ? await session.projectLineage(project) : [];
      return reply(200, lineage.length === 0 ? EMPTY : withTeam(session, false, project, lineage, (team) => view(team, project, Date.now())));
    }
    const input = parse(body, action);
    return input === null ? invalid('That request was not understood.') : await change(session, project, action, input);
  } catch (error) {
    return failed(error, action === undefined, { ...EMPTY, set_up_again: true });
  }
}

function failed(error: unknown, reading: boolean, setUpAgain: unknown): Response {
  if (error instanceof Error && error.name === 'LockedError') return reply(423, { error: 'Vault is locked.', code: 'locked' });
  if (error instanceof TeamError) return reply(409, { error: error.message, code: error.code });
  if (reading && (error instanceof TeamKeyMismatchError || isDamaged(error))) return reply(200, setUpAgain);
  return reply(500, { error: reading ? 'The messages could not be read.' : 'That could not be confirmed. Open Messages again to see where it stands.', code: 'team_failed' });
}

async function overview(session: UiSession): Promise<Response> {
  const live = await session.teamProjects();
  const names = live.map(({ project, title }) => ({ project, title }));
  if (!fs.existsSync(teamFilePath(session.vaultPath)!)) return reply(200, { ...OFF, set_up_again: false, names, projects: [], messages: [] });
  try {
    return reply(200, withFile(session, false, (team) => {
      const now = Date.now();
      const used = new Set(team.projects());
      const shown = live.filter(({ project }) => used.has(project)).map(({ project, title, lineage }) => {
        // One project's Keychain entry failing must not take the switches off the page.
        try {
          team.forProject(project, lineage);
          return { project, title, unreadable: false, ...look(team, project, now), messages: messages(team, project, now) };
        } catch (error) {
          if (isDamaged(error)) throw error;
          return { project, title, unreadable: true, team: null, requests: [], set_up_again: false, messages: [] };
        }
      });
      return {
        ...team.switches(), set_up_again: false, names,
        projects: shown.map(({ messages: _sent, ...rest }) => rest).filter((p) => p.unreadable || p.requests.length > 0 || p.set_up_again || (p.team?.members.length ?? 0) > 0),
        messages: shown.flatMap((p) => p.messages.map((m) => ({ ...m, project: p.project, title: p.title })))
          .sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, SHOWN_MESSAGES),
      };
    }));
  } catch (error) {
    return failed(error, true, { ...OFF, set_up_again: true, names, projects: [], messages: [] });
  }
}

/** Only how many chats wait to be let in, for the count beside Messages. */
async function asking(session: UiSession): Promise<Response> {
  if (!fs.existsSync(teamFilePath(session.vaultPath)!)) return reply(200, { asking: 0 });
  const live = await session.teamProjects();
  try {
    return reply(200, withFile(session, false, (team) => {
      const used = new Set(team.projects());
      return { asking: live.filter(({ project }) => used.has(project)).reduce((sum, { project, lineage }) => {
        try {
          team.forProject(project, lineage);
          return sum + team.look(project, Date.now()).requests.length;
        } catch (error) {
          if (isDamaged(error)) throw error;
          return sum;
        }
      }, 0) };
    }));
  } catch (error) {
    return failed(error, true, { asking: 0 });
  }
}

async function changeSwitch(session: UiSession, action: 'handoffs' | 'pause', input: Record<string, unknown>): Promise<Response> {
  const value = action === 'handoffs' ? input.on : input.paused;
  if (typeof value !== 'boolean') return invalid(action === 'handoffs' ? 'on must be true or false.' : 'paused must be true or false.');
  // Stopping is always free. Starting needs the user.
  const refused = value === (action === 'handoffs') ? await askedPassphrase(session, input.passphrase) : null;
  if (refused !== null) return refused;
  const settled = await session.withVault(() => withFile(session, true, (team) => {
    if (action === 'handoffs') team.setHandoffs(value, Date.now());
    else team.setPaused(value, Date.now());
    try {
      const now = team.switches();
      return team.settled && (action === 'handoffs' ? now.handoffs : now.paused) === value;
    } catch { return false; }
  }));
  if (!settled) return unconfirmed();
  const after = await overview(session);
  return after.status === 200 ? after : unconfirmed();
}

/** Every project's messages, and the switches that cover them all. */
export async function handleMessagesApi(session: UiSession, method: string, route: string, body: Buffer): Promise<Response | null> {
  const match = /^\/api\/messages(?:\/(asking|handoffs|pause))?$/.exec(route);
  if (!match) return null;
  const action = match[1];
  const reading = action === undefined || action === 'asking';
  if (method !== (reading ? 'GET' : 'POST')) return reply(405, { error: 'Method not allowed.', code: 'invalid_request' });
  try {
    if (!session.isUnlocked()) return reply(423, { error: 'Vault is locked.', code: 'locked' });
    if (teamFilePath(session.vaultPath) === null) return reply(500, { error: 'The messages could not be read.', code: 'team_failed' });
    if (action === undefined) return await overview(session);
    if (action === 'asking') return await asking(session);
    const input = parse(body, action);
    return input === null ? invalid('That request was not understood.') : await changeSwitch(session, action as 'handoffs' | 'pause', input);
  } catch (error) {
    return failed(error, false, null);
  }
}
