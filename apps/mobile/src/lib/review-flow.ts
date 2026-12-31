import {
  OlderConnectorError,
  needsShowAll,
  splitYesAcks,
  type AcceptedLine,
  type AnswerOutcome,
  type CloudRequest,
  type NeedsYesItem,
  type NeedsYesList,
  type PendingSnapshot,
  type UndoOutcome,
  type WaitingVersions,
  type YesOutcome,
  type YesRecord,
} from '@northkeep/sync';

export const REVIEW_NOT_IN_SYNC = 'This phone is not in sync with your other devices yet, so nothing changed. Let sync finish, then try again.';
export const REVIEW_CHANGED = 'This changed since you looked, so nothing changed. Here is the new version.';
export const REVIEW_SETTLED = 'Already decided on another device.';
export const REVIEW_SHOW_ALL_FIRST = 'Open "Show all" to read the whole text first.';
export const REVIEW_OLDER_CONNECTOR = "NorthKeep's server could not record that yet. Nothing changed; try again later.";
export const REVIEW_SAVED_NOT_LISTED = 'Saved on this phone, but this phone could not list it under Past changes, so it cannot be undone here.';
export const REVIEW_SAVED_NOT_SENT = 'Saved on this phone. Your AI apps will see it after your devices next sync.';
export const reviewUndoRefused = (reason: string): string => `This can't be undone here: ${reason}.`;
export const reviewAnswerRefused = (reason: string): string => `Nothing changed: ${reason}.`;

export interface ReviewState {
  records: YesRecord[];
  notNow: Record<string, string>;
  lastItemIds: string[];
  lookedAt?: string;
}

export const EMPTY_REVIEW_STATE: ReviewState = { records: [], notNow: {}, lastItemIds: [] };

export type VaultPushOutcome =
  | { kind: 'clean'; version: number }
  | { kind: 'recovered' }
  | { kind: 'no-server' }
  | { kind: 'failed' };

export interface ReviewPorts {
  now(): Date;
  loadState(): Promise<ReviewState>;
  saveState(state: ReviewState): Promise<void>;
  syncCheck(): Promise<'in-sync' | 'behind' | 'no-server'>;
  fetchPending(): Promise<PendingSnapshot>;
  list(pending: PendingSnapshot): Promise<NeedsYesList>;
  accepted(records: YesRecord[]): Promise<AcceptedLine[]>;
  applyYes(pending: PendingSnapshot, itemId: string, shownHash: string): Promise<YesOutcome>;
  applyUndo(record: YesRecord, shownHash: string): Promise<UndoOutcome>;
  applyAnswer(itemId: string, shownHash: string, decision: 'yes' | 'no'): Promise<AnswerOutcome>;
  undoAnswer(lineId: string, shownHash: string): Promise<UndoOutcome>;
  ack(body: { acked: Array<{ server_id: string; local_entry_id: string }>; forgets: string[]; replaces: string[] }): Promise<void>;
  decline(request: CloudRequest): Promise<{ settled: boolean }>;
  pushVault(): Promise<VaultPushOutcome>;
  pushCloud(vaultVersion: number | null): Promise<void>;
  setBadge(count: number): Promise<void>;
}

/**
 * Does the sync server hold this phone's vault? Merging sync ("Faster updates") keeps no whole
 * copy to compare, and its server refuses the older question, so there it catches up instead.
 */
export async function reviewSyncCheck(ports: {
  merges(): boolean;
  catchUp(): Promise<boolean>;
  sameAsServer(): Promise<boolean>;
  serverMerges(err: unknown): boolean;
}): Promise<'in-sync' | 'behind'> {
  const caughtUp = async () => ((await ports.catchUp()) ? 'in-sync' : 'behind') as 'in-sync' | 'behind';
  if (ports.merges()) return caughtUp();
  try {
    return (await ports.sameAsServer()) ? 'in-sync' : 'behind';
  } catch (err) {
    // Another device turned it on: catching up moves this phone over.
    if (ports.serverMerges(err)) return caughtUp();
    throw err;
  }
}

export interface ReviewView {
  items: NeedsYesItem[];
  hidden: number;
  versions: WaitingVersions[];
  waiting_on_mac: number;
  accepted: AcceptedLine[];
  chat_since: number;
  checked_at: string;
}

export function nextMidnight(now: Date): Date {
  const d = new Date(now.getTime());
  d.setHours(24, 0, 0, 0);
  return d;
}

function liveNotNow(notNow: Record<string, string>, now: Date): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, until] of Object.entries(notNow)) if (new Date(until).getTime() > now.getTime()) out[id] = until;
  return out;
}

export function reviewCount(state: ReviewState, now: Date): number {
  const hidden = liveNotNow(state.notNow, now);
  return state.lastItemIds.filter((id) => !(id in hidden)).length;
}

export async function refreshReview(ports: ReviewPorts, opts: { looked?: boolean } = {}): Promise<ReviewView> {
  const pending = await ports.fetchPending();
  const needs = await ports.list(pending);
  const now = ports.now();
  const state = await ports.loadState();
  const notNow = liveNotNow(state.notNow, now);
  const items = needs.items.filter((i) => !(i.id in notNow));
  const accepted = await ports.accepted(state.records);
  const lookedAt = opts.looked === true ? now.toISOString() : state.lookedAt;
  const next: ReviewState = { records: state.records, notNow, lastItemIds: needs.items.map((i) => i.id), ...(lookedAt !== undefined ? { lookedAt } : {}) };
  await ports.saveState(next);
  await ports.setBadge(items.length);
  return {
    items,
    hidden: needs.items.length - items.length,
    versions: needs.versions,
    waiting_on_mac: needs.waiting_on_mac,
    accepted,
    chat_since: chatSince(accepted, state.lookedAt),
    checked_at: now.toISOString(),
  };
}

export function chatSince(lines: readonly AcceptedLine[], lookedAt: string | undefined): number {
  if (lookedAt === undefined) return 0;
  return lines.filter((l) => l.kind === 'answer' && l.by === 'chat' && (l.state === 'applied' || l.state === 'both') && l.at > lookedAt).length;
}

export type ReviewResult =
  | { kind: 'done'; note?: string }
  | { kind: 'refused'; message: string }
  | { kind: 'changed'; message: string; item?: NeedsYesItem };

async function pushAfterDecision(
  ports: ReviewPorts,
  hasSyncServer: boolean,
  later: { forgets: string[]; replaces: string[] } | null,
  tellCloud = true,
): Promise<string | undefined> {
  try {
    const pushed = await ports.pushVault();
    if (!tellCloud) return REVIEW_SAVED_NOT_SENT;
    if (hasSyncServer) {
      if (pushed.kind !== 'clean') return REVIEW_SAVED_NOT_SENT;
      await ports.pushCloud(pushed.version);
      return undefined;
    }
    await ports.pushCloud(null);
    if (later !== null) await ports.ack({ acked: [], forgets: later.forgets, replaces: later.replaces });
    return undefined;
  } catch {
    return REVIEW_SAVED_NOT_SENT;
  }
}

async function answerDecision(ports: ReviewPorts, step: 'decide' | 'undo', run: () => Promise<AnswerOutcome | UndoOutcome>): Promise<ReviewResult> {
  const sync = await ports.syncCheck();
  if (sync === 'behind') return { kind: 'refused', message: REVIEW_NOT_IN_SYNC };
  const out = await run();
  if (out.status === 'changed') return { kind: 'changed', message: REVIEW_CHANGED, ...('item' in out && out.item ? { item: out.item } : {}) };
  if (out.status === 'gone') return { kind: 'refused', message: REVIEW_SETTLED };
  if (out.status === 'refused') return { kind: 'refused', message: step === 'undo' ? reviewUndoRefused(out.reason) : reviewAnswerRefused(out.reason) };
  const note = await pushAfterDecision(ports, sync === 'in-sync', null);
  return note === undefined ? { kind: 'done' } : { kind: 'done', note };
}

export async function yesReview(ports: ReviewPorts, item: Pick<NeedsYesItem, 'id' | 'hash' | 'boxes'> & { kind?: NeedsYesItem['kind'] }, opened: boolean): Promise<ReviewResult> {
  // A replace draws every changed word (ADR 0114 D7), so nothing in it is cut.
  if (item.kind !== 'replace' && needsShowAll(item) && !opened) return { kind: 'refused', message: REVIEW_SHOW_ALL_FIRST };
  if (item.kind === 'answer') return answerDecision(ports, 'decide', () => ports.applyAnswer(item.id, item.hash, 'yes'));
  const sync = await ports.syncCheck();
  if (sync === 'behind') return { kind: 'refused', message: REVIEW_NOT_IN_SYNC };
  const hasSyncServer = sync === 'in-sync';
  const pending = await ports.fetchPending();
  const out = await ports.applyYes(pending, item.id, item.hash);
  if (out.status === 'changed') return { kind: 'changed', message: REVIEW_CHANGED, item: out.item };
  if (out.status === 'gone') {
    const a = out.applied;
    if (a !== undefined && a.acked.length + a.applied_forgets.length + a.applied_replaces.length > 0) {
      if (a.acked.length > 0) await ports.ack({ acked: a.acked, forgets: [], replaces: [] }).catch(() => undefined);
      await ports.pushVault().catch(() => undefined);
    }
    return { kind: 'refused', message: REVIEW_SETTLED };
  }
  const listed = await keepRecords(ports, (records) => [out.record, ...records.filter((r) => r.id !== out.record.id)]);
  const acks = splitYesAcks(out.applied, hasSyncServer);
  const acked = await ports.ack(acks.now).then(() => true, () => false);
  const note = await pushAfterDecision(ports, hasSyncServer, acks.later, acked);
  if (!listed) return { kind: 'done', note: REVIEW_SAVED_NOT_LISTED };
  return note === undefined ? { kind: 'done' } : { kind: 'done', note };
}

async function keepRecords(ports: ReviewPorts, change: (records: YesRecord[]) => YesRecord[]): Promise<boolean> {
  try {
    const state = await ports.loadState();
    await ports.saveState({ ...state, records: change(state.records) });
    return true;
  } catch {
    return false;
  }
}

export async function undoReview(ports: ReviewPorts, line: Pick<AcceptedLine, 'id' | 'hash'> & { kind?: AcceptedLine['kind'] }): Promise<ReviewResult> {
  if (line.kind === 'answer') return answerDecision(ports, 'undo', () => ports.undoAnswer(line.id, line.hash));
  const sync = await ports.syncCheck();
  if (sync === 'behind') return { kind: 'refused', message: REVIEW_NOT_IN_SYNC };
  const state = await ports.loadState();
  const record = state.records.find((r) => r.id === line.id && r.undone_at === undefined);
  if (record === undefined) return { kind: 'changed', message: REVIEW_CHANGED };
  const out = await ports.applyUndo(record, line.hash);
  if (out.status === 'changed') return { kind: 'changed', message: REVIEW_CHANGED };
  if (out.status === 'refused') return { kind: 'refused', message: reviewUndoRefused(out.reason) };
  const undoneAt = ports.now().toISOString();
  const listed = await keepRecords(ports, (records) => records.map((r) => (r.id === record.id && r.undone_at === undefined ? { ...r, undone_at: undoneAt } : r)));
  const note = await pushAfterDecision(ports, sync === 'in-sync', null);
  if (!listed) return { kind: 'done', note: REVIEW_SAVED_NOT_LISTED };
  return note === undefined ? { kind: 'done' } : { kind: 'done', note };
}

export async function noReview(ports: ReviewPorts, item: Pick<NeedsYesItem, 'request'> & Partial<Pick<NeedsYesItem, 'id' | 'hash'>>): Promise<ReviewResult> {
  const request = item.request;
  if (request.kind === 'answer') return answerDecision(ports, 'decide', () => ports.applyAnswer(item.id ?? `answer:${request.record_id}`, item.hash ?? '', 'no'));
  try {
    const { settled } = await ports.decline(request);
    return settled ? { kind: 'done' } : { kind: 'refused', message: REVIEW_SETTLED };
  } catch (err) {
    if (err instanceof OlderConnectorError) return { kind: 'refused', message: REVIEW_OLDER_CONNECTOR };
    throw err;
  }
}

export async function notNowReview(ports: ReviewPorts, item: Pick<NeedsYesItem, 'id'>): Promise<void> {
  const now = ports.now();
  const state = await ports.loadState();
  const notNow = { ...liveNotNow(state.notNow, now), [item.id]: nextMidnight(now).toISOString() };
  const next = { ...state, notNow };
  await ports.saveState(next);
  await ports.setBadge(reviewCount(next, now));
}

export function parseReviewState(raw: string | null): ReviewState {
  if (raw === null) return EMPTY_REVIEW_STATE;
  try {
    const v = JSON.parse(raw) as Partial<ReviewState> | null;
    if (v === null || typeof v !== 'object') return EMPTY_REVIEW_STATE;
    const records = Array.isArray(v.records)
      ? v.records.filter((r): r is YesRecord => r !== null && typeof r === 'object' && typeof r.id === 'string' && (r.kind === 'replace' || r.kind === 'forget') && typeof r.at === 'string')
      : [];
    const notNow: Record<string, string> = {};
    if (v.notNow !== null && typeof v.notNow === 'object') {
      for (const [id, until] of Object.entries(v.notNow)) if (typeof until === 'string') notNow[id] = until;
    }
    const lastItemIds = Array.isArray(v.lastItemIds) ? v.lastItemIds.filter((id): id is string => typeof id === 'string') : [];
    const lookedAt = typeof v.lookedAt === 'string' && !Number.isNaN(Date.parse(v.lookedAt)) ? v.lookedAt : undefined;
    return { records, notNow, lastItemIds, ...(lookedAt !== undefined ? { lookedAt } : {}) };
  } catch {
    return EMPTY_REVIEW_STATE;
  }
}
