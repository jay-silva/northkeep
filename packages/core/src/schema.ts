/** SQLite DDL implementing SPEC/memory-schema.md v0.5.
 * vault_meta stays key/value TEXT; sync_generation is stored as a decimal
 * integer string (ADR 0038 addendum). */
export const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS memories (
  id            TEXT PRIMARY KEY,
  type          TEXT NOT NULL CHECK (type IN
                ('episodic','semantic','procedural','working','identity')),
  content       TEXT NOT NULL,
  scope         TEXT NOT NULL DEFAULT 'personal',
  source        TEXT NOT NULL,
  source_model  TEXT,
  confidence    REAL NOT NULL DEFAULT 1.0
                CHECK (confidence >= 0.0 AND confidence <= 1.0),
  created_at    TEXT NOT NULL,
  valid_from    TEXT,
  superseded_at TEXT,
  superseded_by TEXT REFERENCES memories(id),
  forgotten_at  TEXT,
  prev_hash     TEXT NOT NULL,
  entry_hash    TEXT NOT NULL,
  metadata      TEXT
);
CREATE INDEX IF NOT EXISTS idx_memories_type  ON memories(type);
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope);

-- No embeddings table (ADR 0067): vectors are a RAM-only cache, so the synced
-- image never carries them. Vaults made before 0067 have one; save() drops it.

CREATE TABLE IF NOT EXISTS vault_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Per-scope sharing state (ADR 0038, schema 0.3). Inside the vault so it syncs
-- with the vault: a scope marked Shared on one device is Shared on all of them.
-- Default private is structural: no row (or shared = 0) means private, and a
-- fresh migration creates this table EMPTY.
CREATE TABLE IF NOT EXISTS scopes (
  scope     TEXT PRIMARY KEY,
  shared    INTEGER NOT NULL DEFAULT 0 CHECK (shared IN (0, 1)),
  shared_at TEXT
);
`;

/**
 * ADR 0092 (schema 0.5): answers AI apps reported, and ADR 0094's facts to
 * confirm. Bookkeeping outside the hash chain; the rows an answer changes are
 * in the chain as always. No index and no rowid, so an empty table costs one page: each page
 * travels with every vault sync.
 */
export const QUESTIONS_DDL = `
CREATE TABLE IF NOT EXISTS questions (
  id             TEXT PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN ('pair','confirm')),
  pair_key       TEXT,
  scope          TEXT NOT NULL,
  first_id       TEXT NOT NULL,
  second_id      TEXT,
  state          TEXT NOT NULL CHECK (state IN ('waiting','applied','both','declined','undone','void')),
  reason         TEXT,
  answer         TEXT CHECK (answer IS NULL OR answer IN ('first','second','both','neither')),
  pick           TEXT CHECK (pick IS NULL OR pick IN ('a','b','both','neither')),
  said           TEXT NOT NULL,
  correct        TEXT,
  correct_id     TEXT,
  app            TEXT NOT NULL,
  origin         TEXT NOT NULL CHECK (origin IN ('device','cloud')),
  cloud_id       TEXT,
  unmapped_pulls INTEGER NOT NULL DEFAULT 0,
  winner_writer  TEXT,
  answered_at    TEXT NOT NULL,
  applied        TEXT,
  applied_at     TEXT,
  decided_at     TEXT
) WITHOUT ROWID;
`;

/**
 * ADR 0102 (schema 0.6): additive nullable temporal bookkeeping columns on `memories`.
 * Applied sequentially via ALTER TABLE on 0.5 -> 0.6 migration and on fresh DBs.
 */
export const MEMORIES_06_ALTERS: readonly string[] = [
  'ALTER TABLE memories ADD COLUMN due_at TEXT',
  'ALTER TABLE memories ADD COLUMN expires_at TEXT',
  'ALTER TABLE memories ADD COLUMN review_after TEXT',
  `CREATE INDEX IF NOT EXISTS idx_memories_temporal
    ON memories(due_at, expires_at, review_after)
    WHERE forgotten_at IS NULL AND superseded_at IS NULL
      AND (due_at IS NOT NULL OR expires_at IS NOT NULL OR review_after IS NOT NULL)`,
];

/**
 * ADR 0102 (schema 0.6): explicit project lifecycle states and typed 1-hop entity links.
 */
export const SCHEMA_06_DDL = `
CREATE TABLE IF NOT EXISTS project_states (
  scope      TEXT PRIMARY KEY,
  status     TEXT NOT NULL CHECK (status IN ('active', 'waiting', 'paused', 'done', 'archived')),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS entity_links (
  id         TEXT PRIMARY KEY,
  memory_id  TEXT NOT NULL REFERENCES memories(id),
  subject    TEXT NOT NULL,
  predicate  TEXT NOT NULL CHECK (predicate IN (
               'owns', 'manages', 'partner_in', 'vendor_for', 'insured_by', 'about'
             )),
  object     TEXT NOT NULL,
  scope      TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 1.0 CHECK (confidence >= 0.0 AND confidence <= 1.0),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_entity_links_scope_subj ON entity_links(scope, subject);
CREATE INDEX IF NOT EXISTS idx_entity_links_scope_obj  ON entity_links(scope, object);
CREATE INDEX IF NOT EXISTS idx_entity_links_memory     ON entity_links(memory_id);
`;

/**
 * ADR 0103 (schema 1.0): soft unshare tombstone on `scopes` so concurrent
 * v2 ops / lagging v1 diffs never lose an unshare decision.
 */
export const SCOPES_10_ALTERS: readonly string[] = [
  'ALTER TABLE scopes ADD COLUMN unshared_at TEXT',
];

/**
 * ADR 0103 (schema 1.0): op-log sync queue, applied set, causal device heads,
 * per-register HLC state for compaction durability, and Shared Brain key material.
 */
export const SCHEMA_10_DDL = `
CREATE TABLE IF NOT EXISTS oplog_pending (
  local_seq     INTEGER PRIMARY KEY AUTOINCREMENT,
  target_id     TEXT NOT NULL,
  op_id         TEXT NOT NULL UNIQUE,
  scope_id      TEXT NOT NULL,
  epoch         INTEGER NOT NULL,
  envelope_json TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oplog_applied (
  target_id  TEXT NOT NULL,
  op_id      TEXT NOT NULL,
  device_id  TEXT NOT NULL,
  device_seq INTEGER NOT NULL,
  hlc        TEXT NOT NULL,
  op_hash    TEXT NOT NULL,
  PRIMARY KEY (target_id, op_id)
);

CREATE TABLE IF NOT EXISTS oplog_heads (
  target_id    TEXT NOT NULL,
  scope_id     TEXT NOT NULL,
  device_id    TEXT NOT NULL,
  last_seq     INTEGER NOT NULL,
  last_op_hash TEXT NOT NULL,
  PRIMARY KEY (target_id, scope_id, device_id)
);

CREATE TABLE IF NOT EXISTS sync_lww_registers (
  entity_kind   TEXT NOT NULL,
  entity_key    TEXT NOT NULL,
  hlc_wall_ms   INTEGER NOT NULL,
  hlc_logical   INTEGER NOT NULL,
  hlc_device_id TEXT NOT NULL,
  hlc_op_id     TEXT NOT NULL,
  value_state   TEXT,
  PRIMARY KEY (entity_kind, entity_key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS scope_keys (
  brain_id         TEXT NOT NULL,
  scope_id         TEXT NOT NULL,
  local_scope_name TEXT NOT NULL,
  epoch            INTEGER NOT NULL,
  scope_key_b64    TEXT NOT NULL,
  active           INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (scope_id, epoch)
);

CREATE TABLE IF NOT EXISTS brain_identities (
  brain_id               TEXT PRIMARY KEY,
  scope_id               TEXT NOT NULL UNIQUE,
  local_scope_name       TEXT NOT NULL UNIQUE,
  role                   TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  member_id              TEXT NOT NULL,
  owner_signing_pk       TEXT NOT NULL,
  owner_signing_sk_b64   TEXT,
  member_signing_pk      TEXT NOT NULL,
  member_signing_sk_b64  TEXT NOT NULL,
  member_kx_pk           TEXT NOT NULL,
  member_kx_sk_b64       TEXT NOT NULL,
  brain_device_id        TEXT NOT NULL,
  brain_token            TEXT NOT NULL,
  current_epoch          INTEGER NOT NULL DEFAULT 1,
  revoked                INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL
);
`;
