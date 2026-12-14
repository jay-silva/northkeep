import { createHash } from 'node:crypto';
import { OPEN_UPLOAD_TTL_MS, SUPERSEDED_KEEP_MAX, SUPERSEDED_READABLE_MS, DEFAULT_CAP_BYTES } from './parts.js';
import type {
  SharedBrainControlOp,
  SharedBrainMember,
  SharedBrainMeta,
  SharedBrainPairing,
  V2OpInput,
  V2OpRecord,
  V2SnapshotMeta,
  V2Status,
} from './v2-types.js';

/**
 * Storage abstraction for the sync server. The handler is written against this
 * interface so it can run over an in-memory map in tests and Neon Postgres in
 * production. Every implementation stores CIPHERTEXT + version only — never
 * plaintext, never a key (invariant #2).
 */

export interface StoredBlob {
  /** Empty when the version is stored in parts (uploadId set). */
  blob: Buffer;
  uploadId: string | null;
  parts: number;
  version: number;
  sha256: string;
  size: number;
  updatedAt: string;
}

/** Status metadata only: never the blob (ADR 0078 D2). */
export interface BlobMeta {
  version: number;
  sha256: string;
  size: number;
  updatedAt: string;
  /** Set when the current version is stored in parts (ADR 0078 D1), else null. */
  uploadId: string | null;
  /** Part count when uploadId is set, else 0. */
  parts: number;
}

export type PartWrite = 'ok' | 'unknown_upload';

export type CommitResult =
  | { ok: true; version: number }
  | { ok: false; reason: 'conflict'; version: number }
  | { ok: false; reason: 'replaced' };

export interface PutResult {
  ok: boolean;
  /** New version on success; the server's current version on conflict. */
  version: number;
}

/**
 * A subscription record (M5b). Keyed by the account's `token_hash` — the SAME
 * anonymous key the blob is stored under. We deliberately store NO email or
 * card here (invariant #2 spirit): those live only in Stripe. This links a
 * paying customer to an *encrypted* vault, never to its contents.
 */
export interface StoredSubscription {
  tokenHash: string;
  stripeCustomerId: string;
  stripeSubscriptionId: string;
  /** Stripe subscription status, e.g. 'active' | 'trialing' | 'canceled' | 'past_due'. */
  status: string;
  /** Unix seconds; access is allowed only while status is active/trialing and this is in the future. */
  currentPeriodEnd: number;
}

/** Stripe statuses after which a subscription never bills again; final per subscription id. */
export const ENDED: ReadonlySet<string> = new Set(['canceled', 'incomplete_expired']);

export interface Storage {
  get(tokenHash: string): Promise<StoredBlob | null>;
  /**
   * Optimistic-concurrency write. `baseVersion === 0` creates the account's
   * first blob (fails as a conflict if one already exists); otherwise updates
   * only if the current version equals `baseVersion` (else conflict).
   */
  put(tokenHash: string, blob: Buffer, sha256: string, baseVersion: number): Promise<PutResult>;

  // --- parts (ADR 0078 D1) ---
  getMeta(tokenHash: string): Promise<BlobMeta | null>;
  /** Opens an upload for this account; any other open upload becomes replaced. */
  createUpload(tokenHash: string, uploadId: string): Promise<void>;
  /** Write-once: a part already written keeps its first bytes. */
  putPart(tokenHash: string, uploadId: string, n: number, bytes: Buffer): Promise<PartWrite>;
  /** [index, bytes] of this account's OPEN upload in index order, or null. */
  readOpenParts(tokenHash: string, uploadId: string): Promise<Array<[number, Buffer]> | null>;
  /**
   * One atomic step: claims the open upload and installs it as version base+1
   * only if the account is still at `base` and the part count matches.
   */
  commitUpload(
    tokenHash: string,
    uploadId: string,
    base: number,
    sha256: string,
    size: number,
    parts: number,
  ): Promise<CommitResult>;
  /** Part n of a committed upload of this account still kept, or null. */
  getPart(tokenHash: string, uploadId: string, n: number): Promise<Buffer | null>;
  /** Drops expired, replaced and superseded uploads for this account. */
  pruneUploads(tokenHash: string): Promise<void>;

  // --- billing (M5b) ---
  /** The subscription for this account, or null. */
  getSubscription(tokenHash: string): Promise<StoredSubscription | null>;
  /** Upsert from a completed Checkout (we know the token hash here). */
  upsertSubscription(sub: StoredSubscription): Promise<void>;
  /**
   * Update status/period by Stripe subscription id — used by
   * subscription.updated/deleted webhooks, which don't carry the token hash.
   * No-op if we've never seen that subscription id.
   */
  updateSubscriptionByStripeId(
    stripeSubscriptionId: string,
    status: string,
    currentPeriodEnd: number,
  ): Promise<void>;
  /** The account whose stored subscription this is, or null. */
  tokenHashOfSubscription(stripeSubscriptionId: string): Promise<string | null>;
  /** Store a subscription in place of the named one if that is stored and ended, or (null) if the account has none. */
  adoptSubscription(replacesId: string | null, sub: StoredSubscription): Promise<void>;

  // --- v2 op-log & Shared Brains (ADR 0103) ---
  isMigratedToV2(tokenHash: string): Promise<boolean>;
  /** The caller's own v2 storage name, or null before the upgrade. */
  getV2StorageName(tokenHash: string): Promise<string | null>;
  migrateFromV1(
    tokenHash: string,
    params: {
      accountId: string;
      snapshotId: string;
      expectedV1Version: number;
      snapshotSha256: string;
      snapshotSizeBytes: number;
      snapshotParts: number;
      snapshotBlob?: Buffer;
    },
  ): Promise<{ ok: true; status: V2Status } | { ok: false; code: 400 | 409; currentVersion?: number; message: string }>;
  getV2Status(
    callerTokenHash: string,
    targetId?: string,
  ): Promise<{ ok: true; status: V2Status; isBrain: boolean; minActiveEpoch: number } | { ok: false; code: 403 | 404 }>;
  createV2SnapshotUpload(
    callerTokenHash: string,
    params: { snapshotId: string; targetId: string; snapshotSeq: number; epoch: number; isGenesis: boolean },
  ): Promise<{ ok: true } | { ok: false; code: 403 | 409 }>;
  putV2SnapshotPart(callerTokenHash: string, snapshotId: string, n: number, bytes: Buffer): Promise<'ok' | 'unknown_upload'>;
  commitV2Snapshot(
    callerTokenHash: string,
    params: {
      snapshotId: string;
      targetId: string;
      snapshotSeq: number;
      epoch: number;
      isGenesis: boolean;
      sha256: string;
      sizeBytes: number;
      parts: number;
      blob?: Buffer;
    },
  ): Promise<{ ok: true; compacted_before_seq: number } | { ok: false; code: 400 | 403 | 409; message: string }>;
  getV2Snapshot(
    callerTokenHash: string,
    snapshotId: string,
  ): Promise<{ ok: true; meta: V2SnapshotMeta; bytes: Buffer } | { ok: false; code: 403 | 404 }>;
  getV2SnapshotPart(callerTokenHash: string, snapshotId: string, n: number): Promise<Buffer | null>;
  pushV2Ops(
    callerTokenHash: string,
    params: { targetId: string; clientCursor: number; ops: V2OpInput[] },
  ): Promise<
    | { ok: true; latest_seq: number; seqs: Array<{ op_id: string; server_seq: number }> }
    | {
        ok: false;
        code: 403 | 404 | 409 | 410;
        compacted_before_seq?: number;
        latest_snapshot_id?: string;
        min_active_epoch?: number;
        message: string;
      }
  >;
  pullV2Ops(
    callerTokenHash: string,
    params: { targetId: string; since: number; limit: number },
  ): Promise<
    | { ok: true; latest_seq: number; compacted_before_seq: number; ops: V2OpRecord[] }
    | { ok: false; code: 403 | 404 | 410; compacted_before_seq?: number; latest_snapshot_id?: string; message: string }
  >;
  createSharedBrain(
    ownerTokenHash: string,
    params: {
      brainId: string;
      scopeId: string;
      ownerMemberId: string;
      ownerSigningPk: string;
      ownerKxPk: string;
      initialControlOpId?: string;
      initialControlEnvelopeJson?: string;
    },
  ): Promise<{ ok: true; brain: SharedBrainMeta } | { ok: false; code: 409; message: string }>;
  createBrainPairing(
    callerTokenHash: string,
    params: { brainId: string; pairingId: string; initiatorSigningPk: string; initiatorKxPk: string },
  ): Promise<{ ok: true; pairing: SharedBrainPairing } | { ok: false; code: 403 | 404 }>;
  respondBrainPairing(params: {
    brainId: string;
    pairingId: string;
    peerMemberId: string;
    peerSigningPk: string;
    peerKxPk: string;
    peerTokenHash: string;
  }): Promise<{ ok: true; pairing: SharedBrainPairing } | { ok: false; code: 404 | 409 }>;
  getBrainPairing(brainId: string, pairingId: string): Promise<SharedBrainPairing | null>;
  addSharedBrainMember(
    callerTokenHash: string,
    params: {
      brainId: string;
      memberId: string;
      memberTokenHash: string;
      memberSigningPk: string;
      memberKxPk: string;
      controlOpId?: string;
      controlEnvelopeJson?: string;
      wrappedScopeKey?: string;
      pairingId?: string;
    },
  ): Promise<{ ok: true; min_active_epoch: number } | { ok: false; code: 403 | 404 | 409 }>;
  listBrainControlOps(
    callerTokenHash: string,
    brainId: string,
  ): Promise<{ ok: true; brain: SharedBrainMeta; ops: SharedBrainControlOp[] } | { ok: false; code: 403 | 404 }>;
  rotateOrRevokeSharedBrain(
    callerTokenHash: string,
    params: {
      brainId: string;
      expectedEpoch: number;
      revokeMemberIds: string[];
      controlOpId: string;
      controlEnvelopeJson: string;
      newSnapshotId?: string;
      newSnapshotSeq?: number;
      newSnapshotBlob?: Buffer;
      newSnapshotSha256?: string;
    },
  ): Promise<{ ok: true; min_active_epoch: number } | { ok: false; code: 403 | 404 | 409; min_active_epoch?: number }>;
  getSharedBrainOwnerTokenHash(brainId: string): Promise<string | null>;
  getV2SnapshotOwnerTokenHash(snapshotId: string): Promise<string | null>;
}

interface MemUpload {
  tokenHash: string;
  state: 'open' | 'committed' | 'replaced';
  createdAt: number;
  committedAt: number | null;
  /** When a newer version replaced this one as current. */
  supersededAt: number | null;
  parts: Map<number, Buffer>;
}

interface MemV2Account {
  tokenHash: string;
  accountId: string;
  migrationEpoch: number;
  migratedFromV1Version: number | null;
  genesisSnapshotId: string;
  compactedBeforeSeq: number;
  latestSeq: number;
  latestSnapshotId: string;
}

interface MemV2Snapshot {
  meta: V2SnapshotMeta;
  uploaderTokenHash: string;
  blob: Buffer;
  partData: Map<number, Buffer>;
}

/** In-memory storage: tests and local/dev runs. Not durable. */
export class InMemoryStorage implements Storage {
  private rows = new Map<string, StoredBlob>();
  private migratedTokens = new Set<string>();
  private subs = new Map<string, StoredSubscription>();
  private uploads = new Map<string, MemUpload>();
  private v2AccountsByToken = new Map<string, MemV2Account>();
  private v2AccountsById = new Map<string, MemV2Account>();
  private v2Ops = new Map<string, V2OpRecord[]>();
  private v2Snapshots = new Map<string, MemV2Snapshot>();
  private brains = new Map<string, SharedBrainMeta>();
  private brainMembers = new Map<string, Map<string, SharedBrainMember>>();
  private brainControl = new Map<string, SharedBrainControlOp[]>();
  private brainPairings = new Map<string, SharedBrainPairing>();
  /** Injectable clock for retention tests. */
  now: () => number = Date.now;

  async get(tokenHash: string): Promise<StoredBlob | null> {
    const row = this.rows.get(tokenHash);
    if (!row) return null;
    return { ...row, blob: Buffer.from(row.blob) };
  }

  async getMeta(tokenHash: string): Promise<BlobMeta | null> {
    const row = this.rows.get(tokenHash);
    if (!row) return null;
    return {
      version: row.version,
      sha256: row.sha256,
      size: row.size,
      updatedAt: row.updatedAt,
      uploadId: row.uploadId,
      parts: row.parts,
    };
  }

  async getSubscription(tokenHash: string): Promise<StoredSubscription | null> {
    const s = this.subs.get(tokenHash);
    return s ? { ...s } : null;
  }

  async upsertSubscription(sub: StoredSubscription): Promise<void> {
    const cur = this.subs.get(sub.tokenHash);
    // A late completion for an old, ended subscription must not replace a live one.
    if (cur && cur.stripeSubscriptionId !== sub.stripeSubscriptionId && !ENDED.has(cur.status) && ENDED.has(sub.status)) return;
    this.subs.set(sub.tokenHash, { ...sub });
  }

  async tokenHashOfSubscription(stripeSubscriptionId: string): Promise<string | null> {
    for (const s of this.subs.values()) if (s.stripeSubscriptionId === stripeSubscriptionId) return s.tokenHash;
    return null;
  }

  async adoptSubscription(replacesId: string | null, sub: StoredSubscription): Promise<void> {
    const cur = this.subs.get(sub.tokenHash);
    const free = replacesId === null ? !cur : cur?.stripeSubscriptionId === replacesId && ENDED.has(cur.status);
    if (free) this.subs.set(sub.tokenHash, { ...sub });
  }

  async updateSubscriptionByStripeId(
    stripeSubscriptionId: string,
    status: string,
    currentPeriodEnd: number,
  ): Promise<void> {
    for (const s of this.subs.values()) {
      // An ended subscription stays ended: a late update cannot revive it.
      if (s.stripeSubscriptionId === stripeSubscriptionId && !ENDED.has(s.status)) {
        s.status = status;
        s.currentPeriodEnd = currentPeriodEnd;
      }
    }
  }

  async put(tokenHash: string, blob: Buffer, sha256: string, baseVersion: number): Promise<PutResult> {
    const existing = this.rows.get(tokenHash);
    const currentVersion = existing?.version ?? 0;
    if (currentVersion !== baseVersion) return { ok: false, version: currentVersion };
    const version = currentVersion + 1;
    this.supersede(existing?.uploadId ?? null);
    this.rows.set(tokenHash, {
      blob: Buffer.from(blob),
      version,
      sha256,
      size: blob.length,
      updatedAt: new Date(this.now()).toISOString(),
      uploadId: null,
      parts: 0,
    });
    return { ok: true, version };
  }

  async createUpload(tokenHash: string, uploadId: string): Promise<void> {
    for (const u of this.uploads.values()) {
      if (u.tokenHash === tokenHash && u.state === 'open') u.state = 'replaced';
    }
    this.uploads.set(uploadId, { tokenHash, state: 'open', createdAt: this.now(), committedAt: null, supersededAt: null, parts: new Map() });
  }

  async putPart(tokenHash: string, uploadId: string, n: number, bytes: Buffer): Promise<PartWrite> {
    const u = this.uploads.get(uploadId);
    if (!u || u.tokenHash !== tokenHash || u.state !== 'open') return 'unknown_upload';
    if (!u.parts.has(n)) u.parts.set(n, Buffer.from(bytes));
    return 'ok';
  }

  async readOpenParts(tokenHash: string, uploadId: string): Promise<Array<[number, Buffer]> | null> {
    const u = this.uploads.get(uploadId);
    if (!u || u.tokenHash !== tokenHash || u.state !== 'open') return null;
    return [...u.parts.entries()].sort((a, b) => a[0] - b[0]).map(([n, b]) => [n, Buffer.from(b)]);
  }

  async commitUpload(
    tokenHash: string,
    uploadId: string,
    base: number,
    sha256: string,
    size: number,
    parts: number,
  ): Promise<CommitResult> {
    const u = this.uploads.get(uploadId);
    if (!u || u.tokenHash !== tokenHash || u.state !== 'open' || u.parts.size !== parts) {
      return { ok: false, reason: 'replaced' };
    }
    const existing = this.rows.get(tokenHash);
    const currentVersion = existing?.version ?? 0;
    if (currentVersion !== base) return { ok: false, reason: 'conflict', version: currentVersion };
    u.state = 'committed';
    u.committedAt = this.now();
    this.supersede(existing?.uploadId ?? null);
    const version = currentVersion + 1;
    this.rows.set(tokenHash, {
      blob: Buffer.alloc(0),
      version,
      sha256,
      size,
      updatedAt: new Date(this.now()).toISOString(),
      uploadId,
      parts,
    });
    return { ok: true, version };
  }

  async getPart(tokenHash: string, uploadId: string, n: number): Promise<Buffer | null> {
    const u = this.uploads.get(uploadId);
    if (!u || u.tokenHash !== tokenHash || u.state !== 'committed') return null;
    const bytes = u.parts.get(n);
    return bytes ? Buffer.from(bytes) : null;
  }

  async pruneUploads(tokenHash: string): Promise<void> {
    const now = this.now();
    const current = this.rows.get(tokenHash)?.uploadId ?? null;
    const superseded: Array<[string, MemUpload]> = [];
    for (const [id, u] of this.uploads) {
      if (u.tokenHash !== tokenHash || id === current) continue;
      if (u.state === 'replaced' || (u.state === 'open' && now - u.createdAt > OPEN_UPLOAD_TTL_MS)) {
        this.uploads.delete(id);
      } else if (u.state === 'committed') {
        superseded.push([id, u]);
      }
    }
    // A claimed upload that lost its version race was never current: it ages from its claim.
    const since = (u: MemUpload): number => u.supersededAt ?? u.committedAt ?? 0;
    superseded.sort((a, b) => since(b[1]) - since(a[1]));
    superseded.forEach(([id, u], i) => {
      if (i >= SUPERSEDED_KEEP_MAX || now - since(u) > SUPERSEDED_READABLE_MS) this.uploads.delete(id);
    });
  }

  /** Starts the readable window of the upload a new version replaces. */
  private supersede(uploadId: string | null): void {
    const u = uploadId ? this.uploads.get(uploadId) : undefined;
    if (u) u.supersededAt = this.now();
  }

  async isMigratedToV2(tokenHash: string): Promise<boolean> {
    return this.migratedTokens.has(tokenHash);
  }

  async getV2StorageName(tokenHash: string): Promise<string | null> {
    return this.v2AccountsByToken.get(tokenHash)?.accountId ?? null;
  }

  async migrateFromV1(
    tokenHash: string,
    params: {
      accountId: string;
      snapshotId: string;
      expectedV1Version: number;
      snapshotSha256: string;
      snapshotSizeBytes: number;
      snapshotParts: number;
      snapshotBlob?: Buffer;
    },
  ): Promise<{ ok: true; status: V2Status } | { ok: false; code: 400 | 409; currentVersion?: number; message: string }> {
    const existingAcct = this.v2AccountsByToken.get(tokenHash);
    if (existingAcct) {
      const v1 = this.rows.get(tokenHash);
      return { ok: false, code: 409, currentVersion: v1?.version ?? 0, message: 'Already migrated to v2.' };
    }
    const existingById = this.v2AccountsById.get(params.accountId);
    if (existingById && existingById.tokenHash !== tokenHash) {
      return { ok: false, code: 409, message: 'Account id belongs to another token.' };
    }
    const curBlob = this.rows.get(tokenHash);
    const curVer = curBlob?.version ?? 0;
    if (params.expectedV1Version !== curVer) {
      return { ok: false, code: 409, currentVersion: curVer, message: 'v1 version changed before migration.' };
    }
    const snap = this.v2Snapshots.get(params.snapshotId);
    if (params.snapshotBlob) {
      if (snap && (snap.uploaderTokenHash !== tokenHash || snap.meta.target_id !== params.accountId)) {
        return { ok: false, code: 409, message: 'Snapshot id is already in use.' };
      }
      if (createHash('sha256').update(params.snapshotBlob).digest('hex') !== params.snapshotSha256) {
        return { ok: false, code: 400, message: 'Genesis snapshot sha256 mismatch.' };
      }
      this.v2Snapshots.set(params.snapshotId, {
        uploaderTokenHash: tokenHash,
        blob: Buffer.from(params.snapshotBlob),
        partData: new Map(),
        meta: {
          snapshot_id: params.snapshotId,
          target_id: params.accountId,
          snapshot_seq: 0,
          epoch: 1,
          is_genesis: true,
          sha256: params.snapshotSha256,
          size_bytes: params.snapshotBlob.length,
          parts: 0,
          state: 'committed',
          created_at: new Date(this.now()).toISOString(),
        },
      });
    } else if (!snap || snap.uploaderTokenHash !== tokenHash || snap.meta.target_id !== params.accountId || snap.meta.state !== 'committed') {
      return { ok: false, code: 400, message: 'Committed genesis snapshot not found.' };
    } else {
      snap.meta.is_genesis = true;
    }

    this.migratedTokens.add(tokenHash);
    const acct: MemV2Account = {
      tokenHash,
      accountId: params.accountId,
      migrationEpoch: 1,
      migratedFromV1Version: params.expectedV1Version,
      genesisSnapshotId: params.snapshotId,
      compactedBeforeSeq: 0,
      latestSeq: 0,
      latestSnapshotId: params.snapshotId,
    };
    this.v2AccountsByToken.set(tokenHash, acct);
    this.v2AccountsById.set(params.accountId, acct);
    return {
      ok: true,
      status: {
        account_id: acct.accountId,
        latest_seq: 0,
        compacted_before_seq: 0,
        latest_snapshot_id: acct.latestSnapshotId,
        genesis_snapshot_id: acct.genesisSnapshotId,
        migration_epoch: 1,
        migrated_from_v1_version: acct.migratedFromV1Version,
        cap_bytes: DEFAULT_CAP_BYTES,
      },
    };
  }

  private authorizeTarget(
    callerTokenHash: string,
    targetId: string,
  ): { kind: 'account'; acct: MemV2Account } | { kind: 'brain'; brain: SharedBrainMeta } | null {
    const acct = this.v2AccountsById.get(targetId);
    if (acct) {
      return acct.tokenHash === callerTokenHash ? { kind: 'account', acct } : null;
    }
    const brain = this.brains.get(targetId);
    if (brain) {
      const members = this.brainMembers.get(targetId);
      if (!members) return null;
      for (const m of members.values()) {
        if (m.member_token_hash === callerTokenHash) return { kind: 'brain', brain };
      }
      return null;
    }
    return null;
  }

  private targetExists(targetId: string): boolean {
    return this.v2AccountsById.has(targetId) || this.brains.has(targetId);
  }

  async getV2Status(
    callerTokenHash: string,
    targetId?: string,
  ): Promise<{ ok: true; status: V2Status; isBrain: boolean; minActiveEpoch: number } | { ok: false; code: 403 | 404 }> {
    const resolvedTarget = targetId ?? this.v2AccountsByToken.get(callerTokenHash)?.accountId;
    if (!resolvedTarget) return { ok: false, code: 404 };
    if (!this.targetExists(resolvedTarget)) return { ok: false, code: 404 };
    const auth = this.authorizeTarget(callerTokenHash, resolvedTarget);
    if (!auth) return { ok: false, code: 403 };
    if (auth.kind === 'account') {
      const a = auth.acct;
      return {
        ok: true,
        isBrain: false,
        minActiveEpoch: 1,
        status: {
          account_id: a.accountId,
          latest_seq: a.latestSeq,
          compacted_before_seq: a.compactedBeforeSeq,
          latest_snapshot_id: a.latestSnapshotId,
          genesis_snapshot_id: a.genesisSnapshotId,
          migration_epoch: a.migrationEpoch,
          migrated_from_v1_version: a.migratedFromV1Version,
          cap_bytes: DEFAULT_CAP_BYTES,
        },
      };
    }
    const b = auth.brain;
    return {
      ok: true,
      isBrain: true,
      minActiveEpoch: b.min_active_epoch,
      status: {
        account_id: b.brain_id,
        latest_seq: b.latest_seq,
        compacted_before_seq: b.compacted_before_seq,
        latest_snapshot_id: b.latest_snapshot_id ?? '',
        genesis_snapshot_id: '',
        migration_epoch: b.min_active_epoch,
        migrated_from_v1_version: null,
        cap_bytes: DEFAULT_CAP_BYTES,
      },
    };
  }

  async createV2SnapshotUpload(
    callerTokenHash: string,
    params: { snapshotId: string; targetId: string; snapshotSeq: number; epoch: number; isGenesis: boolean },
  ): Promise<{ ok: true } | { ok: false; code: 403 | 409 }> {
    // Allow pre-migration genesis upload by tokenHash before v2 account row exists.
    if (this.targetExists(params.targetId) && !this.authorizeTarget(callerTokenHash, params.targetId)) {
      return { ok: false, code: 403 };
    }
    if (this.v2Snapshots.has(params.snapshotId)) return { ok: false, code: 409 };
    this.v2Snapshots.set(params.snapshotId, {
      uploaderTokenHash: callerTokenHash,
      blob: Buffer.alloc(0),
      partData: new Map(),
      meta: {
        snapshot_id: params.snapshotId,
        target_id: params.targetId,
        snapshot_seq: params.snapshotSeq,
        epoch: params.epoch,
        is_genesis: params.isGenesis,
        sha256: '',
        size_bytes: 0,
        parts: 0,
        state: 'open',
        created_at: new Date(this.now()).toISOString(),
      },
    });
    return { ok: true };
  }

  async putV2SnapshotPart(
    callerTokenHash: string,
    snapshotId: string,
    n: number,
    bytes: Buffer,
  ): Promise<'ok' | 'unknown_upload'> {
    const s = this.v2Snapshots.get(snapshotId);
    if (!s || s.uploaderTokenHash !== callerTokenHash || s.meta.state !== 'open') return 'unknown_upload';
    if (!s.partData.has(n)) s.partData.set(n, Buffer.from(bytes));
    return 'ok';
  }

  async commitV2Snapshot(
    callerTokenHash: string,
    params: {
      snapshotId: string;
      targetId: string;
      snapshotSeq: number;
      epoch: number;
      isGenesis: boolean;
      sha256: string;
      sizeBytes: number;
      parts: number;
      blob?: Buffer;
    },
  ): Promise<{ ok: true; compacted_before_seq: number } | { ok: false; code: 400 | 403 | 409; message: string }> {
    const targetExists = this.targetExists(params.targetId);
    if (targetExists && !this.authorizeTarget(callerTokenHash, params.targetId)) {
      return { ok: false, code: 403, message: 'Forbidden target_id.' };
    }
    const taken = this.v2Snapshots.get(params.snapshotId);
    if (taken && (taken.uploaderTokenHash !== callerTokenHash || taken.meta.target_id !== params.targetId)) {
      return { ok: false, code: 409, message: 'Snapshot id is already in use.' };
    }
    let blobBytes: Buffer;
    if (params.blob !== undefined) {
      blobBytes = Buffer.from(params.blob);
    } else {
      const snap = this.v2Snapshots.get(params.snapshotId);
      if (!snap || snap.uploaderTokenHash !== callerTokenHash || snap.meta.state !== 'open' || snap.partData.size !== params.parts) {
        return { ok: false, code: 400, message: 'Missing snapshot upload parts.' };
      }
      const chunks: Buffer[] = [];
      for (let i = 0; i < params.parts; i += 1) {
        const p = snap.partData.get(i);
        if (!p) return { ok: false, code: 400, message: 'Incomplete snapshot parts.' };
        chunks.push(p);
      }
      blobBytes = Buffer.concat(chunks);
    }
    if (blobBytes.length !== params.sizeBytes) {
      return { ok: false, code: 400, message: 'Snapshot size mismatch.' };
    }
    if (createHash('sha256').update(blobBytes).digest('hex') !== params.sha256) {
      return { ok: false, code: 400, message: 'Snapshot sha256 mismatch.' };
    }

    const acct = this.v2AccountsById.get(params.targetId);
    const brain = this.brains.get(params.targetId);
    let compactedBefore = 0;
    if (acct) {
      if (!params.isGenesis && (params.snapshotSeq <= acct.compactedBeforeSeq || params.snapshotSeq > acct.latestSeq)) {
        return { ok: false, code: 409, message: 'Snapshot seq out of compaction window.' };
      }
      if (!params.isGenesis) {
        acct.compactedBeforeSeq = params.snapshotSeq;
        acct.latestSnapshotId = params.snapshotId;
        compactedBefore = params.snapshotSeq;
        const list = this.v2Ops.get(params.targetId) ?? [];
        this.v2Ops.set(params.targetId, list.filter((o) => o.server_seq > params.snapshotSeq));
      }
    } else if (brain) {
      if (params.snapshotSeq <= brain.compacted_before_seq || params.snapshotSeq > brain.latest_seq) {
        return { ok: false, code: 409, message: 'Brain snapshot seq out of compaction window.' };
      }
      brain.compacted_before_seq = params.snapshotSeq;
      brain.latest_snapshot_id = params.snapshotId;
      compactedBefore = params.snapshotSeq;
      const list = this.v2Ops.get(params.targetId) ?? [];
      this.v2Ops.set(params.targetId, list.filter((o) => o.server_seq > params.snapshotSeq));
    }

    const existing = this.v2Snapshots.get(params.snapshotId);
    const meta: V2SnapshotMeta = {
      snapshot_id: params.snapshotId,
      target_id: params.targetId,
      snapshot_seq: params.snapshotSeq,
      epoch: params.epoch,
      is_genesis: params.isGenesis,
      sha256: params.sha256,
      size_bytes: params.sizeBytes,
      parts: params.parts,
      state: 'committed',
      created_at: existing?.meta.created_at ?? new Date(this.now()).toISOString(),
    };
    this.v2Snapshots.set(params.snapshotId, {
      meta,
      uploaderTokenHash: callerTokenHash,
      blob: params.parts > 0 ? Buffer.alloc(0) : blobBytes,
      partData: existing?.partData ?? new Map(),
    });
    // Mark prior non-genesis committed snapshots as pruned.
    if (!params.isGenesis) {
      for (const s of this.v2Snapshots.values()) {
        if (s.meta.target_id === params.targetId && s.meta.snapshot_id !== params.snapshotId && !s.meta.is_genesis && s.meta.state === 'committed') {
          s.meta.state = 'pruned';
        }
      }
    }
    return { ok: true, compacted_before_seq: compactedBefore };
  }

  async getV2Snapshot(
    callerTokenHash: string,
    snapshotId: string,
  ): Promise<{ ok: true; meta: V2SnapshotMeta; bytes: Buffer } | { ok: false; code: 403 | 404 }> {
    const snap = this.v2Snapshots.get(snapshotId);
    if (!snap || snap.meta.state !== 'committed') return { ok: false, code: 404 };
    if (!this.authorizeTarget(callerTokenHash, snap.meta.target_id)) return { ok: false, code: 403 };
    return {
      ok: true,
      meta: { ...snap.meta },
      bytes: snap.meta.parts > 0 ? Buffer.alloc(0) : Buffer.from(snap.blob),
    };
  }

  async getV2SnapshotPart(callerTokenHash: string, snapshotId: string, n: number): Promise<Buffer | null> {
    const snap = this.v2Snapshots.get(snapshotId);
    if (!snap || snap.meta.state !== 'committed') return null;
    if (!this.authorizeTarget(callerTokenHash, snap.meta.target_id)) return null;
    const p = snap.partData.get(n);
    return p ? Buffer.from(p) : null;
  }

  async pushV2Ops(
    callerTokenHash: string,
    params: { targetId: string; clientCursor: number; ops: V2OpInput[] },
  ): Promise<
    | { ok: true; latest_seq: number; seqs: Array<{ op_id: string; server_seq: number }> }
    | {
        ok: false;
        code: 403 | 404 | 409 | 410;
        compacted_before_seq?: number;
        latest_snapshot_id?: string;
        min_active_epoch?: number;
        message: string;
      }
  > {
    if (!this.targetExists(params.targetId)) return { ok: false, code: 404, message: 'Unknown target_id.' };
    const auth = this.authorizeTarget(callerTokenHash, params.targetId);
    if (!auth) return { ok: false, code: 403, message: 'Forbidden target_id.' };

    const compactedBefore = auth.kind === 'account' ? auth.acct.compactedBeforeSeq : auth.brain.compacted_before_seq;
    const latestSnapId = auth.kind === 'account' ? auth.acct.latestSnapshotId : (auth.brain.latest_snapshot_id ?? '');
    if (params.clientCursor < compactedBefore) {
      return {
        ok: false,
        code: 410,
        compacted_before_seq: compactedBefore,
        latest_snapshot_id: latestSnapId,
        message: 'CompactionRequired',
      };
    }
    if (auth.kind === 'brain' && params.ops.some((o) => o.epoch < auth.brain.min_active_epoch)) {
      return {
        ok: false,
        code: 409,
        min_active_epoch: auth.brain.min_active_epoch,
        message: 'EpochStale',
      };
    }

    const list = this.v2Ops.get(params.targetId) ?? [];
    const byOpId = new Map<string, number>();
    for (const existing of list) byOpId.set(existing.op_id, existing.server_seq);

    const seqs: Array<{ op_id: string; server_seq: number }> = [];
    for (const op of params.ops) {
      const priorSeq = byOpId.get(op.op_id);
      if (priorSeq !== undefined) {
        seqs.push({ op_id: op.op_id, server_seq: priorSeq });
        continue;
      }
      const nextSeq = (auth.kind === 'account' ? (auth.acct.latestSeq += 1) : (auth.brain.latest_seq += 1));
      const rec: V2OpRecord = {
        target_id: params.targetId,
        server_seq: nextSeq,
        op_id: op.op_id,
        scope_id: op.scope_id,
        epoch: op.epoch,
        device_id: op.device_id,
        device_seq: op.device_seq,
        envelope_json: op.envelope_json,
        created_at: new Date(this.now()).toISOString(),
      };
      list.push(rec);
      byOpId.set(op.op_id, nextSeq);
      seqs.push({ op_id: op.op_id, server_seq: nextSeq });
    }
    this.v2Ops.set(params.targetId, list);
    const latestSeq = auth.kind === 'account' ? auth.acct.latestSeq : auth.brain.latest_seq;
    return { ok: true, latest_seq: latestSeq, seqs };
  }

  async pullV2Ops(
    callerTokenHash: string,
    params: { targetId: string; since: number; limit: number },
  ): Promise<
    | { ok: true; latest_seq: number; compacted_before_seq: number; ops: V2OpRecord[] }
    | { ok: false; code: 403 | 404 | 410; compacted_before_seq?: number; latest_snapshot_id?: string; message: string }
  > {
    if (!this.targetExists(params.targetId)) return { ok: false, code: 404, message: 'Unknown target_id.' };
    const auth = this.authorizeTarget(callerTokenHash, params.targetId);
    if (!auth) return { ok: false, code: 403, message: 'Forbidden target_id.' };
    const compactedBefore = auth.kind === 'account' ? auth.acct.compactedBeforeSeq : auth.brain.compacted_before_seq;
    const latestSnapId = auth.kind === 'account' ? auth.acct.latestSnapshotId : (auth.brain.latest_snapshot_id ?? '');
    const latestSeq = auth.kind === 'account' ? auth.acct.latestSeq : auth.brain.latest_seq;
    if (params.since < compactedBefore) {
      return {
        ok: false,
        code: 410,
        compacted_before_seq: compactedBefore,
        latest_snapshot_id: latestSnapId,
        message: 'CompactionRequired',
      };
    }
    const list = (this.v2Ops.get(params.targetId) ?? [])
      .filter((o) => o.server_seq > params.since)
      .sort((a, b) => a.server_seq - b.server_seq)
      .slice(0, params.limit);
    return { ok: true, latest_seq: latestSeq, compacted_before_seq: compactedBefore, ops: list };
  }

  async createSharedBrain(
    ownerTokenHash: string,
    params: {
      brainId: string;
      scopeId: string;
      ownerMemberId: string;
      ownerSigningPk: string;
      ownerKxPk: string;
      initialControlOpId?: string;
      initialControlEnvelopeJson?: string;
    },
  ): Promise<{ ok: true; brain: SharedBrainMeta } | { ok: false; code: 409; message: string }> {
    if (this.targetExists(params.brainId)) return { ok: false, code: 409, message: 'Brain already exists.' };
    const brain: SharedBrainMeta = {
      brain_id: params.brainId,
      scope_id: params.scopeId,
      owner_token_hash: ownerTokenHash,
      owner_signing_pk: params.ownerSigningPk,
      min_active_epoch: 1,
      compacted_before_seq: 0,
      latest_seq: 0,
      latest_snapshot_id: null,
    };
    this.brains.set(params.brainId, brain);
    const members = new Map<string, SharedBrainMember>();
    members.set(params.ownerMemberId, {
      brain_id: params.brainId,
      member_id: params.ownerMemberId,
      member_token_hash: ownerTokenHash,
      member_signing_pk: params.ownerSigningPk,
      member_kx_pk: params.ownerKxPk,
      role: 'owner',
      added_epoch: 1,
    });
    this.brainMembers.set(params.brainId, members);
    if (params.initialControlOpId && params.initialControlEnvelopeJson) {
      this.brainControl.set(params.brainId, [
        {
          brain_id: params.brainId,
          seq: 1,
          epoch: 1,
          op_id: params.initialControlOpId,
          envelope_json: params.initialControlEnvelopeJson,
          created_at: new Date(this.now()).toISOString(),
        },
      ]);
    }
    return { ok: true, brain: { ...brain } };
  }

  async createBrainPairing(
    callerTokenHash: string,
    params: { brainId: string; pairingId: string; initiatorSigningPk: string; initiatorKxPk: string },
  ): Promise<{ ok: true; pairing: SharedBrainPairing } | { ok: false; code: 403 | 404 }> {
    const brain = this.brains.get(params.brainId);
    if (!brain) return { ok: false, code: 404 };
    if (brain.owner_token_hash !== callerTokenHash) return { ok: false, code: 403 };
    const pairing: SharedBrainPairing = {
      brain_id: params.brainId,
      pairing_id: params.pairingId,
      initiator_signing_pk: params.initiatorSigningPk,
      initiator_kx_pk: params.initiatorKxPk,
      peer_member_id: null,
      peer_signing_pk: null,
      peer_kx_pk: null,
      peer_token_hash: null,
      wrapped_scope_key: null,
    };
    this.brainPairings.set(`${params.brainId}:${params.pairingId}`, pairing);
    return { ok: true, pairing: { ...pairing } };
  }

  async respondBrainPairing(params: {
    brainId: string;
    pairingId: string;
    peerMemberId: string;
    peerSigningPk: string;
    peerKxPk: string;
    peerTokenHash: string;
  }): Promise<{ ok: true; pairing: SharedBrainPairing } | { ok: false; code: 404 | 409 }> {
    const key = `${params.brainId}:${params.pairingId}`;
    const pairing = this.brainPairings.get(key);
    if (!pairing) return { ok: false, code: 404 };
    if (pairing.peer_member_id !== null) return { ok: false, code: 409 };
    pairing.peer_member_id = params.peerMemberId;
    pairing.peer_signing_pk = params.peerSigningPk;
    pairing.peer_kx_pk = params.peerKxPk;
    pairing.peer_token_hash = params.peerTokenHash;
    return { ok: true, pairing: { ...pairing } };
  }

  async getBrainPairing(brainId: string, pairingId: string): Promise<SharedBrainPairing | null> {
    const p = this.brainPairings.get(`${brainId}:${pairingId}`);
    return p ? { ...p } : null;
  }

  async addSharedBrainMember(
    callerTokenHash: string,
    params: {
      brainId: string;
      memberId: string;
      memberTokenHash: string;
      memberSigningPk: string;
      memberKxPk: string;
      controlOpId?: string;
      controlEnvelopeJson?: string;
      wrappedScopeKey?: string;
      pairingId?: string;
    },
  ): Promise<{ ok: true; min_active_epoch: number } | { ok: false; code: 403 | 404 | 409 }> {
    const brain = this.brains.get(params.brainId);
    if (!brain) return { ok: false, code: 404 };
    if (brain.owner_token_hash !== callerTokenHash) return { ok: false, code: 403 };
    const members = this.brainMembers.get(params.brainId)!;
    members.set(params.memberId, {
      brain_id: params.brainId,
      member_id: params.memberId,
      member_token_hash: params.memberTokenHash,
      member_signing_pk: params.memberSigningPk,
      member_kx_pk: params.memberKxPk,
      role: 'member',
      added_epoch: brain.min_active_epoch,
    });
    if (params.pairingId) {
      const pairing = this.brainPairings.get(`${params.brainId}:${params.pairingId}`);
      if (pairing && params.wrappedScopeKey) pairing.wrapped_scope_key = params.wrappedScopeKey;
    }
    if (params.controlOpId && params.controlEnvelopeJson) {
      const ctrl = this.brainControl.get(params.brainId) ?? [];
      ctrl.push({
        brain_id: params.brainId,
        seq: ctrl.length + 1,
        epoch: brain.min_active_epoch,
        op_id: params.controlOpId,
        envelope_json: params.controlEnvelopeJson,
        created_at: new Date(this.now()).toISOString(),
      });
      this.brainControl.set(params.brainId, ctrl);
    }
    return { ok: true, min_active_epoch: brain.min_active_epoch };
  }

  async listBrainControlOps(
    callerTokenHash: string,
    brainId: string,
  ): Promise<{ ok: true; brain: SharedBrainMeta; ops: SharedBrainControlOp[] } | { ok: false; code: 403 | 404 }> {
    const brain = this.brains.get(brainId);
    if (!brain) return { ok: false, code: 404 };
    const auth = this.authorizeTarget(callerTokenHash, brainId);
    if (!auth) return { ok: false, code: 403 };
    const ops = (this.brainControl.get(brainId) ?? []).map((o) => ({ ...o }));
    return { ok: true, brain: { ...brain }, ops };
  }

  async rotateOrRevokeSharedBrain(
    callerTokenHash: string,
    params: {
      brainId: string;
      expectedEpoch: number;
      revokeMemberIds: string[];
      controlOpId: string;
      controlEnvelopeJson: string;
      newSnapshotId?: string;
      newSnapshotSeq?: number;
      newSnapshotBlob?: Buffer;
      newSnapshotSha256?: string;
    },
  ): Promise<{ ok: true; min_active_epoch: number } | { ok: false; code: 403 | 404 | 409; min_active_epoch?: number }> {
    const brain = this.brains.get(params.brainId);
    if (!brain) return { ok: false, code: 404 };
    if (brain.owner_token_hash !== callerTokenHash) return { ok: false, code: 403 };
    if (brain.min_active_epoch !== params.expectedEpoch) {
      return { ok: false, code: 409, min_active_epoch: brain.min_active_epoch };
    }
    if (params.newSnapshotId && this.v2Snapshots.has(params.newSnapshotId)) {
      return { ok: false, code: 409, min_active_epoch: brain.min_active_epoch };
    }
    const nextEpoch = brain.min_active_epoch + 1;
    brain.min_active_epoch = nextEpoch;
    const members = this.brainMembers.get(params.brainId)!;
    for (const mid of params.revokeMemberIds) {
      if (mid && members.get(mid)?.role !== 'owner') members.delete(mid);
    }
    const ctrl = this.brainControl.get(params.brainId) ?? [];
    ctrl.push({
      brain_id: params.brainId,
      seq: ctrl.length + 1,
      epoch: nextEpoch,
      op_id: params.controlOpId,
      envelope_json: params.controlEnvelopeJson,
      created_at: new Date(this.now()).toISOString(),
    });
    this.brainControl.set(params.brainId, ctrl);
    if (params.newSnapshotId && params.newSnapshotBlob && params.newSnapshotSha256) {
      const snapSeq = params.newSnapshotSeq ?? brain.latest_seq;
      brain.compacted_before_seq = snapSeq;
      brain.latest_snapshot_id = params.newSnapshotId;
      this.v2Snapshots.set(params.newSnapshotId, {
        uploaderTokenHash: callerTokenHash,
        blob: Buffer.from(params.newSnapshotBlob),
        partData: new Map(),
        meta: {
          snapshot_id: params.newSnapshotId,
          target_id: params.brainId,
          snapshot_seq: snapSeq,
          epoch: nextEpoch,
          is_genesis: false,
          sha256: params.newSnapshotSha256,
          size_bytes: params.newSnapshotBlob.length,
          parts: 0,
          state: 'committed',
          created_at: new Date(this.now()).toISOString(),
        },
      });
      const list = this.v2Ops.get(params.brainId) ?? [];
      this.v2Ops.set(params.brainId, list.filter((o) => o.server_seq > snapSeq));
    }
    return { ok: true, min_active_epoch: nextEpoch };
  }

  async getSharedBrainOwnerTokenHash(brainId: string): Promise<string | null> {
    if (this.v2AccountsById.has(brainId)) return null;
    return this.brains.get(brainId)?.owner_token_hash ?? null;
  }

  async getV2SnapshotOwnerTokenHash(snapshotId: string): Promise<string | null> {
    const snap = this.v2Snapshots.get(snapshotId);
    if (!snap) return null;
    return (
      this.v2AccountsById.get(snap.meta.target_id)?.tokenHash ??
      this.brains.get(snap.meta.target_id)?.owner_token_hash ??
      snap.uploaderTokenHash
    );
  }
}
