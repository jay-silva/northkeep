import {
  deriveBrainDeviceId,
  GENESIS_HASH,
  getPlatform,
  memzero,
  signBrainControlOp,
  unwrapScopeKeyForMember,
  Vault,
  VaultAuthError,
  wrapScopeKeyForMember,
  computeBrainSas,
  type BrainIdentityRecord,
  type BrainRosterMember,
  type OplogEnvelope,
  type Platform,
} from '@northkeep/core';
import {
  CompactionRequiredError,
  EpochStaleError,
  packEncryptedV2Snapshot,
  pushOplogV2,
  randomUuidV4,
  unpackEncryptedV2Snapshot,
  v2DownloadSnapshot,
  v2FetchJson,
  type V2ClientOptions,
  type V2RemoteOp,
} from './client.js';
import { openSharedBrainEnvelopeWithRoster, rebaseOn410Or409, syncBrainControlChain } from './rebase.js';

export { computeBrainSas };

export interface CreateSharedBrainResult {
  brainId: string;
  scopeId: string;
  ownerMemberId: string;
  brainDeviceId: string;
  ownerSigningPk: string;
  ownerKxPk: string;
  identity: BrainIdentityRecord;
}

export async function createSharedBrainClient(params: {
  vault: Vault;
  opts: V2ClientOptions;
  localScopeName: string;
  brainId?: string;
  scopeId?: string;
  platform?: Platform;
}): Promise<CreateSharedBrainResult> {
  const platform = params.platform ?? getPlatform();
  const crypto = platform.crypto;
  if (!crypto.ed25519Keypair || !crypto.x25519Keypair || !crypto.ed25519Sign) {
    throw new Error('Asymmetric cryptography primitives (Ed25519/X25519) are required for Shared Brains.');
  }

  const brainId = params.brainId ?? Buffer.from(crypto.randomBytes(32)).toString('hex');
  const scopeId = params.scopeId ?? Buffer.from(crypto.randomBytes(32)).toString('hex');
  const ownerSigning = crypto.ed25519Keypair();
  const ownerKx = crypto.x25519Keypair();
  const scopeKey = Buffer.from(crypto.randomBytes(32));

  try {
    const ownerSigningPk = Buffer.from(ownerSigning.publicKey).toString('base64');
    const ownerSigningSkB64 = Buffer.from(ownerSigning.secretKey).toString('base64');
    const ownerKxPk = Buffer.from(ownerKx.publicKey).toString('base64');
    const ownerKxSkB64 = Buffer.from(ownerKx.secretKey).toString('base64');
    const ownerMemberId = crypto.generichash(Buffer.from(ownerSigning.publicKey)).toString('hex').slice(0, 32);
    const brainDeviceId = deriveBrainDeviceId(brainId, Buffer.from(crypto.randomBytes(16)).toString('hex'), ownerSigning.secretKey, crypto);

    const wrappedOwner = wrapScopeKeyForMember({
      brainId,
      epoch: 1,
      memberId: ownerMemberId,
      recipientKxPk: ownerKx.publicKey,
      scopeKey,
      crypto,
    });

    const ctrlOpId = randomUuidV4(crypto);
    const { envelope: ctrlEnv } = signBrainControlOp({
      op_id: ctrlOpId,
      device_id: brainDeviceId,
      device_seq: 1,
      hlc: `${new Date().toISOString()}-0000-${brainDeviceId.slice(0, 12)}`,
      prev_op_hash: GENESIS_HASH,
      ownerSigningSecretKey: ownerSigning.secretKey,
      crypto,
      controlPayload: {
        kind: 'brain_epoch_rotate',
        brain_id: brainId,
        scope_id: scopeId,
        epoch: 1,
        prev_control_hash: GENESIS_HASH,
        owner_signing_pk: ownerSigningPk,
        roster: [
          {
            member_id: ownerMemberId,
            member_signing_pk: ownerSigningPk,
            member_kx_pk: ownerKxPk,
            role: 'owner',
          },
        ],
        wrapped_scope_keys: {
          [ownerMemberId]: wrappedOwner,
        },
      },
    });

    await v2FetchJson(params.opts, '/api/v2/brains', {
      method: 'POST',
      body: {
        brain_id: brainId,
        scope_id: scopeId,
        owner_member_id: ownerMemberId,
        owner_signing_pk: ownerSigningPk,
        owner_kx_pk: ownerKxPk,
        initial_control_op_id: ctrlOpId,
        initial_control_envelope_json: JSON.stringify(ctrlEnv),
      },
    });

    const nowIso = new Date().toISOString();
    const identity: BrainIdentityRecord = {
      brain_id: brainId,
      scope_id: scopeId,
      local_scope_name: params.localScopeName,
      role: 'owner',
      member_id: ownerMemberId,
      owner_signing_pk: ownerSigningPk,
      owner_signing_sk_b64: ownerSigningSkB64,
      member_signing_pk: ownerSigningPk,
      member_signing_sk_b64: ownerSigningSkB64,
      member_kx_pk: ownerKxPk,
      member_kx_sk_b64: ownerKxSkB64,
      brain_device_id: brainDeviceId,
      brain_token: params.opts.token,
      current_epoch: 1,
      revoked: false,
      created_at: nowIso,
      updated_at: nowIso,
    };
    params.vault.upsertBrainIdentity(identity);
    params.vault.upsertScopeKey({
      brain_id: brainId,
      scope_id: scopeId,
      local_scope_name: params.localScopeName,
      epoch: 1,
      scope_key_b64: scopeKey.toString('base64'),
      active: true,
      updated_at: nowIso,
    });
    params.vault.setSyncMeta(`brain_cursor:${brainId}`, '0');
    params.vault.save();

    return {
      brainId,
      scopeId,
      ownerMemberId,
      brainDeviceId,
      ownerSigningPk,
      ownerKxPk,
      identity,
    };
  } finally {
    crypto.secureZero(ownerSigning.secretKey);
    crypto.secureZero(ownerKx.secretKey);
    memzero(scopeKey, crypto);
  }
}

export async function startBrainPairingClient(params: {
  opts: V2ClientOptions;
  identity: BrainIdentityRecord;
  pairingId?: string;
  platform?: Platform;
}): Promise<{
  pairingId: string;
  brainId: string;
  initiatorSigningPk: string;
  initiatorKxPk: string;
}> {
  const crypto = (params.platform ?? getPlatform()).crypto;
  const pairingId = params.pairingId ?? Buffer.from(crypto.randomBytes(16)).toString('hex');
  const res = await v2FetchJson<{
    pairing: {
      brain_id: string;
      pairing_id: string;
      initiator_signing_pk: string;
      initiator_kx_pk: string;
    };
  }>(params.opts, `/api/v2/brains/${encodeURIComponent(params.identity.brain_id)}/pairing`, {
    method: 'POST',
    body: {
      pairing_id: pairingId,
      initiator_signing_pk: params.identity.owner_signing_pk,
      initiator_kx_pk: params.identity.member_kx_pk,
    },
  });
  return {
    pairingId: res.pairing.pairing_id,
    brainId: res.pairing.brain_id,
    initiatorSigningPk: res.pairing.initiator_signing_pk,
    initiatorKxPk: res.pairing.initiator_kx_pk,
  };
}

export async function respondBrainPairingClient(params: {
  opts: V2ClientOptions;
  brainId: string;
  pairingId: string;
  platform?: Platform;
}): Promise<{
  memberId: string;
  signingPk: string;
  signingSkB64: string;
  kxPk: string;
  kxSkB64: string;
  ownerSigningPk: string;
  ownerKxPk: string;
  sas: { digits: string; words: string[]; hex: string };
}> {
  const platform = params.platform ?? getPlatform();
  const crypto = platform.crypto;
  if (!crypto.ed25519Keypair || !crypto.x25519Keypair) {
    throw new Error('Ed25519/X25519 primitives required to pair.');
  }
  const signing = crypto.ed25519Keypair();
  const kx = crypto.x25519Keypair();
  try {
    const signingPk = Buffer.from(signing.publicKey).toString('base64');
    const signingSkB64 = Buffer.from(signing.secretKey).toString('base64');
    const kxPk = Buffer.from(kx.publicKey).toString('base64');
    const kxSkB64 = Buffer.from(kx.secretKey).toString('base64');
    const memberId = crypto.generichash(Buffer.from(signing.publicKey)).toString('hex').slice(0, 32);

    const res = await v2FetchJson<{
      pairing: {
        initiator_signing_pk: string;
        initiator_kx_pk: string;
      };
    }>(
      params.opts,
      `/api/v2/brains/${encodeURIComponent(params.brainId)}/pairing/${encodeURIComponent(params.pairingId)}/respond`,
      {
        method: 'POST',
        body: {
          peer_member_id: memberId,
          peer_signing_pk: signingPk,
          peer_kx_pk: kxPk,
        },
      },
    );

    const sas = computeBrainSas({
      brainId: params.brainId,
      ownerSigningPk: res.pairing.initiator_signing_pk,
      peerSigningPk: signingPk,
      ownerKxPk: res.pairing.initiator_kx_pk,
      peerKxPk: kxPk,
      crypto,
    });

    return {
      memberId,
      signingPk,
      signingSkB64,
      kxPk,
      kxSkB64,
      ownerSigningPk: res.pairing.initiator_signing_pk,
      ownerKxPk: res.pairing.initiator_kx_pk,
      sas,
    };
  } finally {
    crypto.secureZero(signing.secretKey);
    crypto.secureZero(kx.secretKey);
  }
}

export async function approveBrainMemberClient(params: {
  vault: Vault;
  opts: V2ClientOptions;
  identity: BrainIdentityRecord;
  pairingId: string;
  platform?: Platform;
}): Promise<{
  memberId: string;
  sas: { digits: string; words: string[]; hex: string };
  minActiveEpoch: number;
}> {
  const platform = params.platform ?? getPlatform();
  const crypto = platform.crypto;
  if (!params.identity.owner_signing_sk_b64) {
    throw new VaultAuthError('Only the Shared Brain owner can approve members.');
  }

  const pairResp = await v2FetchJson<{
    pairing: {
      initiator_signing_pk: string;
      initiator_kx_pk: string;
      peer_member_id: string | null;
      peer_signing_pk: string | null;
      peer_kx_pk: string | null;
      peer_token_hash: string | null;
    };
  }>(
    params.opts,
    `/api/v2/brains/${encodeURIComponent(params.identity.brain_id)}/pairing/${encodeURIComponent(params.pairingId)}`,
  );

  const p = pairResp.pairing;
  if (!p.peer_member_id || !p.peer_signing_pk || !p.peer_kx_pk || !p.peer_token_hash) {
    throw new Error('Peer has not responded to this pairing request yet.');
  }

  const sas = computeBrainSas({
    brainId: params.identity.brain_id,
    ownerSigningPk: p.initiator_signing_pk,
    peerSigningPk: p.peer_signing_pk,
    ownerKxPk: p.initiator_kx_pk,
    peerKxPk: p.peer_kx_pk,
    crypto,
  });

  const chain = await syncBrainControlChain(params.vault, params.opts, params.identity, platform);
  const scopeKeyRec = params.vault.getScopeKey(params.identity.scope_id, chain.latestEpoch);
  if (!scopeKeyRec) {
    throw new VaultAuthError(`Missing active epoch ${chain.latestEpoch} key.`);
  }
  const scopeKey = Buffer.from(scopeKeyRec.scope_key_b64, 'base64');
  const ownerSk = Buffer.from(params.identity.owner_signing_sk_b64, 'base64');

  try {
    const wrappedForPeer = wrapScopeKeyForMember({
      brainId: params.identity.brain_id,
      epoch: chain.latestEpoch,
      memberId: p.peer_member_id,
      recipientKxPk: Buffer.from(p.peer_kx_pk, 'base64'),
      scopeKey,
      crypto,
    });

    const nextRoster: BrainRosterMember[] = [
      ...chain.roster.filter((m) => m.member_id !== p.peer_member_id),
      {
        member_id: p.peer_member_id,
        member_signing_pk: p.peer_signing_pk,
        member_kx_pk: p.peer_kx_pk,
        role: 'member',
      },
    ];

    const ctrlOpId = randomUuidV4(crypto);
    const { envelope: ctrlEnv } = signBrainControlOp({
      op_id: ctrlOpId,
      device_id: params.identity.brain_device_id,
      device_seq: chain.roster.length + 1,
      hlc: `${new Date().toISOString()}-0000-${params.identity.brain_device_id.slice(0, 12)}`,
      prev_op_hash: chain.lastControlHash,
      ownerSigningSecretKey: ownerSk,
      crypto,
      controlPayload: {
        kind: 'brain_member_add',
        brain_id: params.identity.brain_id,
        scope_id: params.identity.scope_id,
        epoch: chain.latestEpoch,
        prev_control_hash: chain.lastControlHash,
        owner_signing_pk: params.identity.owner_signing_pk,
        roster: nextRoster,
        wrapped_scope_keys: {
          [p.peer_member_id]: wrappedForPeer,
        },
      },
    });

    const added = await v2FetchJson<{ min_active_epoch: number }>(
      params.opts,
      `/api/v2/brains/${encodeURIComponent(params.identity.brain_id)}/members`,
      {
        method: 'POST',
        body: {
          member_id: p.peer_member_id,
          member_token_hash: p.peer_token_hash,
          member_signing_pk: p.peer_signing_pk,
          member_kx_pk: p.peer_kx_pk,
          control_op_id: ctrlOpId,
          control_envelope_json: JSON.stringify(ctrlEnv),
          wrapped_scope_key: wrappedForPeer,
          pairing_id: params.pairingId,
        },
      },
    );

    return {
      memberId: p.peer_member_id,
      sas,
      minActiveEpoch: added.min_active_epoch,
    };
  } finally {
    memzero(scopeKey, crypto);
    memzero(ownerSk, crypto);
  }
}

export async function joinApprovedBrainClient(params: {
  vault: Vault;
  opts: V2ClientOptions;
  brainId: string;
  scopeId: string;
  localScopeName: string;
  pinnedOwnerSigningPk: string;
  memberId: string;
  memberSigningPk: string;
  memberSigningSkB64: string;
  memberKxPk: string;
  memberKxSkB64: string;
  platform?: Platform;
}): Promise<{ identity: BrainIdentityRecord; epoch: number }> {
  const platform = params.platform ?? getPlatform();
  const crypto = platform.crypto;
  const nowIso = new Date().toISOString();
  const brainDeviceId = deriveBrainDeviceId(
    params.brainId,
    params.memberId,
    Buffer.from(params.memberSigningSkB64, 'base64'),
    crypto,
  );

  const initial: BrainIdentityRecord = {
    brain_id: params.brainId,
    scope_id: params.scopeId,
    local_scope_name: params.localScopeName,
    role: 'member',
    member_id: params.memberId,
    owner_signing_pk: params.pinnedOwnerSigningPk,
    owner_signing_sk_b64: null,
    member_signing_pk: params.memberSigningPk,
    member_signing_sk_b64: params.memberSigningSkB64,
    member_kx_pk: params.memberKxPk,
    member_kx_sk_b64: params.memberKxSkB64,
    brain_device_id: brainDeviceId,
    brain_token: params.opts.token,
    current_epoch: 1,
    revoked: false,
    created_at: nowIso,
    updated_at: nowIso,
  };
  params.vault.upsertBrainIdentity(initial);
  params.vault.setSyncMeta(`brain_cursor:${params.brainId}`, '0');
  params.vault.save();

  const synced = await syncSharedBrainClient({
    vault: params.vault,
    opts: params.opts,
    brainId: params.brainId,
    platform,
  });
  const finalIdentity = params.vault.getBrainIdentity(params.brainId) ?? initial;
  return { identity: finalIdentity, epoch: synced.epoch };
}

export async function revokeAndRotateBrainClient(params: {
  vault: Vault;
  opts: V2ClientOptions;
  identity: BrainIdentityRecord;
  revokeMemberIds: string[];
  platform?: Platform;
}): Promise<{ nextEpoch: number; snapshotId: string }> {
  const platform = params.platform ?? getPlatform();
  const crypto = platform.crypto;
  if (!params.identity.owner_signing_sk_b64) {
    throw new VaultAuthError('Only the Shared Brain owner can revoke or rotate keys.');
  }

  const chain = await syncBrainControlChain(params.vault, params.opts, params.identity, platform);
  // Removing nobody must never read as success: the person would keep reading.
  const others = chain.roster.filter((m) => m.role !== 'owner').map((m) => m.member_id);
  const unknown = params.revokeMemberIds.filter((id) => !others.includes(id));
  if (unknown.length > 0) {
    throw new Error(
      `Nobody was removed. ${unknown.join(', ')} is not someone you share this folder with. ` +
        (others.length > 0 ? `Member ids in it: ${others.join(', ')}` : 'Nobody else is in it.'),
    );
  }
  const nextEpoch = chain.latestEpoch + 1;
  const revokeSet = new Set(params.revokeMemberIds);
  const nextRoster = chain.roster.filter((m) => m.role === 'owner' || !revokeSet.has(m.member_id));

  const nextScopeKey = Buffer.from(crypto.randomBytes(32));
  const ownerSk = Buffer.from(params.identity.owner_signing_sk_b64, 'base64');

  try {
    const wrappedKeys: Record<string, string> = {};
    for (const m of nextRoster) {
      wrappedKeys[m.member_id] = wrapScopeKeyForMember({
        brainId: params.identity.brain_id,
        epoch: nextEpoch,
        memberId: m.member_id,
        recipientKxPk: Buffer.from(m.member_kx_pk, 'base64'),
        scopeKey: nextScopeKey,
        crypto,
      });
    }

    const ctrlOpId = randomUuidV4(crypto);
    const { envelope: ctrlEnv } = signBrainControlOp({
      op_id: ctrlOpId,
      device_id: params.identity.brain_device_id,
      device_seq: chain.roster.length + nextEpoch,
      hlc: `${new Date().toISOString()}-0000-${params.identity.brain_device_id.slice(0, 12)}`,
      prev_op_hash: chain.lastControlHash,
      ownerSigningSecretKey: ownerSk,
      crypto,
      controlPayload: {
        kind: params.revokeMemberIds.length > 0 ? 'brain_member_revoke' : 'brain_epoch_rotate',
        brain_id: params.identity.brain_id,
        scope_id: params.identity.scope_id,
        epoch: nextEpoch,
        prev_control_hash: chain.lastControlHash,
        owner_signing_pk: params.identity.owner_signing_pk,
        roster: nextRoster,
        wrapped_scope_keys: wrappedKeys,
      },
    });

    const snap = params.vault.exportBrainScopeSnapshot(params.identity.brain_id, params.identity.local_scope_name);
    const snapshotId = Buffer.from(crypto.randomBytes(16)).toString('hex');
    const { blob } = packEncryptedV2Snapshot({
      targetId: params.identity.brain_id,
      snapshotSeq: chain.latestSeq,
      epoch: nextEpoch,
      key: nextScopeKey,
      payload: {
        kind: 'brain_snapshot_v1',
        brain_id: params.identity.brain_id,
        scope_id: params.identity.scope_id,
        epoch: nextEpoch,
        memories: snap.memories,
        questions: snap.questions,
        lww_registers: snap.lwwRegisters,
        oplog_heads: snap.heads,
      },
      sha256Hex: params.opts.sha256Hex,
      platform,
    });

    const route = params.revokeMemberIds.length > 0 ? 'revoke' : 'rotate';
    const rotated = await v2FetchJson<{ min_active_epoch: number }>(
      params.opts,
      `/api/v2/brains/${encodeURIComponent(params.identity.brain_id)}/${route}`,
      {
        method: 'POST',
        body: {
          expected_epoch: chain.latestEpoch,
          revoke_member_ids: params.revokeMemberIds,
          control_op_id: ctrlOpId,
          control_envelope_json: JSON.stringify(ctrlEnv),
          new_snapshot_id: snapshotId,
          new_snapshot_seq: chain.latestSeq,
          new_snapshot_b64: blob.toString('base64'),
        },
      },
    );

    const prevKey = params.vault.getScopeKey(params.identity.scope_id, chain.latestEpoch);
    if (prevKey) {
      params.vault.upsertScopeKey({ ...prevKey, active: false, updated_at: new Date().toISOString() });
    }
    params.vault.upsertScopeKey({
      brain_id: params.identity.brain_id,
      scope_id: params.identity.scope_id,
      local_scope_name: params.identity.local_scope_name,
      epoch: rotated.min_active_epoch,
      scope_key_b64: nextScopeKey.toString('base64'),
      active: true,
      updated_at: new Date().toISOString(),
    });
    params.vault.upsertBrainIdentity({
      ...params.identity,
      current_epoch: rotated.min_active_epoch,
      updated_at: new Date().toISOString(),
    });
    params.vault.save();

    return { nextEpoch: rotated.min_active_epoch, snapshotId };
  } finally {
    memzero(nextScopeKey, crypto);
    memzero(ownerSk, crypto);
  }
}

export async function syncSharedBrainClient(params: {
  vault: Vault;
  opts: V2ClientOptions;
  brainId: string;
  platform?: Platform;
}): Promise<{
  status: 'synced' | 'removed' | 'rebased';
  epoch: number;
  latestSeq: number;
  pulledOps: number;
  pushedOps: number;
}> {
  const platform = params.platform ?? getPlatform();
  const crypto = platform.crypto;
  const identity = params.vault.getBrainIdentity(params.brainId);
  if (!identity) throw new Error(`Shared brain ${params.brainId} is not registered locally.`);

  const chain = await syncBrainControlChain(params.vault, params.opts, identity, platform);
  if (chain.removed) {
    params.vault.clearOplogPending(params.vault.listOplogPending(params.brainId).map((p) => p.op_id));
    params.vault.save();
    return {
      status: 'removed',
      epoch: chain.latestEpoch,
      latestSeq: chain.latestSeq,
      pulledOps: 0,
      pushedOps: 0,
    };
  }

  let cursor = Number.parseInt(params.vault.getSyncMeta(`brain_cursor:${params.brainId}`) ?? '0', 10) || 0;
  let pulledOps = 0;
  let rebased = false;

  const pullOpsWithVerification = async (): Promise<void> => {
    while (true) {
      const page = await v2FetchJson<{
        latest_seq: number;
        compacted_before_seq: number;
        ops: V2RemoteOp[];
      }>(
        params.opts,
        `/api/v2/ops?target_id=${encodeURIComponent(params.brainId)}&since=${cursor}&limit=200`,
      );
      if (page.ops.length === 0) {
        cursor = Math.max(cursor, page.latest_seq);
        break;
      }
      for (const rop of page.ops) {
        cursor = Math.max(cursor, rop.server_seq);
        const env = JSON.parse(rop.envelope_json) as OplogEnvelope;
        if (env.envelope_kind === 'brain_control') continue;
        if (params.vault.isOplogApplied(params.brainId, rop.op_id)) continue;

        const keyRec = params.vault.getScopeKey(env.scope_id, env.epoch);
        if (!keyRec) {
          throw new VaultAuthError(`Missing epoch ${env.epoch} key for Shared Brain op ${rop.op_id}.`);
        }
        const key = Buffer.from(keyRec.scope_key_b64, 'base64');
        try {
          const opened = openSharedBrainEnvelopeWithRoster(env, key, params.brainId, chain.roster, crypto);
          params.vault.applyRemoteOp(opened.opPayload, {
            targetId: params.brainId,
            opId: env.op_id,
            scopeId: env.scope_id,
            deviceId: env.device_id,
            deviceSeq: env.device_seq,
            hlc: env.hlc,
            opHash: opened.opHash,
          });
          params.vault.setOplogHead(params.brainId, env.scope_id, env.device_id, env.device_seq, opened.opHash);
          pulledOps += 1;
        } finally {
          memzero(key, crypto);
        }
      }
      if (cursor >= page.latest_seq) break;
    }
  };

  if (cursor === 0 && chain.latestSnapshotId && chain.compactedBeforeSeq >= 0) {
    if (chain.compactedBeforeSeq > 0) {
      const rb = await rebaseOn410Or409({
        vault: params.vault,
        opts: params.opts,
        targetId: params.brainId,
        deviceId: identity.brain_device_id,
        brain: identity,
        platform,
      });
      if (rb.status === 'removed') {
        return { status: 'removed', epoch: rb.epoch, latestSeq: rb.latestSeq, pulledOps: 0, pushedOps: 0 };
      }
      cursor = rb.latestSeq;
      rebased = true;
    } else {
      const dl = await v2DownloadSnapshot(params.opts, chain.latestSnapshotId);
      const snapKeyRec = params.vault.getScopeKey(identity.scope_id, dl.epoch);
      if (snapKeyRec) {
        const sk = Buffer.from(snapKeyRec.scope_key_b64, 'base64');
        try {
          const decoded = unpackEncryptedV2Snapshot({
            blob: dl.bytes,
            expectedSha256: dl.sha256,
            targetId: params.brainId,
            snapshotSeq: dl.snapshotSeq,
            epoch: dl.epoch,
            key: sk,
            sha256Hex: params.opts.sha256Hex,
            platform,
          });
          if (decoded.kind === 'brain_snapshot_v1') {
            params.vault.applyBrainScopeSnapshot({
              brainId: params.brainId,
              localScopeName: identity.local_scope_name,
              memories: decoded.memories,
              questions: decoded.questions,
              lwwRegisters: decoded.lww_registers,
              heads: decoded.oplog_heads,
            });
            cursor = dl.snapshotSeq;
          }
        } finally {
          memzero(sk, crypto);
        }
      }
    }
  }

  try {
    await pullOpsWithVerification();
  } catch (err) {
    if (err instanceof CompactionRequiredError) {
      const rb = await rebaseOn410Or409({
        vault: params.vault,
        opts: params.opts,
        targetId: params.brainId,
        deviceId: identity.brain_device_id,
        brain: identity,
        platform,
      });
      if (rb.status === 'removed') {
        return { status: 'removed', epoch: rb.epoch, latestSeq: rb.latestSeq, pulledOps, pushedOps: 0 };
      }
      cursor = rb.latestSeq;
      rebased = true;
    } else {
      throw err;
    }
  }

  let pushedOps = 0;
  try {
    const pushRes = await pushOplogV2(params.vault, params.opts, {
      targetId: params.brainId,
      clientCursor: cursor,
    });
    cursor = pushRes.latestSeq;
    pushedOps = pushRes.pushedCount;
  } catch (err) {
    if (err instanceof CompactionRequiredError || err instanceof EpochStaleError) {
      const refreshedIdentity = params.vault.getBrainIdentity(params.brainId) ?? identity;
      const rb = await rebaseOn410Or409({
        vault: params.vault,
        opts: params.opts,
        targetId: params.brainId,
        deviceId: refreshedIdentity.brain_device_id,
        brain: refreshedIdentity,
        platform,
      });
      if (rb.status === 'removed') {
        return { status: 'removed', epoch: rb.epoch, latestSeq: rb.latestSeq, pulledOps, pushedOps: 0 };
      }
      cursor = rb.latestSeq;
      rebased = true;
      const pushRetry = await pushOplogV2(params.vault, params.opts, {
        targetId: params.brainId,
        clientCursor: cursor,
      });
      cursor = pushRetry.latestSeq;
      pushedOps = pushRetry.pushedCount;
    } else {
      throw err;
    }
  }

  params.vault.setSyncMeta(`brain_cursor:${params.brainId}`, String(cursor));
  params.vault.save();
  return {
    status: rebased ? 'rebased' : 'synced',
    epoch: (params.vault.getBrainIdentity(params.brainId) ?? identity).current_epoch,
    latestSeq: cursor,
    pulledOps,
    pushedOps,
  };
}

export { unwrapScopeKeyForMember };
