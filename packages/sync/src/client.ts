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


const NKV_MAGIC = Buffer.from('NKV1', 'ascii');
const NKV_HEADER_LENGTH = 52;
const STATUS_TIMEOUT_MS = 15_000;
const BLOB_TIMEOUT_MS = 120_000;
export { MAX_BLOB_BYTES };

export class SubscriptionRequiredError extends Error {
  constructor() {
    super('This sync server requires a $10/month subscription. Run "northkeep sync subscribe".');
    this.name = 'SubscriptionRequiredError';
  }
}

export class AlreadySubscribedError extends Error {
  constructor() {
    super('This account already has a subscription. Manage it: northkeep sync billing');
    this.name = 'AlreadySubscribedError';
  }
}

export interface SubscriptionStatus {
  billing: boolean;
  active: boolean;
  status: string | null;
  currentPeriodEnd: number | null;
  twoSellers?: boolean;
  appleProblem?: 'refunded' | 'payment';
}

export interface RemoteStatus {
  version: number;
  sha256: string;
  size: number;
  updatedAt: string;
  cap_bytes?: number;
  part_bytes?: number;
  upload_id?: string | null;
  parts?: number;
}

export class UploadReplacedError extends Error {
  constructor() {
    super('Another device started syncing at the same moment. Nothing was changed; sync again.');
    this.name = 'UploadReplacedError';
  }
}

type Progress = () => void;

export interface PushResult {
  ok: boolean;
  version: number;
  conflict: boolean;
  capBytes?: number;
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

function isVaultBlob(blob: Buffer): boolean {
  return blob.length >= NKV_HEADER_LENGTH && Buffer.compare(blob.subarray(0, 4), NKV_MAGIC) === 0;
}


export const SYNC_LOCK_STALE_MS = BLOB_TIMEOUT_MS + 60_000;
export const SYNC_LOCK_TIMEOUT_MS = SYNC_LOCK_STALE_MS + 30_000;

export class SyncBusyError extends Error {
  constructor() {
    super('Another NorthKeep process is syncing this vault right now.');
    this.name = 'SyncBusyError';
  }
}

function touchSyncLock(vaultPath: string): void {
  const now = new Date();
  try {
    fs.utimesSync(`${vaultPath}.sync.lock`, now, now);
  } catch {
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

export class LocalChangedError extends Error {
  constructor() {
    super('The local vault changed while the download ran, so it was not replaced.');
    this.name = 'LocalChangedError';
  }
}

export async function pushVault(options: {
  vaultPath: string;
  deviceSecret: Buffer;
  masterKey: Buffer;
  syncLockWaitMs?: number;
}): Promise<PushResult> {
  const { token } = deriveSyncCreds(options.deviceSecret);
  return withSyncLock(options.vaultPath, async () => {
    const snapshot = await withFileLock(options.vaultPath, () => {
      const config = requireConfig();
      if (!fs.existsSync(options.vaultPath)) {
        throw new Error('No local vault to push. Run "northkeep init" first.');
      }
      let stampedGeneration: number;
      const vault = Vault.openWithKey(options.vaultPath, Buffer.from(options.masterKey));
      try {
        const current = vault.getSyncGeneration();
        const last = config.lastGeneration;
        if (last === null) {
          vault.bumpSyncGeneration();
          vault.save();
        } else if (current <= last) {
          vault.setSyncGeneration(last + 1);
          vault.save();
        } else if (vault.hasLegacyEmbeddingsTable()) {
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
          lastSha: sha256Hex(snapshot.blob),
          lastGeneration: snapshot.stampedGeneration,
        });
      });
    }
    return result;
  }, options.syncLockWaitMs);
}

export interface PullDropReport {
  only_here: Array<{ scope: string; first_line: string }>;
  restored_deletes: Array<{ scope: string }>;
  projects: string[];
  scope_marks: Array<{ scope: string; shared_here: boolean; shared_there: boolean }>;
  project_states?: Array<{ scope: string; local_status: string; pulled_status: string | null }>;
  entity_links?: Array<{ scope: string; subject: string; predicate: string; object: string }>;
  temporal_changes?: Array<{ id: string; scope: string }>;
}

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
  if (pulled.sha256 && sha256Hex(pulled.blob) !== pulled.sha256.toLowerCase()) {
    throw new Error('Downloaded vault failed its integrity check (corrupt download). Nothing was changed.');
  }
}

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
    const targetPath = resolveVaultLink(options.vaultPath);
    const tmpPath = `${targetPath}.pulled.tmp`;
    fs.writeFileSync(tmpPath, pulled.blob, { mode: 0o600 });
    const localExists = fs.existsSync(options.vaultPath);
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
        try {
          const installed = Vault.openWithKey(options.vaultPath, Buffer.from(options.masterKey));
          try {
            installedGeneration = installed.getSyncGeneration();
          } finally {
            installed.close();
          }
        } catch {
          installedGeneration = null;
        }
      }
    } finally {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      if (fs.existsSync(`${tmpPath}.bak`)) fs.rmSync(`${tmpPath}.bak`, { force: true });
    }

    saveSyncConfig({
      ...(loadSyncConfig() ?? config),
      lastVersion: pulled.version,
      lastSyncedAt: new Date().toISOString(),
      lastSha: sha256Hex(fs.readFileSync(options.vaultPath)),
      lastGeneration: installedGeneration,
    });
    return { ok: true, version: pulled.version, wroteVault: true };
  });
}

export async function pullVault(options: {
  vaultPath: string;
  deviceSecret: Buffer;
  masterKey?: Buffer;
  expectLocalSha?: string;
  keepCopyAt?: string;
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
      const sha256 = sha256Hex(pulled.blob);
      fs.writeFileSync(hold.blob, pulled.blob, { mode: 0o600 });
      const localSha = sha256Hex(fs.readFileSync(options.vaultPath));
      fs.writeFileSync(hold.meta, `${JSON.stringify({ version: pulled.version, sha256, local_sha: localSha })}\n`, { mode: 0o600 });
      return { ok: true, version: pulled.version, sha256, report, wouldDrop: pullWouldDrop(report) };
    });
  });
}

export async function confirmPull(options: {
  vaultPath: string;
  deviceSecret: Buffer;
  masterKey: Buffer;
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

export async function syncState(options: {
  vaultPath: string;
  deviceSecret: Buffer;
}): Promise<{
  protocol?: 'v1' | 'v2';
  state: SyncState;
  localVersion: number;
  remoteVersion: number | null;
  localChanged: boolean;
  baselineKnown: boolean;
  localSha: string | null;
  remoteSha: string | null;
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

  const remoteShaRaw = typeof remote.sha256 === 'string' ? remote.sha256.toLowerCase() : '';
  const remoteSha = /^[0-9a-f]{64}$/.test(remoteShaRaw) ? remoteShaRaw : null;
  const localBytes = fs.readFileSync(options.vaultPath);
  const localSha = createHash('sha256').update(localBytes).digest('hex');
  const size = vaultSizeReport(localBytes.length, effectiveCap(remote.cap_bytes));
  const serverAdvanced = remote.version > config.lastVersion;
  const editedSinceSync = config.lastSha === null || localSha !== config.lastSha;

  if (remoteSha === null) {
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


export async function subscriptionStatus(options: { deviceSecret: Buffer; serverUrl?: string }): Promise<SubscriptionStatus> {
  const serverUrl = options.serverUrl ?? requireConfig().serverUrl;
  const { token } = deriveSyncCreds(options.deviceSecret);
  const res = await fetch(`${serverUrl}/api/subscription`, {
    headers: authHeaders(token),
    redirect: 'error',
    signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
  });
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
    twoSellers: webBills && appleBills && b.apple?.renews !== false,
    ...(appleBills && !webBills && b.apple?.paid !== true
      ? { appleProblem: b.apple?.refunded === true ? ('refunded' as const) : ('payment' as const) }
      : {}),
  };
}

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

export async function portalUrl(options: { deviceSecret: Buffer; serverUrl?: string }): Promise<string | null> {
  const serverUrl = options.serverUrl ?? requireConfig().serverUrl;
  const { token } = deriveSyncCreds(options.deviceSecret);
  const res = await fetch(`${serverUrl}/api/portal`, {
    method: 'POST',
    headers: authHeaders(token),
    redirect: 'error',
    signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  await throwIfDeleted(res);
  if (!res.ok) throw new Error(`Sync server returned HTTP ${res.status} on portal.`);
  const b = (await res.json()) as { url?: string };
  return b.url ?? null;
}
