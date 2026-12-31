/**
 * The Messages part of a project page (ADR 0113). Letting a chat in, turning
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
  'let-in': ['requests', 'handoffs', 'passphrase'],
  decline: ['request'],
  handoffs: ['on', 'passphrase'],
  pause: ['paused', 'passphrase'],
  remove: ['member'],
};

const EMPTY = { team: null, requests: [], messages: [], set_up_again: false };
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 1024;

function withTeam<T>(session: UiSession, proven: boolean, project: string, lineage: readonly string[], fn: (team: TeamFile) => T): T {
  const key = session.teamKey();
  let team: TeamFile | null = null;
  try {
    team = TeamFile.open(teamFilePath(session.vaultPath)!, key, session.teamStamps, { proven });
    team.forProject(project, lineage);
    return fn(team);
  } finally {
    team?.close();
    memzero(key);
  }
}

function view(team: TeamFile, project: string, now: number) {
  const policy = team.policy(project);
  return {
    team: policy === null ? null : {
      handoffs: policy.handoffs,
      paused: policy.paused,
      reconnect_chatgpt: policy.members.some((m) => m.app === 'codex') && chatgptNeedsKeepLoaded(),
      members: policy.members.map((m) => ({ id: m.id, name: m.name, app: m.app, chat: m.chat_id.slice(-4), state: team.waitsInCodex(m, now) ? 'queued' : team.reach(m, now), unread: team.unreadCount(m.id) })),
    },
    requests: team.requests(project, now).map((r) => ({ id: r.id, name: r.name, app: r.app, chat: r.chat_id.slice(-4), asked_at: new Date(r.asked_at).toISOString(), takes_over: r.takes_over !== null,
      still_open: r.takes_over !== null && team.reach({ id: r.takes_over, name: r.name, app: r.app }, now) !== 'closed',
    })),
    messages: team.history(project, now, SHOWN_MESSAGES).map(({ message, states }) => ({
      id: message.id, from: message.from === null ? null : message.from_name, to: states, text: message.body,
      handoff: message.handoff, created_at: new Date(message.created_at).toISOString(),
    })),
    set_up_again: team.mustSetUpAgain(project),
  };
}

function parse(body: Buffer, action: string): Record<string, unknown> | null {
  if (body.length > 16 * 1024) return null;
  try {
    const input: unknown = JSON.parse(body.toString('utf8'));
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    return Object.keys(input).every((key) => FIELDS[action]!.includes(key)) ? input as Record<string, unknown> : null;
  } catch { return null; }
}

async function change(session: UiSession, project: string, action: string, input: Record<string, unknown>): Promise<Response> {
  let apply: (team: TeamFile, now: number) => unknown;
  let needsPassphrase = false;
  if (action === 'let-in') {
    const ids = input.requests;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 10 || !ids.every(text)) return invalid('Choose the chats to let in.');
    if (input.handoffs !== undefined && input.handoffs !== true) return invalid('handoffs can only be turned on here.');
    needsPassphrase = true;
    apply = (team, now) => team.letIn(project, ids, input.handoffs === true ? true : undefined, now);
  } else if (action === 'decline') {
    if (!text(input.request)) return invalid('request is required.');
    const id = input.request;
    apply = (team) => team.decline(project, id);
  } else if (action === 'remove') {
    if (!text(input.member)) return invalid('member is required.');
    const id = input.member;
    apply = (team, now) => team.remove(project, id, now);
  } else if (action === 'handoffs') {
    if (typeof input.on !== 'boolean') return invalid('on must be true or false.');
    const on = input.on;
    needsPassphrase = on;
    apply = (team, now) => team.setHandoffs(project, on, now);
  } else {
    if (typeof input.paused !== 'boolean') return invalid('paused must be true or false.');
    const paused = input.paused;
    needsPassphrase = !paused;
    apply = (team, now) => team.setPaused(project, paused, now);
  }
  if (needsPassphrase) {
    if (!text(input.passphrase)) return reply(400, { error: 'Type your password first.', code: 'passphrase_needed' });
    if (!await session.verifyPassphrase(input.passphrase)) return reply(401, { error: 'That password didn\u2019t work.', code: 'passphrase_wrong' });
  }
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
      return reply(500, { error: 'Your change was saved, but NorthKeep could not finish checking it. Close this and look at the project page to see where it stands.', code: 'team_unconfirmed' });
    });
  });
}

export async function handleTeamApi(session: UiSession, method: string, route: string, body: Buffer): Promise<Response | null> {
  const match = /^\/api\/projects\/([a-z0-9-]{1,40})\/team(?:\/(let-in|decline|handoffs|pause|remove))?$/.exec(route);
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
    if (error instanceof Error && error.name === 'LockedError') return reply(423, { error: 'Vault is locked.', code: 'locked' });
    if (error instanceof TeamError) return reply(409, { error: error.message, code: error.code });
    if (action === undefined && (error instanceof TeamKeyMismatchError || isDamaged(error))) return reply(200, { ...EMPTY, set_up_again: true });
    return reply(500, { error: action === undefined ? 'The team\'s messages could not be read.' : 'That could not be confirmed. Reload the project to see where it stands.', code: 'team_failed' });
  }
}
