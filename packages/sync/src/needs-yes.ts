import { ClearReplacedError, UndoAnswerError, flatLine, parseProjectSlug, type MemoryEntry, type QuestionRecord, type Vault } from '@northkeep/core';
import { NO_READABLE_TEXT, applyPendingToVault, planDownSync, type AppliedPending, type PendingSnapshot } from './connector-client.js';


export const APP_UNKNOWN = 'a connected app';
const APP_VALUE_MAX = 40;
export const BOX_LIMIT = 280;
export const BOX_LEAD = 40;

export function appValue(raw: string | null | undefined): string {
  const flat = flatLine(raw ?? '').replace(/["'`«»“”‘’()[\]{}<>]/g, '').replace(/ {2,}/g, ' ').trim();
  let out = '';
  for (const cp of flat) {
    if (out.length + cp.length > APP_VALUE_MAX) break;
    out += cp;
  }
  return out.trim() === '' ? APP_UNKNOWN : out.trim();
}

function boxText(content: string): string {
  const flat = flatLine(content);
  return /[\p{L}\p{N}]/u.test(flat.replace(/[ᅟᅠㅤﾠ]/g, '')) ? flat : NO_READABLE_TEXT;
}

export interface NeedsYesBox {
  label: 'Old' | 'New' | 'Memory' | '1' | '2';
  memory_id: string;
  text: string;
}

export type CloudRequest = { kind: 'replace'; replace_id: string } | { kind: 'forget'; entry_id: string };

export type ReviewRequest = CloudRequest | { kind: 'answer'; record_id: string };

export interface AnswerReport {
  said: string;
  answer: 'first' | 'second' | 'both' | 'neither';
  fact: { memory_id: string; text: string } | null;
}

export interface NeedsYesItem {
  id: string;
  kind: 'replace' | 'forget' | 'answer';
  scope: string;
  app: string | null;
  arrived: string | null;
  boxes: NeedsYesBox[];
  not_shared_now: boolean;
  request: ReviewRequest;
  report?: AnswerReport;
  hash: string;
}

export interface NeedsYesList {
  items: NeedsYesItem[];
  waiting_on_mac: number;
}

function itemHash(id: string, kind: string, boxes: NeedsYesBox[], report?: AnswerReport): string {
  const boxed = boxes.map((b) => [b.memory_id, b.label, b.text]);
  return JSON.stringify(report === undefined ? [id, kind, boxed] : [id, kind, boxed, report.answer, report.said, report.fact]);
}

function answerApp(app: string): string {
  return appValue(app.startsWith('mcp:') ? app.slice(4) : app);
}

export function listAnswerItems(vault: Vault): NeedsYesItem[] {
  if (!vault.hasQuestions()) return [];
  const items: NeedsYesItem[] = [];
  for (const { record, first, second } of vault.waitingQuestions()) {
    if (record.answer === null) continue;
    const id = `answer:${record.id}`;
    const boxes: NeedsYesBox[] = [
      { label: '1', memory_id: first.id, text: boxText(first.content) },
      { label: '2', memory_id: second.id, text: boxText(second.content) },
    ];
    let fact: AnswerReport['fact'] = null;
    if (record.answer === 'neither') {
      const saved = record.correct_id === null ? null : vault.liveHead(record.correct_id);
      fact = saved !== null && saved.forgotten_at === null
        ? { memory_id: saved.id, text: boxText(saved.content) }
        : { memory_id: '', text: boxText(record.correct ?? '') };
    }
    const report: AnswerReport = { said: flatLine(record.said), answer: record.answer, fact };
    items.push({
      id,
      kind: 'answer',
      scope: record.scope,
      app: answerApp(record.app),
      arrived: record.answered_at,
      boxes,
      not_shared_now: false,
      request: { kind: 'answer', record_id: record.id },
      report,
      hash: itemHash(id, 'answer', boxes, report),
    });
  }
  return items;
}

export function listNeedsYes(opts: { vault: Vault; pending: PendingSnapshot }): NeedsYesList {
  const { vault, pending } = opts;
  const plan = planDownSync({ vault, pending });
  const rows = new Map(vault.list({ includeSuperseded: true, includeForgotten: true }).map((e) => [e.id, e]));
  const waitingRows = new Map(pending.entries.map((r) => [r.server_id, r]));
  const shared = new Set(vault.sharedScopes());
  const items: NeedsYesItem[] = [];
  let waitingOnMac = plan.replacements.length + plan.conflicts.length;

  const side = (id: string): { text: string; entry: MemoryEntry | null; app: string | undefined } | null => {
    const entry = rows.get(id);
    if (entry !== undefined) {
      const connector = entry.metadata?.connector;
      const app = connector !== null && typeof connector === 'object' ? (connector as { app?: unknown }).app : undefined;
      return { text: boxText(entry.content), entry, app: typeof app === 'string' ? app : undefined };
    }
    const row = waitingRows.get(id);
    return row !== undefined ? { text: boxText(row.content), entry: null, app: row.app } : null;
  };

  for (const r of plan.cloud_replaces) {
    if (parseProjectSlug(r.scope) !== null) {
      waitingOnMac++;
      continue;
    }
    const oldSide = side(r.old_id);
    const newSide = side(r.new_id);
    if (oldSide === null || newSide === null) continue;
    const id = `replace:${r.replace_id}`;
    const boxes: NeedsYesBox[] = [
      { label: 'Old', memory_id: r.old_id, text: oldSide.text },
      { label: 'New', memory_id: r.new_id, text: newSide.text },
    ];
    items.push({
      id,
      kind: 'replace',
      scope: r.scope,
      app: appValue(newSide.app),
      arrived: newSide.entry?.created_at ?? null,
      boxes,
      not_shared_now: false,
      request: { kind: 'replace', replace_id: r.replace_id },
      hash: itemHash(id, 'replace', boxes),
    });
  }

  for (const f of plan.forgets) {
    if (parseProjectSlug(f.scope) !== null || f.combined !== undefined) {
      waitingOnMac++;
      continue;
    }
    const memory = side(f.entry_id);
    if (memory === null) continue;
    const id = `forget:${f.entry_id}`;
    const boxes: NeedsYesBox[] = [{ label: 'Memory', memory_id: f.entry_id, text: memory.text }];
    items.push({
      id,
      kind: 'forget',
      scope: f.scope,
      app: null,
      arrived: null,
      boxes,
      not_shared_now: !shared.has(f.scope),
      request: { kind: 'forget', entry_id: f.entry_id },
      hash: itemHash(id, 'forget', boxes),
    });
  }
  items.push(...listAnswerItems(vault));
  return { items, waiting_on_mac: waitingOnMac };
}

export interface BoxWindow {
  text: string;
  cut_start: boolean;
  cut_end: boolean;
}

/** Never cut between the two halves of one character. */
function safeIndex(text: string, index: number): number {
  const code = text.charCodeAt(index);
  return index > 0 && code >= 0xdc00 && code <= 0xdfff ? index - 1 : index;
}

export function boxWindows(texts: string[]): BoxWindow[] {
  if (texts.every((t) => t.length <= BOX_LIMIT)) return texts.map((text) => ({ text, cut_start: false, cut_end: false }));
  let start = 0;
  if (texts.length === 2) {
    const [a, b] = texts as [string, string];
    let diff = 0;
    while (diff < a.length && diff < b.length && a[diff] === b[diff]) diff++;
    start = Math.max(0, diff - BOX_LEAD);
  }
  return texts.map((text) => {
    const from = safeIndex(text, Math.min(start, text.length));
    const to = safeIndex(text, Math.min(text.length, from + BOX_LIMIT));
    return { text: text.slice(from, to), cut_start: from > 0, cut_end: to < text.length };
  });
}

export function needsShowAll(item: Pick<NeedsYesItem, 'boxes'>): boolean {
  return boxWindows(item.boxes.map((b) => b.text)).some((w) => w.cut_start || w.cut_end);
}

export interface YesRecord {
  id: string;
  kind: 'replace' | 'forget';
  at: string;
  old_id?: string;
  new_id?: string;
  entry_id?: string;
  undone_at?: string;
}

export type YesOutcome =
  | { status: 'gone'; applied?: AppliedPending }
  | { status: 'changed'; item: NeedsYesItem }
  | { status: 'applied'; applied: AppliedPending; record: YesRecord };

export function applyYesToVault(opts: {
  vault: Vault;
  pending: PendingSnapshot;
  clientLabel: string;
  itemId: string;
  shownHash: string;
  now?: Date;
}): YesOutcome {
  const item = listNeedsYes(opts).items.find((i) => i.id === opts.itemId);
  if (item === undefined || item.request.kind === 'answer') return { status: 'gone' };
  if (item.hash !== opts.shownHash) return { status: 'changed', item };
  const request = item.request;
  const approve = request.kind === 'replace' ? { replace_ids: [request.replace_id] } : { forget_ids: [request.entry_id] };
  const applied = applyPendingToVault({ vault: opts.vault, pending: opts.pending, clientLabel: opts.clientLabel, approve });
  const at = (opts.now ?? new Date()).toISOString();
  if (request.kind === 'replace') {
    const replaceId = request.replace_id;
    const done = applied.applied_replaces.find((r) => r.replace_id === replaceId);
    if (done === undefined) return { status: 'gone', applied };
    return { status: 'applied', applied, record: { id: item.id, kind: 'replace', at, old_id: done.old_id, new_id: done.new_id } };
  }
  if (!applied.applied_forgets.includes(request.entry_id)) return { status: 'gone', applied };
  return { status: 'applied', applied, record: { id: item.id, kind: 'forget', at, entry_id: request.entry_id } };
}

export interface YesAcks {
  now: { acked: Array<{ server_id: string; local_entry_id: string }>; forgets: string[]; replaces: string[] };
  later: { forgets: string[]; replaces: string[] } | null;
}

export function splitYesAcks(applied: AppliedPending, hasSyncServer: boolean): YesAcks {
  const appliedForgets = new Set(applied.applied_forgets);
  const appliedReplaces = new Set(applied.applied_replaces.map((r) => r.replace_id));
  const settledForgets = applied.forgets.filter((id) => !appliedForgets.has(id));
  const settledReplaces = applied.replaces.filter((id) => !appliedReplaces.has(id));
  return {
    now: { acked: applied.acked, forgets: settledForgets, replaces: hasSyncServer ? [] : settledReplaces },
    later: hasSyncServer ? null : { forgets: [...appliedForgets], replaces: [...appliedReplaces] },
  };
}

export interface AcceptedLine {
  id: string;
  kind: 'replace' | 'forget' | 'answer';
  at: string;
  state: 'applied' | 'undone' | 'both' | 'declined' | 'void';
  by?: 'chat' | 'phone';
  app?: string;
  box: { label: 'New'; memory_id: string; text: string } | null;
  retired: string | null;
  can_undo: boolean;
  hash: string;
}

export function listAccepted(opts: { vault: Vault; records: YesRecord[]; now?: Date }): AcceptedLine[] {
  const rows = new Map(opts.vault.list({ includeSuperseded: true, includeForgotten: true }).map((e) => [e.id, e]));
  const lines: AcceptedLine[] = [];
  for (const record of opts.records) {
    const state = record.undone_at !== undefined ? 'undone' : 'applied';
    if (record.kind === 'forget') {
      lines.push({ id: record.id, kind: 'forget', at: record.at, state, box: null, retired: null, can_undo: false, hash: JSON.stringify([record.id, 'forget']) });
      continue;
    }
    const old = record.old_id !== undefined ? rows.get(record.old_id) : undefined;
    const next = record.new_id !== undefined ? rows.get(record.new_id) : undefined;
    const readable = (e: MemoryEntry | undefined): string | null => (e === undefined || e.forgotten_at !== null ? null : boxText(e.content));
    const newText = readable(next);
    const oldText = readable(old);
    const marked = old !== undefined && next !== undefined && old.superseded_by === next.id && old.forgotten_at === null && next.forgotten_at === null;
    lines.push({
      id: record.id,
      kind: 'replace',
      at: record.at,
      state,
      box: next !== undefined && newText !== null ? { label: 'New', memory_id: next.id, text: newText } : null,
      retired: oldText,
      can_undo: state === 'applied' && marked,
      hash: JSON.stringify([record.id, 'replace', record.old_id ?? null, oldText, record.new_id ?? null, newText, marked]),
    });
  }
  lines.push(...listAnswerLines(opts.vault, opts.now ?? new Date()));
  return lines.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

const VOID_SHOWN_MS = 30 * 24 * 60 * 60 * 1000;

export function listAnswerLines(vault: Vault, now: Date): AcceptedLine[] {
  if (!vault.hasQuestions()) return [];
  const lines: AcceptedLine[] = [];
  for (const record of vault.questionRecords()) {
    if (record.kind !== 'pair' || record.state === 'waiting') continue;
    const at = record.decided_at ?? record.applied_at ?? record.answered_at;
    if (record.state === 'void' && now.getTime() - Date.parse(at) > VOID_SHOWN_MS) continue;
    const winner = answerWinner(vault, record);
    const by = record.applied?.mark === 'user' ? 'phone' : 'chat';
    lines.push({
      id: `answer:${record.id}`,
      kind: 'answer',
      at,
      state: record.state,
      ...(record.state === 'applied' || record.state === 'both' ? { by } : {}),
      app: answerApp(record.app),
      box: winner === null ? null : { label: 'New', memory_id: winner.id, text: boxText(winner.content) },
      retired: null,
      can_undo: record.state === 'applied' || record.state === 'both',
      hash: JSON.stringify([record.id, record.state, record.applied, winner?.id ?? null, winner === null ? null : boxText(winner.content)]),
    });
  }
  return lines;
}

function answerWinner(vault: Vault, record: QuestionRecord): MemoryEntry | null {
  const id = record.applied?.winner_new ?? null;
  if (id === null) return null;
  const head = vault.liveHead(id);
  return head === null || head.forgotten_at !== null ? null : head;
}

export type AnswerOutcome = { status: 'done' } | { status: 'gone' } | { status: 'changed'; item?: NeedsYesItem } | { status: 'refused'; reason: string };

export function applyAnswerToVault(opts: { vault: Vault; itemId: string; shownHash: string; decision: 'yes' | 'no' }): AnswerOutcome {
  const item = listAnswerItems(opts.vault).find((i) => i.id === opts.itemId);
  if (item === undefined || item.request.kind !== 'answer') return { status: 'gone' };
  if (item.hash !== opts.shownHash) return { status: 'changed', item };
  try {
    if (opts.decision === 'yes') opts.vault.applyWaitingAnswer(item.request.record_id, { first: item.boxes[0]!.memory_id, second: item.boxes[1]!.memory_id });
    else opts.vault.declineAnswer(item.request.record_id);
  } catch (err) {
    if (err instanceof UndoAnswerError) return { status: 'refused', reason: err.reason };
    throw err;
  }
  opts.vault.save();
  return { status: 'done' };
}

export function undoAnswerInVault(opts: { vault: Vault; lineId: string; shownHash: string; now?: Date }): UndoOutcome {
  const line = listAnswerLines(opts.vault, opts.now ?? new Date()).find((l) => l.id === opts.lineId);
  if (line === undefined || line.hash !== opts.shownHash || !line.can_undo) return { status: 'changed' };
  try {
    opts.vault.undoAnswer(opts.lineId.slice('answer:'.length));
  } catch (err) {
    if (err instanceof UndoAnswerError) return { status: 'refused', reason: err.reason };
    throw err;
  }
  opts.vault.save();
  return { status: 'undone' };
}

export type UndoOutcome = { status: 'undone' } | { status: 'changed' } | { status: 'refused'; reason: string };

export function applyUndoToVault(opts: { vault: Vault; record: YesRecord; shownHash: string }): UndoOutcome {
  const line = listAccepted({ vault: opts.vault, records: [opts.record] })[0];
  if (line === undefined || line.hash !== opts.shownHash) return { status: 'changed' };
  if (opts.record.kind !== 'replace' || opts.record.old_id === undefined || opts.record.new_id === undefined) {
    return { status: 'refused', reason: 'a forgotten memory cannot be brought back' };
  }
  try {
    opts.vault.clearReplaced(opts.record.old_id, opts.record.new_id);
  } catch (err) {
    if (err instanceof ClearReplacedError) return { status: 'refused', reason: err.reason };
    throw err;
  }
  opts.vault.save();
  return { status: 'undone' };
}
