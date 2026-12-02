import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import {
  advanceHlc,
  derivePersonalScopeKey,
  deriveScopeId,
  deriveScopeIdKey,
  formatHlc,
  GENESIS_HASH,
  getPlatform,
  memzero,
  openOplogOp,
  parseHlc,
  sealOplogOp,
  unwrapScopeKeyForMember,
  Vault,
  VaultAuthError,
  verifyBrainControlOp,
  type BrainControlPayload,
  type BrainIdentityRecord,
  type BrainRosterMember,
  type OplogEnvelope,
  type OplogOpPayload,
  type Platform,
} from '@northkeep/core';
import {
  enqueueSealedV2Op,
  packEncryptedV2Snapshot,
  unpackEncryptedV2Snapshot,
  v2DownloadSnapshot,
  v2FetchJson,
  v2GetStatus,
  type V2ClientOptions,
  type V2RemoteOp,
} from './client.js';

export interface BrainControlChainResult {
  removed: boolean;
  latestEpoch: number;
  latestSnapshotId: string | null;
  latestSeq: number;
  compactedBeforeSeq: number;
  roster: BrainRosterMember[];
  senderPkByDevice: Map<string, Uint8Array>;
  lastControlHash: string;
}

/**
 * Fetches `GET /api/v2/brains/:brain_id/control` FIRST, verifies every control op
 * signature against pinned `owner_signing_pk` and `prev_control_hash`, unwraps any
 * newly reachable `scope_key[epoch]` into `vault.scope_keys`, and detects revocation.
 */
export async function syncBrainControlChain(
  vault: Vault,
  opts: V2ClientOptions,
  identity: BrainIdentityRecord,
  platform: Platform = getPlatform(),
): Promise<BrainControlChainResult> {
  const crypto = platform.crypto;
  const resp = await v2FetchJson<{
    brain: {
      brain_id: string;
      scope_id: string;
      owner_signing_pk: string;
      min_active_epoch: number;
      compacted_before_seq: number;
      latest_seq: number;
      latest_snapshot_id: string | null;
    };
    ops: Array<{
      brain_id: string;
      seq: number;
      epoch: number;
      op_id: string;
      envelope_json: string;
    }>;
  }>(opts, `/api/v2/brains/${encodeURIComponent(identity.brain_id)}/control`);

  const pinnedOwnerPk = Buffer.from(identity.owner_signing_pk, 'base64');
  let prevControlHash = GENESIS_HASH;
  let latestRoster: BrainRosterMember[] = [];
  let latestEpoch = resp.brain.min_active_epoch;
  const kxSk = Buffer.from(identity.member_kx_sk_b64, 'base64');

  try {
    for (const row of resp.ops) {
      const env = JSON.parse(row.envelope_json) as OplogEnvelope;
      const { controlPayload, opHash } = verifyBrainControlOp({
        envelope: env,
        pinnedOwnerSigningPk: pinnedOwnerPk,
        crypto,
      });
      if (controlPayload.prev_control_hash !== prevControlHash) {
        throw new VaultAuthError('Shared brain control chain prev_control_hash mismatch.');
      }
      prevControlHash = opHash;
      latestRoster = controlPayload.roster;
      latestEpoch = Math.max(latestEpoch, controlPayload.epoch);

      const wrapped = controlPayload.wrapped_scope_keys[identity.member_id];
      if (wrapped) {
        const unwrapped = unwrapScopeKeyForMember({
          brainId: identity.brain_id,
          epoch: controlPayload.epoch,
          memberId: identity.member_id,
          recipientKxSk: kxSk,
          wrappedB64: wrapped,
          crypto,
        });
        try {
          vault.upsertScopeKey({
            brain_id: identity.brain_id,
            scope_id: identity.scope_id,
            local_scope_name: identity.local_scope_name,
            epoch: controlPayload.epoch,
            scope_key_b64: unwrapped.toString('base64'),
            active: controlPayload.epoch >= resp.brain.min_active_epoch,
            updated_at: new Date().toISOString(),
          });
        } finally {
          memzero(unwrapped, crypto);
        }
      }
    }
  } finally {
    memzero(kxSk, crypto);
  }

  const stillMember = latestRoster.some((m) => m.member_id === identity.member_id);
  const updatedIdentity: BrainIdentityRecord = {
    ...identity,
    current_epoch: latestEpoch,
    revoked: !stillMember,
    updated_at: new Date().toISOString(),
  };
  vault.upsertBrainIdentity(updatedIdentity);

  const senderPkByDevice = new Map<string, Uint8Array>();
  for (const m of latestRoster) {
    // Allow matching by deterministic member device_id prefix or exact member_id mapping
    senderPkByDevice.set(m.member_id, Buffer.from(m.member_signing_pk, 'base64'));
  }

  return {
    removed: !stillMember,
    latestEpoch,
    latestSnapshotId: resp.brain.latest_snapshot_id,
    latestSeq: resp.brain.latest_seq,
    compactedBeforeSeq: resp.brain.compacted_before_seq,
    roster: latestRoster,
    senderPkByDevice,
    lastControlHash: prevControlHash,
  };
}

export interface DecryptedPendingOp {
  originalEnvelope: OplogEnvelope;
  opPayload: OplogOpPayload;
}

export interface RebaseResult {
  status: 'rebased' | 'removed';
  vault: Vault;
  latestSeq: number;
  epoch: number;
  rebasedPendingCount: number;
}

/**
 * Resolves `410 CompactionRequired` or `409 EpochStale` by fetching control + snapshot + tail ops,
 * replaying locally authored `oplog_pending` through deterministic LWW fold rules, re-chaining
 * `(device_seq, prev_op_hash)`, re-encrypting under the active epoch, and swapping cleanly.
 */
export async function rebaseOn410Or409(params: {
  vault: Vault;
  opts: V2ClientOptions;
  targetId: string;
  deviceId: string;
  masterKey?: Buffer;
  vaultSyncKey?: Buffer;
  brain?: BrainIdentityRecord;
  platform?: Platform;
}): Promise<RebaseResult> {
  const platform = params.platform ?? getPlatform();
  const crypto = platform.crypto;
  const vaultPath = params.vault.getPath();

  // 1. Decrypt local pending ops BEFORE downloading or swapping anything.
  const localPending = params.vault.listOplogPending(params.targetId);
  const decryptedPending: DecryptedPendingOp[] = [];
  for (const p of localPending) {
    let key: Buffer;
    let shouldZero = true;
    if (params.brain) {
      const skRec = params.vault.getScopeKey(p.scope_id, p.epoch);
      if (!skRec) {
        throw new VaultAuthError(`Missing local epoch ${p.epoch} key to unwrap pending op.`);
      }
      key = Buffer.from(skRec.scope_key_b64, 'base64');
    } else {
      if (!params.vaultSyncKey) throw new Error('vaultSyncKey is required for personal rebase.');
      const headerKey =
        p.envelope.envelope_kind === 'vault_control'
          ? Buffer.from(params.vaultSyncKey)
          : derivePersonalScopeKey(
              // Decrypt pending personal op via stored envelope payload scope once opened: try epoch key by scope if known
              // Fallback: check known scopes or store plaintext meta? Wait: derivePersonalScopeKey uses scopeName!
              // Personal rebase tries active vault scopes below.
              'personal',
              p.epoch,
              params.vaultSyncKey,
              crypto,
            );
      key = headerKey;
    }

    try {
      let opened: { opPayload: OplogOpPayload } | null = null;
      if (params.brain) {
        opened = openOplogOp({
          envelope: p.envelope,
          scopeKey: key,
          expectedTargetId: params.targetId,
          crypto,
        });
      } else {
        if (!params.vaultSyncKey || !params.masterKey) {
          throw new Error('masterKey and vaultSyncKey required for personal rebase.');
        }
        memzero(key, crypto);
        shouldZero = false;
        const candidateScopes = new Set<string>(['personal', ...params.vault.sharedScopes()]);
        for (const e of params.vault.list({ includeForgotten: true, includeSuperseded: true })) {
          candidateScopes.add(e.scope);
        }
        const scopeIdKey = deriveScopeIdKey(params.masterKey, crypto);
        try {
          for (const scopeName of candidateScopes) {
            if (deriveScopeId(scopeName, scopeIdKey, crypto) === p.scope_id) {
              const scopeKey = derivePersonalScopeKey(scopeName, p.epoch, params.vaultSyncKey, crypto);
              try {
                opened = openOplogOp({
                  envelope: p.envelope,
                  scopeKey,
                  expectedTargetId: params.targetId,
                  crypto,
                });
              } finally {
                memzero(scopeKey, crypto);
              }
              break;
            }
          }
          if (!opened && p.envelope.envelope_kind === 'vault_control') {
            opened = openOplogOp({
              envelope: p.envelope,
              scopeKey: params.vaultSyncKey,
              expectedTargetId: params.targetId,
              crypto,
            });
          }
        } finally {
          memzero(scopeIdKey, crypto);
        }
      }
      if (!opened) {
        throw new VaultAuthError(`Unable to decrypt pending op ${p.op_id} during rebase.`);
      }
      decryptedPending.push({ originalEnvelope: p.envelope, opPayload: opened.opPayload });
    } finally {
      if (shouldZero) memzero(key, crypto);
    }
  }

  // Backup existing on-disk vault before swap
  if (fs.existsSync(vaultPath)) {
    fs.copyFileSync(vaultPath, `${vaultPath}.pre-rebase.bak`);
  }

  // 2. Shared Brain control chain MUST be fetched FIRST so we verify roster + hold new epoch key!
  if (params.brain) {
    const chain = await syncBrainControlChain(params.vault, params.opts, params.brain, platform);
    if (chain.removed) {
      params.vault.clearOplogPending(localPending.map((p) => p.op_id));
      params.vault.save();
      return {
        status: 'removed',
        vault: params.vault,
        latestSeq: chain.latestSeq,
        epoch: chain.latestEpoch,
        rebasedPendingCount: 0,
      };
    }

    let cursor = chain.compactedBeforeSeq;
    let latestSeq = chain.latestSeq;

    if (chain.latestSnapshotId) {
      const dl = await v2DownloadSnapshot(params.opts, chain.latestSnapshotId);
      const snapKeyRec = params.vault.getScopeKey(params.brain.scope_id, dl.epoch);
      if (!snapKeyRec) {
        throw new VaultAuthError(`Missing unwrapped scope key for brain snapshot epoch ${dl.epoch}.`);
      }
      const snapKey = Buffer.from(snapKeyRec.scope_key_b64, 'base64');
      try {
        const payload = unpackEncryptedV2Snapshot({
          blob: dl.bytes,
          expectedSha256: dl.sha256,
          targetId: params.brain.brain_id,
          snapshotSeq: dl.snapshotSeq,
          epoch: dl.epoch,
          key: snapKey,
          platform,
        });
        if (payload.kind !== 'brain_snapshot_v1') {
          throw new VaultAuthError('Unexpected snapshot payload kind for Shared Brain.');
        }
        params.vault.applyBrainScopeSnapshot({
          brainId: params.brain.brain_id,
          localScopeName: params.brain.local_scope_name,
          memories: payload.memories,
          questions: payload.questions,
          lwwRegisters: payload.lww_registers,
          heads: payload.oplog_heads,
        });
        cursor = dl.snapshotSeq;
      } finally {
        memzero(snapKey, crypto);
      }
    }

    // Fetch tail ops > snapshot_seq
    while (true) {
      const tail = await v2FetchJson<{
        latest_seq: number;
        compacted_before_seq: number;
        ops: V2RemoteOp[];
      }>(
        params.opts,
        `/api/v2/ops?target_id=${encodeURIComponent(params.brain.brain_id)}&since=${cursor}&limit=200`,
      );
      latestSeq = tail.latest_seq;
      if (tail.ops.length === 0) break;
      for (const rop of tail.ops) {
        cursor = Math.max(cursor, rop.server_seq);
        const env = JSON.parse(rop.envelope_json) as OplogEnvelope;
        if (env.envelope_kind === 'brain_control') continue;
        if (params.vault.isOplogApplied(params.brain.brain_id, rop.op_id)) continue;
        const kRec = params.vault.getScopeKey(env.scope_id, env.epoch);
        if (!kRec) throw new VaultAuthError(`Missing epoch ${env.epoch} key for tail op.`);
        const k = Buffer.from(kRec.scope_key_b64, 'base64');
        try {
          const { opPayload, opHash } = openSharedBrainEnvelopeWithRoster(
            env,
            k,
            params.brain.brain_id,
            chain.roster,
            crypto,
          );
          params.vault.applyRemoteOp(opPayload, {
            targetId: params.brain.brain_id,
            opId: env.op_id,
            scopeId: env.scope_id,
            deviceId: env.device_id,
            deviceSeq: env.device_seq,
            hlc: env.hlc,
            opHash,
          });
          params.vault.setOplogHead(params.brain.brain_id, env.scope_id, env.device_id, env.device_seq, opHash);
        } finally {
          memzero(k, crypto);
        }
      }
      if (cursor >= latestSeq) break;
    }

    // Re-chain and re-encrypt local pending ops under active epoch with caller's member signing key
    params.vault.clearOplogPending(localPending.map((p) => p.op_id));
    const currentKeyRec = params.vault.getScopeKey(params.brain.scope_id, chain.latestEpoch);
    if (!currentKeyRec) throw new VaultAuthError(`Missing active epoch ${chain.latestEpoch} key.`);
    const activeKey = Buffer.from(currentKeyRec.scope_key_b64, 'base64');
    const signingSk = Buffer.from(params.brain.member_signing_sk_b64, 'base64');
    try {
      for (const item of decryptedPending) {
        params.vault.applyRemoteOp(item.opPayload, {
          targetId: params.brain.brain_id,
          opId: `recheck-${item.originalEnvelope.op_id}`,
          scopeId: params.brain.scope_id,
          deviceId: params.deviceId,
          deviceSeq: item.originalEnvelope.device_seq,
          hlc: item.originalEnvelope.hlc,
          opHash: GENESIS_HASH,
        });
        enqueueSealedV2Op(params.vault, {
          envelopeKind: 'scope_op',
          targetId: params.brain.brain_id,
          scopeId: params.brain.scope_id,
          epoch: chain.latestEpoch,
          deviceId: params.deviceId,
          opId: item.originalEnvelope.op_id,
          scopeKey: activeKey,
          opPayload: item.opPayload,
          signingSecretKey: signingSk,
          hlcOverride: item.originalEnvelope.hlc,
          platform,
        });
      }
    } finally {
      memzero(activeKey, crypto);
      memzero(signingSk, crypto);
    }

    params.vault.setSyncMeta(`brain_cursor:${params.brain.brain_id}`, String(latestSeq));
    params.vault.save();
    return {
      status: 'rebased',
      vault: params.vault,
      latestSeq,
      epoch: chain.latestEpoch,
      rebasedPendingCount: decryptedPending.length,
    };
  }

  // Personal Vault 410 Rebase
  if (!params.masterKey || !params.vaultSyncKey) {
    throw new Error('masterKey and vaultSyncKey are required for personal vault rebase.');
  }
  const st = await v2GetStatus(params.opts, params.targetId);
  const dl = await v2DownloadSnapshot(params.opts, st.latest_snapshot_id);
  const snapPayload = unpackEncryptedV2Snapshot({
    blob: dl.bytes,
    expectedSha256: dl.sha256,
    targetId: params.targetId,
    snapshotSeq: dl.snapshotSeq,
    epoch: dl.epoch,
    key: params.vaultSyncKey,
    platform,
  });
  if (snapPayload.kind !== 'personal_snapshot_v1') {
    throw new VaultAuthError('Unexpected snapshot payload kind for personal vault.');
  }

  const header = params.vault.getHeaderParams();
  const staged = Vault.openFromSnapshotImage(
    vaultPath,
    Buffer.from(snapPayload.sqlite_b64, 'base64'),
    params.masterKey,
    { salt: header.salt, kdf: header.kdf, fileNonce: header.fileNonce },
    platform,
  );

  let cursor = dl.snapshotSeq;
  let latestSeq = st.latest_seq;
  const scopeIdKey = deriveScopeIdKey(params.masterKey, crypto);

  try {
    while (true) {
      const tail = await v2FetchJson<{
        latest_seq: number;
        compacted_before_seq: number;
        ops: V2RemoteOp[];
      }>(
        params.opts,
        `/api/v2/ops?target_id=${encodeURIComponent(params.targetId)}&since=${cursor}&limit=200`,
      );
      latestSeq = tail.latest_seq;
      if (tail.ops.length === 0) break;
      for (const rop of tail.ops) {
        cursor = Math.max(cursor, rop.server_seq);
        const env = JSON.parse(rop.envelope_json) as OplogEnvelope;
        if (env.envelope_kind === 'brain_control' || staged.isOplogApplied(params.targetId, rop.op_id)) {
          continue;
        }
        let opKey: Buffer;
        if (env.envelope_kind === 'vault_control') {
          opKey = Buffer.from(params.vaultSyncKey);
        } else {
          opKey = deriveScopeKeyForPersonalRebase(staged, env.scope_id, env.epoch, params.vaultSyncKey, scopeIdKey, crypto);
        }
        try {
          const { opPayload, opHash } = openOplogOp({
            envelope: env,
            scopeKey: opKey,
            expectedTargetId: params.targetId,
            crypto,
          });
          staged.applyRemoteOp(opPayload, {
            targetId: params.targetId,
            opId: env.op_id,
            scopeId: env.scope_id,
            deviceId: env.device_id,
            deviceSeq: env.device_seq,
            hlc: env.hlc,
            opHash,
          });
          staged.setOplogHead(params.targetId, env.scope_id, env.device_id, env.device_seq, opHash);
        } finally {
          memzero(opKey, crypto);
        }
      }
      if (cursor >= latestSeq) break;
    }

    staged.clearOplogPending(staged.listOplogPending(params.targetId).map((x) => x.op_id));
    for (const item of decryptedPending) {
      staged.applyRemoteOp(item.opPayload, {
        targetId: params.targetId,
        opId: item.originalEnvelope.op_id,
        scopeId: item.originalEnvelope.scope_id,
        deviceId: params.deviceId,
        deviceSeq: item.originalEnvelope.device_seq,
        hlc: item.originalEnvelope.hlc,
        opHash: GENESIS_HASH,
      });
      const opKey =
        item.originalEnvelope.envelope_kind === 'vault_control'
          ? Buffer.from(params.vaultSyncKey)
          : derivePersonalScopeKey(item.opPayload.scope, st.migration_epoch, params.vaultSyncKey, crypto);
      try {
        enqueueSealedV2Op(staged, {
          envelopeKind: item.originalEnvelope.envelope_kind === 'vault_control' ? 'vault_control' : 'scope_op',
          targetId: params.targetId,
          scopeId: item.originalEnvelope.scope_id,
          epoch: st.migration_epoch,
          deviceId: params.deviceId,
          opId: item.originalEnvelope.op_id,
          scopeKey: opKey,
          opPayload: item.opPayload,
          hlcOverride: item.originalEnvelope.hlc,
          platform,
        });
      } finally {
        memzero(opKey, crypto);
      }
    }

    staged.setSyncMeta('oplog_v2_target_id', params.targetId);
    staged.setSyncMeta('oplog_v2_device_id', params.deviceId);
    staged.setSyncMeta('oplog_v2_cursor', String(latestSeq));
    staged.save();

    return {
      status: 'rebased',
      vault: staged,
      latestSeq,
      epoch: st.migration_epoch,
      rebasedPendingCount: decryptedPending.length,
    };
  } catch (err) {
    staged.close();
    throw err;
  } finally {
    memzero(scopeIdKey, crypto);
  }
}

function deriveScopeKeyForPersonalRebase(
  vault: Vault,
  scopeId: string,
  epoch: number,
  vaultSyncKey: Buffer,
  scopeIdKey: Buffer,
  crypto: Platform['crypto'],
): Buffer {
  const scopes = new Set<string>(['personal', ...vault.sharedScopes()]);
  for (const e of vault.list({ includeForgotten: true, includeSuperseded: true })) {
    scopes.add(e.scope);
  }
  for (const name of scopes) {
    if (deriveScopeId(name, scopeIdKey, crypto) === scopeId) {
      return derivePersonalScopeKey(name, epoch, vaultSyncKey, crypto);
    }
  }
  throw new VaultAuthError(`Unknown personal scope_id ${scopeId}.`);
}

export function openSharedBrainEnvelopeWithRoster(
  envelope: OplogEnvelope,
  scopeKey: Buffer,
  brainId: string,
  roster: BrainRosterMember[],
  crypto: Platform['crypto'],
): { opPayload: OplogOpPayload; opHash: string } {
  for (const m of roster) {
    try {
      return openOplogOp({
        envelope,
        scopeKey,
        expectedTargetId: brainId,
        signerPublicKey: Buffer.from(m.member_signing_pk, 'base64'),
        crypto,
      });
    } catch {
      // Try next active member signing key; fail closed if none validates.
    }
  }
  throw new VaultAuthError(`Shared brain op ${envelope.op_id} signature does not match any active roster member.`);
}

export { sealOplogOp, advanceHlc, formatHlc, parseHlc, type BrainControlPayload };
