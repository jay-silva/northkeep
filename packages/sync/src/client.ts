import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  Vault,
  VaultAuthError,
  VaultSyncGenerationError,
  defaultVaultPath,
  FileLockTimeoutError,
  parseProjectSlug,
  withFileLock,
} from '@northkeep/core';
import { deriveSyncCreds } from './creds.js';
import { effectiveCap, MAX_BLOB_BYTES, SINGLE_REQUEST_MAX, vaultSizeReport, type VaultSizeReport } from './size.js';
import { assertSyncUrl, loadSyncConfig, saveSyncConfig, type SyncConfig } from './config.js';
import { throwIfDeleted } from './hosted-account.js';
import { v2GetStatus } from './v2/client.js';

/**
 * The sync client (ADR 0009). Pushes/pulls the opaque `.nkv` ciphertext blob
 * to the ciphertext-only server. Transport conventions match converse's raw
 * fetch: `redirect:'error'` (a redirect could re-send the token/blob to an
 * attacker's Location), `AbortSignal.timeout`, and status-only error messages
 * (never echo response bodies).
 */

const NKV_MAGIC = Buffer.from('NKV1', 'ascii');
const NKV_HEADER_LENGTH = 52;
const STATUS_TIMEOUT_MS = 15_000;
const BLOB_TIMEOUT_MS = 120_000;
export { MAX_BLOB_BYTES };

/** Thrown when the server requires a subscription (HTTP 402) — surfaces a subscribe prompt. */
export class SubscriptionRequiredError extends Error {
  constructor() {
    super('This sync server requires a $10/month subscription. Run "northkeep sync subscribe".');
    this.name = 'SubscriptionRequiredError';
  }
}

/** The account already has a subscription that has not ended (HTTP 409 on checkout). */
export class AlreadySubscribedError extends Error {
  constructor() {
    super('This account already has a subscription. Manage it: northkeep sync billing');
    this.name = 'AlreadySubscribedError';
  }
}

export interface SubscriptionStatus {
  /** Does this server require (and offer) a subscription at all? A 200 from the
   * subscription endpoint means billing is on; a 404 means it isn't. This is the
   * only signal that distinguishes "new user who must subscribe" (status null,
   * billing true) from "self-hosted server that doesn't bill" (status null,
   * billing false). */
  billing: boolean;
  active: boolean;
  status: string | null;
  currentPeriodEnd: number | null;
  /** The web and the App Store may both charge for this account again. */
  twoSellers?: boolean;
  /** Only Apple bills this account, and it is not paid: the fix is with Apple, not in Manage billing. */
  appleProblem?: 'refunded' | 'payment';
}

export interface RemoteStatus {
  version: number;
  sha256: string;
  size: number;
  updatedAt: string;
  /** ADR 0078: absent on servers that predate parts sync. */
  cap_bytes?: number;
  part_bytes?: number;
  /** Set when the current version is stored in parts. */
  upload_id?: string | null;
  parts?: number;
}

/** Another device opened a push at the same moment; nothing was stored, and a retry starts over. */
export class UploadReplacedError extends Error {
  constructor() {
    super('Another device started syncing at the same moment. Nothing was changed; sync again.');
    this.name = 'UploadReplacedError';
  }
}

/** Called between parts so the sync lock is never mistaken for an abandoned one (ADR 0078 D4). */
type Progress = () => void;

export interface PushResult {
  ok: boolean;
  /** On success, the new server version; on conflict, the server's current version. */
  version: number;
  conflict: boolean;
  /** The server's cap as reported with the push; absent from servers before ADR 0078. */
  capBytes?: number;
  /** ADR 0067 D4: the size of the bytes this push sent, against the cap. */
  size?: VaultSizeReport;
}

export type PullResult =
  | { ok: true; version: number; wroteVault: boolean }
  | { ok: false; reason: 'no-remote' };

export type SyncState =
  | 'no-config'
  | 'no-remote'
  | 'no-local'
  | 'in-sync'
  | 'ahead'
  | 'behind'
  | 'diverged';

// --- raw transport ---

function authHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function remoteStatus(serverUrl: string, token: string): Promise<RemoteStatus | null> {
  const res = await fetch(`${serverUrl}/api/status`, {
    headers: authHeaders(token),
    redirect: 'error',
    signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (res.status === 402) throw new SubscriptionRequiredError();
  await throwIfDeleted(res);
  if (!res.ok) throw new Error(`Sync server returned HTTP ${res.status} on status.`);
  const body = (await res.json()) as RemoteStatus;
  return body;
}

async function pullBlob(
  serverUrl: string,
  token: string,
  progress: Progress = () => {},
): Promise<{ blob: Buffer; version: number; sha256: string } | null> {
  // A vault in parts names a fixed upload, so every part comes from one
  // version even if another device pushes mid-download. A part that is no
  // longer kept (410) restarts from a fresh status, at most three times.
  for (let attempt = 0; attempt < 3; attempt++) {
    const status = await remoteStatus(serverUrl, token);
    if (status === null) return null;
    if (status.upload_id) {
      const pulled = await pullParts(serverUrl, token, status, progress);
      if (pulled) return pulled;
      continue;
    }
    const res = await fetch(`${serverUrl}/api/blob`, {
      headers: authHeaders(token),
      redirect: 'error',
      signal: AbortSignal.timeout(BLOB_TIMEOUT_MS),
    });
    if (res.status === 404) return null;
    if (res.status === 402) throw new SubscriptionRequiredError();
    // 409: the vault moved into parts after our status read.
    if (res.status === 409) continue;
    await throwIfDeleted(res);
    if (!res.ok) throw new Error(`Sync server returned HTTP ${res.status} on pull.`);
    const blob = Buffer.from(await res.arrayBuffer());
    const version = Number(res.headers.get('x-version') ?? '0');
    const sha256 = res.headers.get('x-sha256') ?? '';
    return { blob, version, sha256 };
  }
  throw new Error('The server copy kept changing during the download. Nothing was changed; sync again.');
}

/** Null when the upload is no longer kept, so the caller starts over. */
async function pullParts(
  serverUrl: string,
  token: string,
  status: RemoteStatus,
  progress: Progress,
): Promise<{ blob: Buffer; version: number; sha256: string } | null> {
  const parts = status.parts ?? 0;
  const id = String(status.upload_id);
  if (!/^[0-9a-f]{32}$/.test(id) || !Number.isInteger(parts) || parts < 1) {
    throw new Error('Sync server reported a malformed vault. Nothing was changed.');
  }
  // Refuse before downloading anything this build could not hold (ADR 0078 D2).
  if (!Number.isInteger(status.size) || status.size > MAX_BLOB_BYTES) {
    throw new Error(`The server copy is over this build's ${MAX_BLOB_BYTES / 1024 / 1024} MB limit. Update NorthKeep to sync it.`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for (let n = 0; n < parts; n++) {
    const res = await fetch(`${serverUrl}/api/blob/uploads/${id}/parts/${n}`, {
      headers: authHeaders(token),
      redirect: 'error',
      signal: AbortSignal.timeout(BLOB_TIMEOUT_MS),
    });
    if (res.status === 410) return null;
    if (res.status === 402) throw new SubscriptionRequiredError();
    await throwIfDeleted(res);
    if (!res.ok) throw new Error(`Sync server returned HTTP ${res.status} on pull.`);
    const chunk = Buffer.from(await res.arrayBuffer());
    total += chunk.length;
    if (total > status.size) throw new Error('Downloaded vault is larger than the server said. Nothing was changed.');
    chunks.push(chunk);
    progress();
  }
  return { blob: Buffer.concat(chunks), version: status.version, sha256: status.sha256 ?? '' };
}

async function pushBlob(
  serverUrl: string,
  token: string,
  blob: Buffer,
  baseVersion: number,
  progress: Progress = () => {},
): Promise<PushResult> {
  if (blob.length > SINGLE_REQUEST_MAX) return pushParts(serverUrl, token, blob, baseVersion, progress);
  const res = await fetch(`${serverUrl}/api/blob`, {
    method: 'PUT',
    headers: {
      ...authHeaders(token),
      'content-type': 'application/octet-stream',
      'x-base-version': String(baseVersion),
    },
    body: blob,
    redirect: 'error',
    signal: AbortSignal.timeout(BLOB_TIMEOUT_MS),
  });
  if (res.status === 409) {
    const body = (await res.json().catch(() => ({}))) as { version?: number };
    return { ok: false, conflict: true, version: body.version ?? baseVersion };
  }
  if (res.status === 402) throw new SubscriptionRequiredError();
  await throwIfDeleted(res);
  if (!res.ok) throw new Error(`Sync server returned HTTP ${res.status} on push.`);
  const body = (await res.json()) as { version: number; cap_bytes?: unknown };
  return { ok: true, conflict: false, version: body.version, capBytes: effectiveCap(body.cap_bytes) };
}

function overLimit(bytes: number, cap: number): Error {
  return new Error(`Vault is ${(bytes / 1024 / 1024).toFixed(1)} MB, over the ${cap / 1024 / 1024} MB sync limit.`);
}

/** ADR 0078 D1: open an upload, send write-once parts, then commit at the base version. */
async function pushParts(
  serverUrl: string,
  token: string,
  blob: Buffer,
  baseVersion: number,
  progress: Progress,
): Promise<PushResult> {
  const post = (url: string, body?: string): Promise<Response> =>
    fetch(url, {
      method: 'POST',
      headers: { ...authHeaders(token), 'content-type': 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
  const opened = await post(`${serverUrl}/api/blob/uploads`);
  if (opened.status === 402) throw new SubscriptionRequiredError();
  if (opened.status === 404) {
    throw new Error('This sync server only takes vaults up to 4 MB. Update the server or make the vault smaller.');
  }
  await throwIfDeleted(opened);
  if (!opened.ok) throw new Error(`Sync server returned HTTP ${opened.status} on push.`);
  const upload = (await opened.json()) as { upload_id?: unknown; part_bytes?: unknown; cap_bytes?: unknown };
  const id = String(upload.upload_id);
  const partBytes = Number(upload.part_bytes);
  if (!/^[0-9a-f]{32}$/.test(id) || !Number.isInteger(partBytes) || partBytes < 1024 * 1024 || partBytes > SINGLE_REQUEST_MAX) {
    throw new Error('Sync server answered the push with something unexpected. Nothing was changed.');
  }
  const cap = effectiveCap(upload.cap_bytes);
  if (blob.length > cap) throw overLimit(blob.length, cap);

  const parts = Math.ceil(blob.length / partBytes);
  for (let n = 0; n < parts; n++) {
    const res = await fetch(`${serverUrl}/api/blob/uploads/${id}/${n}`, {
      method: 'PUT',
      headers: { ...authHeaders(token), 'content-type': 'application/octet-stream' },
      body: blob.subarray(n * partBytes, (n + 1) * partBytes),
      redirect: 'error',
      signal: AbortSignal.timeout(BLOB_TIMEOUT_MS),
    });
    if (res.status === 409) throw new UploadReplacedError();
    if (res.status === 402) throw new SubscriptionRequiredError();
    await throwIfDeleted(res);
    if (!res.ok) throw new Error(`Sync server returned HTTP ${res.status} on push.`);
    progress();
  }
  const committed = await post(
    `${serverUrl}/api/blob/uploads/${id}/commit`,
    JSON.stringify({ base: baseVersion, parts, size: blob.length, sha256: sha256Hex(blob) }),
  );
  if (committed.status === 409) {
    const body = (await committed.json().catch(() => ({}))) as { version?: number; replaced?: boolean };
    if (body.replaced) throw new UploadReplacedError();
    return { ok: false, conflict: true, version: body.version ?? baseVersion };
  }
  if (committed.status === 413) throw overLimit(blob.length, cap);
  if (committed.status === 402) throw new SubscriptionRequiredError();
  await throwIfDeleted(committed);
  if (!committed.ok) throw new Error(`Sync server returned HTTP ${committed.status} on push.`);
  const body = (await committed.json()) as { version: number };
  return { ok: true, conflict: false, version: body.version, capBytes: cap };
}

// --- helpers ---

function requireConfig(): SyncConfig {
  const config = loadSyncConfig();
  if (!config) {
    throw new Error('Sync is not configured. Run: northkeep sync config --server <url>');
  }
  assertSyncUrl(config.serverUrl);
  return config;
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** A well-formed vault blob starts with the NKV1 magic and carries a full header. */
function isVaultBlob(blob: Buffer): boolean {
  // Buffer.compare, not subarray().equals() — see vault.ts:158. This module is
  // node:fs-coupled so it does not run on Hermes today, but keeping the two
  // copies of this check identical is what stops the bug coming back.
  return blob.length >= NKV_HEADER_LENGTH && Buffer.compare(blob.subarray(0, 4), NKV_MAGIC) === 0;
}

// --- high-level operations ---

/**
 * The sync lock (ADR 0044 review): serializes PUSHERS and PULLERS on this
 * machine across their whole operation, so two host processes never push
 * from the same base, while the vault's own file lock is held only for the
 * local snapshot and the final swap. Readers and writers of the vault are
 * therefore never blocked by a slow or hung server.
 *
 * The wait MUST be longer than the stale window. A foreign process that is
 * alive but has held the lock past the stale window is only stolen from
 * inside the wait loop, so a wait shorter than the window meant such a lock
 * was never stolen and every sync failed busy until that process exited
 * (ADR 0044 fourth review). Stale stays above a full blob transfer so a
 * genuinely slow upload is not stolen out from under itself.
 */
export const SYNC_LOCK_STALE_MS = BLOB_TIMEOUT_MS + 60_000;
export const SYNC_LOCK_TIMEOUT_MS = SYNC_LOCK_STALE_MS + 30_000;

/** Another process on this machine is pushing or pulling and the caller chose not to wait for it. */
export class SyncBusyError extends Error {
  constructor() {
    super('Another NorthKeep process is syncing this vault right now.');
    this.name = 'SyncBusyError';
  }
}

/**
 * Freshens the sync lock's age between parts (ADR 0078 D4): a transfer of
 * many parts can outlast the stale window, and lock.ts steals by age.
 */
function touchSyncLock(vaultPath: string): void {
  const now = new Date();
  try {
    fs.utimesSync(`${vaultPath}.sync.lock`, now, now);
  } catch {
    // No lock file: nothing to keep fresh.
  }
}

async function withSyncLock<T>(vaultPath: string, fn: () => Promise<T>, waitMs = SYNC_LOCK_TIMEOUT_MS): Promise<T> {
  let acquired = false;
  try {
    return await withFileLock(
      `${vaultPath}.sync`,
      () => {
        acquired = true;
        return fn();
      },
      { timeoutMs: waitMs, staleMs: SYNC_LOCK_STALE_MS, takeOverLiveOwner: true },
    );
  } catch (err) {
    if (!acquired && err instanceof FileLockTimeoutError) throw new SyncBusyError();
    throw err;
  }
}

/**
 * Automatic sync applies to the account's vault only (ADR 0044 review): the
 * sync config is per account and holds one server copy, so a write to some
 * other `--vault` must not push that file over it. Manual push/pull keep
 * working for any path, as before.
 */
export function isAutoSyncVault(vaultPath: string): boolean {
  return canonicalPath(vaultPath) === canonicalPath(defaultVaultPath());
}

/**
 * The real path when the file exists, the resolved path otherwise. A symlink
 * to the default vault, or (on a case-insensitive filesystem) a differently
 * cased spelling of it, IS the default vault, and comparing the spellings
 * would have called it "another vault" and silently stopped syncing it
 * (ADR 0044 fourth review). `realpathSync.native` is what normalises case;
 * it throws for a path that does not exist yet, and can throw EACCES on a
 * directory we may not traverse, so both fall back to `path.resolve`.
 */
function canonicalPath(p: string): string {
  const resolved = path.resolve(p);
  try {
    const real = fs.realpathSync.native ?? fs.realpathSync;
    return real(resolved);
  } catch {
    return resolved;
  }
}

/**
 * The file a vault path really names: a symlink's target, resolved even when
 * the target does not exist yet. A vault that is a symlink (into iCloud, onto
 * an external disk) must survive a pull the way it survives a save: renaming
 * the downloaded copy over the LINK replaces it with a regular file, and
 * `isAutoSyncVault` would then call it another vault and switch automatic sync
 * off in silence (ADR 0044 sixth review). platform-node's writeAtomic resolves
 * the same way, so both directions land on the same file.
 */
export function resolveVaultLink(vaultPath: string): string {
  try {
    if (!fs.lstatSync(vaultPath).isSymbolicLink()) return vaultPath;
  } catch {
    return vaultPath;
  }
  try {
    return fs.realpathSync(vaultPath);
  } catch {
    try {
      return path.resolve(path.dirname(vaultPath), fs.readlinkSync(vaultPath));
    } catch {
      return vaultPath;
    }
  }
}

/** Thrown by pullVault when the local vault changed between the caller's decision and the swap. Nothing was replaced. */
export class LocalChangedError extends Error {
  constructor() {
    super('The local vault changed while the download ran, so it was not replaced.');
    this.name = 'LocalChangedError';
  }
}

/**
 * Push the local vault to the server, in three phases. Under the vault lock:
 * read the base version, stamp the sync generation, snapshot the bytes. With
 * no vault lock: upload. Under the vault lock again: record the result. The
 * generation increment is kept even if the server returns 409 (ADR 0038
 * addendum). Unlock-to-push: `masterKey` is required. The whole thing runs
 * under the sync lock so another pusher on this machine waits for our record
 * and pushes from the version we leave behind.
 */
export async function pushVault(options: {
  vaultPath: string;
  deviceSecret: Buffer;
  /** Copy is passed to openWithKey (which zeroes its input). */
  masterKey: Buffer;
  /** How long to wait for another syncer on this machine; throws SyncBusyError after. Default: longer than a transfer. */
  syncLockWaitMs?: number;
}): Promise<PushResult> {
  const { token } = deriveSyncCreds(options.deviceSecret);
  return withSyncLock(options.vaultPath, async () => {
    const snapshot = await withFileLock(options.vaultPath, () => {
      const config = requireConfig();
      if (!fs.existsSync(options.vaultPath)) {
        throw new Error('No local vault to push. Run "northkeep init" first.');
      }
      // One bump per LOGICAL push, however many attempts it takes. Bumping on
      // every attempt let an offline machine with one pending write gain a
      // generation per backoff tick; once any other device pushed, that
      // machine was diverged with its pull refused as a replay and its push
      // 409ing, with no way out (ADR 0044 fourth review). The file is already
      // ahead of `lastGeneration` exactly when a previous attempt stamped it
      // and never landed, so that is the case that must not bump again. A
      // null `lastGeneration` (a config written before the field, or a fresh
      // server) counts as "bump": with no baseline we cannot tell a fresh
      // stamp from an unlanded one, and stamping low would be the worse
      // error. A stamp inflated that way costs nothing any more, because the
      // pull's replay check reads `lastGeneration` and not the local stamp.
      let stampedGeneration: number;
      const vault = Vault.openWithKey(options.vaultPath, Buffer.from(options.masterKey));
      try {
        const current = vault.getSyncGeneration();
        const last = config.lastGeneration;
        if (last === null) {
          vault.bumpSyncGeneration();
          vault.save();
        } else if (current <= last) {
          // last + 1, not current + 1: a vault restored from an older copy
          // would otherwise be stamped BELOW the copy the server already
          // holds, and the next pull would read as a replay.
          vault.setSyncGeneration(last + 1);
          vault.save();
        } else if (vault.hasLegacyEmbeddingsTable()) {
          // ADR 0067 D2: the stamped, unlanded retry is the one branch that
          // does not save; save here so the bytes read below are clean.
          vault.save();
        }
        stampedGeneration = vault.getSyncGeneration();
      } finally {
        vault.close();
      }
      const blob = fs.readFileSync(options.vaultPath);
      if (!isVaultBlob(blob)) throw new Error('Local vault file is not a NorthKeep vault.');
      if (blob.length > MAX_BLOB_BYTES) {
        throw new Error(
          `Vault is ${(blob.length / 1024 / 1024).toFixed(1)} MB, over the ${MAX_BLOB_BYTES / 1024 / 1024} MB sync limit.`,
        );
      }
      return { config, blob, stampedGeneration };
    });
    // The upload holds no vault lock: a hung server must not take the vault
    // away from every other process on this machine (review 2026-09-03).
    const pushed = await pushBlob(snapshot.config.serverUrl, token, snapshot.blob, snapshot.config.lastVersion, () =>
      touchSyncLock(options.vaultPath),
    );
    const result = { ...pushed, size: vaultSizeReport(snapshot.blob.length, pushed.capBytes ?? MAX_BLOB_BYTES) };
    if (result.ok) {
      await withFileLock(options.vaultPath, () => {
        const latest = loadSyncConfig() ?? snapshot.config;
        saveSyncConfig({
          ...latest,
          lastVersion: result.version,
          lastSyncedAt: new Date().toISOString(),
          // The bytes we uploaded ARE the server's copy now. A local write that
          // landed during the upload simply differs from this hash, reads as
          // "ahead" on the next syncState, and is pushed next.
          lastSha: sha256Hex(snapshot.blob),
          // The generation sealed inside the bytes the server now holds. The
          // next push compares against it to decide whether to bump, and the
          // next pull compares an incoming blob against it to spot a replay.
          lastGeneration: snapshot.stampedGeneration,
        });
      });
    }
    return result;
  }, options.syncLockWaitMs);
}

/** One item a pull would take off this device or undo (ADR 0063 D6). */
export interface PullDropReport {
  /** Live here, and the id does not exist in the pulled vault at all. */
  only_here: Array<{ scope: string; first_line: string }>;
  /** Forgotten here and live in the pulled vault: the pull would bring it back. No text: this device no longer has it. */
  restored_deletes: Array<{ scope: string }>;
  /** Projects whose local head is absent from the pulled vault, by name. */
  projects: string[];
  /** Shared here and not there, or the reverse. Information only, never part of the drop set. */
  scope_marks: Array<{ scope: string; shared_here: boolean; shared_there: boolean }>;
  /** ADR 0102 (0.6): project lifecycle states present/changed locally relative to pulled copy. */
  project_states?: Array<{ scope: string; local_status: string; pulled_status: string | null }>;
  /** ADR 0102 (0.6): local entity links absent from the pulled vault. */
  entity_links?: Array<{ scope: string; subject: string; predicate: string; object: string }>;
  /** ADR 0102 (0.6): live entries whose local temporal fields would be dropped or overwritten. */
  temporal_changes?: Array<{ id: string; scope: string }>;
}

/** True when the pull would remove or undo something this device has. */
export function pullWouldDrop(report: PullDropReport): boolean {
  return (
    report.only_here.length > 0 ||
    report.restored_deletes.length > 0 ||
    report.projects.length > 0 ||
    (report.project_states?.length ?? 0) > 0 ||
    (report.entity_links?.length ?? 0) > 0 ||
    (report.temporal_changes?.length ?? 0) > 0
  );
}

/**
 * The automatic pull refused because the server copy lacks something this
 * device has (D6). Load-bearing for the phone's last-writer-wins re-push.
 */
export class PullWouldDropError extends Error {
  readonly report: PullDropReport;
  constructor(report: PullDropReport) {
    const count = report.only_here.length + report.restored_deletes.length;
    super(
      `The copy on your sync server would remove or undo ${count} item${count === 1 ? '' : 's'} on this device, ` +
        'so it was not pulled automatically. Review what would change with: northkeep sync pull',
    );
    this.name = 'PullWouldDropError';
    this.report = report;
  }
}

/** The server moved after the dry pass the user reviewed; nothing was installed (D6). */
export class RemoteChangedError extends Error {
  constructor() {
    super('The copy on your sync server changed after you reviewed it, so nothing was installed. Review the new report and try again.');
    this.name = 'RemoteChangedError';
  }
}

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim().length > 0) ?? '';
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

/**
 * D6's drop set, from two open vaults. "Live there" is the pulled vault's
 * default list (not forgotten, not superseded), so a revision compaction
 * blanked here is not reported as a delete the pull would undo.
 */
export function computeDropReport(local: Vault, pulled: Vault): PullDropReport {
  const everywhere = new Set(pulled.list({ includeForgotten: true, includeSuperseded: true }).map((e) => e.id));
  const pulledLive = new Map(pulled.list().map((e) => [e.id, e]));
  const report: PullDropReport = { only_here: [], restored_deletes: [], projects: [], scope_marks: [] };
  const projects = new Set<string>();
  const temporalChanges: Array<{ id: string; scope: string }> = [];
  for (const e of local.list()) {
    if (!everywhere.has(e.id)) {
      report.only_here.push({ scope: e.scope, first_line: firstLine(e.content) });
      const project = parseProjectSlug(e.scope);
      if (project !== null && e.type === 'working') projects.add(project);
      continue;
    }
    const there = pulledLive.get(e.id);
    if (
      there &&
      ((e.due_at ?? null) !== (there.due_at ?? null) ||
        (e.expires_at ?? null) !== (there.expires_at ?? null) ||
        (e.review_after ?? null) !== (there.review_after ?? null)) &&
      (e.due_at != null || e.expires_at != null || e.review_after != null)
    ) {
      temporalChanges.push({ id: e.id, scope: e.scope });
    }
  }
  for (const e of local.list({ includeForgotten: true })) {
    if (e.forgotten_at !== null && pulledLive.has(e.id)) report.restored_deletes.push({ scope: e.scope });
  }
  report.projects = [...projects].sort();
  const here = new Set(local.sharedScopes());
  const there = new Set(pulled.sharedScopes());
  for (const scope of [...new Set([...here, ...there])].sort()) {
    if (here.has(scope) !== there.has(scope)) report.scope_marks.push({ scope, shared_here: here.has(scope), shared_there: there.has(scope) });
  }
  const pulledStates = new Map(pulled.listProjectStates().map((s) => [s.scope, s.status]));
  const stateDiffs: NonNullable<PullDropReport['project_states']> = [];
  for (const s of local.listProjectStates()) {
    const thereStatus = pulledStates.get(s.scope) ?? null;
    if (thereStatus !== s.status) {
      stateDiffs.push({ scope: s.scope, local_status: s.status, pulled_status: thereStatus });
    }
  }
  if (stateDiffs.length > 0) report.project_states = stateDiffs;
  const pulledLinkIds = new Set(pulled.listEntityLinks().map((l) => l.id));
  const missingLinks = local
    .listEntityLinks()
    .filter((l) => !pulledLinkIds.has(l.id))
    .map((l) => ({ scope: l.scope, subject: l.subject, predicate: l.predicate, object: l.object }));
  if (missingLinks.length > 0) report.entity_links = missingLinks;
  if (temporalChanges.length > 0) report.temporal_changes = temporalChanges;
  return report;
}

/** Where a manual dry pass keeps the bytes it reported on, and what the server sent with them. */
function holdPaths(vaultPath: string): { blob: string; meta: string } {
  const target = resolveVaultLink(vaultPath);
  return { blob: `${target}.pulled.hold`, meta: `${target}.pulled.hold.json` };
}

function discardHold(vaultPath: string): void {
  const hold = holdPaths(vaultPath);
  fs.rmSync(hold.blob, { force: true });
  fs.rmSync(hold.meta, { force: true });
}

function checkDownload(pulled: { blob: Buffer; sha256: string }): void {
  if (!isVaultBlob(pulled.blob)) {
    throw new Error('Downloaded blob is not a NorthKeep vault (corrupt download or wrong server).');
  }
  // Transport integrity only: the server supplies this sha, so it catches a
  // truncated/corrupted download, NOT a malicious server (which can serve a
  // blob + matching sha). The real defense against a hostile blob is the
  // open-verify below; the sha is a cheap early-out for honest corruption.
  if (pulled.sha256 && sha256Hex(pulled.blob) !== pulled.sha256.toLowerCase()) {
    throw new Error('Downloaded vault failed its integrity check (corrupt download). Nothing was changed.');
  }
}

/**
 * Verify, and (when a local vault exists) prove a downloaded blob opens with
 * our key, then swap it in under the vault lock, keeping the old file as
 * `.nkv.bak`. `refuseDrops` makes the swap refuse with PullWouldDropError
 * when the drop set of exactly these bytes is non-empty (automatic pulls).
 */
async function installBlob(options: {
  vaultPath: string;
  config: SyncConfig;
  pulled: { blob: Buffer; version: number; sha256: string };
  masterKey?: Buffer;
  expectLocalSha?: string;
  keepCopyAt?: string;
  refuseDrops?: boolean;
}): Promise<PullResult> {
  const { pulled, config } = options;
  checkDownload(pulled);

  return withFileLock(options.vaultPath, () => {
    // Everything the swap writes goes beside the REAL file, so a symlinked
    // vault keeps its link (see resolveVaultLink).
    const targetPath = resolveVaultLink(options.vaultPath);
    const tmpPath = `${targetPath}.pulled.tmp`;
    fs.writeFileSync(tmpPath, pulled.blob, { mode: 0o600 });
    const localExists = fs.existsSync(options.vaultPath);
    // The generation sealed in the bytes that end up on disk, recorded in
    // sync.json below. On the localExists path it is read from the temp
    // file AFTER the open-verify (which may migrate it), and that same file
    // is renamed into place, so it is the installed generation exactly.
    let installedGeneration: number | null = null;
    try {
      if (localExists) {
        if (options.expectLocalSha !== undefined) {
          const nowSha = sha256Hex(fs.readFileSync(options.vaultPath));
          if (nowSha !== options.expectLocalSha) throw new LocalChangedError();
        }
        if (!options.masterKey) {
          throw new Error(
            'A local vault exists but no key was provided to verify the pulled vault before replacing it.',
          );
        }
        // Prove the pulled blob opens with our key BEFORE replacing the good vault.
        // Opening a 0.3 pull migrates the temp file and seeds generation 0; that
        // 0 is the compare value. Opening local to read generation does not increment.
        let pulledGen: number;
        let report: PullDropReport | null = null;
        try {
          const pulledVault = Vault.openWithKey(tmpPath, Buffer.from(options.masterKey));
          try {
            pulledGen = pulledVault.getSyncGeneration();
            if (options.refuseDrops) {
              const local = Vault.openWithKey(options.vaultPath, Buffer.from(options.masterKey));
              try {
                report = computeDropReport(local, pulledVault);
              } finally {
                local.close();
              }
            }
          } finally {
            pulledVault.close();
          }
        } catch (err) {
          if (err instanceof VaultAuthError) {
            throw new Error(
              'The pulled vault does not open with your key, so your local vault was not replaced. ' +
                '(Wrong device secret or passphrase, a different account, or a bad download.)',
            );
          }
          if (err instanceof VaultSyncGenerationError) {
            throw new Error('The pulled vault has an invalid sync generation. Local vault was not changed.');
          }
          throw err;
        }
        if (report !== null && pullWouldDrop(report)) throw new PullWouldDropError(report);
        installedGeneration = pulledGen;
        // The replay check compares the incoming blob against the
        // generation of what THIS MACHINE LAST SYNCED, not against the
        // local file's own stamp. That is the question the check exists to
        // answer ("is the server handing me back something older than the
        // copy I already had from it?"), and the local stamp is the wrong
        // yardstick: a machine that stamped a push which never landed sits
        // above every honest blob out there, so comparing to it refused
        // the very pull that would have unwedged it (ADR 0044 fourth
        // review). What this gives up: a `lastGeneration` of null reads as
        // 0 and accepts anything. That is a config written before the
        // field existed, or a machine whose only sync so far was the very
        // first pull on an empty home, which carries no key to read the
        // installed generation with. Either way the next push, or the next
        // pull once a local vault exists to verify against, records a real
        // baseline and the check bites from then on.
        const lastSyncedGeneration = (loadSyncConfig() ?? config).lastGeneration ?? 0;
        if (pulledGen < lastSyncedGeneration) {
          throw new Error(
            'The pulled vault is older than the copy this machine last synced (sync generation). Local vault was not changed.',
          );
        }
        if (options.keepCopyAt) fs.copyFileSync(options.vaultPath, options.keepCopyAt);
        fs.copyFileSync(options.vaultPath, `${targetPath}.bak`);
      }
      fs.renameSync(tmpPath, targetPath);
      if (installedGeneration === null && options.masterKey) {
        // Fresh machine: nothing was verified above, so read the generation
        // back off the installed file. Without a key we cannot, and the
        // baseline stays null (see the replay check).
        try {
          const installed = Vault.openWithKey(options.vaultPath, Buffer.from(options.masterKey));
          try {
            installedGeneration = installed.getSyncGeneration();
          } finally {
            installed.close();
          }
        } catch {
          // The vault is already installed and this read is only a baseline;
          // a key that does not open it leaves the baseline unknown rather
          // than failing a pull that has already succeeded.
          installedGeneration = null;
        }
      }
    } finally {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      // openWithKey above may migrate, and migrate() calls save(), whose
      // writeAtomic leaves a rolling backup beside the TEMP file. Nothing else
      // ever cleans that path up.
      if (fs.existsSync(`${tmpPath}.bak`)) fs.rmSync(`${tmpPath}.bak`, { force: true });
    }

    saveSyncConfig({
      ...(loadSyncConfig() ?? config),
      lastVersion: pulled.version,
      lastSyncedAt: new Date().toISOString(),
      // Hash the file AS IT NOW SITS ON DISK, not `pulled.blob` and not
      // `pulled.sha256`. Two things make the downloaded bytes the wrong answer:
      // the sha comes from the x-sha256 HEADER and is '' when a server omits it,
      // and the open-verify above can MIGRATE the vault (migrate() → save()
      // re-encrypts with a fresh nonce), so the renamed file may legitimately
      // differ from what came over the wire. Either way a stale baseline makes
      // the next syncState() read "edited since sync" and report diverged where
      // behind is correct. Reading it back is authoritative and costs one read.
      lastSha: sha256Hex(fs.readFileSync(options.vaultPath)),
      lastGeneration: installedGeneration,
    });
    return { ok: true, version: pulled.version, wroteVault: true };
  });
}

/**
 * Pull the server's vault and install it locally. CRITICAL SAFETY (ADR 0009):
 * a pull must never destroy a good local vault. The downloaded blob is
 * verified structurally + by transport hash, written to a temp file, and, if
 * a local vault already exists, proven to OPEN with the caller's master key
 * before it is swapped in (the old vault is kept as `.nkv.bak`). On a fresh
 * machine (no local vault) there is nothing to protect, so the verified blob
 * is written directly.
 *
 * The download runs with no vault lock; verification and the swap run under
 * it. `expectLocalSha` lets an automatic pull insist the local file still
 * hashes to what it decided on. `refuseDrops` (every automatic pull, ADR 0063
 * D6) refuses a swap whose drop set is non-empty. A manual pull over an
 * existing vault goes through previewPull and confirmPull instead.
 */
export async function pullVault(options: {
  vaultPath: string;
  deviceSecret: Buffer;
  /** Master key for open-verify when a local vault exists (pass a copy; openWithKey zeroes it). */
  masterKey?: Buffer;
  /** Refuse to replace the local vault unless it still hashes to this (automatic pulls). */
  expectLocalSha?: string;
  /** Where to keep the displaced local vault, written only when the swap happens. */
  keepCopyAt?: string;
  /** Refuse with PullWouldDropError when the pull would remove or undo anything here. */
  refuseDrops?: boolean;
}): Promise<PullResult> {
  const config = requireConfig();
  const { token } = deriveSyncCreds(options.deviceSecret);
  return withSyncLock(options.vaultPath, async () => {
    const pulled = await pullBlob(config.serverUrl, token, () => touchSyncLock(options.vaultPath));
    if (pulled === null) return { ok: false, reason: 'no-remote' };
    return installBlob({ ...options, config, pulled });
  });
}

export type PullPreview =
  | { ok: true; version: number; sha256: string; report: PullDropReport; wouldDrop: boolean }
  | { ok: false; reason: 'no-remote' };

/**
 * D6 dry pass for a manual pull over an existing vault: download, verify, open
 * with the key, compute the drop set, and keep the downloaded bytes (mode
 * 0600) with the server's `x-version` and `x-sha256` and the local file's
 * sha. Installs nothing; confirmPull installs exactly these bytes.
 */
export async function previewPull(options: { vaultPath: string; deviceSecret: Buffer; masterKey: Buffer }): Promise<PullPreview> {
  const config = requireConfig();
  const { token } = deriveSyncCreds(options.deviceSecret);
  return withSyncLock(options.vaultPath, async () => {
    const pulled = await pullBlob(config.serverUrl, token, () => touchSyncLock(options.vaultPath));
    if (pulled === null) return { ok: false, reason: 'no-remote' };
    checkDownload(pulled);
    return withFileLock(options.vaultPath, () => {
      const hold = holdPaths(options.vaultPath);
      const scratch = `${hold.blob}.open`;
      fs.writeFileSync(scratch, pulled.blob, { mode: 0o600 });
      let report: PullDropReport;
      try {
        const pulledVault = Vault.openWithKey(scratch, Buffer.from(options.masterKey));
        try {
          const local = Vault.openWithKey(options.vaultPath, Buffer.from(options.masterKey));
          try {
            report = computeDropReport(local, pulledVault);
          } finally {
            local.close();
          }
        } finally {
          pulledVault.close();
        }
      } catch (err) {
        if (err instanceof VaultAuthError) {
          throw new Error('The pulled vault does not open with your key, so nothing was changed.');
        }
        throw err;
      } finally {
        fs.rmSync(scratch, { force: true });
        fs.rmSync(`${scratch}.bak`, { force: true });
      }
      // The held file is the downloaded bytes, never the opened copy (which may have migrated).
      const sha256 = sha256Hex(pulled.blob);
      fs.writeFileSync(hold.blob, pulled.blob, { mode: 0o600 });
      const localSha = sha256Hex(fs.readFileSync(options.vaultPath));
      fs.writeFileSync(hold.meta, `${JSON.stringify({ version: pulled.version, sha256, local_sha: localSha })}\n`, { mode: 0o600 });
      return { ok: true, version: pulled.version, sha256, report, wouldDrop: pullWouldDrop(report) };
    });
  });
}

/**
 * D6 confirm: re-check the server's status against the dry pass the user
 * reviewed, then install the held bytes (not a new download) through the same
 * checks as any pull. A moved server refuses with RemoteChangedError and
 * discards the hold; a local write since the dry pass refuses with
 * LocalChangedError. `sync.json` records the dry-pass version.
 */
export async function confirmPull(options: {
  vaultPath: string;
  deviceSecret: Buffer;
  masterKey: Buffer;
  /** The dry pass's version and sha256, as the user saw them. */
  version: number;
  sha256: string;
}): Promise<PullResult> {
  const config = requireConfig();
  const { token } = deriveSyncCreds(options.deviceSecret);
  return withSyncLock(options.vaultPath, async () => {
    const hold = holdPaths(options.vaultPath);
    let meta: { version?: unknown; sha256?: unknown; local_sha?: unknown };
    let blob: Buffer;
    try {
      meta = JSON.parse(fs.readFileSync(hold.meta, 'utf8')) as typeof meta;
      blob = fs.readFileSync(hold.blob);
    } catch {
      throw new RemoteChangedError();
    }
    const sha = options.sha256.toLowerCase();
    if (meta.version !== options.version || meta.sha256 !== sha || typeof meta.local_sha !== 'string' || sha256Hex(blob) !== sha) {
      discardHold(options.vaultPath);
      throw new RemoteChangedError();
    }
    const remote = await remoteStatus(config.serverUrl, token);
    const remoteSha = typeof remote?.sha256 === 'string' ? remote.sha256.toLowerCase() : '';
    // A server that reports no sha (older or third-party) is pinned by version alone.
    if (remote === null || remote.version !== options.version || (remoteSha !== '' && remoteSha !== sha)) {
      discardHold(options.vaultPath);
      throw new RemoteChangedError();
    }
    try {
      return await installBlob({
        vaultPath: options.vaultPath,
        config,
        pulled: { blob, version: options.version, sha256: sha },
        masterKey: options.masterKey,
        expectLocalSha: meta.local_sha,
      });
    } finally {
      discardHold(options.vaultPath);
    }
  });
}

/** Compare local state to the server without changing anything. */
/**
 * Where this machine stands against the server.
 *
 * "In sync" means the BYTES MATCH — the local vault file hashes to what the
 * server is holding. It used to mean `config.lastVersion === remote.version`,
 * i.e. "the last version I pushed is still the newest one there", which stayed
 * true forever while the local vault was edited and never pushed. That reported
 * "✓ In sync" over a vault that was weeks ahead of its only backup, which is the
 * one thing this command exists to tell you.
 *
 * Version numbers still decide the DIRECTION once the content differs:
 *   - server advanced past our last push, and we have local edits → diverged
 *   - server advanced past our last push                          → behind
 *   - otherwise                                                    → ahead
 * A byte difference is enough to be "not in sync": the push is cheap, and
 * claiming a match we have not verified is the failure mode we just removed.
 */
export async function syncState(options: {
  vaultPath: string;
  deviceSecret: Buffer;
}): Promise<{
  protocol?: 'v1' | 'v2';
  state: SyncState;
  localVersion: number;
  remoteVersion: number | null;
  /** True when the local file differs from the blob the server holds. */
  localChanged: boolean;
  /**
   * False when this machine has no recorded post-sync hash, so "did WE edit?"
   * could not be answered and was assumed yes. Callers should hedge their
   * wording rather than assert both sides changed.
   */
  baselineKnown: boolean;
  /** sha256 of the local file as read for this answer (null when there is none). An automatic pull passes it back as expectLocalSha. */
  localSha: string | null;
  /** The server's sha256 as reported by /api/status (lowercased), null when absent. */
  remoteSha: string | null;
  /** ADR 0067 D4: the local file against the sync cap; null when there is no local file. */
  size: VaultSizeReport | null;
}> {
  const config = loadSyncConfig();
  if (!config) {
    return { state: 'no-config', localVersion: 0, remoteVersion: null, localChanged: false, baselineKnown: true, localSha: null, remoteSha: null, size: null };
  }
  const { accountId, token } = deriveSyncCreds(options.deviceSecret);
  const localExists = fs.existsSync(options.vaultPath);
  if (config.protocol === 'v2' && isAutoSyncVault(options.vaultPath)) {
    const v2 = await v2GetStatus({ serverUrl: config.serverUrl, token }, accountId);
    if (!localExists) {
      return {
        protocol: 'v2',
        state: 'no-local',
        localVersion: config.lastVersion,
        remoteVersion: v2.latest_seq,
        localChanged: false,
        baselineKnown: true,
        localSha: null,
        remoteSha: null,
        size: null,
      };
    }
    const localBytes = fs.readFileSync(options.vaultPath);
    const localSha = createHash('sha256').update(localBytes).digest('hex');
    const size = vaultSizeReport(localBytes.length, effectiveCap(v2.cap_bytes));
    const localChanged = config.lastSha === null || localSha !== config.lastSha;
    const localVersion = config.lastVersion;
    const remoteVersion = v2.latest_seq;
    const state: SyncState =
      remoteVersion === localVersion && !localChanged
        ? 'in-sync'
        : remoteVersion > localVersion && localChanged
          ? 'diverged'
          : remoteVersion > localVersion
            ? 'behind'
            : 'ahead';
    return {
      protocol: 'v2',
      state,
      localVersion,
      remoteVersion,
      localChanged,
      baselineKnown: config.lastSha !== null,
      localSha,
      remoteSha: null,
      size,
    };
  }
  const remote = await remoteStatus(config.serverUrl, token);
  if (remote === null) {
    const local = localExists ? fs.readFileSync(options.vaultPath) : null;
    return {
      state: localExists ? 'no-remote' : 'no-config',
      localVersion: config.lastVersion,
      remoteVersion: null,
      localChanged: localExists,
      baselineKnown: config.lastSha !== null,
      localSha: local ? createHash('sha256').update(local).digest('hex') : null,
      remoteSha: null,
      size: local ? vaultSizeReport(local.length) : null,
    };
  }
  if (!localExists) {
    return {
      state: 'no-local',
      localVersion: config.lastVersion,
      remoteVersion: remote.version,
      localChanged: false,
      baselineKnown: true,
      localSha: null,
      remoteSha: typeof remote.sha256 === 'string' ? remote.sha256.toLowerCase() : null,
      size: null,
    };
  }

  // A server that does not report sha256 (an older or third-party one — ours
  // has always sent it, apps/sync-server/src/handler.ts) leaves us unable to
  // compare bytes at all. Fall back to the version comparison instead of
  // treating "no hash" as "different", which would pin such a server to
  // ahead/diverged forever and never say in-sync again.
  const remoteShaRaw = typeof remote.sha256 === 'string' ? remote.sha256.toLowerCase() : '';
  const remoteSha = /^[0-9a-f]{64}$/.test(remoteShaRaw) ? remoteShaRaw : null;
  const localBytes = fs.readFileSync(options.vaultPath);
  const localSha = createHash('sha256').update(localBytes).digest('hex');
  const size = vaultSizeReport(localBytes.length, effectiveCap(remote.cap_bytes));
  const serverAdvanced = remote.version > config.lastVersion;
  // Did WE edit since our own last sync? A config written before lastSha
  // existed cannot prove the file is untouched, so it counts as edited: the
  // safe error is offering a merge that turns out to be unnecessary, not a
  // plain pull that buries local work.
  const editedSinceSync = config.lastSha === null || localSha !== config.lastSha;

  if (remoteSha === null) {
    // No remote hash to compare bytes against, so decide from OUR baseline
    // alone. The old fallback compared versions only and reported "behind,
    // unchanged" for an edited vault, which let an automatic pull bury the
    // edit (adversarial review 2026-09-03, C1b/C6e). Edited means never
    // behind: ahead, or diverged once the server has moved too.
    const state: SyncState = editedSinceSync
      ? serverAdvanced
        ? 'diverged'
        : 'ahead'
      : serverAdvanced
        ? 'behind'
        : 'in-sync';
    return {
      state,
      localVersion: config.lastVersion,
      remoteVersion: remote.version,
      localChanged: editedSinceSync || serverAdvanced,
      baselineKnown: config.lastSha !== null,
      localSha,
      remoteSha: null,
      size,
    };
  }

  const localChanged = localSha !== remoteSha;

  const state: SyncState = !localChanged
    ? 'in-sync'
    : serverAdvanced
      ? editedSinceSync
        ? 'diverged'
        : 'behind'
      : 'ahead';
  return {
    state,
    localVersion: config.lastVersion,
    remoteVersion: remote.version,
    localChanged,
    baselineKnown: config.lastSha !== null,
    localSha,
    remoteSha,
    size,
  };
}

// --- billing (M5b) ---

/** This account's subscription status on the configured server. */
export async function subscriptionStatus(options: { deviceSecret: Buffer; serverUrl?: string }): Promise<SubscriptionStatus> {
  const serverUrl = options.serverUrl ?? requireConfig().serverUrl;
  const { token } = deriveSyncCreds(options.deviceSecret);
  const res = await fetch(`${serverUrl}/api/subscription`, {
    headers: authHeaders(token),
    redirect: 'error',
    signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
  });
  // 404 = this server has no billing route (self-host / open); billing is off.
  if (res.status === 404) return { billing: false, active: false, status: null, currentPeriodEnd: null };
  await throwIfDeleted(res);
  if (!res.ok) throw new Error(`Sync server returned HTTP ${res.status} on subscription.`);
  const b = (await res.json()) as {
    active: boolean;
    status: string | null;
    current_period_end: number | null;
    web?: { may_bill?: boolean };
    apple?: { paid?: boolean; may_bill?: boolean; renews?: boolean | null; refunded?: boolean };
  };
  const appleBills = b.apple?.may_bill === true;
  const webBills = b.web?.may_bill === true;
  return {
    billing: true,
    active: b.active,
    status: b.status,
    currentPeriodEnd: b.current_period_end,
    // A cancelled Apple subscription stays paid to the end of its month; it will not charge again.
    twoSellers: webBills && appleBills && b.apple?.renews !== false,
    ...(appleBills && !webBills && b.apple?.paid !== true
      ? { appleProblem: b.apple?.refunded === true ? ('refunded' as const) : ('payment' as const) }
      : {}),
  };
}

/** A Stripe-hosted Checkout URL for this account to subscribe. Open it in a browser. */
export async function checkoutUrl(options: { deviceSecret: Buffer }): Promise<string> {
  const config = requireConfig();
  const { token } = deriveSyncCreds(options.deviceSecret);
  const res = await fetch(`${config.serverUrl}/api/checkout`, {
    method: 'POST',
    headers: authHeaders(token),
    redirect: 'error',
    signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
  });
  if (res.status === 404) throw new Error('This sync server does not offer subscriptions (billing is off).');
  if (res.status === 409) throw new AlreadySubscribedError();
  await throwIfDeleted(res);
  if (!res.ok) throw new Error(`Sync server returned HTTP ${res.status} on checkout.`);
  const b = (await res.json()) as { url?: string };
  if (!b.url) throw new Error('Sync server did not return a checkout URL.');
  return b.url;
}

/** A Stripe billing-portal URL to manage/cancel, or null if there's no subscription. */
export async function portalUrl(options: { deviceSecret: Buffer; serverUrl?: string }): Promise<string | null> {
  const serverUrl = options.serverUrl ?? requireConfig().serverUrl;
  const { token } = deriveSyncCreds(options.deviceSecret);
  const res = await fetch(`${serverUrl}/api/portal`, {
    method: 'POST',
    headers: authHeaders(token),
    redirect: 'error',
    signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
  });
  if (res.status === 404) return null; // no subscription to manage, or billing off
  await throwIfDeleted(res);
  if (!res.ok) throw new Error(`Sync server returned HTTP ${res.status} on portal.`);
  const b = (await res.json()) as { url?: string };
  return b.url ?? null;
}
