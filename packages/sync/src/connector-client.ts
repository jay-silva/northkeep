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

/**
 * The hosted-connector client (ADR 0019, phase C2). Pushes the user's REAL vault
 * entries for the scopes they marked Shared to the connector server, so their
 * cloud AI apps can read them. Authenticates with the SAME connector token used
 * for /pair/start (Bearer; the server keys accounts on its sha256).
 *
 * Transport conventions mirror the sync client: `redirect:'error'` (a redirect
 * could re-send the token/content to an attacker's Location), `AbortSignal.
 * timeout`, and status-only error messages (never echo a response body).
 */

const TIMEOUT_MS = 30_000;
/** A push can carry thousands of memories; giving up early leaves its result unknown. */
const PUSH_TIMEOUT_MS = 90_000;

/**
 * What every surface says when an unshare did not reach the server (ADR 0061).
 * The scope stays marked Shared because the server still holds its copies.
 */
export const UNSHARE_FAILED_MESSAGE =
  'Could not delete this scope from the connector server, so it is still marked Shared. ' +
  'Try again. If it keeps failing, contact support and we will delete it.';

/**
 * The server delete succeeded but this device could not record the unshare
 * (ADR 0061 code review note 2). Unsharing again finishes it and deletes
 * nothing more on the server.
 */
export const UNSHARE_LOCAL_SAVE_FAILED_MESSAGE =
  'The connector server deleted this scope, but this device could not save that it is now private, ' +
  'so it still shows as Shared here. Unshare it again to finish; nothing more will be deleted.';

/** Added to every connector 402: unshare never needs a subscription (ADR 0061). */
export const LAPSED_UNSHARE_HINT = 'You can still unshare scopes, which deletes them from the connector.';

/** Status-only error for a refused connector call; a 402 carries the unshare hint. */
function httpError(status: number, op: string): Error {
  const base = `Connector server returned HTTP ${status} on ${op}.`;
  return new Error(status === 402 ? `${base} ${LAPSED_UNSHARE_HINT}` : base);
}


/** Entry as pushed on the wire — byte-faithful to the vault (id/hash/scope/type/content). */
export interface PushEntry {
  entry_id: string;
  entry_hash: string;
  scope: string;
  type: string;
  content: string;
  /** ADR 0084 D6: the user confirmed it. Sent only when true; it travels inside the connector's ciphertext. */
  confirmed?: true;
  /** ADR 0084 D3: old project paperwork search skips. Sent only when true, same envelope. */
  archive?: true;
  /** ADR 0092: the user's answer in a conversation marked it (level 1): the app and date only, same envelope. */
  chat?: { app: string; at: string };
  /** ADR 0101: Living Page document metadata, traveling inside the connector's ciphertext. */
  page?: LivingPageMeta;
}

/** ADR 0092 section 8: a pair's state for the connector's note. No words, no memory ids. */
export interface PushedAnswerState {
  pair_key: string;
  state: string;
  at: string;
}

/** What a push reads from the vault, or from a snapshot of it. `answerStatesForPush` is absent on an older snapshot. */
export type PushSource = Pick<Vault, 'list' | 'sharedScopeRows'> & {
  answerStatesForPush?: (scopes: readonly string[]) => PushedAnswerState[] | null;
};

/** The level 1 mark as the envelope carries it; null for none or the user's own mark. */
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
  /** A cloud write not yet delivered to a device (ADR 0063 D5). A push never removes it, so it is not part of what a push must match. */
  pending?: boolean;
}

export interface PushSharedResult {
  /** How many entries were sent (the server made these scopes match exactly). */
  pushed: number;
  /** The scopes reconciled. */
  scopes: string[];
}

function authHeaders(deviceSecret: Buffer, entitlement?: string): Record<string, string> {
  const headers: Record<string, string> = { authorization: `Bearer ${deriveConnectorToken(deviceSecret)}` };
  // The billing gate (ADR 0019 C3): the desktop forwards the anonymous
  // "active subscriber" attestation it fetched from the sync server. Absent on a
  // self-hosted / ungated connector — the header is optional.
  if (entitlement) headers['x-nb-entitlement'] = entitlement;
  return headers;
}

/**
 * Fetch an anonymous entitlement attestation from the SYNC server (authenticated
 * with the sync token), to forward to the connector's billing gate. Returns null
 * if the sync server has no entitlement bridge configured (404) — the connector
 * is then either ungated or gates by its own allowlist.
 */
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

/**
 * ADR 0020: HTTP 409 `reencrypt_required` means the server holds rows or key
 * wraps it cannot open for this account (e.g. state restored across a key
 * wipe). The vault is the source of truth: a re-push wipes and re-creates the
 * shared scopes' rows under a fresh key chain. Status-only — never echoes the
 * response body.
 */
function reencryptError(): Error {
  return new Error(
    'The connector server cannot decrypt this account\'s shared data (409). ' +
      'Re-push your shared scopes (e.g. `northkeep share push`) to re-encrypt them from the vault, then retry.',
  );
}

/**
 * HTTP 412: a pushed scope has a connector tombstone the client did not
 * outrank. Distinct from ADR 0020's 409 reencrypt_required. Clients must
 * not treat this as "re-push".
 *
 * PUT /client/entries body (0.20.0):
 *   { scopes: string[], entries: PushEntry[], shared_at?: Record<string, string> }
 * shared_at maps scope → vault shared_at (ISO-8601). Omitted on 0.19.0 clients.
 */
export class ConnectorTombstoneError extends Error {
  readonly scopes: string[];
  constructor(scopes: string[] = []) {
    const named = scopes.length > 0 ? ` Conflicting scopes: ${scopes.join(', ')}.` : '';
    super(`This scope was unshared. Re-share it deliberately if you want it back.${named}`);
    this.name = 'ConnectorTombstoneError';
    this.scopes = scopes;
  }
}

/**
 * ADR 0063 D5: which vault-sync copy a push was taken from. `server` is the
 * first 16 hex of sha256 of the sync server URL; `version` is the sync-server
 * version this device holds exactly.
 */
export interface VaultStamp {
  server: string;
  version: number;
}

/** What every surface says when the connector refuses an older push (HTTP 428 `stale_push`). */
export function stalePushMessage(): string {
  const here = thisDevicePhrase();
  return (
    `Another device pushed a newer copy to Cloud Connect. Sync ${here} first. ` +
    `If ${here} is already in sync (for example after your sync server was reset), run: northkeep share push --reset-order`
  );
}

/** HTTP 428: the connector already accepted a push from a newer vault version (D5). */
export class ConnectorStalePushError extends Error {
  readonly vaultVersion: number | null;
  constructor(vaultVersion: number | null) {
    super(stalePushMessage());
    this.name = 'ConnectorStalePushError';
    this.vaultVersion = vaultVersion;
  }
}

/**
 * ADR 0111 D5: the push left this device and no answer proves whether Cloud
 * Connect stored it. The scopes must stay marked Shared, because an unmarked
 * scope is never cleaned up on the server.
 */
export class ConnectorPushUnknownError extends Error {
  constructor() {
    super(
      'NorthKeep could not confirm that Cloud Connect received this. These scopes stay marked Shared, because a copy may be there. ' +
        'Use Sync now to finish, or turn sharing off to delete it.',
    );
    this.name = 'ConnectorPushUnknownError';
  }
}

/** The connection was never made, so nothing was sent. Node names the reason; the phone does not. */
function neverConnected(err: unknown): boolean {
  const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN';
}

/**
 * ADR 0111 D4: which of the marks a failed share added may be taken back.
 * None when the result is unknown or another device pushed meanwhile, and
 * never one Cloud Connect already holds memories for.
 */
export async function marksToUndo(opts: {
  server: string;
  deviceSecret: Buffer;
  entitlement?: string;
  error: unknown;
  added: readonly string[];
}): Promise<string[]> {
  if (opts.added.length === 0) return [];
  if (opts.error instanceof ConnectorPushUnknownError || opts.error instanceof ConnectorStalePushError) return [];
  try {
    const { entries } = await getConnectorManifest(opts);
    const held = new Set(entries.filter((e) => e.pending !== true).map((e) => e.scope));
    return opts.added.filter((scope) => !held.has(scope));
  } catch {
    return [...opts.added]; // refused outright, and the manifest cannot say otherwise
  }
}

/**
 * "Make these scopes match": read the live (non-forgotten, non-superseded)
 * entries in each shared scope from the OPEN vault and PUT them so the server's
 * rows for those scopes become EXACTLY these. A vault entry the user forgot or
 * removed disappears server-side on the next push.
 *
 * `scopes` MUST be the user's configured shared-scope list, not the scopes that
 * happen to have entries — a scope emptied of its last memory must still be sent
 * so the server clears its now-stale rows.
 */
// Names which cap a 413 hit using fixed text only; the server's own words are never echoed.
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

/**
 * The connector refuses a whole push over one oversize row, without saying
 * which. Found here first so the owner is told which memory to fix. Names the
 * scope, date and size only: never content, since this text reaches logs.
 */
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
  /** An open vault, or a snapshot of one taken under the vault lock (ADR 0063 D5). */
  vault: PushSource;
  /** Optional entitlement attestation forwarded to the connector's billing gate. */
  entitlement?: string;
  /** ADR 0063 D5: the vault-sync copy this push was taken from. Absent on a device with no vault sync. */
  vaultStamp?: VaultStamp;
  /** ADR 0063 D5: replace the connector's recorded vault order (`share push --reset-order`, manual only). */
  reset?: boolean;
}): Promise<PushSharedResult> {
  const server = normalizeServer(opts.server);
  const scopes = [...new Set(opts.scopes)];
  const entries: PushEntry[] = [];
  const rows: Array<{ id: string; scope: string; type: string; content: string; created_at: string; metadata: Record<string, unknown> | null }> = [];
  for (const scope of scopes) {
    // list() excludes forgotten + superseded by default → live entries only.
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
  // Null on a vault without the table: then the field is left out, which changes nothing on the connector.
  const answers = opts.vault.answerStatesForPush?.(scopes) ?? null;
  const request: RequestInit = {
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
    signal: timeoutSignal(PUSH_TIMEOUT_MS),
  };
  let res: Response;
  try {
    res = await fetch(`${server}/client/entries`, request);
  } catch (err) {
    if (neverConnected(err)) throw err;
    throw new ConnectorPushUnknownError();
  }
  // The rows commit before the request's last steps, so a server error proves nothing either way.
  if (res.status >= 500) throw new ConnectorPushUnknownError();
  // First, so a stale push is never read as the 409 re-encrypt or 412 tombstone error.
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

/** Unshare a scope: DELETE all its rows server-side and record a tombstone. */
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

/** The server's current shared-scope manifest for this account (for diffing/status). */
export async function getManifest(opts: { server: string; deviceSecret: Buffer }): Promise<ManifestEntry[]> {
  return (await getConnectorManifest(opts)).entries;
}

/**
 * The manifest plus whether the connector refuses pushes to unshared scopes
 * (ADR 0063 D5). An absent flag reads as off: automatic push must not assume
 * a protection the server did not say it has.
 */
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

/** A pending row's recorded base for a connector-born project document (ADR 0063, section 2). */
export const BASE_NEW = 'new';

/** One connector-born row awaiting down-sync, as `/client/pending?v=2`..`v=6` delivers it. */
export interface PendingRow {
  server_id: string;
  scope: string;
  type: string;
  content: string;
  /** A vault entry id, the literal `new`, or null for a legacy row written with no base. */
  base_revision: string | null;
  /** True when the connector no longer serves this row as the head (D2). */
  stale: boolean;
  /** ADR 0101: Living Page document metadata, delivered on `?v=6`. */
  page?: LivingPageMeta;
  /** ADR 0085 D1: the writing app's own name, as it reported it, tamed again here. */
  app?: string;
}

/** ADR 0085 D4: a connected app asked that `new_id` replace `old_id`; it waits for the user. */
export interface QueuedReplace {
  /** Stable across id renames: what the approval and the ack name. */
  replace_id: string;
  scope: string;
  /** A vault entry id, or the server id of a row in this same snapshot. */
  old_id: string;
  new_id: string;
}

export interface PendingSnapshot {
  entries: PendingRow[];
  /** Entry ids a connected app asked to forget. */
  forgets: string[];
  /** ADR 0085 D4: empty or absent unless fetched from a connector that has the queue, by a device that confirms them. */
  replaces?: QueuedReplace[];
  /** ADR 0092: set only when a device that takes answers in asked for them; empty from an older connector. */
  answers?: CloudAnswerIn[];
  /** ADR 0093: cleanups Cloud apps reported; set only when a device that takes them in asked. */
  tidies?: CloudTidyIn[];
}

/**
 * `deleted_here`: a cloud-created project whose document was deleted on this device (recheck R-S2).
 * `milestones_changed`: the cloud version adds, changes or removes a passed milestone (ADR 0065); it wins over every other reason.
 */
export type ConflictReason = 'moved' | 'stale' | 'legacy' | 'several_heads' | 'deleted_here' | 'milestones_changed';

/** A cloud project document or Living Page that was not applied because it is not a fast-forward (D1). */
export interface DownSyncConflict {
  scope: string;
  /** Project slug for projects, or Living Page key (`page_key`) for pages. */
  project: string;
  /** `'project'` (default when omitted) or `'page'` for Living Pages (ADR 0101). */
  kind?: 'project' | 'page';
  /** Living Page key when `kind === 'page'`. */
  page_key?: string;
  server_id: string;
  base_revision: string | null;
  /** The local head it was checked against; null when there is none or there are several. */
  local_revision: string | null;
  reason: ConflictReason;
  /** The cloud text, for "view both" and "keep mine". */
  content: string;
  /** Every pass "take theirs" would add, change or remove (ADR 0065), for every reason. Empty with several local heads. */
  pass_changes: MilestonePassChange[];
  /** "Take theirs" also marks this private project scope Shared (ADR 0050, reached by the user's choice). */
  shares_scope: boolean;
}

export interface PlannedAddition {
  server_id: string;
  scope: string;
  type: MemoryType;
  content: string;
  /** `project` creates a project document from a base-`new` row; `page` creates a Living Page. */
  kind: 'memory' | 'project' | 'page';
  /** ADR 0101: Living Page metadata when `kind === 'page'`. */
  page?: LivingPageMeta;
  /** ADR 0085 D1: kept as `metadata.connector.app`. */
  app?: string;
}

/** A fast-forward: the cloud document replaces the local head it was written against. */
export interface PlannedReplacement {
  server_id: string;
  scope: string;
  project: string;
  /** `'project'` (default when omitted) or `'page'` for Living Pages (ADR 0101). */
  kind?: 'project' | 'page';
  /** ADR 0101: Living Page metadata when `kind === 'page'`. */
  page?: LivingPageMeta;
  content: string;
  local_revision: string;
}

export interface PlannedForget {
  entry_id: string;
  scope: string;
  first_line: string;
  /** A project-scope working row only: its passed milestones, like `M1 Define the buy box`. */
  passed?: string[];
  /** ADR 0093: first line of a live combined text that holds it; a yes removes that too and brings its other memories back. */
  combined?: string;
}

/**
 * ADR 0085 D4: a connected app's "this updates that memory". Applying it marks
 * the old memory replaced by the new one; it always needs the user's yes (D5).
 */
export interface PlannedCloudReplace {
  replace_id: string;
  scope: string;
  /** Vault id, or the server id of a memory this same sync adds. */
  old_id: string;
  new_id: string;
  old_first_line: string;
  new_first_line: string;
}

/**
 * What a down-sync would do, computed without writing anything (D3). Additions,
 * dedupes and discards need no confirmation; replacements, forgets and cloud
 * replaces do.
 */
export interface DownSyncPlan {
  additions: PlannedAddition[];
  replacements: PlannedReplacement[];
  forgets: PlannedForget[];
  /** Rows whose text is already the live entry: acked against it, no vault write. */
  dedupes: Array<{ server_id: string; local_entry_id: string }>;
  /** Stale or legacy rows whose text is already the local head: deleted by id, no vault write. */
  discards: Array<{ server_id: string; scope: string }>;
  /** Forgets for entries not live here: acked, nothing to change. */
  settled_forgets: string[];
  /** ADR 0085 D4: replaces waiting for the user's yes. */
  cloud_replaces: PlannedCloudReplace[];
  /** Replaces that can no longer apply (a side was edited or forgotten here): acked, nothing changes. */
  settled_replaces: string[];
  conflicts: DownSyncConflict[];
  /** Rows left pending because their unshared project scope is not accepting them (ADR 0050). */
  held: number;
  held_scopes: string[];
  /** Phone only: replacements, forgets and dedupes left for a device with a preview screen. */
  deferred: number;
  /** Rows dropped unapplied and unacked because their type is not a memory type. */
  skipped: number;
  /** Scopes the ADR 0050 fold marks Shared when its rows are applied. */
  to_mark: string[];
}

/** A plan with a replacement, a forget or a cloud replace must be confirmed before it is applied (D3, ADR 0085 D5). */
export function planNeedsConfirmation(plan: Pick<DownSyncPlan, 'replacements' | 'forgets'> & { cloud_replaces?: unknown[] }): boolean {
  return plan.replacements.length > 0 || plan.forgets.length > 0 || (plan.cloud_replaces?.length ?? 0) > 0;
}

/** What every surface shows for a waiting cloud replace (ADR 0085 D4). */
export function cloudReplaceLine(r: Pick<PlannedCloudReplace, 'old_first_line' | 'new_first_line'>): string {
  return `Replace "${r.old_first_line}" with "${r.new_first_line}"`;
}

export interface DownSyncResult {
  /** New vault entries created from connector-born rows (memories and new projects). */
  added: number;
  /** Project documents replaced by an approved fast-forward. */
  replaced: number;
  /** Vault entries tombstoned by an approved forget. */
  forgotten: number;
  /** Rows acked against an identical live entry. */
  deduped: number;
  /** Stale or legacy rows deleted because their text was already the local head. */
  discarded: number;
  held: number;
  held_scopes: string[];
  skipped: number;
  deferred: number;
  conflicts: DownSyncConflict[];
  /** Memories marked replaced by an approved cloud replace (ADR 0085 D4). */
  cloud_replaced: number;
  /** Replacements, forgets and cloud replaces that were not approved; they stay pending. */
  needs_review: { replacements: PlannedReplacement[]; forgets: PlannedForget[]; cloud_replaces: PlannedCloudReplace[] };
  /** ADR 0095 section 5: replace acks not sent yet (applied or settled); empty unless `holdReplaceAcks` was set. */
  held_replace_acks: string[];
  /** ADR 0092: Cloud answers taken in this sync (0 when none arrived). */
  cloud_answers: number;
  /** ADR 0092 section 4 step 7: answer acks held like replace acks; empty unless `holdReplaceAcks` was set. */
  held_answer_acks: string[];
  /** ADR 0093: what Cloud cleanups did in this sync. */
  cloud_tidies: { applied: number; refused: number; undone: number; undo_refused: number; deferred: number };
  /** Cleanup acks: always held until the connector push that shows the result. */
  held_tidy_acks: string[];
}

/**
 * What every sync surface tells the user about a held scope (ADR 0050
 * Decision 4). The second sentence is the one the fifth review required: the
 * user is choosing to let the app's document win.
 */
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

/** ADR 0085 D1: an app name as the device keeps it. */
const APP_NAME_MAX = 80;

/**
 * Fetch the pending rows. `?v=3` (ADR 0085 D4) adds the queued cloud replaces;
 * `replaces: false` asks for `?v=2`, so a device that cannot confirm them (the
 * phone) never sees one. `answers: true` asks for `?v=4` (ADR 0092), only from a
 * device that takes Cloud answers in; `tidies: true` for `?v=5` (ADR 0093). Side effects on the server are idempotent
 * and touch no vault.
 */
export async function fetchPending(opts: { server: string; deviceSecret: Buffer; entitlement?: string; replaces?: boolean; answers?: boolean; tidies?: boolean; pages?: boolean }): Promise<PendingSnapshot> {
  const wantReplaces = opts.replaces !== false;
  const wantAnswers = wantReplaces && opts.answers === true;
  const wantTidies = wantAnswers && opts.tidies === true;
  const wantPages = wantReplaces && opts.pages === true;
  const version: 2 | 3 | 4 | 5 | 6 = wantPages ? 6 : wantTidies ? 5 : wantAnswers ? 4 : wantReplaces ? 3 : 2;
  const first = await fetchPendingVersion(opts, version);
  // A connector from before v3 reads `v=3` as no version and withholds project documents; ask again as v2.
  if (wantReplaces && first.replaces === null) {
    const legacy = await fetchPendingVersion(opts, 2);
    return { entries: legacy.entries, forgets: legacy.forgets, replaces: [], ...(wantAnswers ? { answers: [] } : {}), ...(wantTidies ? { tidies: [] } : {}) };
  }
  // An older connector answers a newer version with the fields it knows: none of the rest wait there.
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
    // vault.remember trims the scope, so a padded name would take the
    // non-project path and land inside a private project.
    const scope = asString(r.scope)?.trim() ?? '';
    if (!server_id || !content || !scope) continue;
    const page = version >= 6 && r.page !== undefined ? parseLivingPageMeta(r.page) : null;
    if (r.page !== undefined && version >= 6 && page === null) continue;
    // Anything but a non-empty string is a legacy row: no base is ever inferred.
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

/** ADR 0093: the delivered cleanups, shape only; the vault checks every rule again. Null when the field is absent. */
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

/** ADR 0092: the delivered answers, shape only; the vault re-checks every one from its own rows. Null when the field is absent. */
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
    // project_conflict, or a head the reader cannot parse: never apply over it.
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

/** A held cloud document, with the pass changes the conflict dialog names. */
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

/**
 * D1: classify every pending row against the local vault without writing
 * anything. Rows are re-derived from the server each time, so the plan is
 * idempotent across crashes and devices.
 */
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

  // ADR 0050 Decision 4: an unshared project scope is classified before any
  // dedupe or apply, so the fold is the only path into it.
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
    // ADR 0065 amends ADR 0050: a create carrying a passed milestone is held, never marked Shared on arrival.
    const forgedPass = foldable && !cloudRowKeepsPasses(null, working[0]!.content);
    if (foldable && (forgedPass || hasDeletedDocument(vault, scope))) {
      // A create into a project deleted here is a question, not a fold: the
      // scope is marked Shared only when the user takes the cloud version.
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

  // A row this vault already took in, whose acknowledgement never landed. Without this a memory
  // the user edited or forgot since would be added again as if it were new.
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

  // Listed once per scope, not once per row: a backlog of thousands of rows held the vault lock for most of a minute.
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
      // Forgotten or replaced here since: the connector's copy is deleted, never acked back into service.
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
        // An ack would rename the row to a head that may be behind the
        // connector's and move its head backward (D1), so delete it by id.
        plan.discards.push({ server_id: row.server_id, scope: row.scope });
      }
      continue;
    }
    // ADR 0065: the agent write rule against the local head, ahead of every other reason. A create is checked against no plan.
    if (head.kind !== 'several' && !cloudRowKeepsPasses(head.kind === 'one' ? head.content : null, row.content)) {
      conflict('milestones_changed');
      continue;
    }
    // Every legacy row is also stale on the connector; legacy is the more useful label.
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
      // A document deleted here stops being the connector's head once pushed,
      // so a held cloud create reads as current again; never bring it back unasked.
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
      // Nothing to change here. The phone never acks a forget, so the Mac still sees it.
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

/** Where a replace's id points on this device, after this sync's additions and dedupes. */
type ReplaceSide =
  | { kind: 'live'; id: string; entry: MemoryEntry }
  | { kind: 'adding'; server_id: string; content: string; scope: string }
  | { kind: 'gone' }
  | { kind: 'unknown' };

/**
 * ADR 0085 D4. A side that was edited or forgotten here settles the replace
 * (the new memory stays an ordinary addition). A side not on this device yet
 * (held, skipped, or not synced) leaves it waiting, unacked.
 */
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
    // vault.markReplaced refuses each of these, every time: settle rather than ask the user about it forever.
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

/** An AI app wrote this text, and a terminal or review screen shows it: no escapes, bidi or line breaks get through. */
function reviewLine(text: string): string {
  // Tamed before choosing: a first line of invisible characters must not show the user an empty quote.
  for (const line of text.split('\n')) {
    const shown = tameOneLine(line, 120).trim();
    // Filler letters, blank braille and bare accents draw as nothing: a line needs a real letter or digit.
    if (/[\p{L}\p{N}]/u.test(shown.replace(/[\u115F\u1160\u3164\uFFA0]/g, ''))) return shown;
  }
  return NO_READABLE_TEXT;
}

/** Shown in place of a memory whose text has nothing a person can read. */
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

/** Delete exactly these pending rows by id (ADR 0063 `/client/discard`). */
export async function discardPending(opts: { server: string; deviceSecret: Buffer; entitlement?: string; server_ids: string[] }): Promise<void> {
  if (opts.server_ids.length === 0) return;
  await postJson(opts, '/client/discard', { server_ids: opts.server_ids }, 'discard');
}

/**
 * D3 apply: fetch the pending rows again, re-plan, and apply the additions
 * plus only the replacements (by server_id) and forgets (by entry_id) the user
 * approved. Anything new since the preview stays pending. Saves before any
 * ack or discard, so a failure after the save is retried as a no-op. The
 * caller pushes afterwards.
 */
export async function applyDownSync(opts: {
  server: string;
  deviceSecret: Buffer;
  vault: Vault;
  entitlement?: string;
  /** `replace_ids`: the cloud replaces (ADR 0085 D4) the user approved, by replace_id. */
  approve?: { server_ids?: string[]; forget_ids?: string[]; replace_ids?: string[] };
  /** The phone (ADR 0063 D1): additions only, never a replace, a forget or a forget ack; it never fetches the replace queue. */
  additiveOnly?: boolean;
  /**
   * ADR 0095 section 5: with a vault sync server, a replace is acknowledged
   * only after the vault push carrying its mark has landed. The ids come back
   * in `held_replace_acks` for the caller to send with ackCloudReplaces.
   */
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

/** One acknowledgement, for a caller that applied to the vault itself (ADR 0095): rows added, and requests settled. */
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

/**
 * Everything applyDownSync held back, replaces and Cloud answers, sent once the
 * vault push has landed (ADR 0095 section 5, ADR 0092 section 4 step 7).
 */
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

/**
 * ADR 0093: cleanup acks, sent only after the connector holds the pushed
 * result. Sent earlier, a failed push would bring the old rows back to Cloud apps.
 */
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

/** Send replace acknowledgements applyDownSync held back, once the vault push has landed. Returns how many the connector dropped. */
export async function ackCloudReplaces(opts: { server: string; deviceSecret: Buffer; entitlement?: string; replace_ids: string[] }): Promise<number> {
  if (opts.replace_ids.length === 0) return 0;
  const reply = await postJson(opts, '/client/ack', { acked: [], forgets: [], replaces: opts.replace_ids }, 'ack');
  return typeof reply.replaces === 'number' ? reply.replaces : 0;
}

/** The connector is older than ADR 0095 and ignored `keep_forgets`: nothing changed. */
export class OlderConnectorError extends Error {
  constructor() {
    super("NorthKeep's server could not record that yet. Nothing changed; try again later.");
    this.name = 'OlderConnectorError';
  }
}

/**
 * ADR 0095 D4, "No": drop one request from the connector's queue. The vault is
 * untouched. `settled` is false when another device already answered it.
 */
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

/** What one apply did to the vault, and what the connector still has to be told. */
export interface AppliedPending {
  result: Omit<DownSyncResult, 'held_replace_acks' | 'held_answer_acks' | 'held_tidy_acks'>;
  /** Stale or legacy rows to delete by id. */
  discards: string[];
  acked: Array<{ server_id: string; local_entry_id: string }>;
  /** Forgets applied here or already settled. */
  forgets: string[];
  /** Forgets applied to the vault in this run (a subset of `forgets`). */
  applied_forgets: string[];
  /** Replaces applied here or settled, by replace_id. */
  replaces: string[];
  /** Replaces applied to the vault in this run, with the vault ids marked. */
  applied_replaces: Array<{ replace_id: string; old_id: string; new_id: string }>;
  /** ADR 0092: Cloud answers taken in, or already taken, by answer_id. */
  answers: string[];
  /** ADR 0093: Cloud cleanups settled here, to acknowledge after the connector push. */
  tidies: string[];
}

/**
 * The vault half of applyDownSync: plan against `pending`, apply, and save.
 * No network. The caller holds the vault and tells the connector afterwards.
 */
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

  // Creates first, so a fold scope whose create is not applied takes none of its rows and is not marked.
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
        // An AI app wrote this row (ADR 0065): the agent write rule runs, and a refusal is held below as a conflict.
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
      // A local save landed between the plan and the write: hold, never overwrite.
      conflicts.push({ ...heldConflict({ ...r, base_revision: r.local_revision }, r.project, localHead(opts.vault, r.project), 'moved', true), local_revision: null });
    }
  }

  // The mark rides the same save that precedes the ack. Marking after the ack
  // would leave a crash window whose residual never heals (ADR 0050).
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
    // The user approved this forget in the review; cloud forgets still apply until K4 (ADR 0065 Decision 3).
    // Worked out again here: an earlier yes in this sync may have forgotten the same memory.
    if (opts.vault.forgetReached(f.entry_id)) {
      forgotten++;
      wrote = true;
    }
    ackedForgets.push(f.entry_id);
    appliedForgets.push(f.entry_id);
  }

  // ADR 0085 D4/D5: after the additions, so a replace can name a memory this sync just added, and after forgets.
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
    // An addition this run did not apply (a fold scope not taken): the replace waits for it, unacked.
    if ([r.old_id, r.new_id].some((id) => addedIds.has(id) && !localIds.has(id))) continue;
    const oldId = localIds.get(r.old_id) ?? r.old_id;
    const newId = localIds.get(r.new_id) ?? r.new_id;
    const liveIds = new Set(opts.vault.list({ scope: r.scope }).map((e) => e.id));
    // Live at plan time, gone now (a forget approved in this run): it can never apply.
    if (!liveIds.has(oldId) || !liveIds.has(newId)) {
      ackedReplaces.push(r.replace_id);
      continue;
    }
    try {
      opts.vault.markReplaced(oldId, newId);
    } catch {
      // markReplaced's refusals do not change on a retry, so asking again would loop.
      ackedReplaces.push(r.replace_id);
      continue;
    }
    ackedReplaces.push(r.replace_id);
    appliedReplaces.push({ replace_id: r.replace_id, old_id: oldId, new_id: newId });
    cloudReplaced++;
    wrote = true;
  }

  // ADR 0092 section 4: after additions and replaces, so an answer can name a row this sync added or a replace it left waiting.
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

  // ADR 0093: last, so a cleanup sees every row and answer this sync brought in.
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

/** The first line of the memory "keep mine" saves (founder decision, 2026-09-30). */
export function keptCloudVersionTitle(now: Date): string {
  return `Cloud version not kept, ${now.toISOString().slice(0, 10)}`;
}

export type ConflictChoice = 'take-theirs' | 'keep-mine';

export interface ResolveResult {
  choice: ConflictChoice;
  /** The rows resolved. */
  server_ids: string[];
  /** Take theirs: the new local head. */
  revision: string | null;
  /** Keep mine: the memories holding the cloud text. */
  memory_ids: string[];
  /** Take theirs: the passes it added, changed or removed (ADR 0065). Empty for keep mine. */
  pass_changes: MilestonePassChange[];
}

/**
 * Resolve the conflicts D1 held for one project. Take theirs writes the cloud
 * text over the head the user was shown (refusing if it moved), saves, acks.
 * Keep mine saves the cloud text as an episodic memory first, saves, then
 * deletes the rows by id; a retry finds the memory by its metadata. The caller
 * pushes afterwards.
 */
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
  /** One row, when several cloud versions wait for this document. */
  server_id?: string;
  /** The local head the user was shown. Defaults to the current head. */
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
    // Take theirs is the owner's choice (ADR 0065 Decision 2); the conflict named every pass it changes.
    const view = opts.vault.replaceProjectContent({
      project: opts.project!,
      expected_revision: expected,
      content: row.content,
      source: `connector:${clientLabel}`,
      metadata: { connector: { server_id: row.server_id } },
    }, { actor: 'owner' });
    // A held create in a private scope (deleted_here, or milestones_changed per
    // ADR 0065) is the ADR 0050 fold the user just approved: the mark rides the
    // save that holds the applied create.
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
    // Non-working on purpose: a second working entry would make the document unreadable.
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

/**
 * POST /pair/start -> the 8-char single-use pairing code the user types into the
 * AI app's OAuth consent page. Bearer connector_token; the server binds the
 * eventual OAuth grant to this account.
 */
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
