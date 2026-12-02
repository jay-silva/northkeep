import { createHash, randomBytes } from 'node:crypto';
import {
  advanceHlc,
  formatHlc,
  GENESIS_HASH,
  getPlatform,
  openOplogOp,
  parseHlc,
  sealOplogOp,
  Vault,
  VaultAuthError,
  type LwwRegisterRecord,
  type OplogEnvelope,
  type OplogOpPayload,
  type Platform,
} from '@northkeep/core';
import { SubscriptionRequiredError } from '../client.js';

const NKV2_MAGIC = Buffer.from('NKV2', 'ascii');
const NONCE_BYTES = 24;
const SINGLE_SNAPSHOT_MAX_BYTES = 1_500_000; // stay well inside 8 MB JSON limit after base64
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

export function packEncryptedV2Snapshot(params: {
  targetId: string;
  snapshotSeq: number;
  epoch: number;
  key: Buffer;
  payload: V2SnapshotPayload;
  platform?: Platform;
}): { blob: Buffer; sha256: string } {
  const crypto = (params.platform ?? getPlatform()).crypto;
  const nonce = randomBytes(NONCE_BYTES);
  const pt = Buffer.from(JSON.stringify(params.payload), 'utf8');
  const aad = snapshotAad(params.targetId, params.snapshotSeq, params.epoch);
  const ct = crypto.aeadEncrypt(pt, aad, nonce, params.key);
  const blob = Buffer.concat([NKV2_MAGIC, nonce, ct]);
  const sha256 = createHash('sha256').update(blob).digest('hex');
  return { blob, sha256 };
}

export function unpackEncryptedV2Snapshot(params: {
  blob: Buffer;
  expectedSha256?: string;
  targetId: string;
  snapshotSeq: number;
  epoch: number;
  key: Buffer;
  platform?: Platform;
}): V2SnapshotPayload {
  const crypto = (params.platform ?? getPlatform()).crypto;
  if (params.expectedSha256) {
    const actual = createHash('sha256').update(params.blob).digest('hex');
    if (actual !== params.expectedSha256) {
      throw new VaultAuthError('Snapshot SHA-256 verification failed.');
    }
  }
  const minLen = NKV2_MAGIC.length + NONCE_BYTES + 16;
  if (params.blob.length < minLen || Buffer.compare(params.blob.subarray(0, NKV2_MAGIC.length), NKV2_MAGIC) !== 0) {
    throw new VaultAuthError('Invalid NKV2 snapshot magic header.');
  }
  const nonce = Buffer.from(params.blob.subarray(NKV2_MAGIC.length, NKV2_MAGIC.length + NONCE_BYTES));
  const ct = Buffer.from(params.blob.subarray(NKV2_MAGIC.length + NONCE_BYTES));
  const aad = snapshotAad(params.targetId, params.snapshotSeq, params.epoch);
  const pt = crypto.aeadDecrypt(ct, aad, nonce, params.key);
  return JSON.parse(pt.toString('utf8')) as V2SnapshotPayload;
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
    signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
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
): Promise<{ snapshot_id: string; compacted_before_seq: number }> {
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
    return v2FetchJson<{ snapshot_id: string; compacted_before_seq: number }>(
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
        signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      },
    );
    if (putRes.status === 402) throw new SubscriptionRequiredError();
    if (!putRes.ok) {
      throw new Error(`Snapshot part upload failed (HTTP ${putRes.status}).`);
    }
  }

  return v2FetchJson<{ snapshot_id: string; compacted_before_seq: number }>(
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
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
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
          signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
        },
      );
      if (!partRes.ok) throw new Error(`Snapshot part download failed (HTTP ${partRes.status}).`);
      chunks.push(Buffer.from(await partRes.arrayBuffer()));
    }
    bytes = Buffer.concat(chunks);
  }
  const actualSha = createHash('sha256').update(bytes).digest('hex');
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

export async function pushOplogV2(
  vault: Vault,
  opts: V2ClientOptions,
  params: {
    targetId: string;
    clientCursor: number;
  },
): Promise<{ latestSeq: number; pushedCount: number }> {
  const pending = vault.listOplogPending(params.targetId);
  if (pending.length === 0) {
    const st = await v2GetStatus(opts, params.targetId);
    return { latestSeq: st.latest_seq, pushedCount: 0 };
  }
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
  return { latestSeq: resp.latest_seq, pushedCount: pending.length };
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
  const conflicts: Array<{
    op_id: string;
    parentForgottenConflict?: boolean;
    pairConflictId?: string;
    projectConflict?: string;
  }> = [];

  while (true) {
    const page = await v2FetchJson<{
      latest_seq: number;
      compacted_before_seq: number;
      ops: V2RemoteOp[];
    }>(
      opts,
      `/api/v2/ops?target_id=${encodeURIComponent(params.targetId)}&since=${cursor}&limit=200`,
    );
    latestSeq = page.latest_seq;
    compactedBeforeSeq = page.compacted_before_seq;
    if (page.ops.length === 0) break;

    for (const remoteOp of page.ops) {
      cursor = Math.max(cursor, remoteOp.server_seq);
      const envelope = JSON.parse(remoteOp.envelope_json) as OplogEnvelope;
      if (envelope.envelope_kind === 'brain_control') {
        continue;
      }
      if (vault.isOplogApplied(params.targetId, remoteOp.op_id)) {
        continue;
      }
      const key = params.resolveScopeKey(envelope.scope_id, envelope.epoch);
      if (!key) {
        throw new VaultAuthError(`Missing scope key for scope ${envelope.scope_id} epoch ${envelope.epoch}.`);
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
  const snapshotId = params.snapshotId ?? randomBytes(16).toString('hex');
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
    platform: params.platform,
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
