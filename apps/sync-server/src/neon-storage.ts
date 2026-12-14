import { createHash } from 'node:crypto';
import { neon, type NeonQueryFunction } from '@neondatabase/serverless';
import { APPLE_SCHEMA } from './apple-billing.js';
import { CLOSED_SCHEMA } from './closed-accounts.js';
import type {
  BlobMeta,
  CommitResult,
  PartWrite,
  PutResult,
  Storage,
  StoredBlob,
  StoredSubscription,
} from './storage.js';
import type {
  SharedBrainControlOp,
  SharedBrainMeta,
  SharedBrainPairing,
  V2OpInput,
  V2OpRecord,
  V2SnapshotMeta,
  V2Status,
} from './v2-types.js';
import { DEFAULT_CAP_BYTES, OPEN_UPLOAD_TTL_MS, SUPERSEDED_KEEP_MAX, SUPERSEDED_READABLE_MS } from './parts.js';

/**
 * Neon Postgres storage. Ciphertext is stored base64-encoded in a text column
 * (portable over the serverless HTTP driver; the value is still opaque
 * ciphertext). Optimistic concurrency is enforced with atomic SQL:
 * `INSERT ... ON CONFLICT DO NOTHING` for the first write and a conditional
 * `UPDATE ... WHERE version = $base` thereafter.
 */

/**
 * One statement per entry: Neon's serverless HTTP driver executes a single
 * statement per call, so multi-statement strings throw at runtime (this took
 * the live server down when the M5b `subscriptions` table was first added —
 * every request 500'd on ensureSchema). Never join these for execution.
 */
export const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS sync_blobs (
  token_hash        text PRIMARY KEY,
  blob_b64          text NOT NULL,
  version           integer NOT NULL,
  ciphertext_sha256 text NOT NULL,
  size_bytes        integer NOT NULL,
  updated_at        timestamptz NOT NULL DEFAULT now()
)`,
  `CREATE TABLE IF NOT EXISTS subscriptions (
  token_hash             text PRIMARY KEY,
  stripe_customer_id     text NOT NULL,
  stripe_subscription_id text NOT NULL UNIQUE,
  status                 text NOT NULL,
  current_period_end     bigint NOT NULL,
  updated_at             timestamptz NOT NULL DEFAULT now()
)`,
  // ADR 0078: a version stored in parts has upload_id set and blob_b64 empty.
  `ALTER TABLE sync_blobs ADD COLUMN IF NOT EXISTS upload_id text`,
  `ALTER TABLE sync_blobs ADD COLUMN IF NOT EXISTS parts integer NOT NULL DEFAULT 0`,
  `CREATE TABLE IF NOT EXISTS sync_uploads (
  upload_id     text PRIMARY KEY,
  token_hash    text NOT NULL,
  state         text NOT NULL CHECK (state IN ('open', 'committed', 'replaced')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  committed_at  timestamptz,
  superseded_at timestamptz
)`,
  `CREATE INDEX IF NOT EXISTS sync_uploads_token_hash ON sync_uploads (token_hash)`,
  `CREATE TABLE IF NOT EXISTS sync_parts (
  upload_id text NOT NULL REFERENCES sync_uploads (upload_id) ON DELETE CASCADE,
  n         integer NOT NULL,
  b64       text NOT NULL,
  PRIMARY KEY (upload_id, n)
)`,
  // ADR 0103: v1 -> v2 upgrade lock and v2 encrypted op-log / Shared Brains schema
  `ALTER TABLE sync_blobs ADD COLUMN IF NOT EXISTS migrated_to_v2 boolean NOT NULL DEFAULT false`,
  `CREATE TABLE IF NOT EXISTS sync_v2_accounts (
  token_hash               text PRIMARY KEY,
  account_id               text NOT NULL UNIQUE,
  migration_epoch          integer NOT NULL,
  migrated_from_v1_version integer,
  genesis_snapshot_id      text NOT NULL,
  compacted_before_seq     bigint NOT NULL DEFAULT 0,
  latest_seq               bigint NOT NULL DEFAULT 0,
  latest_snapshot_id       text NOT NULL,
  updated_at               timestamptz NOT NULL DEFAULT now()
)`,
  `CREATE TABLE IF NOT EXISTS sync_v2_ops (
  target_id     text NOT NULL,
  server_seq    bigint NOT NULL,
  op_id         text NOT NULL,
  scope_id      text NOT NULL,
  epoch         integer NOT NULL,
  device_id     text NOT NULL,
  device_seq    bigint NOT NULL,
  envelope_json text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (target_id, server_seq),
  UNIQUE (target_id, op_id)
)`,
  `CREATE TABLE IF NOT EXISTS sync_v2_snapshots (
  snapshot_id         text PRIMARY KEY,
  target_id           text NOT NULL,
  snapshot_seq        bigint NOT NULL,
  epoch               integer NOT NULL,
  is_genesis          boolean NOT NULL DEFAULT false,
  sha256              text NOT NULL,
  size_bytes          integer NOT NULL,
  parts               integer NOT NULL DEFAULT 0,
  blob_b64            text NOT NULL DEFAULT '',
  state               text NOT NULL CHECK (state IN ('open', 'committed', 'pruned')),
  uploader_token_hash text NOT NULL DEFAULT '',
  created_at          timestamptz NOT NULL DEFAULT now()
)`,
  `CREATE INDEX IF NOT EXISTS sync_v2_snapshots_target_idx ON sync_v2_snapshots (target_id, state)`,
  `CREATE TABLE IF NOT EXISTS sync_v2_snapshot_parts (
  snapshot_id text NOT NULL REFERENCES sync_v2_snapshots (snapshot_id) ON DELETE CASCADE,
  n           integer NOT NULL,
  b64         text NOT NULL,
  PRIMARY KEY (snapshot_id, n)
)`,
  `CREATE TABLE IF NOT EXISTS shared_brains (
  brain_id             text PRIMARY KEY,
  scope_id             text NOT NULL,
  owner_token_hash     text NOT NULL,
  owner_signing_pk     text NOT NULL,
  min_active_epoch     integer NOT NULL DEFAULT 1,
  compacted_before_seq bigint NOT NULL DEFAULT 0,
  latest_seq           bigint NOT NULL DEFAULT 0,
  latest_snapshot_id   text,
  updated_at           timestamptz NOT NULL DEFAULT now()
)`,
  `CREATE TABLE IF NOT EXISTS shared_brain_members (
  brain_id          text NOT NULL REFERENCES shared_brains (brain_id) ON DELETE CASCADE,
  member_id         text NOT NULL,
  member_token_hash text NOT NULL,
  member_signing_pk text NOT NULL,
  member_kx_pk      text NOT NULL,
  role              text NOT NULL CHECK (role IN ('owner', 'member')),
  added_epoch       integer NOT NULL,
  PRIMARY KEY (brain_id, member_id)
)`,
  `CREATE TABLE IF NOT EXISTS shared_brain_control (
  brain_id      text NOT NULL REFERENCES shared_brains (brain_id) ON DELETE CASCADE,
  seq           integer NOT NULL,
  epoch         integer NOT NULL,
  op_id         text NOT NULL,
  envelope_json text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (brain_id, seq),
  UNIQUE (brain_id, op_id)
)`,
  `CREATE TABLE IF NOT EXISTS shared_brain_pairing (
  brain_id             text NOT NULL REFERENCES shared_brains (brain_id) ON DELETE CASCADE,
  pairing_id           text NOT NULL,
  initiator_signing_pk text NOT NULL,
  initiator_kx_pk      text NOT NULL,
  peer_member_id       text,
  peer_signing_pk      text,
  peer_kx_pk           text,
  peer_token_hash      text,
  wrapped_scope_key    text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (brain_id, pairing_id)
)`,
  // ADR 0107 and 0110. The erase reads every table, so all of them always exist.
  ...APPLE_SCHEMA,
  CLOSED_SCHEMA,
];

/** Human-readable schema (for self-hosters running psql by hand). */
export const SCHEMA_SQL = SCHEMA_STATEMENTS.map((s) => `${s};`).join('\n');

interface Row {
  blob_b64: string;
  upload_id: string | null;
  parts: number;
  version: number;
  ciphertext_sha256: string;
  size_bytes: number;
  updated_at: string;
}

/**
 * An id in the statement belongs to another row, so Postgres undid all of it:
 * 23505 is a duplicate id, 23502 is a snapshot upsert refusing another
 * uploader's row. Reads as no rows; every other error still throws.
 */
function noRowsOnIdClash(err: unknown): [] {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === '23505' || code === '23502') return [];
  throw err;
}

export class NeonStorage implements Storage {
  private sql: NeonQueryFunction<false, false>;
  private schemaReady: Promise<void> | null = null;

  /** A connection string, or a query function with Neon's shape (tests pass PGlite). */
  constructor(database: string | NeonQueryFunction<false, false>) {
    this.sql = typeof database === 'string' ? neon(database) : database;
  }

  /**
   * Create the tables if absent, once per instance. Lets a fresh deployment
   * self-provision on the first request — no manual migration step, and the
   * connection string never has to leave the deploy environment. Statements
   * run ONE per call (Neon HTTP driver limit), and a failed attempt is not
   * cached — the next request retries instead of 500ing forever on a
   * transient DB error.
   */
  async ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      const attempt = (async () => {
        for (const statement of SCHEMA_STATEMENTS) await this.sql(statement);
      })();
      this.schemaReady = attempt;
      attempt.catch(() => {
        if (this.schemaReady === attempt) this.schemaReady = null;
      });
    }
    await this.schemaReady;
  }

  async get(tokenHash: string): Promise<StoredBlob | null> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT blob_b64, version, ciphertext_sha256, size_bytes, updated_at, upload_id, parts
      FROM sync_blobs WHERE token_hash = ${tokenHash} AND version > 0
    `) as unknown as Row[];
    const row = rows[0];
    if (!row) return null;
    return {
      blob: Buffer.from(row.blob_b64, 'base64'),
      uploadId: row.upload_id,
      parts: Number(row.parts),
      version: Number(row.version),
      sha256: row.ciphertext_sha256,
      size: Number(row.size_bytes),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  async put(tokenHash: string, blob: Buffer, sha256: string, baseVersion: number): Promise<PutResult> {
    await this.ensureSchema();
    const b64 = blob.toString('base64');
    if (baseVersion === 0) {
      const inserted = (await this.sql`
        INSERT INTO sync_blobs (token_hash, blob_b64, version, ciphertext_sha256, size_bytes, updated_at)
        VALUES (${tokenHash}, ${b64}, 1, ${sha256}, ${blob.length}, now())
        ON CONFLICT (token_hash) DO UPDATE
          SET blob_b64 = EXCLUDED.blob_b64, version = 1, ciphertext_sha256 = EXCLUDED.ciphertext_sha256,
              size_bytes = EXCLUDED.size_bytes, updated_at = now()
          WHERE sync_blobs.version = 0
        RETURNING version
      `) as unknown as Array<{ version: number }>;
      if (inserted[0]) return { ok: true, version: 1 };
      return { ok: false, version: await this.currentVersion(tokenHash) };
    }
    // One statement: the version check, the swap back to a single row, and
    // starting the readable window of any upload this replaces (ADR 0078).
    const updated = (await this.sql`
      WITH prev AS (
        SELECT upload_id FROM sync_blobs WHERE token_hash = ${tokenHash}
      ), bumped AS (
        UPDATE sync_blobs
        SET blob_b64 = ${b64}, version = version + 1, ciphertext_sha256 = ${sha256},
            size_bytes = ${blob.length}, upload_id = NULL, parts = 0, updated_at = now()
        WHERE token_hash = ${tokenHash} AND version = ${baseVersion}
        RETURNING version
      ), marked AS (
        UPDATE sync_uploads SET superseded_at = now()
        WHERE upload_id = (SELECT upload_id FROM prev) AND EXISTS (SELECT 1 FROM bumped)
      )
      SELECT version FROM bumped
    `) as unknown as Array<{ version: number }>;
    if (updated[0]) return { ok: true, version: Number(updated[0].version) };
    return { ok: false, version: await this.currentVersion(tokenHash) };
  }

  async getMeta(tokenHash: string): Promise<BlobMeta | null> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT version, ciphertext_sha256, size_bytes, updated_at, upload_id, parts
      FROM sync_blobs WHERE token_hash = ${tokenHash} AND version > 0
    `) as unknown as Array<{
      version: number;
      ciphertext_sha256: string;
      size_bytes: number;
      updated_at: string;
      upload_id: string | null;
      parts: number;
    }>;
    const row = rows[0];
    if (!row) return null;
    return {
      version: Number(row.version),
      sha256: row.ciphertext_sha256,
      size: Number(row.size_bytes),
      updatedAt: new Date(row.updated_at).toISOString(),
      uploadId: row.upload_id,
      parts: Number(row.parts),
    };
  }

  async createUpload(tokenHash: string, uploadId: string): Promise<void> {
    await this.ensureSchema();
    await this.sql`
      WITH replaced AS (
        UPDATE sync_uploads SET state = 'replaced'
        WHERE token_hash = ${tokenHash} AND state = 'open'
      )
      INSERT INTO sync_uploads (upload_id, token_hash, state, created_at)
      VALUES (${uploadId}, ${tokenHash}, 'open', now())
    `;
  }

  async putPart(tokenHash: string, uploadId: string, n: number, bytes: Buffer): Promise<PartWrite> {
    await this.ensureSchema();
    const rows = (await this.sql`
      WITH owner AS (
        SELECT upload_id FROM sync_uploads
        WHERE upload_id = ${uploadId} AND token_hash = ${tokenHash} AND state = 'open'
      ), written AS (
        INSERT INTO sync_parts (upload_id, n, b64)
        SELECT upload_id, ${n}::int, ${bytes.toString('base64')} FROM owner
        ON CONFLICT (upload_id, n) DO NOTHING
      )
      SELECT count(*) AS owned FROM owner
    `) as unknown as Array<{ owned: number | string }>;
    return Number(rows[0]?.owned ?? 0) === 1 ? 'ok' : 'unknown_upload';
  }

  async readOpenParts(tokenHash: string, uploadId: string): Promise<Array<[number, Buffer]> | null> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT u.upload_id, p.n, p.b64
      FROM sync_uploads u LEFT JOIN sync_parts p ON p.upload_id = u.upload_id
      WHERE u.upload_id = ${uploadId} AND u.token_hash = ${tokenHash} AND u.state = 'open'
      ORDER BY p.n
    `) as unknown as Array<{ upload_id: string; n: number | null; b64: string | null }>;
    if (rows.length === 0) return null;
    return rows
      .filter((r) => r.b64 !== null && r.n !== null)
      .map((r) => [Number(r.n), Buffer.from(r.b64 as string, 'base64')]);
  }

  async commitUpload(
    tokenHash: string,
    uploadId: string,
    base: number,
    sha256: string,
    size: number,
    parts: number,
  ): Promise<CommitResult> {
    await this.ensureSchema();
    // One statement, so it is atomic on the HTTP driver: claim the open upload
    // (row lock shared with createUpload's replace), then install it only if
    // the account is still at base. A claim whose install loses a race is
    // never current and ages out in pruneUploads.
    const rows = (await this.sql`
      WITH prev AS (
        SELECT upload_id FROM sync_blobs WHERE token_hash = ${tokenHash}
      ), claim AS (
        UPDATE sync_uploads SET state = 'committed', committed_at = now()
        WHERE upload_id = ${uploadId} AND token_hash = ${tokenHash} AND state = 'open'
          AND (SELECT count(*) FROM sync_parts WHERE upload_id = ${uploadId}) = ${parts}::int
          AND COALESCE((SELECT version FROM sync_blobs WHERE token_hash = ${tokenHash}), 0) = ${base}::int
        RETURNING upload_id
      ), bumped AS (
        UPDATE sync_blobs
        SET blob_b64 = '', version = version + 1, ciphertext_sha256 = ${sha256},
            size_bytes = ${size}::int, upload_id = ${uploadId}, parts = ${parts}::int, updated_at = now()
        WHERE token_hash = ${tokenHash} AND version = ${base}::int AND ${base}::int > 0
          AND EXISTS (SELECT 1 FROM claim)
        RETURNING version
      ), inserted AS (
        INSERT INTO sync_blobs (token_hash, blob_b64, version, ciphertext_sha256, size_bytes, upload_id, parts, updated_at)
        SELECT ${tokenHash}, '', 1, ${sha256}, ${size}::int, ${uploadId}, ${parts}::int, now()
        WHERE ${base}::int = 0 AND EXISTS (SELECT 1 FROM claim)
        ON CONFLICT (token_hash) DO UPDATE
          SET version = 1, ciphertext_sha256 = EXCLUDED.ciphertext_sha256, size_bytes = EXCLUDED.size_bytes,
              upload_id = EXCLUDED.upload_id, parts = EXCLUDED.parts, updated_at = now()
          WHERE sync_blobs.version = 0
        RETURNING version
      ), marked AS (
        UPDATE sync_uploads SET superseded_at = now()
        WHERE upload_id = (SELECT upload_id FROM prev) AND EXISTS (SELECT 1 FROM bumped)
      )
      SELECT (SELECT version FROM bumped) AS bumped,
             (SELECT version FROM inserted) AS inserted,
             (SELECT count(*) FROM claim) AS claimed
    `) as unknown as Array<{ bumped: number | null; inserted: number | null; claimed: number | string }>;
    const r = rows[0];
    const installed = r?.bumped ?? r?.inserted ?? null;
    if (installed !== null && installed !== undefined) return { ok: true, version: Number(installed) };
    if (Number(r?.claimed ?? 0) === 1) {
      return { ok: false, reason: 'conflict', version: await this.currentVersion(tokenHash) };
    }
    const state = (await this.sql`
      SELECT state FROM sync_uploads WHERE upload_id = ${uploadId} AND token_hash = ${tokenHash}
    `) as unknown as Array<{ state: string }>;
    if (state[0]?.state !== 'open') return { ok: false, reason: 'replaced' };
    const version = await this.currentVersion(tokenHash);
    if (version !== base) return { ok: false, reason: 'conflict', version };
    // Still open at the right base: the part count did not match.
    return { ok: false, reason: 'replaced' };
  }

  async getPart(tokenHash: string, uploadId: string, n: number): Promise<Buffer | null> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT p.b64 FROM sync_parts p JOIN sync_uploads u ON u.upload_id = p.upload_id
      WHERE u.upload_id = ${uploadId} AND u.token_hash = ${tokenHash} AND u.state = 'committed'
        AND p.n = ${n}::int
    `) as unknown as Array<{ b64: string }>;
    return rows[0] ? Buffer.from(rows[0].b64, 'base64') : null;
  }

  async pruneUploads(tokenHash: string): Promise<void> {
    await this.ensureSchema();
    // Parts go with their upload (ON DELETE CASCADE).
    await this.sql`
      WITH cur AS (
        SELECT upload_id FROM sync_blobs WHERE token_hash = ${tokenHash}
      ), ranked AS (
        SELECT upload_id, state, created_at,
               COALESCE(superseded_at, committed_at) AS since,
               row_number() OVER (
                 PARTITION BY state ORDER BY COALESCE(superseded_at, committed_at) DESC NULLS LAST
               ) AS rn
        FROM sync_uploads
        WHERE token_hash = ${tokenHash}
          AND upload_id IS DISTINCT FROM (SELECT upload_id FROM cur)
      )
      DELETE FROM sync_uploads WHERE upload_id IN (
        SELECT upload_id FROM ranked
        WHERE state = 'replaced'
           OR (state = 'open' AND created_at < now() - ${`${OPEN_UPLOAD_TTL_MS} milliseconds`}::interval)
           OR (state = 'committed' AND (rn > ${SUPERSEDED_KEEP_MAX}
               OR since < now() - ${`${SUPERSEDED_READABLE_MS} milliseconds`}::interval))
      )
    `;
  }

  private async currentVersion(tokenHash: string): Promise<number> {
    const rows = (await this.sql`
      SELECT version FROM sync_blobs WHERE token_hash = ${tokenHash}
    `) as unknown as Array<{ version: number }>;
    return Number(rows[0]?.version ?? 0);
  }

  // --- billing (M5b): stores only the token hash + Stripe ids + status.
  // No email, no card — those live in Stripe (ADR 0010). ---

  async getSubscription(tokenHash: string): Promise<StoredSubscription | null> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT token_hash, stripe_customer_id, stripe_subscription_id, status, current_period_end
      FROM subscriptions WHERE token_hash = ${tokenHash}
    `) as unknown as Array<{
      token_hash: string;
      stripe_customer_id: string;
      stripe_subscription_id: string;
      status: string;
      current_period_end: number;
    }>;
    const r = rows[0];
    if (!r) return null;
    return {
      tokenHash: r.token_hash,
      stripeCustomerId: r.stripe_customer_id,
      stripeSubscriptionId: r.stripe_subscription_id,
      status: r.status,
      currentPeriodEnd: Number(r.current_period_end),
    };
  }

  async upsertSubscription(sub: StoredSubscription): Promise<void> {
    await this.ensureSchema();
    // A late completion for an old, ended subscription must not replace a live one.
    await this.sql`
      INSERT INTO subscriptions (token_hash, stripe_customer_id, stripe_subscription_id, status, current_period_end, updated_at)
      VALUES (${sub.tokenHash}, ${sub.stripeCustomerId}, ${sub.stripeSubscriptionId}, ${sub.status}, ${sub.currentPeriodEnd}, now())
      ON CONFLICT (token_hash) DO UPDATE SET
        stripe_customer_id = EXCLUDED.stripe_customer_id,
        stripe_subscription_id = EXCLUDED.stripe_subscription_id,
        status = EXCLUDED.status,
        current_period_end = EXCLUDED.current_period_end,
        updated_at = now()
      WHERE subscriptions.stripe_subscription_id = EXCLUDED.stripe_subscription_id
         OR subscriptions.status IN ('canceled', 'incomplete_expired')
         OR EXCLUDED.status NOT IN ('canceled', 'incomplete_expired')
    `;
  }

  async tokenHashOfSubscription(stripeSubscriptionId: string): Promise<string | null> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT token_hash FROM subscriptions WHERE stripe_subscription_id = ${stripeSubscriptionId}
    `) as unknown as Array<{ token_hash: string }>;
    return rows[0]?.token_hash ?? null;
  }

  async adoptSubscription(replacesId: string | null, sub: StoredSubscription): Promise<void> {
    await this.ensureSchema();
    if (replacesId === null) {
      await this.sql`
        INSERT INTO subscriptions (token_hash, stripe_customer_id, stripe_subscription_id, status, current_period_end, updated_at)
        VALUES (${sub.tokenHash}, ${sub.stripeCustomerId}, ${sub.stripeSubscriptionId}, ${sub.status}, ${sub.currentPeriodEnd}, now())
        ON CONFLICT (token_hash) DO NOTHING
      `;
      return;
    }
    await this.sql`
      UPDATE subscriptions
      SET stripe_customer_id = ${sub.stripeCustomerId}, stripe_subscription_id = ${sub.stripeSubscriptionId},
          status = ${sub.status}, current_period_end = ${sub.currentPeriodEnd}, updated_at = now()
      WHERE token_hash = ${sub.tokenHash} AND stripe_subscription_id = ${replacesId}
        AND status IN ('canceled', 'incomplete_expired')
    `;
  }

  async updateSubscriptionByStripeId(
    stripeSubscriptionId: string,
    status: string,
    currentPeriodEnd: number,
  ): Promise<void> {
    await this.ensureSchema();
    // An ended subscription stays ended: a late update cannot revive it.
    await this.sql`
      UPDATE subscriptions
      SET status = ${status}, current_period_end = ${currentPeriodEnd}, updated_at = now()
      WHERE stripe_subscription_id = ${stripeSubscriptionId}
        AND status NOT IN ('canceled', 'incomplete_expired')
    `;
  }

  // --- ADR 0103: v2 op-log & Shared Brains (Neon HTTP + PGlite single-statement safe) ---

  async isMigratedToV2(tokenHash: string): Promise<boolean> {
    await this.ensureSchema();
    // The account row decides, not the v1 mark: a cut-short upgrade can leave the mark alone (ADR 0109).
    const v2 = (await this.sql`
      SELECT 1 AS ok FROM sync_v2_accounts WHERE token_hash = ${tokenHash}
    `) as unknown as Array<{ ok: number }>;
    return v2.length > 0;
  }

  async getV2StorageName(tokenHash: string): Promise<string | null> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT account_id FROM sync_v2_accounts WHERE token_hash = ${tokenHash}
    `) as unknown as Array<{ account_id: string }>;
    return rows[0]?.account_id ?? null;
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
    await this.ensureSchema();
    if (params.snapshotBlob) {
      if (createHash('sha256').update(params.snapshotBlob).digest('hex') !== params.snapshotSha256) {
        return { ok: false, code: 400, message: 'Genesis snapshot sha256 mismatch.' };
      }
      if (params.snapshotBlob.length !== params.snapshotSizeBytes) {
        return { ok: false, code: 400, message: 'Genesis snapshot size mismatch.' };
      }
    }
    const inlineB64 = params.snapshotBlob ? params.snapshotBlob.toString('base64') : null;
    const rows = (await this.sql`
      WITH existing_v2 AS (
        SELECT token_hash FROM sync_v2_accounts WHERE token_hash = ${tokenHash} OR account_id = ${params.accountId}
      ), snap_ready AS (
        SELECT snapshot_id FROM sync_v2_snapshots
        WHERE ${inlineB64}::text IS NULL
          AND snapshot_id = ${params.snapshotId}
          AND target_id = ${params.accountId}
          AND uploader_token_hash = ${tokenHash}
          AND state = 'committed'
        UNION ALL
        SELECT ${params.snapshotId}::text AS snapshot_id
        WHERE ${inlineB64}::text IS NOT NULL
      ), v1_claim AS (
        INSERT INTO sync_blobs (token_hash, blob_b64, version, ciphertext_sha256, size_bytes, migrated_to_v2, updated_at)
        SELECT ${tokenHash}, '', 0, '', 0, true, now()
        WHERE ${params.expectedV1Version}::int = 0
          AND NOT EXISTS (SELECT 1 FROM existing_v2)
          AND EXISTS (SELECT 1 FROM snap_ready)
        ON CONFLICT (token_hash) DO UPDATE SET migrated_to_v2 = true WHERE sync_blobs.version = 0
        RETURNING version
      ), v1_update AS (
        UPDATE sync_blobs
        SET migrated_to_v2 = true, updated_at = now()
        WHERE token_hash = ${tokenHash}
          AND ${params.expectedV1Version}::int > 0
          AND version = ${params.expectedV1Version}::int
          AND NOT EXISTS (SELECT 1 FROM existing_v2)
          AND EXISTS (SELECT 1 FROM snap_ready)
        RETURNING version
      ), v1_ok AS (
        SELECT version FROM v1_claim
        UNION ALL
        SELECT version FROM v1_update
      ), snap_upsert AS (
        INSERT INTO sync_v2_snapshots (snapshot_id, target_id, snapshot_seq, epoch, is_genesis, sha256, size_bytes, parts, blob_b64, state, uploader_token_hash)
        SELECT ${params.snapshotId}, ${params.accountId}, 0, 1, true, ${params.snapshotSha256}, ${params.snapshotSizeBytes}::int, ${params.snapshotParts}::int, COALESCE(${inlineB64}, ''), 'committed', ${tokenHash}
        WHERE EXISTS (SELECT 1 FROM v1_ok) AND ${inlineB64}::text IS NOT NULL
        ON CONFLICT (snapshot_id) DO UPDATE SET
          target_id = CASE WHEN sync_v2_snapshots.uploader_token_hash = EXCLUDED.uploader_token_hash
            AND sync_v2_snapshots.target_id = EXCLUDED.target_id THEN EXCLUDED.target_id END,
          is_genesis = true, state = 'committed', blob_b64 = EXCLUDED.blob_b64
        RETURNING snapshot_id
      ), snap_mark AS (
        UPDATE sync_v2_snapshots
        SET is_genesis = true
        WHERE snapshot_id = ${params.snapshotId}
          AND ${inlineB64}::text IS NULL
          AND EXISTS (SELECT 1 FROM v1_ok)
          AND EXISTS (SELECT 1 FROM snap_ready)
        RETURNING snapshot_id
      ), acct_ins AS (
        INSERT INTO sync_v2_accounts (token_hash, account_id, migration_epoch, migrated_from_v1_version, genesis_snapshot_id, compacted_before_seq, latest_seq, latest_snapshot_id)
        SELECT ${tokenHash}, ${params.accountId}, 1, ${params.expectedV1Version}::int, ${params.snapshotId}, 0, 0, ${params.snapshotId}
        WHERE EXISTS (SELECT 1 FROM v1_ok)
          AND (EXISTS (SELECT 1 FROM snap_upsert) OR EXISTS (SELECT 1 FROM snap_mark))
        RETURNING account_id, migrated_from_v1_version
      )
      SELECT
        (SELECT account_id FROM acct_ins) AS migrated_id,
        (SELECT COUNT(*)::int FROM existing_v2) AS already_v2,
        (SELECT COUNT(*)::int FROM snap_ready) AS had_snap,
        (SELECT version FROM sync_blobs WHERE token_hash = ${tokenHash}) AS cur_v1
    `.catch(noRowsOnIdClash)) as unknown as Array<{
      migrated_id: string | null;
      already_v2: number;
      had_snap: number;
      cur_v1: number | null;
    }>;
    const r = rows[0];
    if (!r) return { ok: false, code: 409, message: 'Snapshot id is already in use.' };
    if (r.migrated_id) {
      return {
        ok: true,
        status: {
          account_id: params.accountId,
          latest_seq: 0,
          compacted_before_seq: 0,
          latest_snapshot_id: params.snapshotId,
          genesis_snapshot_id: params.snapshotId,
          migration_epoch: 1,
          migrated_from_v1_version: params.expectedV1Version,
          cap_bytes: DEFAULT_CAP_BYTES,
        },
      };
    }
    if ((r?.had_snap ?? 0) === 0 && !params.snapshotBlob) {
      return { ok: false, code: 400, message: 'Committed genesis snapshot not found.' };
    }
    return {
      ok: false,
      code: 409,
      currentVersion: r?.cur_v1 !== null && r?.cur_v1 !== undefined ? Number(r.cur_v1) : 0,
      message: (r?.already_v2 ?? 0) > 0 ? 'Already migrated to v2.' : 'v1 version changed before migration.',
    };
  }

  private async targetExistsNeon(targetId: string): Promise<boolean> {
    const rows = (await this.sql`
      SELECT 1 AS ok FROM sync_v2_accounts WHERE account_id = ${targetId}
      UNION ALL
      SELECT 1 AS ok FROM shared_brains WHERE brain_id = ${targetId}
      LIMIT 1
    `) as unknown as Array<{ ok: number }>;
    return rows.length > 0;
  }

  private async authorizeTargetNeon(
    callerTokenHash: string,
    targetId: string,
  ): Promise<{ kind: 'account' | 'brain'; compacted_before_seq: number; latest_seq: number; latest_snapshot_id: string; min_active_epoch: number } | null> {
    const rows = (await this.sql`
      SELECT 'account'::text AS kind, compacted_before_seq, latest_seq, latest_snapshot_id, 1::int AS min_active_epoch
      FROM sync_v2_accounts WHERE account_id = ${targetId} AND token_hash = ${callerTokenHash}
      UNION ALL
      SELECT 'brain'::text AS kind, b.compacted_before_seq, b.latest_seq, COALESCE(b.latest_snapshot_id, ''), b.min_active_epoch
      FROM shared_brains b JOIN shared_brain_members m ON m.brain_id = b.brain_id
      WHERE b.brain_id = ${targetId} AND m.member_token_hash = ${callerTokenHash}
        AND NOT EXISTS (SELECT 1 FROM sync_v2_accounts x WHERE x.account_id = b.brain_id)
      LIMIT 1
    `) as unknown as Array<{
      kind: 'account' | 'brain';
      compacted_before_seq: string | number;
      latest_seq: string | number;
      latest_snapshot_id: string;
      min_active_epoch: number;
    }>;
    const r = rows[0];
    if (!r) return null;
    return {
      kind: r.kind,
      compacted_before_seq: Number(r.compacted_before_seq),
      latest_seq: Number(r.latest_seq),
      latest_snapshot_id: r.latest_snapshot_id,
      min_active_epoch: Number(r.min_active_epoch),
    };
  }

  async getV2Status(
    callerTokenHash: string,
    targetId?: string,
  ): Promise<{ ok: true; status: V2Status; isBrain: boolean; minActiveEpoch: number } | { ok: false; code: 403 | 404 }> {
    await this.ensureSchema();
    let resolved = targetId;
    if (!resolved) {
      const own = (await this.sql`
        SELECT account_id FROM sync_v2_accounts WHERE token_hash = ${callerTokenHash}
      `) as unknown as Array<{ account_id: string }>;
      resolved = own[0]?.account_id;
    }
    if (!resolved) return { ok: false, code: 404 };
    if (!(await this.targetExistsNeon(resolved))) return { ok: false, code: 404 };
    const auth = await this.authorizeTargetNeon(callerTokenHash, resolved);
    if (!auth) return { ok: false, code: 403 };
    if (auth.kind === 'account') {
      const rows = (await this.sql`
        SELECT account_id, migration_epoch, migrated_from_v1_version, genesis_snapshot_id, compacted_before_seq, latest_seq, latest_snapshot_id
        FROM sync_v2_accounts WHERE account_id = ${resolved}
      `) as unknown as Array<{
        account_id: string;
        migration_epoch: number;
        migrated_from_v1_version: number | null;
        genesis_snapshot_id: string;
        compacted_before_seq: string | number;
        latest_seq: string | number;
        latest_snapshot_id: string;
      }>;
      const r = rows[0]!;
      return {
        ok: true,
        isBrain: false,
        minActiveEpoch: 1,
        status: {
          account_id: r.account_id,
          latest_seq: Number(r.latest_seq),
          compacted_before_seq: Number(r.compacted_before_seq),
          latest_snapshot_id: r.latest_snapshot_id,
          genesis_snapshot_id: r.genesis_snapshot_id,
          migration_epoch: Number(r.migration_epoch),
          migrated_from_v1_version: r.migrated_from_v1_version !== null ? Number(r.migrated_from_v1_version) : null,
          cap_bytes: DEFAULT_CAP_BYTES,
        },
      };
    }
    return {
      ok: true,
      isBrain: true,
      minActiveEpoch: auth.min_active_epoch,
      status: {
        account_id: resolved,
        latest_seq: auth.latest_seq,
        compacted_before_seq: auth.compacted_before_seq,
        latest_snapshot_id: auth.latest_snapshot_id,
        genesis_snapshot_id: '',
        migration_epoch: auth.min_active_epoch,
        migrated_from_v1_version: null,
        cap_bytes: DEFAULT_CAP_BYTES,
      },
    };
  }

  async createV2SnapshotUpload(
    callerTokenHash: string,
    params: { snapshotId: string; targetId: string; snapshotSeq: number; epoch: number; isGenesis: boolean },
  ): Promise<{ ok: true } | { ok: false; code: 403 | 409 }> {
    await this.ensureSchema();
    if ((await this.targetExistsNeon(params.targetId)) && !(await this.authorizeTargetNeon(callerTokenHash, params.targetId))) {
      return { ok: false, code: 403 };
    }
    const rows = (await this.sql`
      INSERT INTO sync_v2_snapshots (snapshot_id, target_id, snapshot_seq, epoch, is_genesis, sha256, size_bytes, parts, blob_b64, state, uploader_token_hash)
      VALUES (${params.snapshotId}, ${params.targetId}, ${params.snapshotSeq}::bigint, ${params.epoch}::int, ${params.isGenesis}, '', 0, 0, '', 'open', ${callerTokenHash})
      ON CONFLICT (snapshot_id) DO NOTHING
      RETURNING snapshot_id
    `) as unknown as Array<{ snapshot_id: string }>;
    return rows.length > 0 ? { ok: true } : { ok: false, code: 409 };
  }

  async putV2SnapshotPart(
    callerTokenHash: string,
    snapshotId: string,
    n: number,
    bytes: Buffer,
  ): Promise<'ok' | 'unknown_upload'> {
    await this.ensureSchema();
    const rows = (await this.sql`
      WITH owner AS (
        SELECT snapshot_id FROM sync_v2_snapshots
        WHERE snapshot_id = ${snapshotId} AND uploader_token_hash = ${callerTokenHash} AND state = 'open'
      ), ins AS (
        INSERT INTO sync_v2_snapshot_parts (snapshot_id, n, b64)
        SELECT snapshot_id, ${n}::int, ${bytes.toString('base64')} FROM owner
        ON CONFLICT (snapshot_id, n) DO NOTHING
      )
      SELECT count(*) AS owned FROM owner
    `) as unknown as Array<{ owned: number | string }>;
    return Number(rows[0]?.owned ?? 0) === 1 ? 'ok' : 'unknown_upload';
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
    await this.ensureSchema();
    if ((await this.targetExistsNeon(params.targetId)) && !(await this.authorizeTargetNeon(callerTokenHash, params.targetId))) {
      return { ok: false, code: 403, message: 'Forbidden target_id.' };
    }
    let blobBytes: Buffer;
    if (params.blob !== undefined) {
      blobBytes = Buffer.from(params.blob);
    } else {
      const partRows = (await this.sql`
        SELECT p.n, p.b64 FROM sync_v2_snapshot_parts p
        JOIN sync_v2_snapshots s ON s.snapshot_id = p.snapshot_id
        WHERE s.snapshot_id = ${params.snapshotId} AND s.uploader_token_hash = ${callerTokenHash} AND s.state = 'open'
        ORDER BY p.n ASC
      `) as unknown as Array<{ n: number; b64: string }>;
      if (partRows.length !== params.parts) {
        return { ok: false, code: 400, message: 'Missing snapshot upload parts.' };
      }
      for (let i = 0; i < partRows.length; i += 1) {
        if (Number(partRows[i]!.n) !== i) return { ok: false, code: 400, message: 'Incomplete snapshot parts.' };
      }
      blobBytes = Buffer.concat(partRows.map((p) => Buffer.from(p.b64, 'base64')));
    }
    if (blobBytes.length !== params.sizeBytes || createHash('sha256').update(blobBytes).digest('hex') !== params.sha256) {
      return { ok: false, code: 400, message: 'Snapshot digest or size mismatch.' };
    }

    const b64 = params.parts > 0 ? '' : blobBytes.toString('base64');
    const rows = (await this.sql`
      WITH upd_acct AS (
        UPDATE sync_v2_accounts
        SET compacted_before_seq = ${params.snapshotSeq}::bigint,
            latest_snapshot_id = ${params.snapshotId},
            updated_at = now()
        WHERE account_id = ${params.targetId}
          AND token_hash = ${callerTokenHash}
          AND ${params.isGenesis} = false
          AND compacted_before_seq < ${params.snapshotSeq}::bigint
          AND ${params.snapshotSeq}::bigint <= latest_seq
        RETURNING compacted_before_seq
      ), upd_brain AS (
        UPDATE shared_brains b
        SET compacted_before_seq = ${params.snapshotSeq}::bigint,
            latest_snapshot_id = ${params.snapshotId},
            updated_at = now()
        FROM shared_brain_members m
        WHERE b.brain_id = ${params.targetId}
          AND m.brain_id = b.brain_id
          AND m.member_token_hash = ${callerTokenHash}
          AND ${params.isGenesis} = false
          AND b.compacted_before_seq < ${params.snapshotSeq}::bigint
          AND ${params.snapshotSeq}::bigint <= b.latest_seq
          AND NOT EXISTS (SELECT 1 FROM sync_v2_accounts x WHERE x.account_id = b.brain_id)
        RETURNING b.compacted_before_seq
      ), pre_acct AS (
        SELECT 1 AS ok WHERE ${params.isGenesis} = true AND NOT EXISTS (SELECT 1 FROM sync_v2_accounts WHERE account_id = ${params.targetId})
      ), commit_ok AS (
        SELECT 1 AS ok FROM upd_acct
        UNION ALL SELECT 1 AS ok FROM upd_brain
        UNION ALL SELECT 1 AS ok FROM pre_acct
      ), snap_done AS (
        INSERT INTO sync_v2_snapshots (snapshot_id, target_id, snapshot_seq, epoch, is_genesis, sha256, size_bytes, parts, blob_b64, state, uploader_token_hash)
        SELECT ${params.snapshotId}, ${params.targetId}, ${params.snapshotSeq}::bigint, ${params.epoch}::int, ${params.isGenesis}, ${params.sha256}, ${params.sizeBytes}::int, ${params.parts}::int, ${b64}, 'committed', ${callerTokenHash}
        WHERE EXISTS (SELECT 1 FROM commit_ok)
        ON CONFLICT (snapshot_id) DO UPDATE SET
          target_id = CASE WHEN sync_v2_snapshots.uploader_token_hash = EXCLUDED.uploader_token_hash
            AND sync_v2_snapshots.target_id = EXCLUDED.target_id THEN EXCLUDED.target_id END,
          sha256 = EXCLUDED.sha256,
          size_bytes = EXCLUDED.size_bytes,
          parts = EXCLUDED.parts,
          blob_b64 = EXCLUDED.blob_b64,
          state = 'committed',
          is_genesis = EXCLUDED.is_genesis
        RETURNING snapshot_id
      ), prune_old_snaps AS (
        UPDATE sync_v2_snapshots
        SET state = 'pruned', blob_b64 = ''
        WHERE target_id = ${params.targetId}
          AND snapshot_id <> ${params.snapshotId}
          AND is_genesis = false
          AND state = 'committed'
          AND EXISTS (SELECT 1 FROM snap_done)
          AND ${params.isGenesis} = false
      ), prune_ops AS (
        DELETE FROM sync_v2_ops
        WHERE target_id = ${params.targetId}
          AND server_seq <= ${params.snapshotSeq}::bigint
          AND EXISTS (SELECT 1 FROM snap_done)
          AND ${params.isGenesis} = false
      )
      SELECT
        (SELECT snapshot_id FROM snap_done) AS committed_id,
        COALESCE((SELECT compacted_before_seq FROM upd_acct LIMIT 1), (SELECT compacted_before_seq FROM upd_brain LIMIT 1), 0) AS cb_seq
    `.catch(noRowsOnIdClash)) as unknown as Array<{ committed_id: string | null; cb_seq: string | number }>;
    if (!rows[0]) return { ok: false, code: 409, message: 'Snapshot id is already in use.' };
    if (!rows[0].committed_id) {
      return { ok: false, code: 409, message: 'Snapshot seq out of compaction window.' };
    }
    return { ok: true, compacted_before_seq: Number(rows[0].cb_seq) };
  }

  async getV2Snapshot(
    callerTokenHash: string,
    snapshotId: string,
  ): Promise<{ ok: true; meta: V2SnapshotMeta; bytes: Buffer } | { ok: false; code: 403 | 404 }> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT snapshot_id, target_id, snapshot_seq, epoch, is_genesis, sha256, size_bytes, parts, blob_b64, state, created_at
      FROM sync_v2_snapshots WHERE snapshot_id = ${snapshotId} AND state = 'committed'
    `) as unknown as Array<{
      snapshot_id: string;
      target_id: string;
      snapshot_seq: string | number;
      epoch: number;
      is_genesis: boolean;
      sha256: string;
      size_bytes: number;
      parts: number;
      blob_b64: string;
      state: 'open' | 'committed' | 'pruned';
      created_at: string;
    }>;
    const r = rows[0];
    if (!r) return { ok: false, code: 404 };
    if (!(await this.authorizeTargetNeon(callerTokenHash, r.target_id))) return { ok: false, code: 403 };
    const bytes = r.parts > 0 ? Buffer.alloc(0) : (r.blob_b64 ? Buffer.from(r.blob_b64, 'base64') : Buffer.alloc(0));
    return {
      ok: true,
      bytes,
      meta: {
        snapshot_id: r.snapshot_id,
        target_id: r.target_id,
        snapshot_seq: Number(r.snapshot_seq),
        epoch: Number(r.epoch),
        is_genesis: Boolean(r.is_genesis),
        sha256: r.sha256,
        size_bytes: Number(r.size_bytes),
        parts: Number(r.parts),
        state: r.state,
        created_at: String(r.created_at),
      },
    };
  }

  async getV2SnapshotPart(callerTokenHash: string, snapshotId: string, n: number): Promise<Buffer | null> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT s.target_id, p.b64 FROM sync_v2_snapshot_parts p
      JOIN sync_v2_snapshots s ON s.snapshot_id = p.snapshot_id
      WHERE s.snapshot_id = ${snapshotId} AND s.state = 'committed' AND p.n = ${n}::int
    `) as unknown as Array<{ target_id: string; b64: string }>;
    const r = rows[0];
    if (!r) return null;
    if (!(await this.authorizeTargetNeon(callerTokenHash, r.target_id))) return null;
    return Buffer.from(r.b64, 'base64');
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
    await this.ensureSchema();
    const opsJson = JSON.stringify(
      params.ops.map((o, idx) => ({
        idx,
        op_id: o.op_id,
        scope_id: o.scope_id,
        epoch: o.epoch,
        device_id: o.device_id,
        device_seq: o.device_seq,
        envelope_json: o.envelope_json,
      })),
    );

    const rows = (await this.sql`
      WITH auth AS (
        SELECT 'account'::text AS kind, account_id AS id, compacted_before_seq, latest_snapshot_id, 1::int AS min_active_epoch
        FROM sync_v2_accounts WHERE account_id = ${params.targetId} AND token_hash = ${callerTokenHash}
        UNION ALL
        SELECT 'brain'::text AS kind, b.brain_id AS id, b.compacted_before_seq, COALESCE(b.latest_snapshot_id, ''), b.min_active_epoch
        FROM shared_brains b JOIN shared_brain_members m ON m.brain_id = b.brain_id
        WHERE b.brain_id = ${params.targetId} AND m.member_token_hash = ${callerTokenHash}
          AND NOT EXISTS (SELECT 1 FROM sync_v2_accounts x WHERE x.account_id = b.brain_id)
      ), parsed AS (
        SELECT * FROM jsonb_to_recordset(${opsJson}::jsonb)
          AS x(idx int, op_id text, scope_id text, epoch int, device_id text, device_seq bigint, envelope_json text)
      ), novel AS (
        SELECT p.*, ROW_NUMBER() OVER (ORDER BY p.idx) AS ord
        FROM parsed p
        WHERE NOT EXISTS (SELECT 1 FROM sync_v2_ops e WHERE e.target_id = ${params.targetId} AND e.op_id = p.op_id)
      ), meta_cnt AS (
        SELECT COALESCE(MIN(epoch), 2147483647)::int AS min_ep FROM parsed
      ), novel_cnt AS (
        SELECT COUNT(*)::bigint AS n FROM novel
      ), upd_acct AS (
        UPDATE sync_v2_accounts
        SET latest_seq = latest_seq + (SELECT n FROM novel_cnt), updated_at = now()
        WHERE account_id = ${params.targetId}
          AND EXISTS (SELECT 1 FROM auth WHERE kind = 'account')
          AND compacted_before_seq <= ${params.clientCursor}::bigint
        RETURNING (latest_seq - (SELECT n FROM novel_cnt))::bigint AS start_seq, latest_seq
      ), upd_brain AS (
        UPDATE shared_brains
        SET latest_seq = latest_seq + (SELECT n FROM novel_cnt), updated_at = now()
        WHERE brain_id = ${params.targetId}
          AND EXISTS (SELECT 1 FROM auth WHERE kind = 'brain')
          AND compacted_before_seq <= ${params.clientCursor}::bigint
          AND min_active_epoch <= (SELECT min_ep FROM meta_cnt)
        RETURNING (latest_seq - (SELECT n FROM novel_cnt))::bigint AS start_seq, latest_seq
      ), claimed AS (
        SELECT start_seq, latest_seq FROM upd_acct
        UNION ALL
        SELECT start_seq, latest_seq FROM upd_brain
      ), ins AS (
        INSERT INTO sync_v2_ops (target_id, server_seq, op_id, scope_id, epoch, device_id, device_seq, envelope_json)
        SELECT ${params.targetId}, (SELECT start_seq FROM claimed) + n.ord, n.op_id, n.scope_id, n.epoch, n.device_id, n.device_seq, n.envelope_json
        FROM novel n
        WHERE EXISTS (SELECT 1 FROM claimed)
        ON CONFLICT (target_id, op_id) DO NOTHING
        RETURNING op_id, server_seq
      )
      SELECT
        (SELECT COUNT(*)::int FROM auth) AS authed,
        (SELECT latest_seq FROM claimed LIMIT 1) AS new_latest_seq
    `) as unknown as Array<{ authed: number; new_latest_seq: string | number | null }>;

    const r = rows[0];
    if (r && r.new_latest_seq !== null && r.new_latest_seq !== undefined) {
      const opIds = params.ops.map((o) => o.op_id);
      const seqMap = new Map<string, number>();
      if (opIds.length > 0) {
        const mapped = (await this.sql`
          SELECT op_id, server_seq FROM sync_v2_ops
          WHERE target_id = ${params.targetId} AND op_id = ANY(${opIds}::text[])
        `) as unknown as Array<{ op_id: string; server_seq: string | number }>;
        for (const m of mapped) seqMap.set(m.op_id, Number(m.server_seq));
      }
      return {
        ok: true,
        latest_seq: Number(r.new_latest_seq),
        seqs: params.ops.map((o) => ({ op_id: o.op_id, server_seq: seqMap.get(o.op_id) ?? 0 })),
      };
    }

    if (!(await this.targetExistsNeon(params.targetId))) {
      return { ok: false, code: 404, message: 'Unknown target_id.' };
    }
    const auth = await this.authorizeTargetNeon(callerTokenHash, params.targetId);
    if (!auth) return { ok: false, code: 403, message: 'Forbidden target_id.' };
    if (params.clientCursor < auth.compacted_before_seq) {
      return {
        ok: false,
        code: 410,
        compacted_before_seq: auth.compacted_before_seq,
        latest_snapshot_id: auth.latest_snapshot_id,
        message: 'CompactionRequired',
      };
    }
    return {
      ok: false,
      code: 409,
      min_active_epoch: auth.min_active_epoch,
      message: 'EpochStale',
    };
  }

  async pullV2Ops(
    callerTokenHash: string,
    params: { targetId: string; since: number; limit: number },
  ): Promise<
    | { ok: true; latest_seq: number; compacted_before_seq: number; ops: V2OpRecord[] }
    | { ok: false; code: 403 | 404 | 410; compacted_before_seq?: number; latest_snapshot_id?: string; message: string }
  > {
    await this.ensureSchema();
    if (!(await this.targetExistsNeon(params.targetId))) return { ok: false, code: 404, message: 'Unknown target_id.' };
    const auth = await this.authorizeTargetNeon(callerTokenHash, params.targetId);
    if (!auth) return { ok: false, code: 403, message: 'Forbidden target_id.' };
    if (params.since < auth.compacted_before_seq) {
      return {
        ok: false,
        code: 410,
        compacted_before_seq: auth.compacted_before_seq,
        latest_snapshot_id: auth.latest_snapshot_id,
        message: 'CompactionRequired',
      };
    }
    const rows = (await this.sql`
      SELECT target_id, server_seq, op_id, scope_id, epoch, device_id, device_seq, envelope_json, created_at
      FROM sync_v2_ops
      WHERE target_id = ${params.targetId} AND server_seq > ${params.since}::bigint
      ORDER BY server_seq ASC
      LIMIT ${params.limit}::int
    `) as unknown as Array<{
      target_id: string;
      server_seq: string | number;
      op_id: string;
      scope_id: string;
      epoch: number;
      device_id: string;
      device_seq: string | number;
      envelope_json: string;
      created_at: string;
    }>;
    return {
      ok: true,
      latest_seq: auth.latest_seq,
      compacted_before_seq: auth.compacted_before_seq,
      ops: rows.map((o) => ({
        target_id: o.target_id,
        server_seq: Number(o.server_seq),
        op_id: o.op_id,
        scope_id: o.scope_id,
        epoch: Number(o.epoch),
        device_id: o.device_id,
        device_seq: Number(o.device_seq),
        envelope_json: o.envelope_json,
        created_at: String(o.created_at),
      })),
    };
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
    await this.ensureSchema();
    const rows = (await this.sql`
      WITH ins_brain AS (
        INSERT INTO shared_brains (brain_id, scope_id, owner_token_hash, owner_signing_pk, min_active_epoch)
        SELECT ${params.brainId}, ${params.scopeId}, ${ownerTokenHash}, ${params.ownerSigningPk}, 1
        WHERE NOT EXISTS (SELECT 1 FROM sync_v2_accounts WHERE account_id = ${params.brainId})
        ON CONFLICT (brain_id) DO NOTHING
        RETURNING brain_id
      ), ins_member AS (
        INSERT INTO shared_brain_members (brain_id, member_id, member_token_hash, member_signing_pk, member_kx_pk, role, added_epoch)
        SELECT ${params.brainId}, ${params.ownerMemberId}, ${ownerTokenHash}, ${params.ownerSigningPk}, ${params.ownerKxPk}, 'owner', 1
        WHERE EXISTS (SELECT 1 FROM ins_brain)
      ), ins_ctrl AS (
        INSERT INTO shared_brain_control (brain_id, seq, epoch, op_id, envelope_json)
        SELECT ${params.brainId}, 1, 1, ${params.initialControlOpId ?? ''}, ${params.initialControlEnvelopeJson ?? ''}
        WHERE EXISTS (SELECT 1 FROM ins_brain) AND ${params.initialControlOpId ?? ''} <> ''
      )
      SELECT brain_id FROM ins_brain
    `) as unknown as Array<{ brain_id: string }>;
    if (!rows[0]?.brain_id) return { ok: false, code: 409, message: 'Brain already exists.' };
    return {
      ok: true,
      brain: {
        brain_id: params.brainId,
        scope_id: params.scopeId,
        owner_token_hash: ownerTokenHash,
        owner_signing_pk: params.ownerSigningPk,
        min_active_epoch: 1,
        compacted_before_seq: 0,
        latest_seq: 0,
        latest_snapshot_id: null,
      },
    };
  }

  async createBrainPairing(
    callerTokenHash: string,
    params: { brainId: string; pairingId: string; initiatorSigningPk: string; initiatorKxPk: string },
  ): Promise<{ ok: true; pairing: SharedBrainPairing } | { ok: false; code: 403 | 404 }> {
    await this.ensureSchema();
    const owner = await this.getSharedBrainOwnerTokenHash(params.brainId);
    if (!owner) return { ok: false, code: 404 };
    if (owner !== callerTokenHash) return { ok: false, code: 403 };
    await this.sql`
      INSERT INTO shared_brain_pairing (brain_id, pairing_id, initiator_signing_pk, initiator_kx_pk)
      VALUES (${params.brainId}, ${params.pairingId}, ${params.initiatorSigningPk}, ${params.initiatorKxPk})
    `;
    return {
      ok: true,
      pairing: {
        brain_id: params.brainId,
        pairing_id: params.pairingId,
        initiator_signing_pk: params.initiatorSigningPk,
        initiator_kx_pk: params.initiatorKxPk,
        peer_member_id: null,
        peer_signing_pk: null,
        peer_kx_pk: null,
        peer_token_hash: null,
        wrapped_scope_key: null,
      },
    };
  }

  async respondBrainPairing(params: {
    brainId: string;
    pairingId: string;
    peerMemberId: string;
    peerSigningPk: string;
    peerKxPk: string;
    peerTokenHash: string;
  }): Promise<{ ok: true; pairing: SharedBrainPairing } | { ok: false; code: 404 | 409 }> {
    await this.ensureSchema();
    const rows = (await this.sql`
      UPDATE shared_brain_pairing
      SET peer_member_id = ${params.peerMemberId},
          peer_signing_pk = ${params.peerSigningPk},
          peer_kx_pk = ${params.peerKxPk},
          peer_token_hash = ${params.peerTokenHash}
      WHERE brain_id = ${params.brainId} AND pairing_id = ${params.pairingId} AND peer_member_id IS NULL
      RETURNING *
    `) as unknown as SharedBrainPairing[];
    if (!rows[0]) {
      const exists = await this.getBrainPairing(params.brainId, params.pairingId);
      return exists ? { ok: false, code: 409 } : { ok: false, code: 404 };
    }
    return { ok: true, pairing: rows[0] };
  }

  async getBrainPairing(brainId: string, pairingId: string): Promise<SharedBrainPairing | null> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT brain_id, pairing_id, initiator_signing_pk, initiator_kx_pk, peer_member_id, peer_signing_pk, peer_kx_pk, peer_token_hash, wrapped_scope_key
      FROM shared_brain_pairing WHERE brain_id = ${brainId} AND pairing_id = ${pairingId}
    `) as unknown as SharedBrainPairing[];
    return rows[0] ?? null;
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
    await this.ensureSchema();
    const owner = await this.getSharedBrainOwnerTokenHash(params.brainId);
    if (!owner) return { ok: false, code: 404 };
    if (owner !== callerTokenHash) return { ok: false, code: 403 };
    const rows = (await this.sql`
      WITH b AS (
        SELECT brain_id, min_active_epoch FROM shared_brains WHERE brain_id = ${params.brainId} AND owner_token_hash = ${callerTokenHash}
      ), mem_ins AS (
        INSERT INTO shared_brain_members (brain_id, member_id, member_token_hash, member_signing_pk, member_kx_pk, role, added_epoch)
        SELECT b.brain_id, ${params.memberId}, ${params.memberTokenHash}, ${params.memberSigningPk}, ${params.memberKxPk}, 'member', b.min_active_epoch FROM b
        ON CONFLICT (brain_id, member_id) DO UPDATE SET
          member_token_hash = EXCLUDED.member_token_hash,
          member_signing_pk = EXCLUDED.member_signing_pk,
          member_kx_pk = EXCLUDED.member_kx_pk
        RETURNING member_id
      ), pair_upd AS (
        UPDATE shared_brain_pairing
        SET wrapped_scope_key = COALESCE(${params.wrappedScopeKey ?? null}, wrapped_scope_key)
        WHERE brain_id = ${params.brainId} AND pairing_id = ${params.pairingId ?? ''} AND EXISTS (SELECT 1 FROM mem_ins)
      ), ctrl_ins AS (
        INSERT INTO shared_brain_control (brain_id, seq, epoch, op_id, envelope_json)
        SELECT b.brain_id, COALESCE((SELECT MAX(seq) FROM shared_brain_control WHERE brain_id = b.brain_id), 0) + 1, b.min_active_epoch, ${params.controlOpId ?? ''}, ${params.controlEnvelopeJson ?? ''}
        FROM b WHERE ${params.controlOpId ?? ''} <> '' AND EXISTS (SELECT 1 FROM mem_ins)
      )
      SELECT min_active_epoch FROM b
    `) as unknown as Array<{ min_active_epoch: number }>;
    return { ok: true, min_active_epoch: Number(rows[0]!.min_active_epoch) };
  }

  async listBrainControlOps(
    callerTokenHash: string,
    brainId: string,
  ): Promise<{ ok: true; brain: SharedBrainMeta; ops: SharedBrainControlOp[] } | { ok: false; code: 403 | 404 }> {
    await this.ensureSchema();
    const bRows = (await this.sql`
      SELECT brain_id, scope_id, owner_token_hash, owner_signing_pk, min_active_epoch, compacted_before_seq, latest_seq, latest_snapshot_id
      FROM shared_brains WHERE brain_id = ${brainId}
    `) as unknown as Array<{
      brain_id: string;
      scope_id: string;
      owner_token_hash: string;
      owner_signing_pk: string;
      min_active_epoch: number;
      compacted_before_seq: string | number;
      latest_seq: string | number;
      latest_snapshot_id: string | null;
    }>;
    const br = bRows[0];
    if (!br) return { ok: false, code: 404 };
    if (!(await this.authorizeTargetNeon(callerTokenHash, brainId))) return { ok: false, code: 403 };
    const ops = (await this.sql`
      SELECT brain_id, seq, epoch, op_id, envelope_json, created_at
      FROM shared_brain_control WHERE brain_id = ${brainId} ORDER BY seq ASC
    `) as unknown as Array<{
      brain_id: string;
      seq: number;
      epoch: number;
      op_id: string;
      envelope_json: string;
      created_at: string;
    }>;
    return {
      ok: true,
      brain: {
        brain_id: br.brain_id,
        scope_id: br.scope_id,
        owner_token_hash: br.owner_token_hash,
        owner_signing_pk: br.owner_signing_pk,
        min_active_epoch: Number(br.min_active_epoch),
        compacted_before_seq: Number(br.compacted_before_seq),
        latest_seq: Number(br.latest_seq),
        latest_snapshot_id: br.latest_snapshot_id,
      },
      ops: ops.map((o) => ({
        brain_id: o.brain_id,
        seq: Number(o.seq),
        epoch: Number(o.epoch),
        op_id: o.op_id,
        envelope_json: o.envelope_json,
        created_at: String(o.created_at),
      })),
    };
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
    await this.ensureSchema();
    const owner = await this.getSharedBrainOwnerTokenHash(params.brainId);
    if (!owner) return { ok: false, code: 404 };
    if (owner !== callerTokenHash) return { ok: false, code: 403 };
    const hasSnap = Boolean(params.newSnapshotId && params.newSnapshotBlob && params.newSnapshotSha256);
    const snapB64 = params.newSnapshotBlob ? params.newSnapshotBlob.toString('base64') : '';
    const snapSize = params.newSnapshotBlob ? params.newSnapshotBlob.length : 0;
    const rows = (await this.sql`
      WITH rotated AS (
        UPDATE shared_brains
        SET min_active_epoch = min_active_epoch + 1,
            compacted_before_seq = CASE WHEN ${hasSnap} THEN COALESCE(${params.newSnapshotSeq ?? null}::bigint, latest_seq) ELSE compacted_before_seq END,
            latest_snapshot_id = CASE WHEN ${hasSnap} THEN ${params.newSnapshotId ?? null} ELSE latest_snapshot_id END,
            updated_at = now()
        WHERE brain_id = ${params.brainId}
          AND owner_token_hash = ${callerTokenHash}
          AND min_active_epoch = ${params.expectedEpoch}::int
        RETURNING min_active_epoch, compacted_before_seq
      ), revoked AS (
        DELETE FROM shared_brain_members
        WHERE brain_id = ${params.brainId}
          AND role <> 'owner'
          AND member_id = ANY(${params.revokeMemberIds}::text[])
          AND EXISTS (SELECT 1 FROM rotated)
      ), ctrl AS (
        INSERT INTO shared_brain_control (brain_id, seq, epoch, op_id, envelope_json)
        SELECT ${params.brainId}, COALESCE((SELECT MAX(seq) FROM shared_brain_control WHERE brain_id = ${params.brainId}), 0) + 1, r.min_active_epoch, ${params.controlOpId}, ${params.controlEnvelopeJson}
        FROM rotated r
      ), snap AS (
        INSERT INTO sync_v2_snapshots (snapshot_id, target_id, snapshot_seq, epoch, is_genesis, sha256, size_bytes, parts, blob_b64, state, uploader_token_hash)
        SELECT ${params.newSnapshotId ?? ''}, ${params.brainId}, r.compacted_before_seq, r.min_active_epoch, false, ${params.newSnapshotSha256 ?? ''}, ${snapSize}::int, 0, ${snapB64}, 'committed', ${callerTokenHash}
        FROM rotated r WHERE ${hasSnap}
      ), pruned AS (
        DELETE FROM sync_v2_ops
        WHERE target_id = ${params.brainId}
          AND server_seq <= (SELECT compacted_before_seq FROM rotated)
          AND EXISTS (SELECT 1 FROM rotated)
          AND ${hasSnap}
      )
      SELECT min_active_epoch FROM rotated
    `.catch(noRowsOnIdClash)) as unknown as Array<{ min_active_epoch: number }>;
    if (!rows[0]) {
      const cur = (await this.sql`
        SELECT min_active_epoch FROM shared_brains WHERE brain_id = ${params.brainId}
      `) as unknown as Array<{ min_active_epoch: number }>;
      return { ok: false, code: 409, min_active_epoch: Number(cur[0]?.min_active_epoch ?? 0) };
    }
    return { ok: true, min_active_epoch: Number(rows[0].min_active_epoch) };
  }

  async getSharedBrainOwnerTokenHash(brainId: string): Promise<string | null> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT b.owner_token_hash FROM shared_brains b
      WHERE b.brain_id = ${brainId} AND NOT EXISTS (SELECT 1 FROM sync_v2_accounts x WHERE x.account_id = b.brain_id)
    `) as unknown as Array<{ owner_token_hash: string }>;
    return rows[0]?.owner_token_hash ?? null;
  }

  async getV2SnapshotOwnerTokenHash(snapshotId: string): Promise<string | null> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT COALESCE(a.token_hash, sb.owner_token_hash) AS owner_hash
      FROM sync_v2_snapshots s
      LEFT JOIN shared_brains sb ON sb.brain_id = s.target_id
      LEFT JOIN sync_v2_accounts a ON a.account_id = s.target_id
      WHERE s.snapshot_id = ${snapshotId}
    `) as unknown as Array<{ owner_hash: string | null }>;
    return rows[0]?.owner_hash ?? null;
  }
}
