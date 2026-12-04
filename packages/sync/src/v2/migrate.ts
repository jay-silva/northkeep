import {
  derivePersonalScopeKey,
  deriveScopeId,
  deriveScopeIdKey,
  deriveVaultControlScopeId,
  getPlatform,
  memzero,
  parseProjectSlug,
  Vault,
  type OplogOpPayload,
  type Platform,
} from '@northkeep/core';
import { BUILTIN_PERSONAL_SCOPES, seedInitialStagedMarkers } from './auto-v2.js';
import {
  enqueueSealedV2Op,
  packEncryptedV2Snapshot,
  randomUuidV4,
  SINGLE_SNAPSHOT_MAX_BYTES,
  unpackEncryptedV2Snapshot,
  v2FetchJson,
  v2UploadAndCommitSnapshot,
  type V2ClientOptions,
  type V2RemoteStatus,
} from './client.js';

export interface MigrateToV2Params {
  vault: Vault;
  opts: V2ClientOptions;
  accountId: string;
  masterKey: Buffer;
  vaultSyncKey: Buffer;
  expectedV1Version: number;
  deviceId: string;
  snapshotId?: string;
  platform?: Platform;
}

export interface MigrateToV2Result {
  status: V2RemoteStatus;
  backupPath: string;
  genesisSnapshotId: string;
}

/**
 * Migrates an existing unlocked Schema 1.0 vault and v1 server account to v2 encrypted op-log sync:
 * 1. Writes `<vault>.pre-oplog.bak` before making any v2 server transition.
 * 2. Encrypts Epoch-1 genesis personal snapshot (`personal_snapshot_v1`) under `vault_sync_key`.
 * 3. Calls `POST /api/v2/migrate-from-v1` with `expected_v1_version`.
 */
export async function migrateVaultToV2(params: MigrateToV2Params): Promise<MigrateToV2Result> {
  const platform = params.platform ?? getPlatform();
  const vaultPath = params.vault.getPath();
  const backupPath = `${vaultPath}.pre-oplog.bak`;
  if (!vaultPath.startsWith(':memory:') && platform.storage.exists(vaultPath)) {
    const writeBackup = platform.storage.writeAtomicNoBak ?? platform.storage.writeAtomic;
    writeBackup(backupPath, platform.storage.readBytes(vaultPath));
  }
  params.vault.ensureSchema10();

  const snapshotId = params.snapshotId ?? platform.crypto.randomBytes(16).toString('hex');
  const image = params.vault.exportSnapshotImage();
  const { blob, sha256 } = packEncryptedV2Snapshot({
    targetId: params.accountId,
    snapshotSeq: 0,
    epoch: 1,
    key: params.vaultSyncKey,
    payload: {
      kind: 'personal_snapshot_v1',
      sqlite_b64: image.toString('base64'),
    },
    kdfHeader: params.vault.getHeaderParams(),
    sha256Hex: params.opts.sha256Hex,
    platform,
  });

  let snapshotParts = 0;
  let snapshotB64: string | undefined = blob.toString('base64');
  if (blob.length > SINGLE_SNAPSHOT_MAX_BYTES) {
    const uploaded = await v2UploadAndCommitSnapshot(params.opts, {
      snapshotId,
      targetId: params.accountId,
      snapshotSeq: 0,
      epoch: 1,
      isGenesis: true,
      blob,
      sha256,
    });
    snapshotParts = uploaded.parts;
    snapshotB64 = undefined;
  }

  const resp = await v2FetchJson<{ status: V2RemoteStatus }>(params.opts, '/api/v2/migrate-from-v1', {
    method: 'POST',
    body: {
      account_id: params.accountId,
      snapshot_id: snapshotId,
      expected_v1_version: params.expectedV1Version,
      snapshot_sha256: sha256,
      snapshot_size_bytes: blob.length,
      snapshot_parts: snapshotParts,
      ...(snapshotB64 !== undefined ? { snapshot_b64: snapshotB64 } : {}),
    },
  });

  params.vault.setSyncMeta('oplog_v2_target_id', params.accountId);
  params.vault.setSyncMeta('oplog_v2_device_id', params.deviceId);
  params.vault.setSyncMeta('oplog_v2_cursor', String(resp.status.latest_seq));
  params.vault.setSyncMeta('oplog_v2_genesis_snapshot', resp.status.genesis_snapshot_id);
  const initialMarkers: string[] = [];
  for (const entry of params.vault.list({ includeForgotten: true, includeSuperseded: true })) {
    initialMarkers.push(`rem:${entry.id}`);
    if (entry.forgotten_at !== null) initialMarkers.push(`fgt:${entry.id}`);
    if (entry.superseded_by) initialMarkers.push(`sup:${entry.id}:${entry.superseded_by}`);
  }
  params.vault.setSyncMeta('oplog_v2_staged_ops', JSON.stringify(initialMarkers));
  params.vault.save();

  return {
    status: resp.status,
    backupPath,
    genesisSnapshotId: resp.status.genesis_snapshot_id,
  };
}

export interface DiffAgainstGenesisResult {
  emittedOpIds: string[];
  failClosedScopes: string[];
}

export interface AdoptGenesisResult {
  vault: Vault;
  emittedOpIds: string[];
  failClosedScopes: string[];
  backupPath: string | null;
}

type SealableOpParams = Omit<Parameters<typeof enqueueSealedV2Op>[1], 'opPayload'> & {
  opPayload: OplogOpPayload;
};

/**
 * Compares `localEntries` and `localShared` against the decrypted Epoch-1 genesis
 * state and stages local delta ops into `targetVault`, optionally applying each
 * emitted op directly onto `targetVault` (when `targetVault` was initialized from
 * the genesis snapshot).
 */
function stageGenesisDiffOps(params: {
  targetVault: Vault;
  localEntries: ReturnType<Vault['list']>;
  genesisEntries: ReturnType<Vault['list']>;
  localShared: Set<string>;
  genShared: Set<string>;
  accountId: string;
  masterKey: Buffer;
  vaultSyncKey: Buffer;
  deviceId: string;
  epoch: number;
  applyToTarget: boolean;
  reShareLocalOnlyScopes: boolean;
  platform: Platform;
}): DiffAgainstGenesisResult {
  const { targetVault, localEntries, genesisEntries, localShared, genShared, platform } = params;
  const crypto = platform.crypto;
  const scopeIdKey = deriveScopeIdKey(params.masterKey, crypto);
  const ctrlScopeId = deriveVaultControlScopeId(scopeIdKey, crypto);
  const emittedOpIds: string[] = [];
  const failClosedScopes: string[] = [];

  const emitOp = (opParams: SealableOpParams) => {
    const { envelope, opHash } = enqueueSealedV2Op(targetVault, opParams);
    if (params.applyToTarget) {
      targetVault.applyRemoteOp(opParams.opPayload, {
        targetId: params.accountId,
        opId: envelope.op_id,
        scopeId: envelope.scope_id,
        deviceId: envelope.device_id,
        deviceSeq: envelope.device_seq,
        hlc: envelope.hlc,
        opHash,
      });
    }
    emittedOpIds.push(opParams.opId);
  };

  try {
    const genesisById = new Map(genesisEntries.map((e) => [e.id, e]));
    const genesisScopes = new Set<string>(genesisEntries.map((e) => e.scope));
    const announcedCustomScopes = new Set<string>();

    // Pass 0: emit custom-scope announcements before any scope_op so peers can derive keys cleanly.
    const candidateCustomScopes = new Set<string>();
    for (const local of localEntries) {
      if (local.scope) candidateCustomScopes.add(local.scope);
    }
    for (const s of localShared) {
      if (s) candidateCustomScopes.add(s);
    }
    for (const scopeName of candidateCustomScopes) {
      if (BUILTIN_PERSONAL_SCOPES.has(scopeName) || genesisScopes.has(scopeName) || announcedCustomScopes.has(scopeName)) {
        continue;
      }
      announcedCustomScopes.add(scopeName);
      const scopeId = deriveScopeId(scopeName, scopeIdKey, crypto);
      const annOpId = `op-scope-ann-${scopeId}`;
      if (targetVault.isOplogApplied(params.accountId, annOpId)) {
        continue;
      }
      const ctrlKey = Buffer.from(params.vaultSyncKey);
      try {
        emitOp({
          envelopeKind: 'vault_control',
          targetId: params.accountId,
          scopeId: ctrlScopeId,
          epoch: params.epoch,
          deviceId: params.deviceId,
          opId: annOpId,
          scopeKey: ctrlKey,
          opPayload: {
            kind: 'scope_mark',
            scope: 'personal',
            data: {
              scope: scopeName,
              shared: params.reShareLocalOnlyScopes ? localShared.has(scopeName) : false,
              announce_only: params.reShareLocalOnlyScopes ? !localShared.has(scopeName) : true,
            },
          },
          platform,
        });
      } finally {
        memzero(ctrlKey, crypto);
      }
    }

    // Pass 1: emit missing remember/page_edit ops (creation hashes untouched).
    for (const local of localEntries) {
      const gen = genesisById.get(local.id);
      const scopeId = deriveScopeId(local.scope, scopeIdKey, crypto);
      const scopeKey = derivePersonalScopeKey(local.scope, params.epoch, params.vaultSyncKey, crypto);
      try {
        if (!gen) {
          if (local.forgotten_at !== null) {
            emitOp({
              envelopeKind: 'scope_op',
              targetId: params.accountId,
              scopeId,
              epoch: params.epoch,
              deviceId: params.deviceId,
              opId: randomUuidV4(crypto),
              scopeKey,
              opPayload: {
                kind: 'forget',
                scope: local.scope,
                data: { id: local.id, forgotten_at: local.forgotten_at },
              },
              platform,
            });
            continue;
          }
          const cleanLocal =
            local.superseded_by || local.superseded_at
              ? { ...local, superseded_at: null, superseded_by: null }
              : local;
          const proj = parseProjectSlug(local.scope);
          const payload: OplogOpPayload =
            proj && local.type === 'working'
              ? {
                  kind: 'page_edit',
                  scope: local.scope,
                  data: { project: proj, entry: cleanLocal, base_revision: null },
                }
              : {
                  kind: 'remember',
                  scope: local.scope,
                  data: { entry: cleanLocal },
                };
          emitOp({
            envelopeKind: 'scope_op',
            targetId: params.accountId,
            scopeId,
            epoch: params.epoch,
            deviceId: params.deviceId,
            opId: randomUuidV4(crypto),
            scopeKey,
            opPayload: payload,
            platform,
          });
        }
      } finally {
        memzero(scopeKey, crypto);
      }
    }

    // Pass 2: emit forget and supersede edges after all missing nodes exist.
    for (const local of localEntries) {
      const gen = genesisById.get(local.id);
      if (!gen && local.forgotten_at !== null) continue;
      if (!((local.superseded_by && !gen?.superseded_by) || (gen && local.forgotten_at !== null && gen.forgotten_at === null))) {
        continue;
      }
      const scopeId = deriveScopeId(local.scope, scopeIdKey, crypto);
      const scopeKey = derivePersonalScopeKey(local.scope, params.epoch, params.vaultSyncKey, crypto);
      try {
        if (gen && local.forgotten_at !== null && gen.forgotten_at === null) {
          emitOp({
            envelopeKind: 'scope_op',
            targetId: params.accountId,
            scopeId,
            epoch: params.epoch,
            deviceId: params.deviceId,
            opId: randomUuidV4(crypto),
            scopeKey,
            opPayload: {
              kind: 'forget',
              scope: local.scope,
              data: { id: local.id, forgotten_at: local.forgotten_at },
            },
            platform,
          });
        }
        if (local.superseded_by && !gen?.superseded_by) {
          const nextEntry = localEntries.find((e) => e.id === local.superseded_by);
          if (nextEntry) {
            const cleanNext =
              nextEntry.superseded_by || nextEntry.superseded_at
                ? { ...nextEntry, superseded_at: null, superseded_by: null }
                : nextEntry;
            emitOp({
              envelopeKind: 'scope_op',
              targetId: params.accountId,
              scopeId,
              epoch: params.epoch,
              deviceId: params.deviceId,
              opId: randomUuidV4(crypto),
              scopeKey,
              opPayload: {
                kind: 'supersede',
                scope: local.scope,
                data: {
                  old_id: local.id,
                  entry: cleanNext,
                  superseded_at: local.superseded_at ?? nextEntry.created_at,
                },
              },
              platform,
            });
          }
        }
      } finally {
        memzero(scopeKey, crypto);
      }
    }

    // Compare shared scopes (fail closed if an unexpected missing scope row is encountered).
    const allScopes = new Set([...localShared, ...genShared]);
    const ctrlKey = Buffer.from(params.vaultSyncKey);
    try {
      for (const s of allScopes) {
        const isLocal = localShared.has(s);
        const isGen = genShared.has(s);
        if (!isLocal && isGen) {
          emitOp({
            envelopeKind: 'vault_control',
            targetId: params.accountId,
            scopeId: ctrlScopeId,
            epoch: params.epoch,
            deviceId: params.deviceId,
            opId: randomUuidV4(crypto),
            scopeKey: ctrlKey,
            opPayload: {
              kind: 'scope_mark',
              scope: 'personal',
              data: { scope: s, shared: false },
            },
            platform,
          });
          failClosedScopes.push(s);
        } else if (isLocal && !isGen && params.reShareLocalOnlyScopes) {
          emitOp({
            envelopeKind: 'vault_control',
            targetId: params.accountId,
            scopeId: ctrlScopeId,
            epoch: params.epoch,
            deviceId: params.deviceId,
            opId: randomUuidV4(crypto),
            scopeKey: ctrlKey,
            opPayload: {
              kind: 'scope_mark',
              scope: 'personal',
              data: { scope: s, shared: true },
            },
            platform,
          });
        }
      }
    } finally {
      memzero(ctrlKey, crypto);
    }

    return { emittedOpIds, failClosedScopes };
  } finally {
    memzero(scopeIdKey, crypto);
  }
}

/**
 * Adopts the Schema 1.0 Epoch-1 genesis personal snapshot onto a lagging pre-v2 peer
 * (including `makeSchemaSteps: false` mobile vaults at Schema 0.4/0.5/0.6), preserves
 * any offline local edits as sealed `v2` ops in `oplog_pending`, backs up the prior
 * local `.nkv` file to `.pre-oplog.bak`, and returns the Schema 1.0 adopted Vault.
 */
export function adoptLaggingVaultFromGenesis(params: {
  localVault: Vault;
  genesisSnapshotBlob: Buffer;
  genesisSnapshotSha256?: string;
  genesisSnapshotId?: string;
  accountId: string;
  masterKey: Buffer;
  vaultSyncKey: Buffer;
  deviceId: string;
  epoch?: number;
  sha256Hex?: (bytes: Uint8Array) => string;
  platform?: Platform;
}): AdoptGenesisResult {
  const platform = params.platform ?? getPlatform();
  const vaultPath = params.localVault.getPath();
  const header = params.localVault.getHeaderParams();
  const localEntries = params.localVault.list({ includeForgotten: true, includeSuperseded: true });
  const localShared = new Set(params.localVault.sharedScopes());

  let backupPath: string | null = null;
  if (!vaultPath.startsWith(':memory:') && platform.storage.exists(vaultPath)) {
    backupPath = `${vaultPath}.pre-oplog.bak`;
    const writeBackup = platform.storage.writeAtomicNoBak ?? platform.storage.writeAtomic;
    writeBackup(backupPath, platform.storage.readBytes(vaultPath));
  }

  const decoded = unpackEncryptedV2Snapshot({
    blob: params.genesisSnapshotBlob,
    expectedSha256: params.genesisSnapshotSha256,
    targetId: params.accountId,
    snapshotSeq: 0,
    epoch: 1,
    key: params.vaultSyncKey,
    sha256Hex: params.sha256Hex,
    platform,
  });
  if (decoded.kind !== 'personal_snapshot_v1') {
    throw new Error('Expected personal_snapshot_v1 for genesis adoption.');
  }

  const staged = Vault.openFromSnapshotImage(
    vaultPath,
    Buffer.from(decoded.sqlite_b64, 'base64'),
    params.masterKey,
    { salt: header.salt, kdf: header.kdf, fileNonce: header.fileNonce },
    platform,
  );

  try {
    staged.ensureSchema10(false);
    const genesisEntries = staged.list({ includeForgotten: true, includeSuperseded: true });
    const genShared = new Set(staged.sharedScopes());

    const diff = stageGenesisDiffOps({
      targetVault: staged,
      localEntries,
      genesisEntries,
      localShared,
      genShared,
      accountId: params.accountId,
      masterKey: params.masterKey,
      vaultSyncKey: params.vaultSyncKey,
      deviceId: params.deviceId,
      epoch: params.epoch ?? 1,
      applyToTarget: true,
      reShareLocalOnlyScopes: false,
      platform,
    });

    staged.setSyncMeta('oplog_v2_target_id', params.accountId);
    staged.setSyncMeta('oplog_v2_device_id', params.deviceId);
    staged.setSyncMeta('oplog_v2_cursor', '0');
    if (params.genesisSnapshotId) {
      staged.setSyncMeta('oplog_v2_genesis_snapshot', params.genesisSnapshotId);
    }
    seedInitialStagedMarkers(staged);
    if (!vaultPath.startsWith(':memory:')) {
      staged.save();
    }
    return {
      vault: staged,
      emittedOpIds: diff.emittedOpIds,
      failClosedScopes: diff.failClosedScopes,
      backupPath,
    };
  } catch (err) {
    staged.close();
    throw err;
  }
}

/**
 * Compares a lagging pre-v2 peer's local vault state against the downloaded Epoch-1
 * genesis personal snapshot — deliberately ignoring `sync_generation` — and emits
 * local v2 `remember`, `forget`, `supersede`, `page_edit`, and `scope_mark` ops into `oplog_pending`.
 */
export function diffLaggingVaultAgainstGenesis(params: {
  localVault: Vault;
  genesisSnapshotBlob: Buffer;
  genesisSnapshotSha256?: string;
  accountId: string;
  masterKey: Buffer;
  vaultSyncKey: Buffer;
  deviceId: string;
  epoch?: number;
  sha256Hex?: (bytes: Uint8Array) => string;
  platform?: Platform;
}): DiffAgainstGenesisResult {
  const platform = params.platform ?? getPlatform();
  const crypto = platform.crypto;
  params.localVault.ensureSchema10();
  const decoded = unpackEncryptedV2Snapshot({
    blob: params.genesisSnapshotBlob,
    expectedSha256: params.genesisSnapshotSha256,
    targetId: params.accountId,
    snapshotSeq: 0,
    epoch: 1,
    key: params.vaultSyncKey,
    sha256Hex: params.sha256Hex,
    platform,
  });
  if (decoded.kind !== 'personal_snapshot_v1') {
    throw new Error('Expected personal_snapshot_v1 for genesis diff.');
  }

  const header = params.localVault.getHeaderParams();
  const stagingVault = Vault.openFromSnapshotImage(
    `:memory:genesis-diff-${randomUuidV4(crypto)}`,
    Buffer.from(decoded.sqlite_b64, 'base64'),
    params.masterKey,
    { salt: header.salt, kdf: header.kdf },
    platform,
  );

  try {
    const res = stageGenesisDiffOps({
      targetVault: params.localVault,
      localEntries: params.localVault.list({ includeForgotten: true, includeSuperseded: true }),
      genesisEntries: stagingVault.list({ includeForgotten: true, includeSuperseded: true }),
      localShared: new Set(params.localVault.sharedScopes()),
      genShared: new Set(stagingVault.sharedScopes()),
      accountId: params.accountId,
      masterKey: params.masterKey,
      vaultSyncKey: params.vaultSyncKey,
      deviceId: params.deviceId,
      epoch: params.epoch ?? 1,
      applyToTarget: false,
      reShareLocalOnlyScopes: true,
      platform,
    });
    params.localVault.setSyncMeta('oplog_v2_target_id', params.accountId);
    params.localVault.setSyncMeta('oplog_v2_device_id', params.deviceId);
    seedInitialStagedMarkers(params.localVault);
    params.localVault.save();
    return res;
  } finally {
    stagingVault.close();
  }
}
