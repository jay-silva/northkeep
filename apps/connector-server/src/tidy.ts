/**
 * ADR 0093 on the connector: pure rules live in ./generated/tidy-pure.ts,
 * while this module provides the connector's crypto-hashed record ids,
 * decryption helper, and waiting-record view.
 */
import { randomBytes } from 'node:crypto';
import { blake2bHex, ConnectorCryptoError } from './crypto.js';
import { sha256hex } from './hash.js';
import type { SharedEntry } from './storage.js';
import {
  isCloudTidy,
  namedBy,
  tidyShape,
  tidyUndoPayload,
  type CloudTidyPlain,
  type TidyRecord,
} from './generated/tidy-pure.js';

export {
  TIDY_ITEMS_MAX,
  TIDY_MEMORIES_MAX,
  TIDY_SET_ASIDE_MAX,
  TIDY_RETIRE_MAX,
  TIDY_COMBINE_MAX,
  TIDY_TEXT_MAX,
  TIDY_REASON_MAX,
  TIDY_PAGE,
  TIDY_EXCERPT,
  TIDY_LONG,
  MAX_PENDING_TIDIES,
  TIDY_WAITING_ROWS_MAX,
  TIDY_NOT_LIVE,
  TIDY_ALONE,
  TidyRefusedError,
  tidyShape,
  numberTokens,
  inventedNumber,
  tidyRowsProblem,
  tidySortText,
  looksLikeArchive,
  tidyExcerpt,
  isCloudTidy,
  namedBy,
  tidyRecordRows,
  tidyPage,
  type TidyKind,
  type TidyItem,
  type TidyShape,
  type CloudTidyPlain,
  type TidyRecord,
  type TidyScanRow,
} from './generated/tidy-pure.js';

export function textHash(content: string): Promise<string> {
  return blake2bHex(content);
}

/** The first two digits are how many memories it changes, so storage can hold the waiting total to its cap without opening a record. */
export function newTidyRecordId(rows: number): string {
  return `tidy_${rows.toString(16).padStart(2, '0')}${randomBytes(15).toString('hex')}`;
}

/** One undo per record: a second one, even at the same moment, finds the place taken. */
export function undoRecordId(of: string): string {
  return `tidy_00${sha256hex(tidyUndoPayload(of)).slice(0, 30)}`;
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
