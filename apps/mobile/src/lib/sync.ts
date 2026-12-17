import { fetch } from 'expo/fetch';
import * as Crypto from 'expo-crypto';
import { Vault, VaultAuthError, VaultSyncGenerationError, getPlatform } from '@northkeep/core';
import {
  MAX_BLOB_BYTES,
  SINGLE_REQUEST_MAX,
  SubscriptionRequiredError,
  UpgradeRequiredError,
  deriveSyncCreds,
  describeVaultSize,
  throwIfDeleted,
  vaultSizeReport,
} from '@northkeep/sync';
import { createDeadline, type DeadlineScope } from './deadline';
import { autoPullBakPath, deleteIfExists, pulledTmpPath } from './paths';
import { partsStatusOf, pullPartsMobile, pushPartsMobile, type PartsResponse, type PartsTransport } from './sync-parts';
import { loadSyncBaseline, saveLocalDirty, savePendingStampSha, saveSyncBaseline } from './secure-store';
import { localBytesMoved, nextPushGenerationWithPending, pulledBlobIsReplay } from './sync-flow';
import { vaultGate } from './vault-gate';


const BLOB_TIMEOUT_MS = 120_000;

const STALLED_MESSAGE = 'The sync server stopped responding partway through. Nothing was changed.';

/** See src/lib/deadline.ts for why a timeout here must be RACED, not just armed. */
const deadlineScope = (): DeadlineScope => createDeadline(BLOB_TIMEOUT_MS, STALLED_MESSAGE);

/** expo/fetch, one fresh deadline per request, and the device digest, for the parts transfers (ADR 0078). */
const partsTransport: PartsTransport = {
  fetch: (url, init) => fetch(url, init) as Promise<PartsResponse>,
  deadline: deadlineScope,
  sha256Hex: (bytes) => sha256Hex(bytes),
};

const NKV_MAGIC = 'NKV1';
const NKV_HEADER_LENGTH = 52;

export type MobilePullResult =
  | { ok: true; version: number; wroteVault: boolean; sha256: string }
  | { ok: false; reason: 'no-remote' };

export interface MobilePushResult {
  ok: boolean;
  version: number;
  conflict: boolean;
  sha256?: string;
  generation?: number;
}

export class LocalChangedError extends Error {
  constructor() {
    super('The vault changed while the download ran, so it was not replaced.');
    this.name = 'LocalChangedError';
  }
}

export interface VerifiedRemoteBlob {
  blob: Buffer;
  version: number;
}

function isVaultBlob(blob: Buffer): boolean {
  // Buffer.compare (static) instead of subarray().equals(): on Hermes the Buffer
  // polyfill's subarray returns a plain Uint8Array (no Symbol.species), which has
  // no .equals — calling it threw a TypeError that the error classifier then
  // reported as "could not reach the sync server". Same fix as vault.ts:158.
  // Buffer.compare accepts Uint8Array; identical on Node.
  return (
    blob.length >= NKV_HEADER_LENGTH &&
    Buffer.compare(blob.subarray(0, 4), Buffer.from(NKV_MAGIC, 'ascii')) === 0
  );
}

export async function hashVaultFile(vaultPath: string): Promise<string | null> {
  const platform = getPlatform();
  if (!platform.storage.exists(vaultPath)) return null;
  return sha256Hex(platform.storage.readBytes(vaultPath));
}

export async function hashBytes(bytes: Buffer): Promise<string> {
  return sha256Hex(bytes);
}

async function sha256Hex(bytes: Buffer): Promise<string> {
  // MUST be a plain Uint8Array, not an ArrayBuffer and not a Metro Buffer.
  //
  // expo-crypto's `digest()` shim falls back to the native
  // `ExpoCrypto.digest(algorithm, output, data)` when `digestAsync` is absent,
  // and that 3rd argument is resolved by ExpoModulesCore's DynamicTypedArrayType
  // — which accepts a TYPED ARRAY and rejects a bare ArrayBuffer:
  //   NotTypedArrayException: Given argument is not an instance of TypedArray
  // The declared TS type is `BufferSource` (ArrayBuffer included), so this
  // compiles cleanly and only fails on device. A Metro Buffer is no good either
  // (its subclass breaks JSI arg conversion), hence a fresh plain array.
  //
  // `new Uint8Array(bytes)` COPIES rather than viewing `bytes.buffer`, and that
  // is deliberate: a view inherits `ArrayBufferLike` (possibly SharedArrayBuffer),
  // which does not satisfy `BufferSource` and is what pushed the original author
  // into the `.slice() as ArrayBuffer` cast that caused this bug. The copy is a
  // few hundred KB once per transfer, against a network round trip.
  const view = new Uint8Array(bytes);
  const digest = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, view);
  return Buffer.from(new Uint8Array(digest)).toString('hex');
}

export interface RemoteStatusMobile {
  version: number;
  sha256: string;
}

export async function fetchRemoteStatus(options: {
  serverUrl: string;
  deviceSecretHex: string;
}): Promise<RemoteStatusMobile | null> {
  const { token } = deriveSyncCreds(Buffer.from(options.deviceSecretHex, 'hex'));
  const serverUrl = options.serverUrl.replace(/\/+$/, '');
  const deadline = deadlineScope();
  try {
    const res = await deadline.race(
      fetch(`${serverUrl}/api/status`, {
        headers: { authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: deadline.signal,
      }),
    );
    if (res.status === 404) return null;
    if (res.status === 402) throw new SubscriptionRequiredError();
    if (res.status === 426) throw new UpgradeRequiredError('This account has migrated to v2 delta sync. Update NorthKeep to sync.');
    await deadline.race(throwIfDeleted(res));
    if (!res.ok) throw new Error(`Sync server returned HTTP ${res.status} on status.`);
    const body = (await deadline.race(res.json())) as { version?: unknown; sha256?: unknown };
    const version = typeof body.version === 'number' && Number.isInteger(body.version) ? body.version : 0;
    const sha256 = typeof body.sha256 === 'string' ? body.sha256 : '';
    return { version, sha256 };
  } finally {
    deadline.done();
  }
}

export async function fetchRemoteBlob(options: {
  serverUrl: string;
  deviceSecretHex: string;
}): Promise<VerifiedRemoteBlob | null> {
  const { token } = deriveSyncCreds(Buffer.from(options.deviceSecretHex, 'hex'));
  const serverUrl = options.serverUrl.replace(/\/+$/, '');

  for (let attempt = 0; attempt < 3; attempt++) {
    const single = await fetchSingleBlob(serverUrl, token);
    if (single === null) return null;
    if (single !== 'in-parts') return single;
    const status = await fetchStatusBody(serverUrl, token);
    if (status === null) return null;
    const parts = partsStatusOf(status);
    if (parts === null) continue;
    const pulled = await pullPartsMobile(partsTransport, serverUrl, token, parts);
    if (pulled === null) continue;
    if (!isVaultBlob(pulled.blob)) {
      throw new Error('Downloaded data is not a NorthKeep vault (corrupt download or wrong server).');
    }
    return pulled;
  }
  throw new Error('The server copy kept changing during the download. Nothing was changed; sync again.');
}

async function fetchStatusBody(serverUrl: string, token: string): Promise<Record<string, unknown> | null> {
  const deadline = deadlineScope();
  try {
    const res = await deadline.race(
      fetch(`${serverUrl}/api/status`, {
        headers: { authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: deadline.signal,
      }),
    );
    if (res.status === 404) return null;
    if (res.status === 402) throw new SubscriptionRequiredError();
    if (res.status === 426) throw new UpgradeRequiredError('This account has migrated to v2 delta sync. Update NorthKeep to sync.');
    await deadline.race(throwIfDeleted(res));
    if (!res.ok) throw new Error(`Sync server returned HTTP ${res.status} on status.`);
    return (await deadline.race(res.json())) as Record<string, unknown>;
  } finally {
    deadline.done();
  }
}

async function fetchSingleBlob(serverUrl: string, token: string): Promise<VerifiedRemoteBlob | 'in-parts' | null> {
  const deadline = deadlineScope();
  try {
    const res = await deadline.race(
      fetch(`${serverUrl}/api/blob`, {
        headers: { authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: deadline.signal,
      }),
    );
    if (res.status === 404) return null;
    if (res.status === 409) return 'in-parts';
    if (res.status === 402) throw new SubscriptionRequiredError();
    if (res.status === 426) throw new UpgradeRequiredError('This account has migrated to v2 delta sync. Update NorthKeep to sync.');
    await deadline.race(throwIfDeleted(res));
    if (!res.ok) throw new Error(`Sync server returned HTTP ${res.status} on pull.`);

    const blob = Buffer.from(await deadline.race(res.arrayBuffer()));
    if (blob.length > MAX_BLOB_BYTES) {
      throw new Error('Downloaded vault exceeds the sync size limit. Nothing was changed.');
    }
    if (!isVaultBlob(blob)) {
      throw new Error('Downloaded data is not a NorthKeep vault (corrupt download or wrong server).');
    }
    const claimedSha = (res.headers.get('x-sha256') ?? '').toLowerCase();
    if (claimedSha && (await sha256Hex(blob)) !== claimedSha) {
      throw new Error('Downloaded vault failed its integrity check. Nothing was changed.');
    }
    const version = Number(res.headers.get('x-version') ?? '0');
    return { blob, version };
  } finally {
    deadline.done();
  }
}

export type BlobOpenVerify =
  | { ok: true; syncGeneration: number }
  | { ok: false };

export function verifyBlobOpensWithKey(blob: Buffer, masterKey: Buffer): BlobOpenVerify {
  const platform = getPlatform();
  const tmp = pulledTmpPath();
  try {
    platform.storage.writeAtomic(tmp, blob);
    try {
      const vault = Vault.openWithKey(tmp, Buffer.from(masterKey), platform);
      try {
        return { ok: true, syncGeneration: vault.getSyncGeneration() };
      } finally {
        vault.close();
      }
    } catch (err) {
      if (err instanceof VaultAuthError) return { ok: false };
      throw err;
    }
  } finally {
    deleteIfExists(tmp);
    deleteIfExists(`${tmp}.bak`);
  }
}

export async function pullVaultMobile(options: {
  serverUrl: string;
  deviceSecretHex: string;
  vaultPath: string;
  masterKey?: Buffer;
  expectLocalSha?: string;
  afterInstall?: (installed: { version: number; sha256: string }) => Promise<void> | void;
  keepDisplacedCopy?: boolean;
}): Promise<MobilePullResult> {
  const platform = getPlatform();
  const remote = await fetchRemoteBlob(options);
  if (remote === null) return { ok: false, reason: 'no-remote' };

  return vaultGate.run(async () => installPulledBlob(options, remote));
}

async function installPulledBlob(
  options: {
    vaultPath: string;
    masterKey?: Buffer;
    expectLocalSha?: string;
    afterInstall?: (installed: { version: number; sha256: string }) => Promise<void> | void;
    keepDisplacedCopy?: boolean;
  },
  remote: VerifiedRemoteBlob,
): Promise<MobilePullResult> {
  const platform = getPlatform();
  const localExists = platform.storage.exists(options.vaultPath);
  let installedGeneration: number | null = null;
  if (localExists) {
    if (!options.masterKey) {
      throw new Error('Unlock the vault before pulling, so the download can be verified against your key.');
    }
    let opened: BlobOpenVerify;
    try {
      opened = verifyBlobOpensWithKey(remote.blob, options.masterKey);
    } catch (err) {
      if (err instanceof VaultSyncGenerationError) {
        throw new Error('The pulled vault has an invalid sync generation. Local vault was not changed.');
      }
      throw err;
    }
    if (!opened.ok) {
      throw new Error(
        'The pulled vault does not open with your key, so your local vault was not replaced. ' +
          '(Wrong device secret or passphrase, a different account, or a bad download.)',
      );
    }
    installedGeneration = opened.syncGeneration;
    if (pulledBlobIsReplay(opened.syncGeneration, (await loadSyncBaseline())?.generation ?? null)) {
      throw new Error(
        'The pulled vault is older than the copy this phone last synced (sync generation). ' +
          'Local vault was not changed.',
      );
    }
  } else if (options.masterKey) {
    try {
      const opened = verifyBlobOpensWithKey(remote.blob, options.masterKey);
      if (opened.ok) installedGeneration = opened.syncGeneration;
    } catch {
      installedGeneration = null;
    }
  }
  if (localExists && localBytesMoved(options.expectLocalSha, await hashVaultFile(options.vaultPath))) {
    throw new LocalChangedError();
  }
  if (options.keepDisplacedCopy && localExists) {
    try {
      platform.storage.writeAtomic(autoPullBakPath(options.vaultPath), platform.storage.readBytes(options.vaultPath));
    } catch {
    }
  }
  platform.storage.writeAtomic(options.vaultPath, remote.blob);
  const installed = { version: remote.version, sha256: await sha256Hex(remote.blob) };
  await saveLocalDirty(false);
  await saveSyncBaseline({
    version: installed.version,
    sha: installed.sha256,
    generation: installedGeneration,
    pendingStampSha: null,
  });
  await options.afterInstall?.(installed);
  return { ok: true, version: installed.version, wroteVault: true, sha256: installed.sha256 };
}

export interface PreparedPush {
  /**
   * The exact body to PUT. `Uint8Array<ArrayBuffer>` (not the default
   * `ArrayBufferLike`) because fetch's BodyInit rejects a view that might sit
   * on a SharedArrayBuffer; the copy below is what guarantees it does not.
   */
  body: Uint8Array<ArrayBuffer>;
  sha256: string;
  generation?: number;
  baseVersion: number;
}

export async function preparePushMobile(options: {
  vaultPath: string;
  baseVersion: number;
  masterKey: Buffer;
  skipGenerationBump?: boolean;
}): Promise<PreparedPush> {
  return vaultGate.run(async () => {
    const platform = getPlatform();
    if (!platform.storage.exists(options.vaultPath)) {
      throw new Error('No local vault to push. Unlock or import a vault first.');
    }
    let stampedGeneration: number | undefined;
    let lastSyncGeneration: number | null = null;
    if (!options.skipGenerationBump) {
      const baseline = await loadSyncBaseline();
      lastSyncGeneration = baseline?.generation ?? null;
      const preStampSha = await hashVaultFile(options.vaultPath);
      const vault = Vault.openWithKey(options.vaultPath, Buffer.from(options.masterKey), platform);
      try {
        const next = nextPushGenerationWithPending({
          currentStamp: vault.getSyncGeneration(),
          lastSyncGeneration,
          currentSha: preStampSha,
          pendingStampSha: baseline?.pendingStampSha ?? null,
        });
        if (next !== null) {
          vault.setSyncGeneration(next);
          vault.save();
        }
        stampedGeneration = vault.getSyncGeneration();
      } finally {
        vault.close();
      }
    }
    const blob = platform.storage.readBytes(options.vaultPath);
    if (!isVaultBlob(blob)) throw new Error('Local vault file is not a NorthKeep vault.');
    if (blob.length > MAX_BLOB_BYTES) {
      throw new Error(describeVaultSize(vaultSizeReport(blob.length)).join(' '));
    }
    const sha256 = await sha256Hex(blob);
    if (!options.skipGenerationBump && lastSyncGeneration === null) await savePendingStampSha(sha256);
    return {
      // A plain Uint8Array, for the same reason sha256Hex uses one: expo/fetch
      // normalizes the body in JS (an ArrayBuffer body is wrapped as a
      // Uint8Array before it reaches native), so this is the form native
      // actually receives. A previous comment claimed expo/fetch REQUIRED an
      // ArrayBuffer; it was wrong, and that cast was the bug that broke pull.
      body: new Uint8Array(blob),
      sha256,
      generation: stampedGeneration,
      baseVersion: options.baseVersion,
    };
  });
}

export async function uploadPreparedMobile(options: {
  serverUrl: string;
  deviceSecretHex: string;
  prepared: PreparedPush;
}): Promise<MobilePushResult> {
  const { token } = deriveSyncCreds(Buffer.from(options.deviceSecretHex, 'hex'));
  const serverUrl = options.serverUrl.replace(/\/+$/, '');
  const { body, sha256: uploadedSha, generation, baseVersion } = options.prepared;
  if (body.length > SINGLE_REQUEST_MAX) {
    const result = await pushPartsMobile(partsTransport, serverUrl, token, body, baseVersion, uploadedSha);
    return result.ok ? { ...result, sha256: uploadedSha, generation } : result;
  }

  const deadline = deadlineScope();
  try {
    const res = await deadline.race(
      fetch(`${serverUrl}/api/blob`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/octet-stream',
          'x-base-version': String(baseVersion),
        },
        body,
        redirect: 'error',
        signal: deadline.signal,
      }),
    );
    if (res.status === 409) {
      const conflictBody = (await deadline.race(res.json().catch(() => ({})))) as { version?: number };
      return { ok: false, conflict: true, version: conflictBody.version ?? baseVersion };
    }
    if (res.status === 402) throw new SubscriptionRequiredError();
    if (res.status === 426) throw new UpgradeRequiredError('This account has migrated to v2 delta sync. Update NorthKeep to sync.');
    await deadline.race(throwIfDeleted(res));
    if (!res.ok) throw new Error(`Sync server returned HTTP ${res.status} on push.`);
    const okBody = (await deadline.race(res.json())) as { version: number };
    return { ok: true, conflict: false, version: okBody.version, sha256: uploadedSha, generation };
  } finally {
    deadline.done();
  }
}

export async function pushVaultMobile(options: {
  serverUrl: string;
  deviceSecretHex: string;
  vaultPath: string;
  baseVersion: number;
  masterKey: Buffer;
  skipGenerationBump?: boolean;
}): Promise<MobilePushResult> {
  const prepared = await preparePushMobile({
    vaultPath: options.vaultPath,
    baseVersion: options.baseVersion,
    masterKey: options.masterKey,
    skipGenerationBump: options.skipGenerationBump,
  });
  return uploadPreparedMobile({
    serverUrl: options.serverUrl,
    deviceSecretHex: options.deviceSecretHex,
    prepared,
  });
}

export function conflictBakPath(vaultPath: string): string {
  return `${vaultPath}.conflict.bak`;
}

export function stashRecoverableBak(vaultPath: string, blob: Buffer): void {
  getPlatform().storage.writeAtomic(conflictBakPath(vaultPath), blob);
}
