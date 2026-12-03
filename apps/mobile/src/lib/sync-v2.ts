/**
 * Expo / Hermes runtime bindings for Delta Sync (v2).
 * Uses expo/fetch raced against createDeadline (so stalled reads reject
 * reliably on iOS) and pure-JS @noble/hashes SHA-256 (avoiding node:crypto).
 */
import { fetch } from 'expo/fetch';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { memzero, type Vault } from '@northkeep/core';
import { createDeadline } from './deadline';
import {
  adoptV2FromServerMobile,
  bootstrapFreshV2VaultMobile,
  isVaultOnV2,
  syncMobileV2OnVault,
  upgradeLocalVaultToV2Mobile,
  type MobileV2BootstrapResult,
  type MobileV2SyncResult,
} from './sync-v2-core';

const V2_TIMEOUT_MS = 120_000;
const STALLED_MESSAGE = 'The sync server stopped responding partway through. Nothing was changed.';

export { isVaultOnV2 };
export type { MobileV2BootstrapResult, MobileV2SyncResult };

export function mobileV2Sha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

/**
 * Wraps expo/fetch so response.text() / response.arrayBuffer() are raced
 * against our explicit deadline timer (matching sync.ts / deadline.ts).
 */
export function createMobileV2Fetch(timeoutMs = V2_TIMEOUT_MS): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const reqDeadline = createDeadline(timeoutMs, STALLED_MESSAGE);
    let res: Awaited<ReturnType<typeof fetch>>;
    try {
      const { signal: _ignored, ...rest } = init ?? {};
      res = await reqDeadline.race(
        fetch(typeof input === 'string' ? input : input.toString(), {
          ...(rest as Parameters<typeof fetch>[1]),
          signal: reqDeadline.signal,
        }),
      );
    } finally {
      reqDeadline.done();
    }
    const readWithDeadline = <T>(op: () => Promise<T>): Promise<T> => {
      const bodyDeadline = createDeadline(timeoutMs, STALLED_MESSAGE);
      return bodyDeadline.race(op()).finally(() => bodyDeadline.done());
    };
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      text: () => readWithDeadline(() => res.text()),
      arrayBuffer: () => readWithDeadline(() => res.arrayBuffer()),
      json: () => readWithDeadline(() => res.json()),
    } as unknown as Response;
  }) as typeof fetch;
}

const mobileV2Fetch = createMobileV2Fetch();

function withDeviceSecret<T>(deviceSecretHex: string, fn: (secret: Buffer) => Promise<T>): Promise<T> {
  const secret = Buffer.from(deviceSecretHex, 'hex');
  return fn(secret).finally(() => memzero(secret));
}

export function syncVaultV2Mobile(params: {
  vault: Vault;
  masterKey: Buffer;
  deviceSecretHex: string;
  serverUrl: string;
  onVaultReplaced?: (next: Vault) => void;
}): Promise<MobileV2SyncResult> {
  return withDeviceSecret(params.deviceSecretHex, (deviceSecret) =>
    syncMobileV2OnVault({
      vault: params.vault,
      masterKey: params.masterKey,
      deviceSecret,
      serverUrl: params.serverUrl,
      sha256Hex: mobileV2Sha256Hex,
      fetchImpl: mobileV2Fetch,
      onVaultReplaced: params.onVaultReplaced,
    }),
  );
}

export function adoptV2OnPhoneMobile(params: {
  vault: Vault;
  masterKey: Buffer;
  deviceSecretHex: string;
  serverUrl: string;
  onVaultReplaced?: (next: Vault) => void;
}): Promise<MobileV2SyncResult> {
  return withDeviceSecret(params.deviceSecretHex, (deviceSecret) =>
    adoptV2FromServerMobile({
      vault: params.vault,
      masterKey: params.masterKey,
      deviceSecret,
      serverUrl: params.serverUrl,
      sha256Hex: mobileV2Sha256Hex,
      fetchImpl: mobileV2Fetch,
      onVaultReplaced: params.onVaultReplaced,
    }),
  );
}

export function bootstrapFreshV2OnPhoneMobile(params: {
  vaultPath: string;
  passphrase: string;
  deviceSecretHex: string;
  serverUrl: string;
}): Promise<MobileV2BootstrapResult> {
  return withDeviceSecret(params.deviceSecretHex, (deviceSecret) =>
    bootstrapFreshV2VaultMobile({
      vaultPath: params.vaultPath,
      passphrase: params.passphrase,
      deviceSecret,
      serverUrl: params.serverUrl,
      sha256Hex: mobileV2Sha256Hex,
      fetchImpl: mobileV2Fetch,
    }),
  );
}

export function upgradeVaultToV2OnPhoneMobile(params: {
  vault: Vault;
  masterKey: Buffer;
  deviceSecretHex: string;
  serverUrl: string;
  expectedV1Version: number;
}): Promise<{ latestSeq: number; genesisSnapshotId: string }> {
  return withDeviceSecret(params.deviceSecretHex, (deviceSecret) =>
    upgradeLocalVaultToV2Mobile({
      vault: params.vault,
      masterKey: params.masterKey,
      deviceSecret,
      serverUrl: params.serverUrl,
      expectedV1Version: params.expectedV1Version,
      sha256Hex: mobileV2Sha256Hex,
      fetchImpl: mobileV2Fetch,
    }),
  );
}
