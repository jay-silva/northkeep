/** Token-gated by server.ts and unlock-gated here. The list of cleanups made in chat, and the owner's Undo (ADR 0093). */
import { TidyRefusedError, flatLine, type TidyChange, type Vault } from '@northkeep/core';
import { appValue } from '@northkeep/sync';
import type { UiSession } from './session.js';

export interface TidyApiResponse { status: number; body: unknown }

const PAGE = 20;
const BOX_MAX = 600;
const CHANGE_ID = /^tdy_[0-9a-f]{16}$/;
const response = (status: number, body: unknown): TidyApiResponse => ({ status, body });
const error = (status: number, message: string): TidyApiResponse => response(status, { error: message });

export interface TidyMemoryBox {
  label: 'Set aside' | 'Replaced' | 'Kept' | 'Combined into';
  text: string;
  /** Characters of the whole text; more than `text` holds when it was cut. */
  chars: number;
  forgotten: boolean;
}

export interface TidyLine extends Omit<TidyChange, 'from' | 'to' | 'questions' | 'cloud_id'> {
  app: string;
  cloud: boolean;
  memories: TidyMemoryBox[];
  can_undo: boolean;
}

function line(change: TidyChange, rows: ReadonlyMap<string, { content: string; forgotten_at: string | null }>): TidyLine {
  const box = (label: TidyMemoryBox['label'], id: string): TidyMemoryBox => {
    const row = rows.get(id);
    const forgotten = row === undefined || row.forgotten_at !== null;
    const text = forgotten ? '' : flatLine(row.content);
    return { label, text: text.length > BOX_MAX ? `${text.slice(0, BOX_MAX)}…` : text, chars: text.length, forgotten };
  };
  const { from, to, questions: _questions, cloud_id, ...rest } = change;
  const memories =
    change.kind === 'set_aside'
      ? from.map((id) => box('Set aside', id))
      : [...to.map((id) => box(change.kind === 'combine' ? 'Combined into' : 'Kept', id)), ...from.map((id) => box('Replaced', id))];
  const app = change.app.replace(/^(?:mcp|connector):/, '');
  return {
    ...rest,
    app: appValue(app === 'mcp' ? '' : app),
    said: flatLine(change.said),
    reason: flatLine(change.reason),
    cloud: cloud_id !== null,
    memories,
    can_undo: change.state === 'applied' && change.undone_at === null,
  };
}

function list(vault: Vault, offset: number): { changes: TidyLine[]; total: number } {
  const all = vault.tidyChanges();
  const rows = new Map(vault.list({ includeSuperseded: true, includeForgotten: true }).map((e) => [e.id, e]));
  return { changes: all.slice(offset, offset + PAGE).map((c) => line(c, rows)), total: all.length };
}

/** Returns null when the route is not part of the cleanup API. */
export async function handleTidyApi(session: UiSession, method: string, route: string, query: URLSearchParams, body: Buffer): Promise<TidyApiResponse | null> {
  if (!route.startsWith('/api/tidy/')) return null;
  if (!session.isUnlocked()) return error(423, 'Vault is locked.');
  try {
    if (method === 'GET' && route === '/api/tidy/list') {
      const raw = query.get('offset') ?? '0';
      if (!/^\d{1,5}$/.test(raw)) return error(400, 'offset must be a number.');
      return response(200, await session.withVault((vault) => list(vault, Number(raw))));
    }
    if (method === 'POST' && route === '/api/tidy/undo') {
      let change: unknown;
      try {
        change = (JSON.parse(body.toString('utf8')) as { change?: unknown } | null)?.change;
      } catch {
        return error(400, 'Invalid JSON body.');
      }
      if (typeof change !== 'string' || !CHANGE_ID.test(change)) return error(400, 'change must be a change id.');
      const id = change;
      return response(200, await session.withVault((vault) => {
        const undone = vault.undoTidy(id, { by: 'owner' });
        vault.save();
        return { change: id, restored: undone.restored.length, left: undone.left, combined_stays: undone.combined_stays };
      }));
    }
    return error(404, 'Unknown cleanup route.');
  } catch (err) {
    if (err instanceof TidyRefusedError) return error(409, `Nothing was changed: ${err.message}.`);
    if (err instanceof Error && err.name === 'LockedError') return error(423, 'Vault is locked.');
    return error(500, err instanceof Error ? err.message : String(err));
  }
}
