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
