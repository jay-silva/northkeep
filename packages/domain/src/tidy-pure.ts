/**
 * ADR 0093: pure, zero-crypto cleanup rules and shapes shared across core
 * and the hosted connector.
 */
import { confirmationLevel, isOldAgentNote, isProjectPaperwork, saveNormalForm } from './search-rules.js';
import { isLivingPageDoc, isLivingPageProposal } from './living-page-doc.js';
import { flatLine } from './text-safe.js';

export const TIDY_CONSOLIDATION_METADATA_KEY = 'northkeep:consolidation';

export const TIDY_ITEMS_MAX = 20;
export const TIDY_MEMORIES_MAX = 100;
export const TIDY_SET_ASIDE_MAX = 20;
export const TIDY_RETIRE_MAX = 19;
export const TIDY_COMBINE_MAX = 8;
export const TIDY_TEXT_MAX = 4000;
export const TIDY_REASON_MAX = 200;
/** Memories retired, set aside or combined away in one device day, both routes together. */
export const TIDY_DAY_MAX = 200;
export const TIDY_CHANGES_KEPT = 1000;
export const TIDY_PAGE = 50;
export const TIDY_EXCERPT = 240;
export const TIDY_LONG = 2000;
/** Records waiting for a device, per account. */
export const MAX_PENDING_TIDIES = 100;
/** Memories those records change, the most a device applies in a day. */
export const TIDY_WAITING_ROWS_MAX = 200;

export type TidyKind = 'set_aside' | 'keep_one' | 'combine';

/** One item as an app sends it. */
export interface TidyItem {
  kind: TidyKind;
  ids?: string[];
  keep?: string;
  retire?: string[];
  text?: string;
  reason?: string;
}

/** One item with its shape checked: the rows it changes, and the one it keeps. */
export interface TidyShape {
  kind: TidyKind;
  /** The rows set aside, retired or combined away. */
  changed: string[];
  keep: string | null;
  text: string | null;
  reason: string;
}

/** One line of the change list. No memory text. */
export interface TidyChange {
  id: string;
  at: string;
  kind: TidyKind;
  scope: string;
  app: string;
  said: string;
  reason: string;
  state: 'applied' | 'refused';
  /** Why a Cloud item was not applied. */
  refused: string | null;
  /** The rows changed. */
  from: string[];
  /** Set aside: the marked copy of each `from`. Keep one, combine: the survivor, once. */
  to: string[];
  /** Waiting ADR 0092 questions this change closed, with the reason they waited for. */
  questions: Array<{ id: string; reason: string | null }>;
  cloud_id: string | null;
  undone_at: string | null;
  undone_by: 'chat' | 'owner' | null;
  /** The words an app reported for the undo; null for the owner's button. */
  undone_said: string | null;
  /** On a refused line: the change a Cloud app's Undo could not put back. */
  undo_of?: string;
}

/** A cleanup refused with nothing changed. The message is fixed NorthKeep text plus, at most, one number the app sent. */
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
export const TIDY_DAY_FULL = `${TIDY_DAY_MAX} memories were already tidied today; the rest can go tomorrow`;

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
  changed: ReadonlyArray<{ id: string; type: string; scope: string; content: string; archive?: boolean; metadata?: Record<string, unknown> | null }>,
  keep: { id: string; type: string; scope: string; content: string; archive?: boolean; metadata?: Record<string, unknown> | null } | null,
): string | null {
  const all = keep === null ? changed : [keep, ...changed];
  if (all.some((row) => isProjectPaperwork(row) || isLivingPageDoc(row) || isLivingPageProposal(row))) {
    return 'project documents, Living Pages, their archives and memories already set aside are not tidied';
  }
  if (all.some((row) => row.metadata != null && Object.hasOwn(row.metadata, TIDY_CONSOLIDATION_METADATA_KEY))) {
    return 'a memory combined or restored in the Mac app is not tidied here';
  }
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

export interface TidyMemoryInput {
  id: string;
  type: string;
  scope: string;
  source: string;
  created_at: string;
  content: string;
  metadata?: Record<string, unknown> | null;
  superseded_at?: string | null;
  forgotten_at?: string | null;
}

export interface TidyRow {
  id: string;
  type: string;
  scope: string;
  source: string;
  created_at: string;
  /** Whole text: the caller masks it, then cuts it to an excerpt. */
  content: string;
  chars: number;
  flags: {
    repeat_of?: string;
    old_note?: true;
    long?: true;
    imported?: true;
    archive_like?: true;
    confirmed?: 'chat' | 'user';
    shared?: true;
  };
}

/** Every row a cleanup may touch, in reading order. One sort; no row is compared with every other. */
export function tidyRows(rows: readonly TidyMemoryInput[], shared: ReadonlySet<string>, now: number): TidyRow[] {
  const eligible = rows.filter(
    (e) =>
      !isProjectPaperwork(e) &&
      !isLivingPageDoc(e) &&
      !isLivingPageProposal(e) &&
      !(e.metadata != null && Object.hasOwn(e.metadata, TIDY_CONSOLIDATION_METADATA_KEY)),
  );
  const newest = new Map<string, TidyMemoryInput>();
  const formKey = (e: TidyMemoryInput) => `${e.scope}\n${saveNormalForm(e.content)}`;
  for (const e of eligible) {
    const seen = newest.get(formKey(e));
    if (seen === undefined || seen.created_at <= e.created_at) newest.set(formKey(e), e);
  }
  const keyed = eligible.map((e) => ({ e, sort: tidySortText(e.content) }));
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  keyed.sort((a, b) => cmp(a.e.scope, b.e.scope) || cmp(a.sort, b.sort) || cmp(a.e.created_at, b.e.created_at) || cmp(a.e.id, b.e.id));
  return keyed.map(({ e }) => {
    const flags: TidyRow['flags'] = {};
    const latest = newest.get(formKey(e))!;
    if (latest.id !== e.id) flags.repeat_of = latest.id;
    if (isOldAgentNote(e, now)) flags.old_note = true;
    if (e.content.length > TIDY_LONG) flags.long = true;
    if (e.source.startsWith('import:')) flags.imported = true;
    if (looksLikeArchive(e.content)) flags.archive_like = true;
    const level = confirmationLevel(e.metadata);
    if (level > 0) flags.confirmed = level === 2 ? 'user' : 'chat';
    if (shared.has(e.scope)) flags.shared = true;
    return { id: e.id, type: e.type, scope: e.scope, source: e.source, created_at: e.created_at, content: e.content, chars: e.content.length, flags };
  });
}

export function tidyExcerpt(text: string): string {
  const line = flatLine(text);
  return line.length > TIDY_EXCERPT ? `${line.slice(0, TIDY_EXCERPT - 1)}…` : line;
}

/** The change list as stored; anything unreadable is dropped. */
export function parseTidyChanges(raw: string | undefined): TidyChange[] {
  if (raw === undefined) return [];
  try {
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list.filter(isTidyChange);
  } catch {
    return [];
  }
}

function isTidyChange(value: unknown): value is TidyChange {
  if (typeof value !== 'object' || value === null) return false;
  const c = value as Record<string, unknown>;
  const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string');
  return typeof c.id === 'string' && typeof c.at === 'string' && KINDS.has(c.kind as string) && typeof c.scope === 'string'
    && typeof c.app === 'string' && typeof c.said === 'string' && typeof c.reason === 'string'
    && (c.state === 'applied' || c.state === 'refused') && strings(c.from) && strings(c.to) && Array.isArray(c.questions);
}

/** Memories tidied on `today`; null when the count is there and unreadable, which the vault reads as a full day. */
export function tidiedOn(raw: string | undefined, today: string): number | null {
  if (raw === undefined) return 0;
  try {
    const v = JSON.parse(raw) as { day?: unknown; n?: unknown } | null;
    if (typeof v?.day === 'string' && typeof v.n === 'number' && Number.isInteger(v.n) && v.n >= 0) return v.day === today ? v.n : 0;
  } catch {
    // Falls through: unreadable.
  }
  return null;
}

// ---------------------------------------------------------------- Cloud records & payloads

/** Pure hash-input payload for `undoRecordId`. */
export function tidyUndoPayload(of: string): string {
  return `northkeep-tidy-undo\n${of}`;
}

/** The count a record id carries; 0 for an id of any other shape. */
export function tidyRecordRows(id: string): number {
  return /^tidy_[0-9a-f]{32}$/.test(id) ? Number.parseInt(id.slice(5, 7), 16) : 0;
}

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

export interface TidyScanEntryLike {
  entryId: string;
  type: string;
  scope: string;
  content: string;
  createdAt: string;
  confirmed?: boolean;
  chat?: unknown;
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
export function tidyPage<T extends TidyScanEntryLike>(
  eligible: readonly T[],
  cursor: T | undefined,
): { rows: TidyScanRow[]; next_cursor: string | null; total: number } {
  const keyed = eligible.map((e) => ({ e, sort: tidySortText(e.content) }));
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const order = (x: { e: T; sort: string }, y: { e: T; sort: string }) =>
    cmp(x.e.scope, y.e.scope) || cmp(x.sort, y.sort) || cmp(x.e.createdAt, y.e.createdAt) || cmp(x.e.entryId, y.e.entryId);
  keyed.sort(order);
  let start = 0;
  if (cursor !== undefined) {
    const at = { e: cursor, sort: tidySortText(cursor.content) };
    start = keyed.findIndex((k) => order(k, at) > 0);
    if (start === -1) start = keyed.length;
  }
  const newest = new Map<string, T>();
  const formKey = (e: T) => `${e.scope}\n${saveNormalForm(e.content)}`;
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

/** One record a Cloud app left on the connector, as the pending route delivers it. */
export type CloudTidyIn =
  | {
      kind: 'apply';
      record_id: string;
      scope: string;
      item: TidyItem;
      hashes: Record<string, string>;
      app: string;
      said: string;
      alone: boolean;
      at: string;
    }
  | { kind: 'undo'; record_id: string; of: string; scope: string; app: string; said: string; at: string };

export interface CloudTidyTakeIn {
  acks: string[];
  applied: number;
  refused: number;
  undone: number;
  undo_refused: number;
  deferred: number;
  wrote: boolean;
}

/** What the vault needs to know about the app that asked. */
export interface TidyCaller {
  app: string;
  sourceModel?: string | null;
  allowedScopes?: string[];
  masked?: boolean;
  now?: Date;
}

export type TidyItemResult =
  | { applied: true; kind: TidyKind; change: string | null; changed: string[]; new_ids: string[]; kept: string | null }
  | { applied: false; kind: string; refused: string };

export interface TidyUndoResult {
  change: TidyChange;
  restored: string[];
  left: number;
  combined_stays: boolean;
}

/** What a yes to a Cloud forget erases (ADR 0093 section 6). */
export interface ForgetReach<T = TidyMemoryInput> {
  shown: T;
  rows: string[];
  combined: string[];
  undo: string[];
  combined_live: T | null;
}
