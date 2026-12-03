/**
 * Pure Hermes-safe Delta Sync (v2) orchestration for mobile.
 * Has zero React Native / Expo imports so it executes verbatim both on iOS/Hermes
 * and in Node Vitest against the real sync server.
 */
import {
  deriveMasterKey,
  derivePersonalScopeKey,
  deriveScopeId,
  deriveScopeIdKey,
  deriveVaultControlScopeId,
  deriveVaultSyncKey,
  getPlatform,
  memzero,
  Vault,
  VaultAuthError,
  type Platform,
} from '@northkeep/core';
import {
  adoptLaggingVaultFromGenesis,
  CompactionRequiredError,
  deriveSyncCreds,
  isV2MigratedVault,
  migrateVaultToV2,
  pullOplogV2,
  pushOplogV2,
  readV2SnapshotKdfHeader,
  rebaseOn410Or409,
  seedInitialStagedMarkers,
  stageLocalPersonalV2Ops,
  syncSharedBrainClient,
  unpackEncryptedV2Snapshot,
  v2DownloadSnapshot,
  v2GetStatus,
  type V2ClientOptions,
} from '@northkeep/sync';

export interface MobileV2SyncResult {
  vault: Vault;
  latestSeq: number;
  pulledCount: number;
  pushedCount: number;
  rebased: boolean;
  brainSyncedCount: number;
}

export interface MobileV2BootstrapResult {
  vault: Vault;
  masterKey: Buffer;
  latestSeq: number;
}

export function isVaultOnV2(vault: Vault): boolean {
  return isV2MigratedVault(vault);
}

export function makeMobileDeviceId(platform: Platform = getPlatform()): string {
  return `ios-${Buffer.from(platform.crypto.randomBytes(6)).toString('hex')}`;
}

function resolvePersonalScopeKeyFromNames(
  scopeNames: Iterable<string>,
  targetScopeId: string,
  epoch: number,
  vaultSyncKey: Buffer,
  scopeIdKey: Buffer,
  vaultCtrlScopeId: string,
  crypto: Platform['crypto'],
): Buffer | null {
  if (targetScopeId === vaultCtrlScopeId) return Buffer.from(vaultSyncKey);
  for (const name of scopeNames) {
    if (deriveScopeId(name, scopeIdKey, crypto) === targetScopeId) {
      return derivePersonalScopeKey(name, epoch, vaultSyncKey, crypto);
    }
  }
  return null;
}

export async function syncMobileV2OnVault(params: {
  vault: Vault;
  masterKey: Buffer;
  deviceSecret: Buffer;
  serverUrl: string;
  sha256Hex: (bytes: Uint8Array) => string;
  fetchImpl?: typeof fetch;
  platform?: Platform;
  onVaultReplaced?: (next: Vault) => void;
}): Promise<MobileV2SyncResult> {
  const platform = params.platform ?? getPlatform();
  const crypto = platform.crypto;
  const { accountId, token } = deriveSyncCreds(params.deviceSecret);
  const opts: V2ClientOptions = {
    serverUrl: params.serverUrl,
    token,
    fetchImpl: params.fetchImpl,
    sha256Hex: params.sha256Hex,
  };

  let activeVault = params.vault;
  const targetId = activeVault.getSyncMeta('oplog_v2_target_id');
  if (!targetId) {
    throw new Error('Vault is not migrated to Delta Sync (v2) yet.');
  }
  if (!activeVault.hasSchema10Support()) {
    return adoptV2FromServerMobile(params);
  }

  const deviceId = activeVault.getSyncMeta('oplog_v2_device_id') ?? makeMobileDeviceId(platform);
  let cursor = Number.parseInt(activeVault.getSyncMeta('oplog_v2_cursor') ?? '0', 10) || 0;
  let pulledCount = 0;
  let pushedCount = 0;
  let rebased = false;
  let brainSyncedCount = 0;

  const vaultSyncKey = deriveVaultSyncKey(params.masterKey, crypto);
  const scopeIdKey = deriveScopeIdKey(params.masterKey, crypto);
  const ctrlScopeId = deriveVaultControlScopeId(scopeIdKey, crypto);

  const swapVault = (next: Vault) => {
    activeVault.close();
    activeVault = next;
    params.onVaultReplaced?.(next);
  };

  try {
    stageLocalPersonalV2Ops(activeVault, {
      targetId,
      deviceId,
      masterKey: params.masterKey,
      vaultSyncKey,
      platform,
    });

    try {
      const pull = await pullOplogV2(activeVault, opts, {
        targetId,
        since: cursor,
        resolveScopeKey: (scopeId, epoch) =>
          resolvePersonalScopeKeyFromNames(
            activeVault.knownPersonalScopeNames(),
            scopeId,
            epoch,
            vaultSyncKey,
            scopeIdKey,
            ctrlScopeId,
            crypto,
          ),
        platform,
      });
      cursor = pull.latestSeq;
      pulledCount = pull.appliedCount;
    } catch (err) {
      if (!(err instanceof CompactionRequiredError)) throw err;
      const rb = await rebaseOn410Or409({
        vault: activeVault,
        opts,
        targetId,
        deviceId,
        masterKey: params.masterKey,
        vaultSyncKey,
        platform,
      });
      swapVault(rb.vault);
      cursor = rb.latestSeq;
      rebased = true;
    }

    try {
      const push = await pushOplogV2(activeVault, opts, { targetId, clientCursor: cursor });
      cursor = push.latestSeq;
      pushedCount = push.pushedCount;
    } catch (err) {
      if (!(err instanceof CompactionRequiredError)) throw err;
      const rb = await rebaseOn410Or409({
        vault: activeVault,
        opts,
        targetId,
        deviceId,
        masterKey: params.masterKey,
        vaultSyncKey,
        platform,
      });
      swapVault(rb.vault);
      cursor = rb.latestSeq;
      rebased = true;
      const retry = await pushOplogV2(activeVault, opts, { targetId, clientCursor: cursor });
      cursor = retry.latestSeq;
      pushedCount = retry.pushedCount;
    }

    activeVault.setSyncMeta('oplog_v2_target_id', targetId);
    activeVault.setSyncMeta('oplog_v2_device_id', deviceId);
    activeVault.setSyncMeta('oplog_v2_cursor', String(cursor));
    seedInitialStagedMarkers(activeVault);
    activeVault.save();

    const brains = activeVault.listBrainIdentities().filter((b) => !b.revoked);
    for (const b of brains) {
      try {
        const bRes = await syncSharedBrainClient({
          vault: activeVault,
          opts,
          brainId: b.brain_id,
          platform,
        });
        if (bRes.pulledOps > 0 || bRes.pushedOps > 0 || bRes.status === 'rebased' || bRes.status === 'removed') {
          brainSyncedCount += 1;
        }
      } catch {
        // Shared Brain sync failure (e.g., offline single brain) must not discard personal v2 sync.
      }
    }
    if (brains.length > 0) {
      activeVault.save();
    }

    return { vault: activeVault, latestSeq: cursor, pulledCount, pushedCount, rebased, brainSyncedCount };
  } finally {
    memzero(vaultSyncKey, crypto);
    memzero(scopeIdKey, crypto);
  }
}

export async function adoptV2FromServerMobile(params: {
  vault: Vault;
  masterKey: Buffer;
  deviceSecret: Buffer;
  serverUrl: string;
  sha256Hex: (bytes: Uint8Array) => string;
  fetchImpl?: typeof fetch;
  platform?: Platform;
  onVaultReplaced?: (next: Vault) => void;
}): Promise<MobileV2SyncResult> {
  const platform = params.platform ?? getPlatform();
  const crypto = platform.crypto;
  const { accountId, token } = deriveSyncCreds(params.deviceSecret);
  const opts: V2ClientOptions = {
    serverUrl: params.serverUrl,
    token,
    fetchImpl: params.fetchImpl,
    sha256Hex: params.sha256Hex,
  };

  const st = await v2GetStatus(opts, accountId);
  const deviceId = params.vault.getSyncMeta('oplog_v2_device_id') ?? makeMobileDeviceId(platform);
  const vaultSyncKey = deriveVaultSyncKey(params.masterKey, crypto);
  let adoptedVault = params.vault;

  try {
    if (st.genesis_snapshot_id) {
      const dl = await v2DownloadSnapshot(opts, st.genesis_snapshot_id);
      const adopted = adoptLaggingVaultFromGenesis({
        localVault: params.vault,
        genesisSnapshotBlob: dl.bytes,
        genesisSnapshotSha256: dl.sha256,
        genesisSnapshotId: st.genesis_snapshot_id,
        accountId,
        masterKey: params.masterKey,
        vaultSyncKey,
        deviceId,
        epoch: st.migration_epoch,
        sha256Hex: params.sha256Hex,
        platform,
      });
      params.onVaultReplaced?.(adopted.vault);
      params.vault.close();
      adoptedVault = adopted.vault;
    } else {
      params.vault.ensureSchema10();
      params.vault.setSyncMeta('oplog_v2_target_id', accountId);
      params.vault.setSyncMeta('oplog_v2_device_id', deviceId);
      params.vault.setSyncMeta('oplog_v2_cursor', '0');
      seedInitialStagedMarkers(params.vault);
      params.vault.save();
    }
  } finally {
    memzero(vaultSyncKey, crypto);
  }

  return syncMobileV2OnVault({ ...params, vault: adoptedVault });
}

export async function bootstrapFreshV2VaultMobile(params: {
  vaultPath: string;
  passphrase: string;
  deviceSecret: Buffer;
  serverUrl: string;
  sha256Hex: (bytes: Uint8Array) => string;
  fetchImpl?: typeof fetch;
  platform?: Platform;
}): Promise<MobileV2BootstrapResult> {
  const platform = params.platform ?? getPlatform();
  const crypto = platform.crypto;
  const { accountId, token } = deriveSyncCreds(params.deviceSecret);
  const opts: V2ClientOptions = {
    serverUrl: params.serverUrl,
    token,
    fetchImpl: params.fetchImpl,
    sha256Hex: params.sha256Hex,
  };

  const st = await v2GetStatus(opts, accountId);
  const snapshotId = st.latest_snapshot_id || st.genesis_snapshot_id;
  if (!snapshotId) {
    throw new Error('This v2 sync account has no snapshot yet. Sync or compact from your computer first.');
  }

  const dl = await v2DownloadSnapshot(opts, snapshotId);
  const kdfHeader = readV2SnapshotKdfHeader(dl.bytes);
  if (!kdfHeader) {
    throw new Error(
      'This v2 account snapshot does not include KDF parameters for fresh-device setup. Import a .nkv vault backup file in Settings, or compact from desktop first.',
    );
  }

  const masterKey = deriveMasterKey(params.passphrase, params.deviceSecret, kdfHeader.salt, kdfHeader.kdf, crypto);
  const vaultSyncKey = deriveVaultSyncKey(masterKey, crypto);
  const scopeIdKey = deriveScopeIdKey(masterKey, crypto);
  const ctrlScopeId = deriveVaultControlScopeId(scopeIdKey, crypto);
  let vault: Vault | null = null;

  try {
    const payload = unpackEncryptedV2Snapshot({
      blob: dl.bytes,
      expectedSha256: dl.sha256,
      targetId: accountId,
      snapshotSeq: dl.snapshotSeq,
      epoch: dl.epoch,
      key: vaultSyncKey,
      sha256Hex: params.sha256Hex,
      platform,
    });
    if (payload.kind !== 'personal_snapshot_v1') {
      throw new VaultAuthError('Unexpected snapshot payload kind for personal vault.');
    }

    vault = Vault.openFromSnapshotImage(
      params.vaultPath,
      Buffer.from(payload.sqlite_b64, 'base64'),
      Buffer.from(masterKey),
      { salt: kdfHeader.salt, kdf: kdfHeader.kdf },
      platform,
    );

    const pull = await pullOplogV2(vault, opts, {
      targetId: accountId,
      since: dl.snapshotSeq,
      resolveScopeKey: (scopeId, epoch) =>
        resolvePersonalScopeKeyFromNames(
          vault!.knownPersonalScopeNames(),
          scopeId,
          epoch,
          vaultSyncKey,
          scopeIdKey,
          ctrlScopeId,
          crypto,
        ),
      platform,
    });

    const latestSeq = Math.max(dl.snapshotSeq, pull.latestSeq);
    const deviceId = makeMobileDeviceId(platform);
    vault.setSyncMeta('oplog_v2_target_id', accountId);
    vault.setSyncMeta('oplog_v2_device_id', deviceId);
    vault.setSyncMeta('oplog_v2_cursor', String(latestSeq));
    if (st.genesis_snapshot_id) {
      vault.setSyncMeta('oplog_v2_genesis_snapshot', st.genesis_snapshot_id);
    }
    seedInitialStagedMarkers(vault);
    vault.save();

    const opened = vault;
    vault = null;
    return { vault: opened, masterKey, latestSeq };
  } catch (err) {
    memzero(masterKey, crypto);
    vault?.close();
    throw err;
  } finally {
    memzero(vaultSyncKey, crypto);
    memzero(scopeIdKey, crypto);
  }
}

export async function upgradeLocalVaultToV2Mobile(params: {
  vault: Vault;
  masterKey: Buffer;
  deviceSecret: Buffer;
  serverUrl: string;
  expectedV1Version: number;
  sha256Hex: (bytes: Uint8Array) => string;
  fetchImpl?: typeof fetch;
  platform?: Platform;
}): Promise<{ latestSeq: number; genesisSnapshotId: string }> {
  const platform = params.platform ?? getPlatform();
  const crypto = platform.crypto;
  const { accountId, token } = deriveSyncCreds(params.deviceSecret);
  const vaultSyncKey = deriveVaultSyncKey(params.masterKey, crypto);
  const deviceId = params.vault.getSyncMeta('oplog_v2_device_id') ?? makeMobileDeviceId(platform);
  try {
    const res = await migrateVaultToV2({
      vault: params.vault,
      opts: {
        serverUrl: params.serverUrl,
        token,
        fetchImpl: params.fetchImpl,
        sha256Hex: params.sha256Hex,
      },
      accountId,
      masterKey: params.masterKey,
      vaultSyncKey,
      expectedV1Version: params.expectedV1Version,
      deviceId,
      platform,
    });
    return {
      latestSeq: res.status.latest_seq,
      genesisSnapshotId: res.genesisSnapshotId,
    };
  } finally {
    memzero(vaultSyncKey, crypto);
  }
}
