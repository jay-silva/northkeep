import {
  ProjectHandoffError,
  LivingPageError,
  thisDevicePhrase,
  getProjectView,
  isConfirmed,
  isLivingPageDoc,
  isMarkedArchive,
  isMemoryType,
  isProjectScope,
  livingPageCompoundKey,
  parseLivingPageMeta,
  parseMilestones,
  parseProjectSlug,
  passedMilestones,
  projectScope,
  SHARED_ENTRY_CAP_BYTES,
  SHARED_LIVING_PAGE_CAP_BYTES,
  sharedEntryCapBytes,
  tameOneLine,
  CONFIRMED_METADATA_KEY,
  TidyRefusedError,
  extractLivingPageMeta,
  type CloudAnswerIn,
  type CloudTidyIn,
  type LivingPageMeta,
  type TidyItem,
  type MemoryEntry,
  type MemoryType,
  type Vault,
  isProjectPaperwork,
  isRestoredCopy,
} from '@northkeep/core';
import { deriveConnectorToken } from './creds.js';
import { assertConnectorUrl } from './connector-config.js';
import { timeoutSignal } from './abort.js';
import { throwIfDeleted } from './hosted-account.js';
import { cloudRowKeepsPasses, milestonePassChanges, type MilestonePassChange } from './milestone-changes.js';


const TIMEOUT_MS = 30_000;

export const UNSHARE_FAILED_MESSAGE =
  'Could not delete this scope from the connector server, so it is still marked Shared. ' +
  'Try again. If it keeps failing, contact support and we will delete it.';

export const UNSHARE_LOCAL_SAVE_FAILED_MESSAGE =
  'The connector server deleted this scope, but this device could not save that it is now private, ' +
  'so it still shows as Shared here. Unshare it again to finish; nothing more will be deleted.';

export const LAPSED_UNSHARE_HINT = 'You can still unshare scopes, which deletes them from the connector.';

function httpError(status: number, op: string): Error {
  const base = `Connector server returned HTTP ${status} on ${op}.`;
  return new Error(status === 402 ? `${base} ${LAPSED_UNSHARE_HINT}` : base);
}


export interface PushEntry {
  entry_id: string;
  entry_hash: string;
  scope: string;
  type: string;
  content: string;
  confirmed?: true;
  archive?: true;
  chat?: { app: string; at: string };
  page?: LivingPageMeta;
}

export interface PushedAnswerState {
  pair_key: string;
  state: string;
  at: string;
}

export type PushSource = Pick<Vault, 'list' | 'sharedScopeRows'> & {
  answerStatesForPush?: (scopes: readonly string[]) => PushedAnswerState[] | null;
};

export function chatMarkOf(metadata: Record<string, unknown> | null | undefined): { app: string; at: string } | null {
  const mark = metadata?.[CONFIRMED_METADATA_KEY] as { by?: unknown; app?: unknown; at?: unknown } | undefined;
  if (typeof mark !== 'object' || mark === null || mark.by !== 'chat') return null;
  if (typeof mark.app !== 'string' || typeof mark.at !== 'string') return null;
  return { app: tameOneLine(mark.app, 200), at: mark.at.slice(0, 40) };
}

export interface ManifestEntry {
  entry_id: string;
  entry_hash: string;
  scope: string;
  pending?: boolean;
}

export interface PushSharedResult {
  pushed: number;
  scopes: string[];
}

function authHeaders(deviceSecret: Buffer, entitlement?: string): Record<string, string> {
  const headers: Record<string, string> = { authorization: `Bearer ${deriveConnectorToken(deviceSecret)}` };
  if (entitlement) headers['x-nb-entitlement'] = entitlement;
  return headers;
}

export async function fetchEntitlement(opts: { syncServer: string; syncToken: string }): Promise<string | null> {
  const server = opts.syncServer.replace(/\/$/, '');
  const res = await fetch(`${server}/api/entitlement`, {
    method: 'POST',
    headers: { authorization: `Bearer ${opts.syncToken}`, 'content-type': 'application/json' },
    body: '{}',
    redirect: 'error',
    signal: timeoutSignal(TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Sync server returned HTTP ${res.status} on entitlement.`);
  const body = (await res.json()) as { entitlement?: string };
  return body.entitlement ?? null;
}

function normalizeServer(server: string): string {
  return assertConnectorUrl(server).toString().replace(/\/$/, '');
}

function reencryptError(): Error {
  return new Error(
    'The connector server cannot decrypt this account\'s shared data (409). ' +
      'Re-push your shared scopes (e.g. `northkeep share push`) to re-encrypt them from the vault, then retry.',
  );
}

export class ConnectorTombstoneError extends Error {
  readonly scopes: string[];
  constructor(scopes: string[] = []) {
    const named = scopes.length > 0 ? ` Conflicting scopes: ${scopes.join(', ')}.` : '';
    super(`This scope was unshared. Re-share it deliberately if you want it back.${named}`);
    this.name = 'ConnectorTombstoneError';
    this.scopes = scopes;
  }
}

export interface VaultStamp {
  server: string;
  version: number;
}

export function stalePushMessage(): string {
  const here = thisDevicePhrase();
  return (
    `Another device pushed a newer copy to Cloud Connect. Sync ${here} first. ` +
    `If ${here} is already in sync (for example after your sync server was reset), run: northkeep share push --reset-order`
  );
}

export class ConnectorStalePushError extends Error {
  readonly vaultVersion: number | null;
  constructor(vaultVersion: number | null) {
    super(stalePushMessage());
    this.name = 'ConnectorStalePushError';
    this.vaultVersion = vaultVersion;
  }
}

export function capRejection(serverError: string): string {
  const lead = 'The connector server rejected the push: ';
  const count = /^Too many shared memories \((\d+)\)/.exec(serverError);
  if (count) return `${lead}too many shared memories (${count[1]}; the cap is 5,000 per account).`;
  if (serverError.startsWith('A memory exceeds the per-entry content cap')) {
    return `${lead}a shared memory is too large (the cap is 8 KB, or 64 KB inside a project).`;
  }
  if (/^The push exceeds the [\d.]+ MB total content cap/.test(serverError)) {
    return `${lead}the shared memories add up to more than the 4 MB total cap.`;
  }
  return `${lead}over the sharing caps (too many shared memories, or a memory is too large).`;
}


export interface OversizeSharedEntry {
  id: string;
  scope: string;
  bytes: number;
  cap: number;
  created_at: string;
}

function kb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
}

export class ConnectorOversizeError extends Error {
  readonly entries: OversizeSharedEntry[];
  constructor(entries: OversizeSharedEntry[]) {
    const first = entries[0]!;
    const where =
      parseProjectSlug(first.scope) !== null
        ? 'inside a project'
        : first.cap === SHARED_LIVING_PAGE_CAP_BYTES && SHARED_LIVING_PAGE_CAP_BYTES > SHARED_ENTRY_CAP_BYTES
          ? 'for a Living Page'
          : 'outside a project';
    const day = first.created_at.slice(0, 10);
    const lead = entries.length === 1 ? 'A shared memory' : `${entries.length} shared memories are too large. The first`;
    super(
      `${lead} in "${first.scope}", saved ${day}, is ${kb(first.bytes)}. Shared memories ${where} can be at most ${kb(first.cap)}, ` +
        'so Cloud Connect was sent nothing. Shorten or forget that memory, then try again.',
    );
    this.name = 'ConnectorOversizeError';
    this.entries = entries;
  }
}

export function oversizeSharedEntries(
  rows: Array<{ id: string; scope: string; type?: string; content: string; created_at: string; metadata?: Record<string, unknown> | null }>,
): OversizeSharedEntry[] {
  const out: OversizeSharedEntry[] = [];
  for (const r of rows) {
    const isLivingPage = isLivingPageDoc({ type: r.type ?? '', metadata: r.metadata ?? null });
    const cap = sharedEntryCapBytes(r.scope, { isLivingPage });
    const bytes = Buffer.byteLength(r.content, 'utf8');
    if (bytes > cap) out.push({ id: r.id, scope: r.scope, bytes, cap, created_at: r.created_at });
  }
  return out;
}

export async function pushSharedScopes(opts: {
  server: string;
  deviceSecret: Buffer;
  scopes: string[];
  vault: PushSource;
  entitlement?: string;
  vaultStamp?: VaultStamp;
  reset?: boolean;
}): Promise<PushSharedResult> {
  const server = normalizeServer(opts.server);
  const scopes = [...new Set(opts.scopes)];
  const entries: PushEntry[] = [];
  const rows: Array<{ id: string; scope: string; type: string; content: string; created_at: string; metadata: Record<string, unknown> | null }> = [];
  for (const scope of scopes) {
    for (const e of opts.vault.list({ scope })) {
      rows.push(e);
      const page = extractLivingPageMeta(e);
      entries.push({
        entry_id: e.id,
        entry_hash: e.entry_hash,
        scope: e.scope,
        type: e.type,
        content: e.content,
        ...(isConfirmed(e.metadata) ? { confirmed: true as const } : {}),
        ...(isMarkedArchive(e.metadata) ? { archive: true as const } : {}),
        ...((mark) => (mark === null ? {} : { chat: mark }))(chatMarkOf(e.metadata)),
        ...(page ? { page } : {}),
      });
    }
  }
  const oversize = oversizeSharedEntries(rows);
  if (oversize.length > 0) throw new ConnectorOversizeError(oversize);
  const shared_at: Record<string, string> = {};
  for (const row of opts.vault.sharedScopeRows()) {
    if (scopes.includes(row.scope) && row.shared_at) shared_at[row.scope] = row.shared_at;
  }
  const answers = opts.vault.answerStatesForPush?.(scopes) ?? null;
  const res = await fetch(`${server}/client/entries`, {
    method: 'PUT',
    headers: { ...authHeaders(opts.deviceSecret, opts.entitlement), 'content-type': 'application/json' },
    body: JSON.stringify({
      scopes,
      entries,
      shared_at,
      ...(answers !== null ? { answers } : {}),
      ...(opts.vaultStamp ? { vault: opts.vaultStamp } : {}),
      ...(opts.reset === true ? { reset: true } : {}),
    }),
    redirect: 'error',
    signal: timeoutSignal(TIMEOUT_MS),
  });
  if (res.status === 428) {
    const body = (await res.json().catch(() => ({}))) as { vault_version?: unknown };
    throw new ConnectorStalePushError(typeof body.vault_version === 'number' ? body.vault_version : null);
  }
  if (res.status === 413) {
    const body = (await res.json().catch(() => ({}))) as { error?: unknown };
    throw new Error(capRejection(typeof body.error === 'string' ? body.error : ''));
  }
  if (res.status === 401) throw new Error('The connector server rejected the connector token (401).');
  if (res.status === 409) throw reencryptError();
  if (res.status === 412) {
    const body = (await res.json().catch(() => ({}))) as { scopes?: unknown };
    const named = Array.isArray(body.scopes)
      ? body.scopes.filter((s): s is string => typeof s === 'string')
      : [];
    throw new ConnectorTombstoneError(named);
  }
  await throwIfDeleted(res);
  if (!res.ok) throw httpError(res.status, 'push');
  return { pushed: entries.length, scopes };
}

export async function unshareScope(opts: {
  server: string;
  deviceSecret: Buffer;
  scope: string;
}): Promise<{ deleted: number }> {
  const server = normalizeServer(opts.server);
  const res = await fetch(`${server}/client/scope/${encodeURIComponent(opts.scope)}`, {
    method: 'DELETE',
    headers: authHeaders(opts.deviceSecret),
    redirect: 'error',
    signal: timeoutSignal(TIMEOUT_MS),
  });
  await throwIfDeleted(res);
  if (!res.ok) throw new Error(`Connector server returned HTTP ${res.status} on unshare.`);
  const body = (await res.json().catch(() => ({}))) as { deleted?: number };
  return { deleted: body.deleted ?? 0 };
}

export async function getManifest(opts: { server: string; deviceSecret: Buffer }): Promise<ManifestEntry[]> {
  return (await getConnectorManifest(opts)).entries;
}

export async function getConnectorManifest(opts: {
  server: string;
  deviceSecret: Buffer;
  entitlement?: string;
}): Promise<{ entries: ManifestEntry[]; tombstone_enforce: boolean }> {
  const server = normalizeServer(opts.server);
  const res = await fetch(`${server}/client/manifest`, {
    headers: authHeaders(opts.deviceSecret, opts.entitlement),
    redirect: 'error',
    signal: timeoutSignal(TIMEOUT_MS),
  });
  await throwIfDeleted(res);
  if (!res.ok) throw httpError(res.status, 'manifest');
  const body = (await res.json()) as { entries?: ManifestEntry[]; tombstone_enforce?: unknown };
  return { entries: body.entries ?? [], tombstone_enforce: body.tombstone_enforce === true };
}

export const BASE_NEW = 'new';

export interface PendingRow {
  server_id: string;
  scope: string;
  type: string;
  content: string;
  base_revision: string | null;
  stale: boolean;
  page?: LivingPageMeta;
  app?: string;
}

export interface QueuedReplace {
  replace_id: string;
  scope: string;
  old_id: string;
  new_id: string;
}

export interface PendingSnapshot {
  entries: PendingRow[];
  forgets: string[];
  replaces?: QueuedReplace[];
  answers?: CloudAnswerIn[];
  tidies?: CloudTidyIn[];
}

export type ConflictReason = 'moved' | 'stale' | 'legacy' | 'several_heads' | 'deleted_here' | 'milestones_changed';

export interface DownSyncConflict {
  scope: string;
  project: string;
  kind?: 'project' | 'page';
  page_key?: string;
  server_id: string;
  base_revision: string | null;
  local_revision: string | null;
  reason: ConflictReason;
  content: string;
  pass_changes: MilestonePassChange[];
  shares_scope: boolean;
}

export interface PlannedAddition {
  server_id: string;
  scope: string;
  type: MemoryType;
  content: string;
  kind: 'memory' | 'project' | 'page';
  page?: LivingPageMeta;
  app?: string;
}

export interface PlannedReplacement {
  server_id: string;
  scope: string;
  project: string;
  kind?: 'project' | 'page';
  page?: LivingPageMeta;
  content: string;
  local_revision: string;
}

export interface PlannedForget {
  entry_id: string;
  scope: string;
  first_line: string;
  passed?: string[];
  combined?: string;
}

export interface PlannedCloudReplace {
  replace_id: string;
  scope: string;
  old_id: string;
  new_id: string;
  old_first_line: string;
  new_first_line: string;
}

export interface DownSyncPlan {
  additions: PlannedAddition[];
  replacements: PlannedReplacement[];
  forgets: PlannedForget[];
  dedupes: Array<{ server_id: string; local_entry_id: string }>;
  discards: Array<{ server_id: string; scope: string }>;
  settled_forgets: string[];
  cloud_replaces: PlannedCloudReplace[];
  settled_replaces: string[];
  conflicts: DownSyncConflict[];
  held: number;
  held_scopes: string[];
  deferred: number;
  skipped: number;
  to_mark: string[];
}

export function planNeedsConfirmation(plan: Pick<DownSyncPlan, 'replacements' | 'forgets'> & { cloud_replaces?: unknown[] }): boolean {
  return plan.replacements.length > 0 || plan.forgets.length > 0 || (plan.cloud_replaces?.length ?? 0) > 0;
}

export function cloudReplaceLine(r: Pick<PlannedCloudReplace, 'old_first_line' | 'new_first_line'>): string {
  return `Replace "${r.old_first_line}" with "${r.new_first_line}"`;
}

export interface DownSyncResult {
  added: number;
  replaced: number;
  forgotten: number;
  deduped: number;
  discarded: number;
  held: number;
  held_scopes: string[];
  skipped: number;
  deferred: number;
  conflicts: DownSyncConflict[];
  cloud_replaced: number;
  needs_review: { replacements: PlannedReplacement[]; forgets: PlannedForget[]; cloud_replaces: PlannedCloudReplace[] };
  held_replace_acks: string[];
  cloud_answers: number;
  held_answer_acks: string[];
  cloud_tidies: { applied: number; refused: number; undone: number; undo_refused: number; deferred: number };
  held_tidy_acks: string[];
}

export function holdMessage(slug: string): string {
  return (
    `A connected app wrote to project ${slug}, which is private on this device. ` +
    `Share project:${slug} in NorthKeep to accept it. ` +
    "Sharing it lets the app's document replace the one on this device; the current one stays in history."
  );
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

const APP_NAME_MAX = 80;

export async function fetchPending(opts: { server: string; deviceSecret: Buffer; entitlement?: string; replaces?: boolean; answers?: boolean; tidies?: boolean; pages?: boolean }): Promise<PendingSnapshot> {
  const wantReplaces = opts.replaces !== false;
  const wantAnswers = wantReplaces && opts.answers === true;
  const wantTidies = wantAnswers && opts.tidies === true;
  const wantPages = wantReplaces && opts.pages === true;
  const version: 2 | 3 | 4 | 5 | 6 = wantPages ? 6 : wantTidies ? 5 : wantAnswers ? 4 : wantReplaces ? 3 : 2;
  const first = await fetchPendingVersion(opts, version);
  if (wantReplaces && first.replaces === null) {
    const legacy = await fetchPendingVersion(opts, 2);
    return { entries: legacy.entries, forgets: legacy.forgets, replaces: [], ...(wantAnswers ? { answers: [] } : {}), ...(wantTidies ? { tidies: [] } : {}) };
  }
  return {
    entries: first.entries,
    forgets: first.forgets,
    replaces: first.replaces ?? [],
    ...(wantAnswers ? { answers: first.answers ?? [] } : {}),
    ...(wantTidies ? { tidies: first.tidies ?? [] } : {}),
  };
}

async function fetchPendingVersion(
  opts: { server: string; deviceSecret: Buffer; entitlement?: string },
  version: 2 | 3 | 4 | 5 | 6,
): Promise<{ entries: PendingRow[]; forgets: string[]; replaces: QueuedReplace[] | null; answers: CloudAnswerIn[] | null; tidies: CloudTidyIn[] | null }> {
  const server = normalizeServer(opts.server);
  const res = await fetch(`${server}/client/pending?v=${version}`, {
    headers: authHeaders(opts.deviceSecret, opts.entitlement),
    redirect: 'error',
    signal: timeoutSignal(TIMEOUT_MS),
  });
  if (res.status === 401) throw new Error('The connector server rejected the connector token (401).');
  if (res.status === 402) {
    throw new Error(`The connector server requires an active subscription (402) to down-sync. ${LAPSED_UNSHARE_HINT}`);
  }
  if (res.status === 409) throw reencryptError();
  await throwIfDeleted(res);
  if (!res.ok) throw httpError(res.status, 'pending');
  const body = (await res.json()) as { entries?: unknown; forgets?: unknown; replaces?: unknown; answers?: unknown; tidies?: unknown };
  const entries: PendingRow[] = [];
  for (const raw of Array.isArray(body.entries) ? body.entries : []) {
    if (raw === null || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const server_id = asString(r.server_id);
    const content = asString(r.content);
    const scope = asString(r.scope)?.trim() ?? '';
    if (!server_id || !content || !scope) continue;
    const page = version >= 6 && r.page !== undefined ? parseLivingPageMeta(r.page) : null;
    if (r.page !== undefined && version >= 6 && page === null) continue;
    const base = asString(r.base_revision);
    const app = tameOneLine(asString(r.app) ?? '', APP_NAME_MAX);
    entries.push({
      server_id,
      scope,
      type: asString(r.type) ?? '',
      content,
      base_revision: base === '' ? null : base,
      stale: r.stale === true,
      ...(page ? { page } : {}),
      ...(app !== '' ? { app } : {}),
    });
  }
  const forgets: string[] = [];
  for (const f of Array.isArray(body.forgets) ? body.forgets : []) {
    const id = f && typeof f === 'object' ? asString((f as Record<string, unknown>).entry_id) : null;
    if (id) forgets.push(id);
  }
  let replaces: QueuedReplace[] | null = null;
  if (version >= 3 && Array.isArray(body.replaces)) {
    replaces = [];
    for (const raw of body.replaces) {
      if (raw === null || typeof raw !== 'object') continue;
      const r = raw as Record<string, unknown>;
      const replace_id = asString(r.replace_id);
      const old_id = asString(r.old_id);
      const new_id = asString(r.new_id);
      const scope = asString(r.scope)?.trim() ?? '';
      if (replace_id && old_id && new_id && scope) replaces.push({ replace_id, scope, old_id, new_id });
    }
  }
  return { entries, forgets, replaces, answers: version >= 4 ? parseCloudAnswers(body.answers) : null, tidies: version >= 5 ? parseCloudTidies(body.tidies) : null };
}

function parseCloudTidies(raw: unknown): CloudTidyIn[] | null {
  if (!Array.isArray(raw)) return null;
  const out: CloudTidyIn[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue;
    const r = entry as Record<string, unknown>;
    const record_id = asString(r.record_id);
    if (!record_id) continue;
    const common = {
      record_id,
      scope: asString(r.scope)?.trim() ?? '',
      app: tameOneLine(asString(r.app) ?? '', APP_NAME_MAX),
      said: asString(r.said) ?? '',
      at: asString(r.at) ?? '',
    };
    if (r.kind === 'undo') {
      out.push({ kind: 'undo', of: asString(r.of) ?? '', ...common });
      continue;
    }
    if (r.kind !== 'apply') continue;
    const hashes: Record<string, string> = {};
    if (r.hashes !== null && typeof r.hashes === 'object') {
      for (const [id, hash] of Object.entries(r.hashes)) if (typeof hash === 'string') Object.defineProperty(hashes, id, { value: hash, enumerable: true });
    }
    const item = (r.item !== null && typeof r.item === 'object' ? r.item : {}) as TidyItem;
    out.push({ kind: 'apply', item, hashes, alone: r.alone === true, ...common });
  }
  return out;
}

function parseCloudAnswers(raw: unknown): CloudAnswerIn[] | null {
  if (!Array.isArray(raw)) return null;
  const out: CloudAnswerIn[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const answer_id = asString(r.answer_id);
    const first_id = asString(r.first_id);
    const second_id = asString(r.second_id);
    if (!answer_id || !first_id || !second_id) continue;
    out.push({
      answer_id,
      scope: asString(r.scope)?.trim() ?? '',
      first_id,
      second_id,
      answer: asString(r.answer) ?? '',
      said: asString(r.said) ?? '',
      correct: asString(r.correct),
      correct_id: asString(r.correct_id),
      app: tameOneLine(asString(r.app) ?? '', APP_NAME_MAX),
      at: asString(r.at) ?? '',
      pair_key: asString(r.pair_key),
      pick: asString(r.pick),
    });
  }
  return out;
}

type LocalHead = { kind: 'none' } | { kind: 'one'; id: string; content: string } | { kind: 'several' };

function localHead(vault: Vault, project: string): LocalHead {
  try {
    const view = getProjectView(vault, project);
    return { kind: 'one', id: view.revision, content: view.content };
  } catch (err) {
    if (err instanceof ProjectHandoffError && err.code === 'not_found') return { kind: 'none' };
    return { kind: 'several' };
  }
}

function localPageHead(vault: Vault, scope: string, pageKey: string): LocalHead {
  try {
    const view = vault.getLivingPage({ key: pageKey, scope });
    return { kind: 'one', id: view.revision, content: view.content };
  } catch (err) {
    if (err instanceof LivingPageError && err.code === 'not_found') return { kind: 'none' };
    return { kind: 'several' };
  }
}

function heldConflict(
  row: { scope: string; server_id: string; base_revision: string | null; content: string },
  project: string,
  head: LocalHead,
  reason: ConflictReason,
  sharedHere: boolean,
): DownSyncConflict {
  return {
    scope: row.scope,
    project,
    server_id: row.server_id,
    base_revision: row.base_revision,
    local_revision: head.kind === 'one' ? head.id : null,
    reason,
    content: row.content,
    pass_changes: head.kind === 'several' ? [] : milestonePassChanges(head.kind === 'one' ? head.content : null, row.content),
    shares_scope: !sharedHere,
  };
}

function heldPageConflict(
  row: { scope: string; server_id: string; base_revision: string | null; content: string; page: LivingPageMeta },
  head: LocalHead,
  reason: ConflictReason,
): DownSyncConflict {
  return {
    scope: row.scope,
    project: row.page.key,
    kind: 'page',
    page_key: row.page.key,
    server_id: row.server_id,
    base_revision: row.base_revision,
    local_revision: head.kind === 'one' ? head.id : null,
    reason,
    content: row.content,
    pass_changes: [],
    shares_scope: false,
  };
}

function hasDeletedDocument(vault: Vault, scope: string): boolean {
  return vault.list({ scope, type: 'working', includeForgotten: true, includeSuperseded: true }).some((e) => e.forgotten_at !== null);
}

function hasDeletedLivingPage(vault: Vault, scope: string, pageKey: string): boolean {
  return vault.hasDeletedLivingPage(scope, pageKey);
}

export function planDownSync(opts: { vault: Vault; pending: PendingSnapshot; additiveOnly?: boolean }): DownSyncPlan {
  const { vault, pending } = opts;
  const additiveOnly = opts.additiveOnly === true;
  const plan: DownSyncPlan = {
    additions: [],
    replacements: [],
    forgets: [],
    dedupes: [],
    discards: [],
    settled_forgets: [],
    cloud_replaces: [],
    settled_replaces: [],
    conflicts: [],
    held: 0,
    held_scopes: [],
    deferred: 0,
    skipped: 0,
    to_mark: [],
  };
  const groups = new Map<string, PendingRow[]>();
  for (const row of pending.entries) {
    const group = groups.get(row.scope);
    if (group) group.push(row);
    else groups.set(row.scope, [row]);
  }
  const sharedHere = new Set(vault.sharedScopes());
  const heldScopes = new Set<string>();
  const applicable: PendingRow[] = [];

  for (const [scope, group] of groups) {
    if (parseProjectSlug(scope) === null || sharedHere.has(scope)) {
      for (const row of group) {
        if (!isMemoryType(row.type)) plan.skipped++;
        else applicable.push(row);
      }
      continue;
    }
    const empty = vault.list({ scope }).length === 0;
    const working = group.filter((r) => r.type === 'working');
    const foldable = group.every((r) => isMemoryType(r.type)) && empty && working.length === 1
      && working[0]!.base_revision === BASE_NEW && !working[0]!.stale;
    const forgedPass = foldable && !cloudRowKeepsPasses(null, working[0]!.content);
    if (foldable && (forgedPass || hasDeletedDocument(vault, scope))) {
      const create = working[0]!;
      plan.conflicts.push(heldConflict(create, parseProjectSlug(scope)!, { kind: 'none' }, forgedPass ? 'milestones_changed' : 'deleted_here', false));
      const rest = group.length - 1;
      if (rest > 0) {
        plan.held += rest;
        heldScopes.add(scope);
      }
      continue;
    }
    if (foldable) {
      applicable.push(...group);
      plan.to_mark.push(scope);
      continue;
    }
    plan.held += group.length;
    heldScopes.add(scope);
  }

  const pulled = new Map<string, { live: string | null }>();
  for (const entry of vault.list({ includeForgotten: true, includeSuperseded: true })) {
    const serverId = (entry.metadata?.connector as { server_id?: unknown } | undefined)?.server_id;
    if (typeof serverId !== 'string') continue;
    const isLive = entry.forgotten_at === null && entry.superseded_at === null;
    const seen = pulled.get(serverId);
    if (seen === undefined) pulled.set(serverId, { live: isLive ? entry.id : null });
    else if (isLive) seen.live = entry.id;
  }
  for (const serverId of vault.forgottenConnectorIds()) if (!pulled.has(serverId)) pulled.set(serverId, { live: null });

  const liveByText = new Map<string, Map<string, MemoryEntry>>();
  const takenAway = vault.tidyTakesAway(pending.tidies ?? []);
  const liveWithText = (scope: string, content: string): MemoryEntry | undefined => {
    let texts = liveByText.get(scope);
    if (texts === undefined) {
      texts = new Map();
      for (const v of vault.list({ scope })) if (!texts.has(v.content) && !takenAway(v)) texts.set(v.content, v);
      liveByText.set(scope, texts);
    }
    return texts.get(content);
  };

  const heads = new Map<string, LocalHead>();
  const pageHeads = new Map<string, LocalHead>();
  for (const row of applicable) {
    const project = parseProjectSlug(row.scope);
    if (row.page !== undefined) {
      if (project !== null || row.type !== 'working') {
        plan.skipped++;
        continue;
      }
      const pageMeta = row.page;
      const compound = livingPageCompoundKey(row.scope, pageMeta.key);
      let head = pageHeads.get(compound);
      if (head === undefined) {
        head = localPageHead(vault, row.scope, pageMeta.key);
        pageHeads.set(compound, head);
      }
      const legacy = row.base_revision === null;
      const conflict = (reason: ConflictReason) => plan.conflicts.push(heldPageConflict({ ...row, page: pageMeta }, head, reason));
      if (head.kind === 'one' && row.content === head.content) {
        if (additiveOnly) plan.deferred++;
        else if (!row.stale && !legacy) plan.dedupes.push({ server_id: row.server_id, local_entry_id: head.id });
        else plan.discards.push({ server_id: row.server_id, scope: row.scope });
        continue;
      }
      if (legacy) {
        conflict('legacy');
        continue;
      }
      if (row.stale) {
        conflict('stale');
        continue;
      }
      if (head.kind === 'several') {
        conflict('several_heads');
        continue;
      }
      if (head.kind === 'one' && row.base_revision === head.id) {
        if (additiveOnly) plan.deferred++;
        else {
          plan.replacements.push({
            server_id: row.server_id,
            scope: row.scope,
            project: pageMeta.key,
            kind: 'page',
            page: pageMeta,
            content: row.content,
            local_revision: head.id,
          });
        }
        continue;
      }
      if (head.kind === 'none' && row.base_revision === BASE_NEW) {
        if (hasDeletedLivingPage(vault, row.scope, pageMeta.key)) {
          conflict('deleted_here');
          continue;
        }
        plan.additions.push({
          server_id: row.server_id,
          scope: row.scope,
          type: 'working',
          content: row.content,
          kind: 'page',
          page: pageMeta,
          ...(row.app ? { app: row.app } : {}),
        });
        continue;
      }
      conflict('moved');
      continue;
    }
    if (project === null || row.type !== 'working') {
      const dup = liveWithText(row.scope, row.content);
      const before = pulled.get(row.server_id);
      if (dup) plan.dedupes.push({ server_id: row.server_id, local_entry_id: dup.id });
      else if (before !== undefined && before.live !== null) plan.dedupes.push({ server_id: row.server_id, local_entry_id: before.live });
      else if (before !== undefined) plan.discards.push({ server_id: row.server_id, scope: row.scope });
      else {
        plan.additions.push({
          server_id: row.server_id,
          scope: row.scope,
          type: row.type as MemoryType,
          content: row.content,
          kind: 'memory',
          ...(row.app ? { app: row.app } : {}),
        });
      }
      continue;
    }
    let head = heads.get(project);
    if (head === undefined) {
      head = localHead(vault, project);
      heads.set(project, head);
    }
    const legacy = row.base_revision === null;
    const conflict = (reason: ConflictReason) => plan.conflicts.push(heldConflict(row, project, head, reason, true));
    if (head.kind === 'one' && row.content === head.content) {
      if (additiveOnly) {
        plan.deferred++;
      } else if (!row.stale && !legacy) {
        plan.dedupes.push({ server_id: row.server_id, local_entry_id: head.id });
      } else {
        plan.discards.push({ server_id: row.server_id, scope: row.scope });
      }
      continue;
    }
    if (head.kind !== 'several' && !cloudRowKeepsPasses(head.kind === 'one' ? head.content : null, row.content)) {
      conflict('milestones_changed');
      continue;
    }
    if (legacy) {
      conflict('legacy');
      continue;
    }
    if (row.stale) {
      conflict('stale');
      continue;
    }
    if (head.kind === 'several') {
      conflict('several_heads');
      continue;
    }
    if (head.kind === 'one' && row.base_revision === head.id) {
      if (additiveOnly) plan.deferred++;
      else plan.replacements.push({ server_id: row.server_id, scope: row.scope, project, content: row.content, local_revision: head.id });
      continue;
    }
    if (head.kind === 'none' && row.base_revision === BASE_NEW) {
      if (hasDeletedDocument(vault, row.scope)) {
        conflict('deleted_here');
        continue;
      }
      plan.additions.push({ server_id: row.server_id, scope: row.scope, type: 'working', content: row.content, kind: 'project', ...(row.app ? { app: row.app } : {}) });
      continue;
    }
    conflict('moved');
  }

  for (const id of pending.forgets) {
    const reach = vault.forgetReach(id);
    if (reach === null) {
      if (additiveOnly) plan.deferred++;
      else plan.settled_forgets.push(id);
    } else if (additiveOnly) {
      plan.deferred++;
    } else {
      const entry = reach.shown;
      const forget: PlannedForget = {
        entry_id: id,
        scope: entry.scope,
        first_line: firstLine(entry.content),
        ...(reach.combined_live === null ? {} : { combined: firstLine(reach.combined_live.content) }),
      };
      if (entry.type === 'working' && parseProjectSlug(entry.scope) !== null) {
        forget.passed = passedMilestones(parseMilestones(entry.content)).map((m) => `${m.id} ${m.title}`);
      }
      plan.forgets.push(forget);
    }
  }
  planCloudReplaces(vault, pending.replaces ?? [], plan, additiveOnly);
  plan.held_scopes = [...heldScopes].sort();
  return plan;
}

type ReplaceSide =
  | { kind: 'live'; id: string; entry: MemoryEntry }
  | { kind: 'adding'; server_id: string; content: string; scope: string }
  | { kind: 'gone' }
  | { kind: 'unknown' };

function planCloudReplaces(vault: Vault, queued: QueuedReplace[], plan: DownSyncPlan, additiveOnly: boolean): void {
  if (queued.length === 0) return;
  if (additiveOnly) {
    plan.deferred += queued.length;
    return;
  }
  const everything = new Map(vault.list({ includeForgotten: true, includeSuperseded: true }).map((e) => [e.id, e]));
  const adding = new Map(plan.additions.filter((a) => a.kind === 'memory').map((a) => [a.server_id, a]));
  const deduped = new Map(plan.dedupes.map((d) => [d.server_id, d.local_entry_id]));
  const side = (id: string): ReplaceSide => {
    const localId = deduped.get(id) ?? id;
    const entry = everything.get(localId);
    if (entry !== undefined) {
      return entry.forgotten_at === null && entry.superseded_at === null ? { kind: 'live', id: localId, entry } : { kind: 'gone' };
    }
    const add = adding.get(id);
    return add !== undefined ? { kind: 'adding', server_id: id, content: add.content, scope: add.scope } : { kind: 'unknown' };
  };
  for (const r of queued) {
    const oldSide = side(r.old_id);
    const newSide = side(r.new_id);
    if (oldSide.kind === 'gone' || newSide.kind === 'gone') {
      plan.settled_replaces.push(r.replace_id);
      continue;
    }
    if (oldSide.kind === 'unknown' || newSide.kind === 'unknown') continue;
    const scopeOf = (s: ReplaceSide & { kind: 'live' | 'adding' }): string => (s.kind === 'live' ? s.entry.scope : s.scope);
    const isDocument = (oldSide.kind === 'live' && isProjectPaperwork(oldSide.entry)) || (newSide.kind === 'live' && isProjectPaperwork(newSide.entry));
    const restoredCopy = oldSide.kind === 'live' && isRestoredCopy(oldSide.entry);
    const sameRow = oldSide.kind === 'live' && newSide.kind === 'live' && oldSide.id === newSide.id;
    if (sameRow || isDocument || restoredCopy || scopeOf(oldSide) !== r.scope || scopeOf(newSide) !== r.scope) {
      plan.settled_replaces.push(r.replace_id);
      continue;
    }
    plan.cloud_replaces.push({
      replace_id: r.replace_id,
      scope: r.scope,
      old_id: oldSide.kind === 'live' ? oldSide.id : oldSide.server_id,
      new_id: newSide.kind === 'live' ? newSide.id : newSide.server_id,
      old_first_line: reviewLine(oldSide.kind === 'live' ? oldSide.entry.content : oldSide.content),
      new_first_line: reviewLine(newSide.kind === 'live' ? newSide.entry.content : newSide.content),
    });
  }
}

function reviewLine(text: string): string {
  for (const line of text.split('\n')) {
    const shown = tameOneLine(line, 120).trim();
    if (/[\p{L}\p{N}]/u.test(shown.replace(/[\u115F\u1160\u3164\uFFA0]/g, ''))) return shown;
  }
  return NO_READABLE_TEXT;
}

export const NO_READABLE_TEXT = '(no readable text)';

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim().length > 0) ?? '';
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

async function postJson(opts: { server: string; deviceSecret: Buffer; entitlement?: string }, route: string, body: unknown, op: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${normalizeServer(opts.server)}${route}`, {
    method: 'POST',
    headers: { ...authHeaders(opts.deviceSecret, opts.entitlement), 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: timeoutSignal(TIMEOUT_MS),
  });
  await throwIfDeleted(res);
  if (!res.ok) throw httpError(res.status, op);
  try {
    const reply: unknown = await res.json();
    return reply !== null && typeof reply === 'object' ? (reply as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function discardPending(opts: { server: string; deviceSecret: Buffer; entitlement?: string; server_ids: string[] }): Promise<void> {
  if (opts.server_ids.length === 0) return;
  await postJson(opts, '/client/discard', { server_ids: opts.server_ids }, 'discard');
}

export async function applyDownSync(opts: {
  server: string;
  deviceSecret: Buffer;
  vault: Vault;
  entitlement?: string;
  approve?: { server_ids?: string[]; forget_ids?: string[]; replace_ids?: string[] };
  additiveOnly?: boolean;
  holdReplaceAcks?: boolean;
}): Promise<DownSyncResult> {
  const clientLabel = new URL(normalizeServer(opts.server)).hostname;
  const full = opts.additiveOnly !== true;
  const pending = await fetchPending({ ...opts, replaces: full, answers: full, tidies: full, pages: full });
  const applied = applyPendingToVault({ vault: opts.vault, pending, clientLabel, approve: opts.approve, additiveOnly: opts.additiveOnly });
  await discardPending({ ...opts, server_ids: applied.discards });
  const hold = opts.holdReplaceAcks === true;
  const replaces = hold ? [] : applied.replaces;
  const answers = hold ? [] : applied.answers;
  if (applied.acked.length > 0 || applied.forgets.length > 0 || replaces.length > 0 || answers.length > 0) {
    await postJson(opts, '/client/ack', {
      acked: applied.acked,
      forgets: applied.forgets,
      ...(replaces.length > 0 ? { replaces } : {}),
      ...(answers.length > 0 ? { answers } : {}),
    }, 'ack');
  }
  return { ...applied.result, held_replace_acks: hold ? applied.replaces : [], held_answer_acks: hold ? applied.answers : [], held_tidy_acks: applied.tidies };
}

export async function ackPending(opts: {
  server: string;
  deviceSecret: Buffer;
  entitlement?: string;
  acked?: Array<{ server_id: string; local_entry_id: string }>;
  forgets?: string[];
  replaces?: string[];
}): Promise<void> {
  const acked = opts.acked ?? [];
  const forgets = opts.forgets ?? [];
  const replaces = opts.replaces ?? [];
  if (acked.length === 0 && forgets.length === 0 && replaces.length === 0) return;
  await postJson(opts, '/client/ack', { acked, forgets, ...(replaces.length > 0 ? { replaces } : {}) }, 'ack');
}

export async function ackHeldAfterPush(opts: {
  server: string;
  deviceSecret: Buffer;
  entitlement?: string;
  held: Pick<DownSyncResult, 'held_replace_acks' | 'held_answer_acks'>;
}): Promise<{ replaces: number; answers: number }> {
  const replaces = opts.held.held_replace_acks;
  const answers = opts.held.held_answer_acks;
  if (replaces.length === 0 && answers.length === 0) return { replaces: 0, answers: 0 };
  const reply = await postJson(opts, '/client/ack', {
    acked: [],
    forgets: [],
    ...(replaces.length > 0 ? { replaces } : {}),
    ...(answers.length > 0 ? { answers } : {}),
  }, 'ack');
  return { replaces: typeof reply.replaces === 'number' ? reply.replaces : 0, answers: typeof reply.answers === 'number' ? reply.answers : 0 };
}

export async function ackTidiesAfterPush(opts: {
  server: string;
  deviceSecret: Buffer;
  entitlement?: string;
  held: Pick<DownSyncResult, 'held_tidy_acks'>;
}): Promise<number> {
  if (opts.held.held_tidy_acks.length === 0) return 0;
  const reply = await postJson(opts, '/client/ack', { acked: [], forgets: [], tidies: opts.held.held_tidy_acks }, 'ack');
  return typeof reply.tidies === 'number' ? reply.tidies : 0;
}

export async function ackCloudReplaces(opts: { server: string; deviceSecret: Buffer; entitlement?: string; replace_ids: string[] }): Promise<number> {
  if (opts.replace_ids.length === 0) return 0;
  const reply = await postJson(opts, '/client/ack', { acked: [], forgets: [], replaces: opts.replace_ids }, 'ack');
  return typeof reply.replaces === 'number' ? reply.replaces : 0;
}

export class OlderConnectorError extends Error {
  constructor() {
    super("NorthKeep's server could not record that yet. Nothing changed; try again later.");
    this.name = 'OlderConnectorError';
  }
}

export async function declineCloudRequest(opts: {
  server: string;
  deviceSecret: Buffer;
  entitlement?: string;
  request: { kind: 'replace'; replace_id: string } | { kind: 'forget'; entry_id: string };
}): Promise<{ settled: boolean }> {
  if (opts.request.kind === 'replace') {
    const reply = await postJson(opts, '/client/ack', { acked: [], forgets: [], replaces: [opts.request.replace_id] }, 'ack');
    return { settled: reply.replaces === 1 };
  }
  const reply = await postJson(opts, '/client/ack', { acked: [], forgets: [], keep_forgets: [opts.request.entry_id] }, 'ack');
  if (typeof reply.kept !== 'number') throw new OlderConnectorError();
  return { settled: reply.kept === 1 };
}

export interface AppliedPending {
  result: Omit<DownSyncResult, 'held_replace_acks' | 'held_answer_acks' | 'held_tidy_acks'>;
  discards: string[];
  acked: Array<{ server_id: string; local_entry_id: string }>;
  forgets: string[];
  applied_forgets: string[];
  replaces: string[];
  applied_replaces: Array<{ replace_id: string; old_id: string; new_id: string }>;
  answers: string[];
  tidies: string[];
}

export function applyPendingToVault(opts: {
  vault: Vault;
  pending: PendingSnapshot;
  clientLabel: string;
  approve?: { server_ids?: string[]; forget_ids?: string[]; replace_ids?: string[] };
  additiveOnly?: boolean;
}): AppliedPending {
  const clientLabel = opts.clientLabel;
  const plan = planDownSync({ vault: opts.vault, pending: opts.pending, additiveOnly: opts.additiveOnly === true });
  const approvedRows = new Set(opts.additiveOnly ? [] : (opts.approve?.server_ids ?? []));
  const approvedForgets = new Set(opts.additiveOnly ? [] : (opts.approve?.forget_ids ?? []));
  const approvedReplaces = new Set(opts.additiveOnly ? [] : (opts.approve?.replace_ids ?? []));
  const acked: Array<{ server_id: string; local_entry_id: string }> = [...plan.dedupes];
  const conflicts = [...plan.conflicts];
  let wrote = false;
  let added = 0;
  let replaced = 0;
  let forgotten = 0;

  const toMark = new Set(plan.to_mark);
  const createdScopes = new Set<string>();
  const additions = [...plan.additions].sort((x, y) => Number(y.kind !== 'memory') - Number(x.kind !== 'memory'));
  for (const a of additions) {
    const metadata = { connector: { server_id: a.server_id, ...(a.app ? { app: a.app } : {}) } };
    if (a.kind === 'page' && a.page) {
      try {
        const view = opts.vault.replaceLivingPageContent({
          key: a.page.key,
          scope: a.scope,
          content: a.content,
          page: a.page,
          expectedRevision: null,
          source: `connector:${clientLabel}`,
          metadata,
        });
        acked.push({ server_id: a.server_id, local_entry_id: view.revision });
        added++;
        wrote = true;
      } catch (err) {
        if (!(err instanceof LivingPageError)) throw err;
        conflicts.push(heldPageConflict({ ...a, base_revision: BASE_NEW, page: a.page }, localPageHead(opts.vault, a.scope, a.page.key), 'moved'));
      }
      continue;
    }
    if (a.kind === 'project') {
      const project = parseProjectSlug(a.scope)!;
      try {
        const view = opts.vault.replaceProjectContent({ project, expected_revision: null, content: a.content, source: `connector:${clientLabel}`, metadata }, { actor: 'agent' });
        acked.push({ server_id: a.server_id, local_entry_id: view.revision });
        createdScopes.add(a.scope);
        added++;
        wrote = true;
      } catch (err) {
        if (!(err instanceof ProjectHandoffError)) throw err;
        conflicts.push(heldConflict({ ...a, base_revision: BASE_NEW }, project, localHead(opts.vault, project), 'moved', !toMark.has(a.scope)));
      }
      continue;
    }
    if (toMark.has(a.scope) && !createdScopes.has(a.scope)) continue;
    const created = opts.vault.remember({ content: a.content, type: a.type, scope: a.scope, source: `connector:${clientLabel}`, metadata });
    acked.push({ server_id: a.server_id, local_entry_id: created.id });
    added++;
    wrote = true;
  }

  const unapprovedReplacements: PlannedReplacement[] = [];
  for (const r of plan.replacements) {
    if (!approvedRows.has(r.server_id)) {
      unapprovedReplacements.push(r);
      continue;
    }
    if (r.kind === 'page' && r.page) {
      try {
        const view = opts.vault.replaceLivingPageContent({
          key: r.page.key,
          scope: r.scope,
          content: r.content,
          page: r.page,
          expectedRevision: r.local_revision,
          source: `connector:${clientLabel}`,
          metadata: { connector: { server_id: r.server_id } },
        });
        acked.push({ server_id: r.server_id, local_entry_id: view.revision });
        replaced++;
        wrote = true;
      } catch (err) {
        if (!(err instanceof LivingPageError)) throw err;
        conflicts.push({
          ...heldPageConflict({ ...r, base_revision: r.local_revision, page: r.page }, localPageHead(opts.vault, r.scope, r.page.key), 'moved'),
          local_revision: null,
        });
      }
      continue;
    }
    try {
      const view = opts.vault.replaceProjectContent({
        project: r.project,
        expected_revision: r.local_revision,
        content: r.content,
        source: `connector:${clientLabel}`,
        metadata: { connector: { server_id: r.server_id } },
      }, { actor: 'agent' });
      acked.push({ server_id: r.server_id, local_entry_id: view.revision });
      replaced++;
      wrote = true;
    } catch (err) {
      if (!(err instanceof ProjectHandoffError)) throw err;
      conflicts.push({ ...heldConflict({ ...r, base_revision: r.local_revision }, r.project, localHead(opts.vault, r.project), 'moved', true), local_revision: null });
    }
  }

  for (const scope of plan.to_mark) {
    if (!createdScopes.has(scope)) continue;
    opts.vault.setScopeShared(scope, true);
    wrote = true;
  }

  const ackedForgets = [...plan.settled_forgets];
  const appliedForgets: string[] = [];
  const unapprovedForgets: PlannedForget[] = [];
  for (const f of plan.forgets) {
    if (!approvedForgets.has(f.entry_id)) {
      unapprovedForgets.push(f);
      continue;
    }
    if (opts.vault.forgetReached(f.entry_id)) {
      forgotten++;
      wrote = true;
    }
    ackedForgets.push(f.entry_id);
    appliedForgets.push(f.entry_id);
  }

  const ackedReplaces = [...plan.settled_replaces];
  const appliedReplaces: Array<{ replace_id: string; old_id: string; new_id: string }> = [];
  const unapprovedReplaces: PlannedCloudReplace[] = [];
  const localIds = new Map(acked.map((a) => [a.server_id, a.local_entry_id]));
  const addedIds = new Set(plan.additions.map((a) => a.server_id));
  let cloudReplaced = 0;
  for (const r of plan.cloud_replaces) {
    if (!approvedReplaces.has(r.replace_id)) {
      unapprovedReplaces.push(r);
      continue;
    }
    if ([r.old_id, r.new_id].some((id) => addedIds.has(id) && !localIds.has(id))) continue;
    const oldId = localIds.get(r.old_id) ?? r.old_id;
    const newId = localIds.get(r.new_id) ?? r.new_id;
    const liveIds = new Set(opts.vault.list({ scope: r.scope }).map((e) => e.id));
    if (!liveIds.has(oldId) || !liveIds.has(newId)) {
      ackedReplaces.push(r.replace_id);
      continue;
    }
    try {
      opts.vault.markReplaced(oldId, newId);
    } catch {
      ackedReplaces.push(r.replace_id);
      continue;
    }
    ackedReplaces.push(r.replace_id);
    appliedReplaces.push({ replace_id: r.replace_id, old_id: oldId, new_id: newId });
    cloudReplaced++;
    wrote = true;
  }

  let answerAcks: string[] = [];
  let cloudAnswers = 0;
  if (opts.additiveOnly !== true && opts.pending.answers !== undefined && opts.vault.hasQuestions()) {
    const replacementIds = new Set<string>();
    for (const r of opts.pending.replaces ?? []) {
      for (const id of [r.old_id, r.new_id]) {
        replacementIds.add(id);
        const local = localIds.get(id);
        if (local !== undefined) replacementIds.add(local);
      }
    }
    const added = new Map(acked.filter((a) => addedIds.has(a.server_id)).map((a) => [a.server_id, a.local_entry_id]));
    const deduped = new Map(plan.dedupes.map((d) => [d.server_id, d.local_entry_id]));
    const took = opts.vault.takeInCloudAnswers(opts.pending.answers, { deduped, added, replacementIds });
    answerAcks = took.acks;
    const delivered = new Set(opts.pending.answers.map((a) => a.answer_id));
    cloudAnswers = took.records.filter((r) => r.cloud_id !== null && delivered.has(r.cloud_id)).length;
    if (took.records.length > 0) wrote = true;
  }

  let tidyAcks: string[] = [];
  let cloudTidies = { applied: 0, refused: 0, undone: 0, undo_refused: 0, deferred: 0 };
  if (opts.additiveOnly !== true && opts.pending.tidies !== undefined && opts.pending.tidies.length > 0) {
    const addedRows = new Map(acked.filter((a) => addedIds.has(a.server_id)).map((a) => [a.server_id, a.local_entry_id]));
    const deduped = new Map(plan.dedupes.map((d) => [d.server_id, d.local_entry_id]));
    const took = opts.vault.takeInCloudTidies(opts.pending.tidies, { deduped, added: addedRows, replacementIds: new Set() });
    tidyAcks = took.acks;
    cloudTidies = { applied: took.applied, refused: took.refused, undone: took.undone, undo_refused: took.undo_refused, deferred: took.deferred };
    if (took.wrote) wrote = true;
  }

  if (wrote) opts.vault.save();
  return {
    result: {
      added,
      replaced,
      forgotten,
      deduped: plan.dedupes.length,
      discarded: plan.discards.length,
      held: plan.held,
      held_scopes: plan.held_scopes,
      skipped: plan.skipped,
      deferred: plan.deferred,
      conflicts,
      cloud_replaced: cloudReplaced,
      cloud_answers: cloudAnswers,
      cloud_tidies: cloudTidies,
      needs_review: { replacements: unapprovedReplacements, forgets: unapprovedForgets, cloud_replaces: unapprovedReplaces },
    },
    discards: plan.discards.map((d) => d.server_id),
    acked,
    forgets: ackedForgets,
    applied_forgets: appliedForgets,
    replaces: ackedReplaces,
    applied_replaces: appliedReplaces,
    answers: answerAcks,
    tidies: tidyAcks,
  };
}

export function keptCloudVersionTitle(now: Date): string {
  return `Cloud version not kept, ${now.toISOString().slice(0, 10)}`;
}

export type ConflictChoice = 'take-theirs' | 'keep-mine';

export interface ResolveResult {
  choice: ConflictChoice;
  server_ids: string[];
  revision: string | null;
  memory_ids: string[];
  pass_changes: MilestonePassChange[];
}

export async function resolveConflict(opts: {
  server: string;
  deviceSecret: Buffer;
  vault: Vault;
  entitlement?: string;
  project?: string;
  page?: string;
  scope?: string;
  kind?: 'project' | 'page';
  choice: ConflictChoice;
  server_id?: string;
  expected_revision?: string | null;
  now?: Date;
}): Promise<ResolveResult> {
  const isPage = opts.kind === 'page' || opts.page !== undefined || (opts.scope !== undefined && !isProjectScope(opts.scope));
  const clientLabel = new URL(normalizeServer(opts.server)).hostname;
  const pending = await fetchPending({ ...opts, pages: isPage ? true : undefined });
  const plan = planDownSync({ vault: opts.vault, pending });

  let targetScope: string;
  let waiting: DownSyncConflict[];
  let pageKey = '';
  if (isPage) {
    pageKey = opts.page ?? opts.project ?? '';
    if (!pageKey) throw new Error('Living Page key is required.');
    waiting = plan.conflicts.filter(
      (c) =>
        c.kind === 'page' &&
        c.page_key === pageKey &&
        (opts.scope === undefined || c.scope === opts.scope) &&
        (opts.server_id === undefined || c.server_id === opts.server_id),
    );
    if (waiting.length === 0) throw new Error(`No cloud version is waiting for Living Page ${pageKey}.`);
    const scopes = [...new Set(waiting.map((c) => c.scope))];
    if (scopes.length > 1) throw new Error(`Multiple scopes hold cloud versions for Living Page ${pageKey}. Pick one scope.`);
    targetScope = scopes[0]!;
  } else {
    if (!opts.project) throw new Error('Project slug is required.');
    targetScope = projectScope(opts.project);
    waiting = plan.conflicts.filter(
      (c) => c.kind !== 'page' && c.scope === targetScope && (opts.server_id === undefined || c.server_id === opts.server_id),
    );
    if (waiting.length === 0) throw new Error(`No cloud version is waiting for project ${opts.project}.`);
  }

  if (opts.choice === 'take-theirs') {
    const label = isPage ? `Living Page ${pageKey}` : `project ${opts.project}`;
    if (waiting.length > 1) {
      throw new Error(`${waiting.length} cloud versions are waiting for ${label}. Pick one by its id.`);
    }
    const row = waiting[0]!;
    if (row.reason === 'several_heads') {
      throw new Error(
        isPage
          ? `Living Page ${pageKey} has more than one current document on this device. Fix that first, then try again.`
          : `Project ${opts.project} has more than one current document on this device. Fix that first, then try again.`,
      );
    }
    if (isPage) {
      const head = localPageHead(opts.vault, targetScope, pageKey);
      const expected = opts.expected_revision !== undefined ? opts.expected_revision : head.kind === 'one' ? head.id : null;
      const pendingRow = pending.entries.find((e) => e.server_id === row.server_id);
      if (!pendingRow?.page) throw new Error(`Living Page metadata is missing on pending row ${row.server_id}.`);
      const view = opts.vault.replaceLivingPageContent({
        key: pageKey,
        scope: targetScope,
        content: row.content,
        page: pendingRow.page,
        expectedRevision: expected,
        source: `connector:${clientLabel}`,
        metadata: { connector: { server_id: row.server_id } },
      });
      opts.vault.save();
      await postJson(opts, '/client/ack', { acked: [{ server_id: row.server_id, local_entry_id: view.revision }], forgets: [] }, 'ack');
      return { choice: 'take-theirs', server_ids: [row.server_id], revision: view.revision, memory_ids: [], pass_changes: [] };
    }
    const head = localHead(opts.vault, opts.project!);
    const expected = opts.expected_revision !== undefined ? opts.expected_revision : head.kind === 'one' ? head.id : null;
    const view = opts.vault.replaceProjectContent({
      project: opts.project!,
      expected_revision: expected,
      content: row.content,
      source: `connector:${clientLabel}`,
      metadata: { connector: { server_id: row.server_id } },
    }, { actor: 'owner' });
    if (row.shares_scope && !opts.vault.sharedScopes().includes(targetScope)) opts.vault.setScopeShared(targetScope, true);
    opts.vault.save();
    await postJson(opts, '/client/ack', { acked: [{ server_id: row.server_id, local_entry_id: view.revision }], forgets: [] }, 'ack');
    return { choice: 'take-theirs', server_ids: [row.server_id], revision: view.revision, memory_ids: [], pass_changes: row.pass_changes };
  }

  const now = opts.now ?? new Date();
  const existing = new Map<string, string>();
  for (const e of opts.vault.list({ scope: targetScope })) {
    const discarded = (e.metadata?.connector as { discarded?: unknown } | undefined)?.discarded;
    if (typeof discarded === 'string') existing.set(discarded, e.id);
  }
  const memoryIds: string[] = [];
  let wrote = false;
  for (const row of waiting) {
    const kept = existing.get(row.server_id);
    if (kept !== undefined) {
      memoryIds.push(kept);
      continue;
    }
    const memory = opts.vault.remember({
      content: `# ${keptCloudVersionTitle(now)}\n\n${row.content}`,
      type: 'episodic',
      scope: targetScope,
      source: `connector:${clientLabel}`,
      metadata: { connector: { discarded: row.server_id } },
    });
    memoryIds.push(memory.id);
    wrote = true;
  }
  if (wrote) opts.vault.save();
  const serverIds = waiting.map((c) => c.server_id);
  await discardPending({ ...opts, server_ids: serverIds });
  return { choice: 'keep-mine', server_ids: serverIds, revision: null, memory_ids: memoryIds, pass_changes: [] };
}

export async function startPairing(opts: {
  server: string;
  deviceSecret: Buffer;
  entitlement?: string;
}): Promise<string> {
  const server = normalizeServer(opts.server);
  const res = await fetch(`${server}/pair/start`, {
    method: 'POST',
    headers: { ...authHeaders(opts.deviceSecret, opts.entitlement), 'content-type': 'application/json' },
    body: '{}',
    redirect: 'error',
    signal: timeoutSignal(TIMEOUT_MS),
  });
  if (res.status === 409) throw reencryptError();
  await throwIfDeleted(res);
  if (!res.ok) throw httpError(res.status, 'pairing');
  const body = (await res.json()) as { pairing_code?: string };
  if (!body.pairing_code) throw new Error('Connector server did not return a pairing code.');
  return body.pairing_code;
}
