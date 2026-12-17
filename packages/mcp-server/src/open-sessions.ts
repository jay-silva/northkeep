import { isProjectScope, parseProjectSlug } from '@northkeep/core';
import type { CallLogEntry } from './log.js';
import { tameOneLine } from './text-safe.js';


export interface OpenSession {
  session_id: string;
  host: string;
  opened_at: string;
  last_read_at: string;
}

export const OPEN_SESSIONS_NOTE =
  'These sessions read this project and did not write back. Nothing was recorded on their behalf.';

export const OPEN_SESSIONS_UNREADABLE_NOTE =
  "Open sessions could not be read from this machine's call log.";

const READ_TOOLS = new Set(['project_get', 'project_resume']);
const WRITE_TOOLS = new Set(['project_update', 'project_checkpoint', 'project_wrap']);

const MAX_OPEN_SESSIONS = 3;

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HOST_MAX_CHARS = 80;

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const MAX_SKEW_MS = 5 * 60 * 1000;

interface Tracked {
  opened_at: string;
  last_read_at: string;
  last_read_ms: number;
  last_write_ms: number | null;
  host: string;
}

interface ValidRow {
  session_id: string;
  host: string;
  ts: string;
  at: number;
  isRead: boolean;
}

function hostOf(row: { host?: unknown; provider?: unknown }): string | null {
  const raw = typeof row.host === 'string' ? row.host : typeof row.provider === 'string' ? row.provider.split('@')[0] ?? '' : null;
  if (raw === null) return null;
  const host = tameOneLine(raw, HOST_MAX_CHARS);
  return host.length > 0 ? host : null;
}

function validateRow(
  row: CallLogEntry,
  scope: string,
  currentSessionId: string,
  now: Date,
): ValidRow | null {
  if (!row || typeof row !== 'object') return null;
  const session_id = row.session_id;
  if (typeof session_id !== 'string' || !SESSION_ID_PATTERN.test(session_id)) return null;
  if (session_id === currentSessionId) return null;
  const rowScope = row.params?.scope;
  if (typeof rowScope !== 'string' || !isProjectScope(rowScope)) return null;
  if (parseProjectSlug(rowScope) === null || rowScope !== scope) return null;
  if (typeof row.tool !== 'string') return null;
  const isRead = row.ok === true && READ_TOOLS.has(row.tool);
  const isWrite = row.ok === true && WRITE_TOOLS.has(row.tool);
  if (!isRead && !isWrite) return null;
  if (typeof row.ts !== 'string' || !ISO_UTC.test(row.ts)) return null;
  const at = Date.parse(row.ts);
  if (!Number.isFinite(at) || at > now.getTime() + MAX_SKEW_MS) return null;
  const host = hostOf(row);
  if (host === null) return null;
  return { session_id, host, ts: new Date(at).toISOString(), at, isRead };
}

export interface RecordedWriter {
  session_id: string;
  at: string;
}

export function openSessions(
  rows: CallLogEntry[],
  scope: string,
  currentSessionId: string,
  now: Date,
  days = 30,
  writers: RecordedWriter[] = [],
): OpenSession[] {
  const cutoff = now.getTime() - days * 24 * 60 * 60 * 1000;
  const valid: ValidRow[] = [];
  for (const row of rows ?? []) {
    const parsed = validateRow(row, scope, currentSessionId, now);
    if (parsed !== null) valid.push(parsed);
  }
  valid.sort((a, b) => a.at - b.at);
  const tracked = new Map<string, Tracked>();
  for (const row of valid) {
    if (row.isRead && row.at < cutoff) continue;
    const seen = tracked.get(row.session_id);
    if (row.isRead) {
      if (seen === undefined) {
        tracked.set(row.session_id, {
          opened_at: row.ts,
          last_read_at: row.ts,
          last_read_ms: row.at,
          last_write_ms: null,
          host: row.host,
        });
      } else {
        seen.last_read_at = row.ts;
        seen.last_read_ms = row.at;
        seen.host = row.host;
      }
    } else if (seen !== undefined) {
      seen.last_write_ms = row.at;
    }
  }
  const open: OpenSession[] = [];
  for (const [session_id, t] of tracked) {
    if (t.last_write_ms !== null && t.last_write_ms >= t.last_read_ms) continue;
    if (writers.some((w) => w.session_id === session_id && Date.parse(w.at) >= t.last_read_ms)) continue;
    open.push({ session_id, host: t.host, opened_at: t.opened_at, last_read_at: t.last_read_at });
  }
  open.sort((a, b) => Date.parse(b.last_read_at) - Date.parse(a.last_read_at));
  return open.slice(0, MAX_OPEN_SESSIONS);
}
