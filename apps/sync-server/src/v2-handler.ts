import { createHash, randomBytes } from 'node:crypto';
import type { SyncOptions, SyncRequest, SyncResponse } from './handler.js';
import { DEFAULT_CAP_BYTES, PART_BYTES, maxParts } from './parts.js';
import { resolveStorageName } from './storage-name.js';
import type { Storage } from './storage.js';
import type { V2OpInput } from './v2-types.js';

function json(status: number, body: Record<string, unknown>): SyncResponse {
  return { status, body };
}

function parseJsonBody(body: Buffer | null, maxBytes = 8 * 1024 * 1024): Record<string, unknown> | null {
  if (!body || body.length === 0 || body.length > maxBytes) return null;
  try {
    const parsed = JSON.parse(body.toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function checkAccessGate(
  tokenHash: string,
  options: SyncOptions,
): Promise<SyncResponse | null> {
  const inAllowlist = options.allowedTokenHashes?.has(tokenHash) ?? false;
  if (!inAllowlist) {
    if (options.subscriptionActive) {
      if (!(await options.subscriptionActive(tokenHash))) {
        return json(402, {
          error: 'A $10/month subscription is required to sync on this server.',
          subscribe: true,
        });
      }
    } else if (options.allowedTokenHashes) {
      return json(403, { error: 'This sync server is private.' });
    }
  }
  return null;
}

export async function handleV2Route(
  req: SyncRequest,
  pathname: string,
  searchParams: URLSearchParams,
  tokenHash: string,
  storage: Storage,
  options: SyncOptions,
): Promise<SyncResponse | null> {
  if (!pathname.startsWith('/api/v2/')) return null;

  const capBytes = options.capBytes ?? DEFAULT_CAP_BYTES;
  const partLimit = maxParts(capBytes);

  // A brain ends for every member when its owner deletes their hosted data (ADR 0107).
  const ended = async (ownerHash: string | null): Promise<SyncResponse | null> =>
    ownerHash !== null && ownerHash !== tokenHash && (await options.isClosed?.(ownerHash))
      ? json(404, { error: 'Brain not found.' })
      : null;
  const brainPathMatch = /^\/api\/v2\/brains\/([0-9a-f]{64})(?:\/|$)/.exec(pathname);
  if (brainPathMatch) {
    const gone = await ended(await storage.getSharedBrainOwnerTokenHash(brainPathMatch[1]!));
    if (gone) return gone;
  }

  // Pairing response & read for invited peers: checks invitee token instead of personal allowlist/brain ownership yet.
  const pairingRespondMatch = /^\/api\/v2\/brains\/([0-9a-f]{64})\/pairing\/([^/]+)\/respond$/.exec(pathname);
  if (pairingRespondMatch && req.method === 'POST') {
    const body = parseJsonBody(req.body);
    if (!body) return json(400, { error: 'Invalid JSON body.' });
    const brainId = pairingRespondMatch[1]!;
    const pairingId = pairingRespondMatch[2]!;
    const peerMemberId = typeof body.peer_member_id === 'string' ? body.peer_member_id : '';
    const peerSigningPk = typeof body.peer_signing_pk === 'string' ? body.peer_signing_pk : '';
    const peerKxPk = typeof body.peer_kx_pk === 'string' ? body.peer_kx_pk : '';
    if (!peerMemberId || !peerSigningPk || !peerKxPk) {
      return json(400, { error: 'Missing peer_member_id, peer_signing_pk, or peer_kx_pk.' });
    }
    const res = await storage.respondBrainPairing({
      brainId,
      pairingId,
      peerMemberId,
      peerSigningPk,
      peerKxPk,
      peerTokenHash: tokenHash,
    });
    if (!res.ok) return json(res.code, { error: res.code === 404 ? 'Pairing not found.' : 'Pairing already claimed.' });
    return json(200, { pairing: res.pairing });
  }

  const pairingGetMatch = /^\/api\/v2\/brains\/([0-9a-f]{64})\/pairing\/([^/]+)$/.exec(pathname);
  if (pairingGetMatch && req.method === 'GET') {
    const brainId = pairingGetMatch[1]!;
    const pairingId = pairingGetMatch[2]!;
    const owner = await storage.getSharedBrainOwnerTokenHash(brainId);
    const pairing = await storage.getBrainPairing(brainId, pairingId);
    if (!owner || !pairing) return json(404, { error: 'Pairing not found.' });
    if (tokenHash !== owner && tokenHash !== pairing.peer_token_hash) {
      return json(403, { error: 'Forbidden.' });
    }
    return json(200, { pairing });
  }

  // Clients send their plain account id; rows live under a per-token name (ADR 0109).
  const storageName = async (sentId: string, isGenesis = false): Promise<string> =>
    resolveStorageName(tokenHash, sentId, await storage.getV2StorageName(tokenHash), isGenesis);

  // Check whether target is a Shared Brain so owner billing applies (ADR 0103 §8.3).
  const gateTarget = async (targetId?: string): Promise<SyncResponse | null> => {
    let billingTokenHash = tokenHash;
    if (targetId) {
      const ownerHash = await storage.getSharedBrainOwnerTokenHash(targetId);
      const gone = await ended(ownerHash);
      if (gone) return gone;
      if (ownerHash) billingTokenHash = ownerHash;
    }
    return checkAccessGate(billingTokenHash, options);
  };
  const gateSnapshot = async (snapshotId: string): Promise<SyncResponse | null> => {
    const ownerHash = await storage.getV2SnapshotOwnerTokenHash(snapshotId);
    return (await ended(ownerHash)) ?? checkAccessGate(ownerHash ?? tokenHash, options);
  };

  // Only these two routes take target_id from the query. Anywhere else it must not pick who pays.
  const readsQueryTarget = req.method === 'GET' && (pathname === '/api/v2/ops' || pathname === '/api/v2/status');
  const sentQueryId = (readsQueryTarget && searchParams.get('target_id')) || undefined;
  if (sentQueryId !== undefined && !/^[0-9a-f]{64}$/.test(sentQueryId)) {
    return json(400, { error: 'Missing valid target_id.' });
  }
  const queryTargetId = sentQueryId === undefined ? undefined : await storageName(sentQueryId);
  const deferGateToRoute =
    (req.method === 'POST' &&
      (pathname === '/api/v2/ops' ||
        pathname === '/api/v2/snapshots/uploads' ||
        /^\/api\/v2\/snapshots\/uploads\/[0-9a-zA-Z_-]+\/commit$/.test(pathname))) ||
    (req.method === 'PUT' && /^\/api\/v2\/snapshots\/uploads\/[0-9a-zA-Z_-]+\/\d{1,3}$/.test(pathname)) ||
    (req.method === 'GET' &&
      (/^\/api\/v2\/snapshots\/[0-9a-zA-Z_-]+$/.test(pathname) ||
        /^\/api\/v2\/snapshots\/[0-9a-zA-Z_-]+\/parts\/\d{1,3}$/.test(pathname)));

  if (!deferGateToRoute) {
    const gateErr = await gateTarget(brainPathMatch?.[1] ?? queryTargetId);
    if (gateErr) return gateErr;
  }

  if (pathname === '/api/v2/migrate-from-v1' && req.method === 'POST') {
    const body = parseJsonBody(req.body, 16 * 1024 * 1024);
    if (!body) return json(400, { error: 'Invalid JSON body.' });
    const accountId = typeof body.account_id === 'string' ? body.account_id : '';
    const snapshotId = typeof body.snapshot_id === 'string' ? body.snapshot_id : '';
    const expectedV1 = body.expected_v1_version;
    const sha = typeof body.snapshot_sha256 === 'string' ? body.snapshot_sha256 : '';
    const sizeBytes = Number(body.snapshot_size_bytes ?? 0);
    const parts = Number(body.snapshot_parts ?? 0);
    const inlineBlob = typeof body.snapshot_b64 === 'string' ? Buffer.from(body.snapshot_b64, 'base64') : undefined;
    if (
      !/^[0-9a-f]{64}$/.test(accountId) ||
      !snapshotId ||
      typeof expectedV1 !== 'number' ||
      !Number.isInteger(expectedV1) ||
      expectedV1 < 0 ||
      !/^[0-9a-f]{64}$/.test(sha)
    ) {
      return json(400, { error: 'Invalid migrate-from-v1 parameters.' });
    }
    const res = await storage.migrateFromV1(tokenHash, {
      accountId: await storageName(accountId, true),
      snapshotId,
      expectedV1Version: expectedV1,
      snapshotSha256: sha,
      snapshotSizeBytes: inlineBlob ? inlineBlob.length : sizeBytes,
      snapshotParts: parts,
      snapshotBlob: inlineBlob,
    });
    if (!res.ok) return json(res.code, { error: res.message, ...(res.currentVersion !== undefined ? { current_v1_version: res.currentVersion } : {}) });
    return json(200, { status: { ...res.status, account_id: accountId } });
  }

  if (pathname === '/api/v2/status' && req.method === 'GET') {
    const res = await storage.getV2Status(tokenHash, queryTargetId);
    if (!res.ok) return json(res.code, { error: res.code === 403 ? 'Forbidden.' : 'Not migrated to v2.' });
    return json(200, { ...res.status, account_id: sentQueryId ?? res.status.account_id, is_brain: res.isBrain, min_active_epoch: res.minActiveEpoch });
  }

  if (pathname === '/api/v2/ops' && req.method === 'POST') {
    const body = parseJsonBody(req.body);
    if (!body) return json(400, { error: 'Invalid JSON body.' });
    const sentId = typeof body.target_id === 'string' ? body.target_id : '';
    const clientCursor = Number(body.client_cursor);
    const opsRaw = body.ops;
    if (!/^[0-9a-f]{64}$/.test(sentId) || !Number.isInteger(clientCursor) || clientCursor < 0 || !Array.isArray(opsRaw)) {
      return json(400, { error: 'Invalid push ops payload.' });
    }
    const targetId = await storageName(sentId);
    const opGate = await gateTarget(targetId);
    if (opGate) return opGate;
    const ops: V2OpInput[] = [];
    for (const item of opsRaw) {
      if (!item || typeof item !== 'object') return json(400, { error: 'Invalid op item.' });
      const o = item as Record<string, unknown>;
      if (
        typeof o.op_id !== 'string' ||
        typeof o.scope_id !== 'string' ||
        typeof o.epoch !== 'number' ||
        !Number.isInteger(o.epoch) ||
        typeof o.device_id !== 'string' ||
        typeof o.device_seq !== 'number' ||
        typeof o.envelope_json !== 'string'
      ) {
        return json(400, { error: 'Malformed op item fields.' });
      }
      ops.push({
        op_id: o.op_id,
        scope_id: o.scope_id,
        epoch: o.epoch,
        device_id: o.device_id,
        device_seq: o.device_seq,
        envelope_json: o.envelope_json,
      });
    }
    const res = await storage.pushV2Ops(tokenHash, { targetId, clientCursor, ops });
    if (!res.ok) {
      return json(res.code, {
        error: res.message,
        ...(res.compacted_before_seq !== undefined ? { compacted_before_seq: res.compacted_before_seq } : {}),
        ...(res.latest_snapshot_id !== undefined ? { latest_snapshot_id: res.latest_snapshot_id } : {}),
        ...(res.min_active_epoch !== undefined ? { min_active_epoch: res.min_active_epoch } : {}),
      });
    }
    return json(200, { latest_seq: res.latest_seq, seqs: res.seqs });
  }

  if (pathname === '/api/v2/ops' && req.method === 'GET') {
    if (!queryTargetId || !sentQueryId) {
      return json(400, { error: 'Missing valid target_id.' });
    }
    const since = Number.parseInt(searchParams.get('since') ?? '0', 10);
    const limit = Math.min(500, Math.max(1, Number.parseInt(searchParams.get('limit') ?? '200', 10) || 200));
    if (!Number.isInteger(since) || since < 0) return json(400, { error: 'Invalid since cursor.' });
    const res = await storage.pullV2Ops(tokenHash, { targetId: queryTargetId, since, limit });
    if (!res.ok) {
      return json(res.code, {
        error: res.message,
        ...(res.compacted_before_seq !== undefined ? { compacted_before_seq: res.compacted_before_seq } : {}),
        ...(res.latest_snapshot_id !== undefined ? { latest_snapshot_id: res.latest_snapshot_id } : {}),
      });
    }
    return json(200, {
      latest_seq: res.latest_seq,
      compacted_before_seq: res.compacted_before_seq,
      ops: res.ops.map((o) => ({ ...o, target_id: sentQueryId })),
    });
  }

  if (pathname === '/api/v2/snapshots/uploads' && req.method === 'POST') {
    const body = parseJsonBody(req.body);
    if (!body) return json(400, { error: 'Invalid JSON body.' });
    const sentId = typeof body.target_id === 'string' ? body.target_id : '';
    const snapshotSeq = Number(body.snapshot_seq ?? 0);
    const epoch = Number(body.epoch ?? 1);
    const isGenesis = body.is_genesis === true;
    const snapshotId = typeof body.snapshot_id === 'string' && body.snapshot_id ? body.snapshot_id : randomBytes(16).toString('hex');
    if (!/^[0-9a-f]{64}$/.test(sentId) || !Number.isInteger(snapshotSeq) || snapshotSeq < 0 || !Number.isInteger(epoch) || epoch < 1) {
      return json(400, { error: 'Invalid snapshot upload parameters.' });
    }
    const targetId = await storageName(sentId, isGenesis);
    const uploadGate = await gateTarget(targetId);
    if (uploadGate) return uploadGate;
    const res = await storage.createV2SnapshotUpload(tokenHash, {
      snapshotId,
      targetId,
      snapshotSeq,
      epoch,
      isGenesis,
    });
    if (!res.ok) return json(res.code, { error: res.code === 409 ? 'Snapshot id is already in use.' : 'Forbidden.' });
    return json(200, { snapshot_id: snapshotId, part_bytes: PART_BYTES, max_parts: partLimit, cap_bytes: capBytes });
  }

  const snapCommitMatch = /^\/api\/v2\/snapshots\/uploads\/([0-9a-zA-Z_-]+)\/commit$/.exec(pathname);
  if (snapCommitMatch && req.method === 'POST') {
    const body = parseJsonBody(req.body, 16 * 1024 * 1024);
    if (!body) return json(400, { error: 'Invalid JSON body.' });
    const snapshotId = snapCommitMatch[1]!;
    const sentId = typeof body.target_id === 'string' ? body.target_id : '';
    const snapshotSeq = Number(body.snapshot_seq ?? 0);
    const epoch = Number(body.epoch ?? 1);
    const isGenesis = body.is_genesis === true;
    const sha256 = typeof body.sha256 === 'string' ? body.sha256 : '';
    const sizeBytes = Number(body.size_bytes ?? 0);
    const parts = Number(body.parts ?? 0);
    const blob = typeof body.blob_b64 === 'string' ? Buffer.from(body.blob_b64, 'base64') : undefined;
    if (!/^[0-9a-f]{64}$/.test(sentId) || !/^[0-9a-f]{64}$/.test(sha256)) {
      return json(400, { error: 'Invalid snapshot commit payload.' });
    }
    const targetId = await storageName(sentId, isGenesis);
    const commitGate = await gateTarget(targetId);
    if (commitGate) return commitGate;
    const res = await storage.commitV2Snapshot(tokenHash, {
      snapshotId,
      targetId,
      snapshotSeq,
      epoch,
      isGenesis,
      sha256,
      sizeBytes: blob ? blob.length : sizeBytes,
      parts,
      blob,
    });
    if (!res.ok) return json(res.code, { error: res.message });
    return json(200, { snapshot_id: snapshotId, compacted_before_seq: res.compacted_before_seq });
  }

  const snapPartPutMatch = /^\/api\/v2\/snapshots\/uploads\/([0-9a-zA-Z_-]+)\/(\d{1,3})$/.exec(pathname);
  if (snapPartPutMatch && req.method === 'PUT') {
    const snapshotId = snapPartPutMatch[1]!;
    const partGate = await gateSnapshot(snapshotId);
    if (partGate) return partGate;
    const n = Number(snapPartPutMatch[2]!);
    const bytes = req.body ?? Buffer.alloc(0);
    if (bytes.length === 0 || bytes.length > PART_BYTES || n < 0 || n >= partLimit) {
      return json(400, { error: 'Invalid snapshot part.' });
    }
    const res = await storage.putV2SnapshotPart(tokenHash, snapshotId, n, bytes);
    if (res !== 'ok') return json(409, { error: 'Unknown or closed snapshot upload.' });
    return json(200, { ok: true });
  }

  const snapPartGetMatch = /^\/api\/v2\/snapshots\/([0-9a-zA-Z_-]+)\/parts\/(\d{1,3})$/.exec(pathname);
  if (snapPartGetMatch && req.method === 'GET') {
    const partGate = await gateSnapshot(snapPartGetMatch[1]!);
    if (partGate) return partGate;
    const bytes = await storage.getV2SnapshotPart(tokenHash, snapPartGetMatch[1]!, Number(snapPartGetMatch[2]!));
    if (!bytes) return json(404, { error: 'Snapshot part not found.' });
    return {
      status: 200,
      body: bytes,
      headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' },
    };
  }

  const snapGetMatch = /^\/api\/v2\/snapshots\/([0-9a-zA-Z_-]+)$/.exec(pathname);
  if (snapGetMatch && req.method === 'GET') {
    const getGate = await gateSnapshot(snapGetMatch[1]!);
    if (getGate) return getGate;
    const res = await storage.getV2Snapshot(tokenHash, snapGetMatch[1]!);
    if (!res.ok) return json(res.code, { error: res.code === 403 ? 'Forbidden.' : 'Snapshot not found.' });
    return {
      status: 200,
      body: res.bytes,
      headers: {
        'content-type': 'application/octet-stream',
        'x-snapshot-seq': String(res.meta.snapshot_seq),
        'x-epoch': String(res.meta.epoch),
        'x-sha256': res.meta.sha256,
        'x-parts': String(res.meta.parts),
        'cache-control': 'no-store',
      },
    };
  }

  // --- Shared Brain management routes ---
  if (pathname === '/api/v2/brains' && req.method === 'POST') {
    const body = parseJsonBody(req.body);
    if (!body) return json(400, { error: 'Invalid JSON body.' });
    const brainId = typeof body.brain_id === 'string' ? body.brain_id : '';
    const scopeId = typeof body.scope_id === 'string' ? body.scope_id : '';
    const ownerMemberId = typeof body.owner_member_id === 'string' ? body.owner_member_id : '';
    const ownerSigningPk = typeof body.owner_signing_pk === 'string' ? body.owner_signing_pk : '';
    const ownerKxPk = typeof body.owner_kx_pk === 'string' ? body.owner_kx_pk : '';
    if (!/^[0-9a-f]{64}$/.test(brainId) || !/^[0-9a-f]{64}$/.test(scopeId) || !ownerMemberId || !ownerSigningPk || !ownerKxPk) {
      return json(400, { error: 'Invalid shared brain registration payload.' });
    }
    const res = await storage.createSharedBrain(tokenHash, {
      brainId,
      scopeId,
      ownerMemberId,
      ownerSigningPk,
      ownerKxPk,
      initialControlOpId: typeof body.initial_control_op_id === 'string' ? body.initial_control_op_id : undefined,
      initialControlEnvelopeJson: typeof body.initial_control_envelope_json === 'string' ? body.initial_control_envelope_json : undefined,
    });
    if (!res.ok) return json(res.code, { error: res.message });
    return json(200, { brain: res.brain });
  }

  const pairingCreateMatch = /^\/api\/v2\/brains\/([0-9a-f]{64})\/pairing$/.exec(pathname);
  if (pairingCreateMatch && req.method === 'POST') {
    const body = parseJsonBody(req.body);
    if (!body) return json(400, { error: 'Invalid JSON body.' });
    const pairingId = typeof body.pairing_id === 'string' ? body.pairing_id : randomBytes(16).toString('hex');
    const initiatorSigningPk = typeof body.initiator_signing_pk === 'string' ? body.initiator_signing_pk : '';
    const initiatorKxPk = typeof body.initiator_kx_pk === 'string' ? body.initiator_kx_pk : '';
    if (!initiatorSigningPk || !initiatorKxPk) return json(400, { error: 'Missing initiator keys.' });
    const res = await storage.createBrainPairing(tokenHash, {
      brainId: pairingCreateMatch[1]!,
      pairingId,
      initiatorSigningPk,
      initiatorKxPk,
    });
    if (!res.ok) return json(res.code, { error: res.code === 403 ? 'Owner only.' : 'Brain not found.' });
    return json(200, { pairing: res.pairing });
  }

  const membersMatch = /^\/api\/v2\/brains\/([0-9a-f]{64})\/members$/.exec(pathname);
  if (membersMatch && req.method === 'POST') {
    const body = parseJsonBody(req.body);
    if (!body) return json(400, { error: 'Invalid JSON body.' });
    const memberId = typeof body.member_id === 'string' ? body.member_id : '';
    const memberTokenHash = typeof body.member_token_hash === 'string' ? body.member_token_hash : '';
    const memberSigningPk = typeof body.member_signing_pk === 'string' ? body.member_signing_pk : '';
    const memberKxPk = typeof body.member_kx_pk === 'string' ? body.member_kx_pk : '';
    if (!memberId || !/^[0-9a-f]{64}$/.test(memberTokenHash) || !memberSigningPk || !memberKxPk) {
      return json(400, { error: 'Invalid member fields.' });
    }
    if (await options.isClosed?.(memberTokenHash)) return json(409, { error: 'Unable to add member.' });
    const res = await storage.addSharedBrainMember(tokenHash, {
      brainId: membersMatch[1]!,
      memberId,
      memberTokenHash,
      memberSigningPk,
      memberKxPk,
      controlOpId: typeof body.control_op_id === 'string' ? body.control_op_id : undefined,
      controlEnvelopeJson: typeof body.control_envelope_json === 'string' ? body.control_envelope_json : undefined,
      wrappedScopeKey: typeof body.wrapped_scope_key === 'string' ? body.wrapped_scope_key : undefined,
      pairingId: typeof body.pairing_id === 'string' ? body.pairing_id : undefined,
    });
    if (!res.ok) return json(res.code, { error: 'Unable to add member.' });
    return json(200, { min_active_epoch: res.min_active_epoch });
  }

  const controlMatch = /^\/api\/v2\/brains\/([0-9a-f]{64})\/control$/.exec(pathname);
  if (controlMatch && req.method === 'GET') {
    const res = await storage.listBrainControlOps(tokenHash, controlMatch[1]!);
    if (!res.ok) return json(res.code, { error: res.code === 403 ? 'Forbidden.' : 'Brain not found.' });
    return json(200, { brain: res.brain, ops: res.ops });
  }

  const rotateRevokeMatch = /^\/api\/v2\/brains\/([0-9a-f]{64})\/(rotate|revoke)$/.exec(pathname);
  if (rotateRevokeMatch && req.method === 'POST') {
    const body = parseJsonBody(req.body, 16 * 1024 * 1024);
    if (!body) return json(400, { error: 'Invalid JSON body.' });
    const brainId = rotateRevokeMatch[1]!;
    const expectedEpoch = Number(body.expected_epoch);
    const controlOpId = typeof body.control_op_id === 'string' ? body.control_op_id : '';
    const controlEnvelopeJson = typeof body.control_envelope_json === 'string' ? body.control_envelope_json : '';
    const revokeMemberIds = Array.isArray(body.revoke_member_ids)
      ? body.revoke_member_ids.filter((x): x is string => typeof x === 'string')
      : [];
    if (!Number.isInteger(expectedEpoch) || expectedEpoch < 1 || !controlOpId || !controlEnvelopeJson) {
      return json(400, { error: 'Invalid rotate/revoke payload.' });
    }
    const snapB64 = typeof body.new_snapshot_b64 === 'string' ? body.new_snapshot_b64 : undefined;
    const snapBlob = snapB64 ? Buffer.from(snapB64, 'base64') : undefined;
    const snapSha = snapBlob ? createHash('sha256').update(snapBlob).digest('hex') : undefined;
    const res = await storage.rotateOrRevokeSharedBrain(tokenHash, {
      brainId,
      expectedEpoch,
      revokeMemberIds,
      controlOpId,
      controlEnvelopeJson,
      newSnapshotId: typeof body.new_snapshot_id === 'string' ? body.new_snapshot_id : undefined,
      newSnapshotSeq: typeof body.new_snapshot_seq === 'number' ? body.new_snapshot_seq : undefined,
      newSnapshotBlob: snapBlob,
      newSnapshotSha256: snapSha,
    });
    if (!res.ok) {
      return json(res.code, {
        error: res.code === 409 ? 'EpochConflict' : res.code === 403 ? 'Owner only.' : 'Brain not found.',
        ...(res.min_active_epoch !== undefined ? { min_active_epoch: res.min_active_epoch } : {}),
      });
    }
    return json(200, { min_active_epoch: res.min_active_epoch });
  }

  return json(404, { error: 'Not found.' });
}
