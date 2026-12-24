import { createHash } from 'node:crypto';
import {
  advanceHlc,
  formatHlc,
  GENESIS_HASH,
  getPlatform,
  kdfParamsInBounds,
  openOplogOp,
  parseHlc,
  sealOplogOp,
  Vault,
  VaultAuthError,
  type KdfParams,
  type LwwRegisterRecord,
  type OplogEnvelope,
  type OplogOpPayload,
  type Platform,
} from '@northkeep/core';
import { timeoutSignal } from '../abort.js';
import { SubscriptionRequiredError } from '../client.js';
import { HostedDataDeletedError } from '../hosted-account.js';

const NKV2_MAGIC = Buffer.from('NKV2', 'ascii');
const NK2K_MAGIC = Buffer.from('NK2K', 'ascii');
const NK2K_SALT_BYTES = 16;
const NK2K_KDF_HEADER_BYTES = NK2K_SALT_BYTES + 8;
const NONCE_BYTES = 24;
export const SINGLE_SNAPSHOT_MAX_BYTES = 1_500_000; // stay well inside 8 MB JSON limit after base64
const DEFAULT_TIMEOUT_MS = 30_000;

export class UpgradeRequiredError extends Error {
  readonly status = 426;
  constructor(message = 'Client protocol too old for v2 op-log sync. Upgrade to NorthKeep >= v0.33.0.') {
    super(message);
    this.name = 'UpgradeRequiredError';
  }
}

export class CompactionRequiredError extends Error {
  readonly status = 410;
  readonly compactedBeforeSeq: number;
  readonly latestSnapshotId: string;
  constructor(compactedBeforeSeq: number, latestSnapshotId: string) {
    super(`Compaction required before seq ${compactedBeforeSeq} (snapshot ${latestSnapshotId}).`);
    this.name = 'CompactionRequiredError';
    this.compactedBeforeSeq = compactedBeforeSeq;
    this.latestSnapshotId = latestSnapshotId;
  }
}

export class EpochStaleError extends Error {
  readonly status = 409;
  readonly minActiveEpoch: number;
  constructor(minActiveEpoch: number) {
    super(`Shared brain epoch is stale (server min_active_epoch=${minActiveEpoch}).`);
    this.name = 'EpochStaleError';
    this.minActiveEpoch = minActiveEpoch;
  }
}

export interface V2ClientOptions {
  serverUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  sha256Hex?: (bytes: Uint8Array) => string;
}

export function computeSha256Hex(bytes: Uint8Array, sha256Hex?: (b: Uint8Array) => string): string {
  return sha256Hex ? sha256Hex(bytes) : createHash('sha256').update(bytes).digest('hex');
}

export function randomUuidV4(crypto: Platform['crypto'] = getPlatform().crypto): string {
  const b = Buffer.from(crypto.randomBytes(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export interface V2RemoteStatus {
  account_id: string;
  latest_seq: number;
  compacted_before_seq: number;
  latest_snapshot_id: string;
  genesis_snapshot_id: string;
  migration_epoch: number;
  migrated_from_v1_version: number | null;
  cap_bytes: number;
  is_brain?: boolean;
  min_active_epoch?: number;
}

export interface V2RemoteOp {
  target_id: string;
  server_seq: number;
  op_id: string;
  scope_id: string;
  epoch: number;
  device_id: string;
  device_seq: number;
  envelope_json: string;
  created_at: string;
}

export type V2SnapshotPayload =
  | {
      kind: 'personal_snapshot_v1';
      sqlite_b64: string;
    }
  | {
      kind: 'brain_snapshot_v1';
      brain_id: string;
      scope_id: string;
      epoch: number;
      memories: Array<Record<string, unknown>>;
      questions: Array<Record<string, unknown>>;
      lww_registers: LwwRegisterRecord[];
      oplog_heads: Array<{
        target_id: string;
        scope_id: string;
        device_id: string;
        last_seq: number;
        last_op_hash: string;
      }>;
    };

function trimBase(url: string): string {
  return url.replace(/\/+$/, '');
}

function snapshotAad(targetId: string, snapshotSeq: number, epoch: number): Buffer {
  return Buffer.from(`northkeep-v2-snapshot:${targetId}:seq=${snapshotSeq}:epoch=${epoch}`, 'utf8');
}

function encodeKdfHeader(kdfHeader: { salt: Buffer; kdf: KdfParams }): Buffer {
  if (kdfHeader.salt.length !== NK2K_SALT_BYTES) {
    throw new VaultAuthError(`Snapshot KDF salt must be ${NK2K_SALT_BYTES} bytes.`);
  }
  const buf = Buffer.alloc(NK2K_KDF_HEADER_BYTES);
  kdfHeader.salt.copy(buf, 0);
  buf.writeUInt32LE(kdfHeader.kdf.opslimit, NK2K_SALT_BYTES);
  buf.writeUInt32LE(kdfHeader.kdf.memlimit, NK2K_SALT_BYTES + 4);
  return buf;
}

export function readV2SnapshotKdfHeader(blob: Buffer): { salt: Buffer; kdf: KdfParams } | null {
  const minLen = NK2K_MAGIC.length + NK2K_KDF_HEADER_BYTES + NONCE_BYTES + 16;
  if (blob.length < minLen || Buffer.compare(blob.subarray(0, NK2K_MAGIC.length), NK2K_MAGIC) !== 0) {
    return null;
  }
  const offset = NK2K_MAGIC.length;
  const salt = Buffer.from(blob.subarray(offset, offset + NK2K_SALT_BYTES));
  const opslimit = blob.readUInt32LE(offset + NK2K_SALT_BYTES);
  const memlimit = blob.readUInt32LE(offset + NK2K_SALT_BYTES + 4);
  const kdf: KdfParams = { opslimit, memlimit };
  if (!kdfParamsInBounds(kdf)) {
    throw new VaultAuthError('Snapshot KDF parameters are out of bounds.');
  }
  return { salt, kdf };
}

function decryptSnapshotPayload(
  crypto: Platform['crypto'],
  ct: Buffer,
  aad: Buffer,
  nonce: Buffer,
  key: Buffer,
): V2SnapshotPayload {
  let pt: Buffer;
  try {
    pt = crypto.aeadDecrypt(ct, aad, nonce, key);
  } catch (err) {
    if (err instanceof VaultAuthError) throw err;
    throw new VaultAuthError('Snapshot decryption failed.');
  }
  return JSON.parse(pt.toString('utf8')) as V2SnapshotPayload;
}

export function packEncryptedV2Snapshot(params: {
  targetId: string;
  snapshotSeq: number;
  epoch: number;
  key: Buffer;
  payload: V2SnapshotPayload;
  kdfHeader?: { salt: Buffer; kdf: KdfParams };
  sha256Hex?: (bytes: Uint8Array) => string;
  platform?: Platform;
}): { blob: Buffer; sha256: string } {
  const crypto = (params.platform ?? getPlatform()).crypto;
  const nonce = Buffer.from(crypto.randomBytes(NONCE_BYTES));
  const pt = Buffer.from(JSON.stringify(params.payload), 'utf8');
  const baseAad = snapshotAad(params.targetId, params.snapshotSeq, params.epoch);
  let blob: Buffer;
  if (params.kdfHeader) {
    const kdfBuf = encodeKdfHeader(params.kdfHeader);
    const aad = Buffer.concat([baseAad, kdfBuf]);
    const ct = crypto.aeadEncrypt(pt, aad, nonce, params.key);
    blob = Buffer.concat([NK2K_MAGIC, kdfBuf, nonce, ct]);
  } else {
    const ct = crypto.aeadEncrypt(pt, baseAad, nonce, params.key);
    blob = Buffer.concat([NKV2_MAGIC, nonce, ct]);
  }
  const sha256 = computeSha256Hex(blob, params.sha256Hex);
  return { blob, sha256 };
}

export function unpackEncryptedV2Snapshot(params: {
  blob: Buffer;
  expectedSha256?: string;
  targetId: string;
  snapshotSeq: number;
  epoch: number;
  key: Buffer;
  sha256Hex?: (bytes: Uint8Array) => string;
  platform?: Platform;
}): V2SnapshotPayload {
  const crypto = (params.platform ?? getPlatform()).crypto;
  if (params.expectedSha256) {
    const actual = computeSha256Hex(params.blob, params.sha256Hex);
    if (actual !== params.expectedSha256) {
      throw new VaultAuthError('Snapshot SHA-256 verification failed.');
    }
  }
  const baseAad = snapshotAad(params.targetId, params.snapshotSeq, params.epoch);
  if (
    params.blob.length >= NK2K_MAGIC.length &&
    Buffer.compare(params.blob.subarray(0, NK2K_MAGIC.length), NK2K_MAGIC) === 0
  ) {
    // Bounds-check KDF header and authenticate header bytes alongside snapshot AAD.
    readV2SnapshotKdfHeader(params.blob);
    const minLen = NK2K_MAGIC.length + NK2K_KDF_HEADER_BYTES + NONCE_BYTES + 16;
    if (params.blob.length < minLen) {
      throw new VaultAuthError('Invalid NK2K snapshot length.');
    }
    const kdfStart = NK2K_MAGIC.length;
    const kdfEnd = kdfStart + NK2K_KDF_HEADER_BYTES;
    const kdfBuf = Buffer.from(params.blob.subarray(kdfStart, kdfEnd));
    const nonce = Buffer.from(params.blob.subarray(kdfEnd, kdfEnd + NONCE_BYTES));
    const ct = Buffer.from(params.blob.subarray(kdfEnd + NONCE_BYTES));
    return decryptSnapshotPayload(crypto, ct, Buffer.concat([baseAad, kdfBuf]), nonce, params.key);
  }

  const minLen = NKV2_MAGIC.length + NONCE_BYTES + 16;
  if (params.blob.length < minLen || Buffer.compare(params.blob.subarray(0, NKV2_MAGIC.length), NKV2_MAGIC) !== 0) {
    throw new VaultAuthError('Invalid NKV2 snapshot magic header.');
  }
  const nonce = Buffer.from(params.blob.subarray(NKV2_MAGIC.length, NKV2_MAGIC.length + NONCE_BYTES));
  const ct = Buffer.from(params.blob.subarray(NKV2_MAGIC.length + NONCE_BYTES));
  return decryptSnapshotPayload(crypto, ct, baseAad, nonce, params.key);
}

export async function v2FetchJson<T = Record<string, unknown>>(
  opts: V2ClientOptions,
  pathAndQuery: string,
  init: { method?: 'GET' | 'POST'; body?: unknown } = {},
): Promise<T> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const res = await fetchFn(`${trimBase(opts.serverUrl)}${pathAndQuery}`, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${opts.token}`,
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    redirect: 'error',
    signal: timeoutSignal(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });

  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
  }

  if (res.status === 402) throw new SubscriptionRequiredError();
  if (res.status === 403 && parsed.deleted === true) throw new HostedDataDeletedError();
  if (res.status === 426) {
    throw new UpgradeRequiredError(typeof parsed.error === 'string' ? parsed.error : undefined);
  }
  if (res.status === 410) {
    throw new CompactionRequiredError(
      Number(parsed.compacted_before_seq ?? 0),
      typeof parsed.latest_snapshot_id === 'string' ? parsed.latest_snapshot_id : '',
    );
  }
  if (res.status === 409 && typeof parsed.min_active_epoch === 'number') {
    throw new EpochStaleError(parsed.min_active_epoch);
  }
  if (!res.ok) {
    const err = new Error(`Sync v2 request failed (HTTP ${res.status}).`) as Error & {
      status?: number;
      body?: Record<string, unknown>;
    };
    err.status = res.status;
    err.body = parsed;
    throw err;
  }
  return parsed as T;
}

export async function v2GetStatus(opts: V2ClientOptions, targetId?: string): Promise<V2RemoteStatus> {
  const qs = targetId ? `?target_id=${encodeURIComponent(targetId)}` : '';
  return v2FetchJson<V2RemoteStatus>(opts, `/api/v2/status${qs}`);
}

export async function v2UploadAndCommitSnapshot(
  opts: V2ClientOptions,
  params: {
    snapshotId: string;
    targetId: string;
    snapshotSeq: number;
    epoch: number;
    isGenesis?: boolean;
    blob: Buffer;
    sha256: string;
  },
): Promise<{ snapshot_id: string; compacted_before_seq: number; parts: number }> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const create = await v2FetchJson<{
    snapshot_id: string;
    part_bytes: number;
    max_parts: number;
    cap_bytes: number;
  }>(opts, '/api/v2/snapshots/uploads', {
    method: 'POST',
    body: {
      snapshot_id: params.snapshotId,
      target_id: params.targetId,
      snapshot_seq: params.snapshotSeq,
      epoch: params.epoch,
      is_genesis: params.isGenesis === true,
    },
  });

  if (params.blob.length <= SINGLE_SNAPSHOT_MAX_BYTES) {
    const res = await v2FetchJson<{ snapshot_id: string; compacted_before_seq: number }>(
      opts,
      `/api/v2/snapshots/uploads/${encodeURIComponent(params.snapshotId)}/commit`,
      {
        method: 'POST',
        body: {
          target_id: params.targetId,
          snapshot_seq: params.snapshotSeq,
          epoch: params.epoch,
          is_genesis: params.isGenesis === true,
          sha256: params.sha256,
          size_bytes: params.blob.length,
          parts: 0,
          blob_b64: params.blob.toString('base64'),
        },
      },
    );
    return { ...res, parts: 0 };
  }

  const partBytes = Math.max(1, create.part_bytes);
  const parts = Math.ceil(params.blob.length / partBytes);
  for (let i = 0; i < parts; i += 1) {
    const start = i * partBytes;
    const end = Math.min(params.blob.length, start + partBytes);
    const slice = Buffer.from(params.blob.subarray(start, end));
    const putRes = await fetchFn(
      `${trimBase(opts.serverUrl)}/api/v2/snapshots/uploads/${encodeURIComponent(params.snapshotId)}/${i}`,
      {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${opts.token}`,
          'content-type': 'application/octet-stream',
        },
        body: new Uint8Array(slice),
        redirect: 'error',
        signal: timeoutSignal(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      },
    );
    if (putRes.status === 402) throw new SubscriptionRequiredError();
    if (!putRes.ok) {
      throw new Error(`Snapshot part upload failed (HTTP ${putRes.status}).`);
    }
  }

  const res = await v2FetchJson<{ snapshot_id: string; compacted_before_seq: number }>(
    opts,
    `/api/v2/snapshots/uploads/${encodeURIComponent(params.snapshotId)}/commit`,
    {
      method: 'POST',
      body: {
        target_id: params.targetId,
        snapshot_seq: params.snapshotSeq,
        epoch: params.epoch,
        is_genesis: params.isGenesis === true,
        sha256: params.sha256,
        size_bytes: params.blob.length,
        parts,
      },
    },
  );
  return { ...res, parts };
}

export async function v2DownloadSnapshot(
  opts: V2ClientOptions,
  snapshotId: string,
): Promise<{
  bytes: Buffer;
  snapshotSeq: number;
  epoch: number;
  sha256: string;
}> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const res = await fetchFn(
    `${trimBase(opts.serverUrl)}/api/v2/snapshots/${encodeURIComponent(snapshotId)}`,
    {
      method: 'GET',
      headers: { authorization: `Bearer ${opts.token}` },
      redirect: 'error',
      signal: timeoutSignal(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    },
  );
  if (res.status === 402) throw new SubscriptionRequiredError();
  if (!res.ok) throw new Error(`Snapshot download failed (HTTP ${res.status}).`);

  const snapshotSeq = Number(res.headers.get('x-snapshot-seq') ?? '0');
  const epoch = Number(res.headers.get('x-epoch') ?? '1');
  const sha256 = res.headers.get('x-sha256') ?? '';
  const parts = Number(res.headers.get('x-parts') ?? '0');

  let bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length === 0 && parts > 0) {
    const chunks: Buffer[] = [];
    for (let i = 0; i < parts; i += 1) {
      const partRes = await fetchFn(
        `${trimBase(opts.serverUrl)}/api/v2/snapshots/${encodeURIComponent(snapshotId)}/parts/${i}`,
        {
          method: 'GET',
          headers: { authorization: `Bearer ${opts.token}` },
          redirect: 'error',
          signal: timeoutSignal(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
        },
      );
      if (!partRes.ok) throw new Error(`Snapshot part download failed (HTTP ${partRes.status}).`);
      chunks.push(Buffer.from(await partRes.arrayBuffer()));
    }
    bytes = Buffer.concat(chunks);
  }
  const actualSha = computeSha256Hex(bytes, opts.sha256Hex);
  if (sha256 && actualSha !== sha256) {
    throw new VaultAuthError('Downloaded snapshot SHA-256 mismatch.');
  }
  return { bytes, snapshotSeq, epoch, sha256 };
}

/** Seals a local op and persists it in `oplog_pending` + `oplog_heads`. Caller calls `vault.save()`. */
export function enqueueSealedV2Op(
  vault: Vault,
  params: {
    envelopeKind: 'scope_op' | 'vault_control';
    targetId: string;
    scopeId: string;
    epoch: number;
    deviceId: string;
    opId: string;
    scopeKey: Buffer;
    opPayload: OplogOpPayload;
    signingSecretKey?: Uint8Array;
    physicalNowMs?: number;
    hlcOverride?: string;
    platform?: Platform;
  },
): { envelope: OplogEnvelope; opHash: string } {
  const head = vault.getOplogHead(params.targetId, params.scopeId, params.deviceId);
  const deviceSeq = (head?.last_seq ?? 0) + 1;
  const prevOpHash = head?.last_op_hash ?? GENESIS_HASH;
  const lastMeta = vault.getSyncMeta('oplog_last_hlc');
  const lastHlc = lastMeta ? parseHlc(lastMeta) : null;
  const hlc =
    params.hlcOverride ??
    formatHlc(advanceHlc(lastHlc, params.physicalNowMs ?? Date.now(), params.deviceId));
  const { envelope, opHash } = sealOplogOp({
    envelope_kind: params.envelopeKind,
    target_id: params.targetId,
    op_id: params.opId,
    device_id: params.deviceId,
    device_seq: deviceSeq,
    hlc,
    prev_op_hash: prevOpHash,
    scope_id: params.scopeId,
    epoch: params.epoch,
    scopeKey: params.scopeKey,
    opPayload: params.opPayload,
    signingSecretKey: params.signingSecretKey,
    crypto: (params.platform ?? getPlatform()).crypto,
  });
  vault.setOplogHead(params.targetId, params.scopeId, params.deviceId, deviceSeq, opHash);
  vault.enqueueOplogPending(envelope);
  vault.setSyncMeta('oplog_last_hlc', hlc);
  return { envelope, opHash };
}

/**
 * `latestSeq` is the caller's next cursor, not the server's head: another device can push
 * between our pull and this push, and its ops must stay ahead of the cursor to be pulled.
 */
export async function pushOplogV2(
  vault: Vault,
  opts: V2ClientOptions,
  params: {
    targetId: string;
    clientCursor: number;
  },
): Promise<{ latestSeq: number; pushedCount: number }> {
  const rawPending = vault.listOplogPending(params.targetId);
  if (rawPending.length === 0) {
    return { latestSeq: params.clientCursor, pushedCount: 0 };
  }
  const pending = [
    ...rawPending.filter((p) => p.envelope.envelope_kind === 'vault_control'),
    ...rawPending.filter((p) => p.envelope.envelope_kind !== 'vault_control'),
  ];
  const resp = await v2FetchJson<{
    latest_seq: number;
    seqs: Array<{ op_id: string; server_seq: number }>;
  }>(opts, '/api/v2/ops', {
    method: 'POST',
    body: {
      target_id: params.targetId,
      client_cursor: params.clientCursor,
      ops: pending.map((p) => ({
        op_id: p.op_id,
        scope_id: p.scope_id,
        epoch: p.epoch,
        device_id: p.envelope.device_id,
        device_seq: p.envelope.device_seq,
        envelope_json: JSON.stringify(p.envelope),
      })),
    },
  });
  vault.clearOplogPending(pending.map((p) => p.op_id));
  for (const p of pending) {
    vault.recordOplogApplied({
      target_id: params.targetId,
      op_id: p.op_id,
      device_id: p.envelope.device_id,
      device_seq: p.envelope.device_seq,
      hlc: p.envelope.hlc,
      op_hash: p.envelope.prev_op_hash,
    });
  }
  const ownSeqs = new Set(resp.seqs.map((s) => s.server_seq));
  let latestSeq = params.clientCursor;
  while (ownSeqs.has(latestSeq + 1)) latestSeq += 1;
  return { latestSeq, pushedCount: pending.length };
}

export async function pullOplogV2(
  vault: Vault,
  opts: V2ClientOptions,
  params: {
    targetId: string;
    since: number;
    resolveScopeKey: (scopeId: string, epoch: number) => Buffer | null;
    resolveSenderSigningPk?: (deviceId: string, envelope: OplogEnvelope) => Uint8Array | null;
    platform?: Platform;
  },
): Promise<{
  latestSeq: number;
  compactedBeforeSeq: number;
  appliedCount: number;
  conflicts: Array<{ op_id: string; parentForgottenConflict?: boolean; pairConflictId?: string; projectConflict?: string }>;
}> {
  const crypto = (params.platform ?? getPlatform()).crypto;
  let cursor = params.since;
  let latestSeq = params.since;
  let compactedBeforeSeq = 0;
  let appliedCount = 0;
  let controlScannedUpTo = params.since;
  const conflicts: Array<{
    op_id: string;
    parentForgottenConflict?: boolean;
    pairConflictId?: string;
    projectConflict?: string;
  }> = [];

  const applyOneRemoteOp = (remoteOp: V2RemoteOp, envelope: OplogEnvelope): { missingKey: boolean } => {
    if (envelope.envelope_kind === 'brain_control') {
      return { missingKey: false };
    }
    if (vault.isOplogApplied(params.targetId, remoteOp.op_id)) {
      return { missingKey: false };
    }
    const key = params.resolveScopeKey(envelope.scope_id, envelope.epoch);
    if (!key) {
      return { missingKey: true };
    }
    const signerPk = params.resolveSenderSigningPk
      ? params.resolveSenderSigningPk(envelope.device_id, envelope)
      : null;
    if (params.resolveSenderSigningPk && !signerPk) {
      throw new VaultAuthError(`Untrusted sender device ${envelope.device_id} for Shared Brain op.`);
    }
    const { opPayload, opHash } = openOplogOp({
      envelope,
      scopeKey: key,
      expectedTargetId: params.targetId,
      signerPublicKey: signerPk ?? undefined,
      crypto,
    });
    const res = vault.applyRemoteOp(opPayload, {
      targetId: params.targetId,
      opId: envelope.op_id,
      scopeId: envelope.scope_id,
      deviceId: envelope.device_id,
      deviceSeq: envelope.device_seq,
      hlc: envelope.hlc,
      opHash,
    });
    if (res.applied) {
      appliedCount += 1;
      if (res.parentForgottenConflict || res.pairConflictId || res.projectConflict) {
        conflicts.push({
          op_id: envelope.op_id,
          parentForgottenConflict: res.parentForgottenConflict,
          pairConflictId: res.pairConflictId,
          projectConflict: res.projectConflict,
        });
      }
    }
    const existingHead = vault.getOplogHead(params.targetId, envelope.scope_id, envelope.device_id);
    if (!existingHead || envelope.device_seq > existingHead.last_seq) {
      vault.setOplogHead(params.targetId, envelope.scope_id, envelope.device_id, envelope.device_seq, opHash);
    }
    return { missingKey: false };
  };

  const scanAheadVaultControlOps = async (startSeq: number, targetLatestSeq: number): Promise<void> => {
    let scanCursor = startSeq;
    let currentLatest = targetLatestSeq;
    while (scanCursor < currentLatest) {
      const ahead = await v2FetchJson<{
        latest_seq: number;
        compacted_before_seq: number;
        ops: V2RemoteOp[];
      }>(
        opts,
        `/api/v2/ops?target_id=${encodeURIComponent(params.targetId)}&since=${scanCursor}&limit=200`,
      );
      currentLatest = Math.max(currentLatest, ahead.latest_seq);
      latestSeq = Math.max(latestSeq, ahead.latest_seq);
      compactedBeforeSeq = Math.max(compactedBeforeSeq, ahead.compacted_before_seq);
      if (ahead.ops.length === 0) break;
      for (const rop of ahead.ops) {
        scanCursor = Math.max(scanCursor, rop.server_seq);
        const env = JSON.parse(rop.envelope_json) as OplogEnvelope;
        if (env.envelope_kind === 'vault_control' && !vault.isOplogApplied(params.targetId, rop.op_id)) {
          const applied = applyOneRemoteOp(rop, env);
          if (applied.missingKey) {
            throw new VaultAuthError(`Missing scope key for scope ${env.scope_id} epoch ${env.epoch}.`);
          }
        }
      }
      controlScannedUpTo = Math.max(controlScannedUpTo, scanCursor);
      if (scanCursor >= currentLatest) break;
    }
    controlScannedUpTo = Math.max(controlScannedUpTo, currentLatest);
  };

  while (true) {
    const page = await v2FetchJson<{
      latest_seq: number;
      compacted_before_seq: number;
      ops: V2RemoteOp[];
    }>(
      opts,
      `/api/v2/ops?target_id=${encodeURIComponent(params.targetId)}&since=${cursor}&limit=200`,
    );
    latestSeq = Math.max(latestSeq, page.latest_seq);
    compactedBeforeSeq = Math.max(compactedBeforeSeq, page.compacted_before_seq);
    if (page.ops.length === 0) break;

    const parsed = page.ops.map((remoteOp) => ({
      remoteOp,
      envelope: JSON.parse(remoteOp.envelope_json) as OplogEnvelope,
    }));

    for (const { remoteOp, envelope } of parsed) {
      if (envelope.envelope_kind !== 'vault_control') continue;
      if (vault.isOplogApplied(params.targetId, remoteOp.op_id)) continue;
      const res = applyOneRemoteOp(remoteOp, envelope);
      if (res.missingKey) {
        throw new VaultAuthError(`Missing scope key for scope ${envelope.scope_id} epoch ${envelope.epoch}.`);
      }
    }
    controlScannedUpTo = Math.max(controlScannedUpTo, parsed[parsed.length - 1]!.remoteOp.server_seq);

    for (const { remoteOp, envelope } of parsed) {
      cursor = Math.max(cursor, remoteOp.server_seq);
      if (envelope.envelope_kind === 'brain_control' || envelope.envelope_kind === 'vault_control') {
        continue;
      }
      if (vault.isOplogApplied(params.targetId, remoteOp.op_id)) {
        continue;
      }
      let res = applyOneRemoteOp(remoteOp, envelope);
      if (res.missingKey && controlScannedUpTo < latestSeq) {
        await scanAheadVaultControlOps(controlScannedUpTo, latestSeq);
        res = applyOneRemoteOp(remoteOp, envelope);
      }
      if (res.missingKey) {
        throw new VaultAuthError(`Missing scope key for scope ${envelope.scope_id} epoch ${envelope.epoch}.`);
      }
    }
    if (cursor >= latestSeq) break;
  }

  return { latestSeq, compactedBeforeSeq, appliedCount, conflicts };
}

export async function compactOplogV2(
  vault: Vault,
  opts: V2ClientOptions,
  params: {
    targetId: string;
    snapshotSeq: number;
    epoch: number;
    key: Buffer;
    brain?: { brainId: string; scopeId: string; localScopeName: string };
    snapshotId?: string;
    isGenesis?: boolean;
    platform?: Platform;
  },
): Promise<{ snapshotId: string; compactedBeforeSeq: number }> {
  const platform = params.platform ?? getPlatform();
  const snapshotId = params.snapshotId ?? platform.crypto.randomBytes(16).toString('hex');
  const payload: V2SnapshotPayload = params.brain
    ? (() => {
        const snap = vault.exportBrainScopeSnapshot(params.brain.brainId, params.brain.localScopeName);
        return {
          kind: 'brain_snapshot_v1',
          brain_id: params.brain.brainId,
          scope_id: params.brain.scopeId,
          epoch: params.epoch,
          memories: snap.memories,
          questions: snap.questions,
          lww_registers: snap.lwwRegisters,
          oplog_heads: snap.heads,
        };
      })()
    : {
        kind: 'personal_snapshot_v1',
        sqlite_b64: vault.exportSnapshotImage().toString('base64'),
      };

  const { blob, sha256 } = packEncryptedV2Snapshot({
    targetId: params.targetId,
    snapshotSeq: params.snapshotSeq,
    epoch: params.epoch,
    key: params.key,
    payload,
    kdfHeader: params.brain ? undefined : vault.getHeaderParams(),
    sha256Hex: opts.sha256Hex,
    platform,
  });
  const committed = await v2UploadAndCommitSnapshot(opts, {
    snapshotId,
    targetId: params.targetId,
    snapshotSeq: params.snapshotSeq,
    epoch: params.epoch,
    isGenesis: params.isGenesis,
    blob,
    sha256,
  });
  return { snapshotId: committed.snapshot_id, compactedBeforeSeq: committed.compacted_before_seq };
}
