/**
 * ADR 0093 on the connector: copies of the rules in packages/core/src/tidy.ts
 * (the connector cannot import core; a test keeps them the same), the sealed
 * record, and the view Cloud apps get while records wait for a device.
 */
import { randomBytes } from 'node:crypto';
import { blake2bHex, ConnectorCryptoError } from './crypto.js';
import { sha256hex } from './hash.js';
import { isProjectPaperwork, saveNormalForm } from './search-rules.js';
import type { SharedEntry } from './storage.js';
import { flatLine } from './text-safe.js';

export const TIDY_ITEMS_MAX = 20;
export const TIDY_MEMORIES_MAX = 100;
export const TIDY_SET_ASIDE_MAX = 20;
export const TIDY_RETIRE_MAX = 19;
export const TIDY_COMBINE_MAX = 8;
export const TIDY_TEXT_MAX = 4000;
export const TIDY_REASON_MAX = 200;
export const TIDY_PAGE = 50;
export const TIDY_EXCERPT = 240;
export const TIDY_LONG = 2000;
/** Records waiting for a device, per account. */
export const MAX_PENDING_TIDIES = 100;
/** Memories those records change, the most a device applies in a day. */
export const TIDY_WAITING_ROWS_MAX = 200;

export type TidyKind = 'set_aside' | 'keep_one' | 'combine';

export interface TidyItem {
  kind: TidyKind;
  ids?: string[];
  keep?: string;
  retire?: string[];
  text?: string;
  reason?: string;
}

export interface TidyShape {
  kind: TidyKind;
  changed: string[];
  keep: string | null;
  text: string | null;
  reason: string;
}

export class TidyRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TidyRefusedError';
  }
}

const KINDS: ReadonlySet<string> = new Set(['set_aside', 'keep_one', 'combine']);
const FULL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const TIDY_NOT_LIVE = 'one of these ids is not a live memory you can read';
export const TIDY_ALONE = 'it changes a memory the user confirmed in NorthKeep, so it goes in a call of its own, after asking about it on its own';

function idList(value: unknown, min: number, max: number, name: string): string[] {
  if (!Array.isArray(value) || value.length < min || value.length > max || value.some((id) => typeof id !== 'string')) {
    throw new TidyRefusedError(`${name} must list ${min} to ${max} ids`);
  }
  return (value as string[]).map((id) => id.trim());
}

/** The item's own shape; nothing about the vault. `fullId` is off for the connector's ids. */
export function tidyShape(item: TidyItem, fullId = true): TidyShape {
  if (item === null || typeof item !== 'object' || !KINDS.has(item.kind)) throw new TidyRefusedError('kind must be set_aside, keep_one or combine');
  const extra = (key: 'ids' | 'keep' | 'retire' | 'text'): void => {
    if (item[key] !== undefined) throw new TidyRefusedError(`${key} does not go with ${item.kind}`);
  };
  let changed: string[];
  let keep: string | null = null;
  let text: string | null = null;
  if (item.kind === 'keep_one') {
    extra('ids');
    extra('text');
    if (typeof item.keep !== 'string') throw new TidyRefusedError('keep must be one id');
    keep = item.keep.trim();
    changed = idList(item.retire, 1, TIDY_RETIRE_MAX, 'retire');
  } else {
    extra('keep');
    extra('retire');
    changed = item.kind === 'set_aside' ? idList(item.ids, 1, TIDY_SET_ASIDE_MAX, 'ids') : idList(item.ids, 2, TIDY_COMBINE_MAX, 'ids');
    if (item.kind === 'set_aside') extra('text');
    else {
      if (typeof item.text !== 'string' || item.text.trim() === '') throw new TidyRefusedError('text must hold the combined memory');
      if (item.text.length > TIDY_TEXT_MAX) throw new TidyRefusedError(`text is longer than ${TIDY_TEXT_MAX} characters`);
      text = item.text.trim();
    }
  }
  const all = keep === null ? changed : [keep, ...changed];
  if (all.some((id) => id === '' || id.length > 256 || (fullId && !FULL_ID.test(id)))) throw new TidyRefusedError(TIDY_NOT_LIVE);
  if (new Set(all).size !== all.length) throw new TidyRefusedError('it names the same memory twice');
  return { kind: item.kind, changed, keep, text, reason: flatLine(typeof item.reason === 'string' ? item.reason : '').slice(0, TIDY_REASON_MAX) };
}

/**
 * Numbers as whole tokens: "1,500" is one, never "1" and "500". Digits belong to
 * one number unless a letter, or punctuation and a space, stands between them;
 * a sign before it is part of it.
 */
export function numberTokens(text: string): Set<string> {
  const out = new Set<string>();
  const plain = text.normalize('NFKC').replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, '').replace(/[^\S\n]+/gu, ' ');
  let token = '';
  let end = 0;
  for (const m of plain.matchAll(/\p{Nd}+/gu)) {
    const between = plain.slice(end, m.index);
    if (token !== '' && !/\p{L}|[,;.:!?][ \n]/u.test(between)) token += between + m[0];
    else {
      if (token !== '') out.add(token);
      token = (/(?:^|[^\p{L}\p{N}])([-+\u2010-\u2015\u2212])$/u.exec(between)?.[1] ?? '') + m[0];
    }
    end = m.index + m[0].length;
  }
  if (token !== '') out.add(token);
  return out;
}

/** The first number in `text` that no source holds; null when every one is there. */
export function inventedNumber(text: string, sources: readonly string[]): string | null {
  const known = new Set<string>();
  for (const source of sources) for (const token of numberTokens(source)) known.add(token);
  for (const token of numberTokens(text)) if (!known.has(token)) return token;
  return null;
}

/** Why these rows cannot be one item, given the rows themselves; null when they can. */
export function tidyRowsProblem(
  shape: TidyShape,
  changed: ReadonlyArray<{ id: string; type: string; scope: string; content: string; archive?: boolean }>,
  keep: { id: string; type: string; scope: string; content: string; archive?: boolean } | null,
): string | null {
  const all = keep === null ? changed : [keep, ...changed];
  if (all.some((row) => isProjectPaperwork(row))) return 'project documents, their archives and memories already set aside are not tidied';
  if (all.some((row) => row.scope !== all[0]!.scope)) return 'its memories are in different collections';
  if (shape.kind === 'combine') {
    if (isProjectPaperwork({ type: changed[0]!.type, scope: changed[0]!.scope, content: shape.text! })) return 'the text reads as a project archive';
    if (changed.some((row) => row.type !== changed[0]!.type)) return 'its memories are of different types';
    const form = saveNormalForm(shape.text!);
    if (changed.some((row) => saveNormalForm(row.content) === form)) return 'the text is one of the memories word for word; use keep_one';
    const invented = inventedNumber(shape.text!, changed.map((row) => row.content));
    if (invented !== null) return `the text holds the number ${flatLine(invented).slice(0, 40)}, which none of its memories hold`;
  }
  return null;
}

/** Near-identical notes that differ by a number sort side by side. */
export function tidySortText(content: string): string {
  return flatLine(content.slice(0, 600)).replace(/\p{Nd}+/gu, '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 80);
}

/** Old paperwork by the words it starts with. */
export function looksLikeArchive(content: string): boolean {
  return /^\s*(?:#{1,6}\s*)?(?:decisions archive|archive\b|cloud version not kept)/i.test(content.slice(0, 200));
}

export function tidyExcerpt(text: string): string {
  const line = flatLine(text);
  return line.length > TIDY_EXCERPT ? `${line.slice(0, TIDY_EXCERPT - 1)}…` : line;
}

// ------------------------------------------------------- the stored records

/** Inside a `tidy` record's ciphertext: one change the user agreed to in a Cloud app, or an undo of one. */
export type CloudTidyPlain =
  | {
      kind: 'apply';
      scope: string;
      item: TidyItem;
      /** Hash of each named memory's text as the app was shown it. */
      hashes: Record<string, string>;
      app: string;
      said: string;
      alone: boolean;
      /** The id a combined text shows under here until a device takes it in. */
      row_id: string | null;
      at: string;
    }
  | { kind: 'undo'; scope: string; of: string; app: string; said: string; at: string };

export interface TidyRecord {
  id: string;
  plain: CloudTidyPlain;
}

export function isCloudTidy(value: unknown): value is CloudTidyPlain {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (typeof v.scope !== 'string' || typeof v.app !== 'string' || typeof v.said !== 'string' || typeof v.at !== 'string') return false;
  if (v.kind === 'undo') return typeof v.of === 'string';
  if (v.kind !== 'apply' || v.hashes === null || typeof v.hashes !== 'object' || typeof v.alone !== 'boolean') return false;
  if (v.row_id !== null && typeof v.row_id !== 'string') return false;
  try {
    tidyShape(v.item as TidyItem, false);
    return true;
  } catch {
    return false;
  }
}

/** Every memory an apply record names. */
export function namedBy(plain: Extract<CloudTidyPlain, { kind: 'apply' }>): string[] {
  const shape = tidyShape(plain.item, false);
  return shape.keep === null ? shape.changed : [shape.keep, ...shape.changed];
}

export function textHash(content: string): Promise<string> {
  return blake2bHex(content);
}

/** The first two digits are how many memories it changes, so storage can hold the waiting total to its cap without opening a record. */
export function newTidyRecordId(rows: number): string {
  return `tidy_${rows.toString(16).padStart(2, '0')}${randomBytes(15).toString('hex')}`;
}

/** One undo per record: a second one, even at the same moment, finds the place taken. */
export function undoRecordId(of: string): string {
  return `tidy_00${sha256hex(`northkeep-tidy-undo\n${of}`).slice(0, 30)}`;
}

/** The count a record id carries; 0 for an id of any other shape. */
export function tidyRecordRows(id: string): number {
  return /^tidy_[0-9a-f]{32}$/.test(id) ? Number.parseInt(id.slice(5, 7), 16) : 0;
}

/** The waiting records `ends` picks, opened; one that will not open is left for the next pull to drop. */
export async function openTidies(
  answers: readonly { answerId: string; origin: string; content: string }[],
  open: (content: string) => Promise<unknown>,
): Promise<TidyRecord[]> {
  const out: TidyRecord[] = [];
  for (const a of answers) {
    if (a.origin !== 'tidy') continue;
    try {
      const plain = await open(a.content);
      if (isCloudTidy(plain)) out.push({ id: a.answerId, plain });
    } catch (err) {
      if (!(err instanceof ConnectorCryptoError)) throw err;
    }
  }
  return out;
}

/** Texts a save must not be folded into by a device that cannot see why: set aside, or taken away by a waiting record. */
export async function textsTakenAway(rows: readonly SharedEntry[], records: readonly TidyRecord[]): Promise<(row: { scope: string; content: string }) => Promise<boolean>> {
  const going = new Set<string>();
  for (const { plain } of records) {
    if (plain.kind !== 'apply') continue;
    for (const id of tidyShape(plain.item, false).changed) if (Object.hasOwn(plain.hashes, id)) going.add(`${plain.scope}\n${plain.hashes[id]}`);
  }
  for (const row of rows) if (row.archive === true) going.add(`${row.scope}\n${await textHash(row.content)}`);
  return async (row) => going.size > 0 && going.has(`${row.scope}\n${await textHash(row.content)}`);
}

export interface TidyView {
  rows: SharedEntry[];
  /** Each memory a counting record names, and each combined text, by id to its record. */
  waiting: Map<string, string>;
  /** Ids of combined texts that exist only here. */
  combined: Set<string>;
}

/**
 * What Cloud apps see while records wait. A record counts only while every
 * memory it names is there with the text the app was shown and no earlier
 * record changed it, so a pushed or forgotten row speaks for itself.
 */
export async function tidyView(rows: readonly SharedEntry[], records: readonly TidyRecord[]): Promise<TidyView> {
  const byId = new Map(rows.map((row) => [row.entryId, row]));
  const waiting = new Map<string, string>();
  const combined = new Set<string>();
  const undone = new Set(records.flatMap((r) => (r.plain.kind === 'undo' ? [r.plain.of] : [])));
  const added: SharedEntry[] = [];
  for (const { id, plain } of records) {
    if (plain.kind !== 'apply' || undone.has(id)) continue;
    const named = namedBy(plain);
    let counts = true;
    for (const rowId of named) {
      const row = byId.get(rowId);
      if (row === undefined || waiting.has(rowId) || row.scope !== plain.scope || plain.hashes[rowId] !== (await textHash(row.content))) {
        counts = false;
        break;
      }
    }
    if (!counts) continue;
    const shape = tidyShape(plain.item, false);
    const first = byId.get(shape.changed[0]!)!;
    for (const rowId of named) waiting.set(rowId, id);
    for (const rowId of shape.changed) {
      const row = byId.get(rowId)!;
      if (shape.kind === 'set_aside') byId.set(rowId, { ...row, archive: true });
      else byId.delete(rowId);
    }
    if (shape.kind === 'combine' && plain.row_id !== null) {
      combined.add(plain.row_id);
      waiting.set(plain.row_id, id);
      added.push({ entryId: plain.row_id, scope: plain.scope, type: first.type, content: shape.text!, createdAt: plain.at });
    }
  }
  return { rows: [...rows.flatMap((row) => byId.get(row.entryId) ?? []), ...added], waiting, combined };
}

export interface TidyScanRow {
  id: string;
  type: string;
  scope: string;
  content: string;
  chars: number;
  flags: { repeat_of?: string; long?: true; archive_like?: true; confirmed?: 'chat' | 'user' };
}

/** One page for `memory_tidy_scan`, in core's order. `cursor` is the last page's last row, still a place once retired. */
export function tidyPage(
  eligible: readonly SharedEntry[],
  cursor: SharedEntry | undefined,
): { rows: TidyScanRow[]; next_cursor: string | null; total: number } {
  const keyed = eligible.map((e) => ({ e, sort: tidySortText(e.content) }));
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const order = (x: { e: SharedEntry; sort: string }, y: { e: SharedEntry; sort: string }) =>
    cmp(x.e.scope, y.e.scope) || cmp(x.sort, y.sort) || cmp(x.e.createdAt, y.e.createdAt) || cmp(x.e.entryId, y.e.entryId);
  keyed.sort(order);
  let start = 0;
  if (cursor !== undefined) {
    const at = { e: cursor, sort: tidySortText(cursor.content) };
    start = keyed.findIndex((k) => order(k, at) > 0);
    if (start === -1) start = keyed.length;
  }
  const newest = new Map<string, SharedEntry>();
  const formKey = (e: SharedEntry) => `${e.scope}\n${saveNormalForm(e.content)}`;
  for (const e of eligible) {
    const seen = newest.get(formKey(e));
    if (seen === undefined || seen.createdAt <= e.createdAt) newest.set(formKey(e), e);
  }
  const page = keyed.slice(start, start + TIDY_PAGE);
  const rows = page.map(({ e }): TidyScanRow => {
    const flags: TidyScanRow['flags'] = {};
    const latest = newest.get(formKey(e))!;
    if (latest.entryId !== e.entryId) flags.repeat_of = latest.entryId;
    if (e.content.length > TIDY_LONG) flags.long = true;
    if (looksLikeArchive(e.content)) flags.archive_like = true;
    if (e.confirmed === true) flags.confirmed = 'user';
    else if (e.chat !== undefined) flags.confirmed = 'chat';
    return { id: e.entryId, type: e.type, scope: e.scope, content: tidyExcerpt(e.content), chars: e.content.length, flags };
  });
  return { rows, next_cursor: start + rows.length < keyed.length ? rows[rows.length - 1]!.id : null, total: keyed.length };
}
