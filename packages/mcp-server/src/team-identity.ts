/**
 * Which chat is calling (ADR 0113). The id comes from the host app on each
 * call, never from the agent's words. Environment variables count only for
 * Claude Code, whose own chat started this server.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { TeamError, canonicalHost, isTeamChatId, type TeamApp } from '@northkeep/core';
import type { TeamChat } from './team-store.js';

export interface TeamCaller extends TeamChat {
  /** When the calling turn began, where the app says so. */
  turn_started_at: number | null;
}

const OTHER_AGENT = /^(?:codex|chatgpt|antigravity|agy|cursor|gemini|t3|windsurf|opencode|copilot|aider|amp)(?:[^a-z]|cli|$)/i;

/** The programs above this one, nearest first, as `ps` names them. */
export function processAncestors(pid: number = process.ppid): string[] {
  const out: string[] = [];
  for (let next = pid; next > 1 && out.length < 32;) {
    let line: string;
    try {
      line = execFileSync('/bin/ps', ['-o', 'ppid=,comm=', '-p', String(next)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
    } catch {
      return [];
    }
    const match = /^(\d+)\s+(.+)$/.exec(line);
    if (match === null) return [];
    out.push(match[2]!);
    next = Number(match[1]);
  }
  return out;
}

function programName(comm: string): string {
  return path.basename(comm.startsWith('/') ? comm : comm.split(' ')[0]!);
}

/** This server's own Claude chat, or null when something else started it. */
export function ownClaudeChat(env: NodeJS.ProcessEnv = process.env, ancestors: readonly string[] = processAncestors()): TeamChat | null {
  const id = env.CLAUDE_CODE_SESSION_ID;
  if (!isTeamChatId(id) || ancestors.length === 0 || programName(ancestors[0]!) !== 'claude') return null;
  const names = ancestors.flatMap((comm) => [programName(comm), ...comm.split('/').filter((part) => part.endsWith('.app'))]);
  return names.some((name) => OTHER_AGENT.test(name)) ? null : { app: 'claude-code', chat_id: id };
}

export function teamAppOf(host: string): TeamApp | null {
  const name = canonicalHost(host);
  if (name === 'codex' || name === 'claude-code') return name;
  return name.startsWith('antigravity') ? 'antigravity' : null;
}

function codexTurnStart(meta: Record<string, unknown>): number | null {
  let turn = meta['x-codex-turn-metadata'];
  if (typeof turn === 'string') {
    try { turn = JSON.parse(turn); } catch { return null; }
  }
  const at = (turn as { turn_started_at_unix_ms?: unknown } | null | undefined)?.turn_started_at_unix_ms;
  return typeof at === 'number' && Number.isFinite(at) ? at : null;
}

export function teamCaller(host: string, meta: Record<string, unknown> | undefined, ownChat: TeamChat | null): TeamCaller {
  const app = teamAppOf(host);
  if (app === 'claude-code' && ownChat !== null) return { ...ownChat, turn_started_at: null };
  const id = app === 'codex' ? meta?.threadId : app === 'antigravity' ? meta?.['antigravity.google/conversation_id'] : undefined;
  if ((app === 'codex' || app === 'antigravity') && isTeamChatId(id)) {
    return { app, chat_id: id, turn_started_at: app === 'codex' ? codexTurnStart(meta ?? {}) : null };
  }
  throw new TeamError('chat_unknown', app === null
    ? 'Team messages work in Claude Code, Codex and Antigravity chats on this Mac. This app is not one of them.'
    : 'NorthKeep could not tell which chat this is, so it cannot be on a team. Tell the user.');
}
