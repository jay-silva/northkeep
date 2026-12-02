import { blake2bHex, decrypt, encryptWithNonce, NONCE_BYTES, AEAD_OVERHEAD, KEY_BYTES, randomBytes, VaultAuthError } from './crypto.js';
import type { CryptoProvider } from './crypto-provider.js';
import { withFileLock, withFileLockSync } from './lock.js';
import { getPlatform, type Platform } from './platform-context.js';
import { SAVE_HOLD_COVER, SEARCH_STOPWORDS, isProjectPaperwork, saveNormalForm, confirmationLevel } from './search-rules.js';
import type { SqliteDb } from './sqlite-driver.js';
import type { MemoryEntry } from './types.js';
import type { VaultStorage } from './vault-storage.js';

export const NKX_MAGIC = Buffer.from('NKX1', 'ascii');
export const NKX_VAULT_ID_BYTES = 36;
export const NKX_HEADER_LENGTH = NKX_MAGIC.length + NKX_VAULT_ID_BYTES + NONCE_BYTES; // 64 bytes
export const NKX_VERSION = '1';

export type VectorCoverage = 'complete' | 'partial' | 'none';

export interface SearchIndexDoc {
  id: string;
  scope: string;
  type: string;
  entryHash: string;
  content: string;
  contentHash: string;
  isPaperwork: boolean;
  confirmedLevel: number;
  createdAt: string;
}

export interface SearchSidecarStatus {
  exists: boolean;
  ftsAvailable: boolean;
  vectorCoverage: VectorCoverage;
  embedderModel: string;
  embedderDim: number;
  indexedDocsCount: number;
  embeddedCount: number;
  totalCandidates: number;
  indexedVaultNonce: string | null;
  indexedMutationCounter: string | null;
}

export interface FtsMatch {
  memoryId: string;
  bm25: number;
}

export interface BackfillVectorsOptions {
  vaultPath: string;
  vaultId: string;
  searchKey: Buffer;
  model: string;
  embed: (text: string) => Promise<ArrayLike<number>>;
  snapshotNonceHex: string;
  snapshotMutationCounter: number;
  schemaVersion: string;
  docs: SearchIndexDoc[];
  candidates: Array<{ id: string; content: string; contentHash: string }>;
  checkAbort?: () => boolean;
  platform?: Platform;
}

export interface BackfillVectorsResult {
  committed: boolean;
  aborted: boolean;
  reason?: string;
  embedded: number;
  totalCandidates: number;
  vectorCoverage: VectorCoverage;
}

/** Canonical path to the strictly-local disposable encrypted search index (`index.nkx`). */
export function searchIndexPathForVault(vaultPath: string): string {
  const slash = Math.max(vaultPath.lastIndexOf('/'), vaultPath.lastIndexOf('\\'));
  const dir = slash >= 0 ? vaultPath.slice(0, slash + 1) : '';
  const name = slash >= 0 ? vaultPath.slice(slash + 1) : vaultPath;
  if (name === 'vault.nkv') return `${dir}index.nkx`;
  if (name.endsWith('.nkv')) return `${dir}${name.slice(0, -4)}.index.nkx`;
  return `${vaultPath}.index.nkx`;
}

/**
 * Tokenize into safe Unicode alphanumeric words (>= 2 chars, excluding stopwords)
 * and quote every term as an FTS5 string literal joined with OR. Returns `''`
 * when no searchable tokens exist so callers short-circuit cleanly.
 */
export function sanitizeFts5Query(query: string): string {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const match of query.toLowerCase().normalize('NFC').matchAll(/[\p{L}\p{N}]{2,}/gu)) {
    const raw = match[0];
    if (SEARCH_STOPWORDS.has(raw)) continue;
    const escaped = `"${raw.replace(/"/g, '""')}"`;
    if (seen.has(escaped)) continue;
    seen.add(escaped);
    tokens.push(escaped);
  }
  return tokens.join(' OR ');
}

export function docsFromEntries(entries: readonly MemoryEntry[], crypto: CryptoProvider = getPlatform().crypto): SearchIndexDoc[] {
  return entries.map((entry) => ({
    id: entry.id,
    scope: entry.scope,
    type: entry.type,
    entryHash: entry.entry_hash,
    content: entry.content,
    contentHash: blake2bHex(saveNormalForm(entry.content), crypto),
    isPaperwork: isProjectPaperwork(entry),
    confirmedLevel: confirmationLevel(entry.metadata),
    createdAt: entry.created_at,
  }));
}

export function normalizeVector(vec: ArrayLike<number>): Buffer {
  const f32 = new Float32Array(vec.length);
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = Number(vec[i] ?? 0);
    f32[i] = v;
    normSq += v * v;
  }
  if (normSq > 0) {
    const inv = 1 / Math.sqrt(normSq);
    for (let i = 0; i < f32.length; i += 1) {
      f32[i] = f32[i]! * inv;
    }
  }
  const out = Buffer.allocUnsafe(f32.byteLength);
  for (let i = 0; i < f32.length; i += 1) {
    out.writeFloatLE(f32[i]!, i * 4);
  }
  return out;
}

export function decodeVector(blob: Uint8Array | Buffer): Float32Array {
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  const count = Math.floor(buf.length / 4);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = buf.readFloatLE(i * 4);
  }
  return out;
}

/** Reads the 24-byte header nonce from `vault.nkv` on disk without decrypting. */
export function readVaultDiskNonceHex(vaultPath: string, platform: Platform = getPlatform()): string | null {
  const storage = platform.storage;
  if (!storage.exists(vaultPath)) return null;
  const nonceOffset = 4 + 16 + 8; // MAGIC(4) + SALT(16) + KDF ops/mem(8) = 28
  const headerLen = nonceOffset + NONCE_BYTES; // 52
  const head = storage.readHead ? storage.readHead(vaultPath, headerLen) : storage.readBytes(vaultPath);
  if (head.length < headerLen) return null;
  return Buffer.from(head.subarray(nonceOffset, nonceOffset + NONCE_BYTES)).toString('hex');
}

export function encryptSearchIndexImage(
  image: Uint8Array,
  vaultId: string,
  searchKey: Buffer,
  crypto: CryptoProvider = getPlatform().crypto,
): Buffer {
  if (searchKey.length !== KEY_BYTES) throw new Error('Search index requires a 32-byte search key.');
  const vaultIdBytes = Buffer.from(vaultId, 'ascii');
  if (vaultIdBytes.length !== NKX_VAULT_ID_BYTES) {
    throw new Error(`Invalid vault_id length for NKX1 header (${vaultIdBytes.length}, expected ${NKX_VAULT_ID_BYTES}).`);
  }
  const header = Buffer.alloc(NKX_HEADER_LENGTH);
  NKX_MAGIC.copy(header, 0);
  vaultIdBytes.copy(header, NKX_MAGIC.length);
  const nonce = randomBytes(NONCE_BYTES, crypto);
  nonce.copy(header, NKX_MAGIC.length + NKX_VAULT_ID_BYTES);
  const ciphertext = encryptWithNonce(Buffer.from(image), searchKey, nonce, header, crypto);
  return Buffer.concat([header, ciphertext]);
}

export function decryptSearchIndexBytes(
  bytes: Uint8Array,
  expectedVaultId: string,
  searchKey: Buffer,
  crypto: CryptoProvider = getPlatform().crypto,
): Buffer {
  if (searchKey.length !== KEY_BYTES) throw new Error('Search index requires a 32-byte search key.');
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.length < NKX_HEADER_LENGTH + AEAD_OVERHEAD) {
    throw new VaultAuthError();
  }
  if (Buffer.compare(buf.subarray(0, NKX_MAGIC.length), NKX_MAGIC) !== 0) {
    throw new VaultAuthError();
  }
  const fileVaultId = Buffer.from(buf.subarray(NKX_MAGIC.length, NKX_MAGIC.length + NKX_VAULT_ID_BYTES)).toString('ascii');
  if (fileVaultId !== expectedVaultId) {
    throw new VaultAuthError();
  }
  const header = Buffer.from(buf.subarray(0, NKX_HEADER_LENGTH));
  const nonce = Buffer.from(buf.subarray(NKX_MAGIC.length + NKX_VAULT_ID_BYTES, NKX_HEADER_LENGTH));
  const ciphertext = Buffer.from(buf.subarray(NKX_HEADER_LENGTH));
  return decrypt(ciphertext, searchKey, nonce, header, crypto);
}

export function hasFts5Support(db: SqliteDb): boolean {
  try {
    const row = db.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS ok").get() as { ok?: number } | undefined;
    return Number(row?.ok ?? 0) === 1;
  } catch {
    return false;
  }
}

export function unlinkSearchIndexSidecar(indexPath: string, storage: VaultStorage = getPlatform().storage): void {
  if (storage.unlink) {
    storage.unlink(indexPath);
    return;
  }
  if (storage.exists(indexPath)) {
    storage.writeAtomic(indexPath, Buffer.alloc(0));
  }
}

function initSidecarSchema(db: SqliteDb, ftsAvailable: boolean): void {
  db.pragma('secure_delete = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS nkx_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS indexed_docs (
      memory_id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      type TEXT NOT NULL,
      entry_hash TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      is_paperwork INTEGER NOT NULL CHECK (is_paperwork IN (0, 1)),
      confirmed_level INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS vectors (
      memory_id TEXT NOT NULL,
      model TEXT NOT NULL,
      dim INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      vec BLOB NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (memory_id, model)
    );
  `);
  if (ftsAvailable) {
    db.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(memory_id UNINDEXED, content, tokenize = 'porter unicode61 remove_diacritics 1');",
    );
  }
}

function setNkxMeta(db: SqliteDb, key: string, value: string): void {
  db.prepare(
    'INSERT INTO nkx_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

function getNkxMeta(db: SqliteDb, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM nkx_meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
}

function computeVectorCoverage(
  db: SqliteDb,
  model: string,
): { coverage: VectorCoverage; embeddedCount: number; totalCandidates: number; dim: number } {
  const candidates = db
    .prepare('SELECT memory_id, content_hash FROM indexed_docs WHERE is_paperwork = 0')
    .all() as Array<{ memory_id: string; content_hash: string }>;
  const totalCandidates = candidates.length;
  if (!model || totalCandidates === 0) {
    return {
      coverage: 'none',
      embeddedCount: 0,
      totalCandidates,
      dim: Number.parseInt(getNkxMeta(db, 'embedder_dim') ?? '0', 10) || 0,
    };
  }
  const vecRows = db
    .prepare('SELECT memory_id, content_hash, dim FROM vectors WHERE model = ?')
    .all(model) as Array<{ memory_id: string; content_hash: string; dim: number }>;
  const byId = new Map<string, { content_hash: string; dim: number }>();
  for (const r of vecRows) byId.set(r.memory_id, r);
  let embeddedCount = 0;
  let dim = 0;
  for (const cand of candidates) {
    const hit = byId.get(cand.memory_id);
    if (hit && hit.content_hash === cand.content_hash) {
      embeddedCount += 1;
      if (dim === 0) dim = hit.dim;
    }
  }
  const coverage: VectorCoverage =
    embeddedCount === 0 ? 'none' : embeddedCount === totalCandidates ? 'complete' : 'partial';
  return { coverage, embeddedCount, totalCandidates, dim };
}

function writeDbToSidecar(
  indexPath: string,
  vaultId: string,
  db: SqliteDb,
  searchKey: Buffer,
  platform: Platform,
): void {
  const image = platform.sqlite.serialize(db);
  const packed = encryptSearchIndexImage(image, vaultId, searchKey, platform.crypto);
  if (platform.storage.writeAtomicNoBak) {
    platform.storage.writeAtomicNoBak(indexPath, packed);
  } else {
    platform.storage.writeAtomic(indexPath, packed);
  }
}

function runFtsMaintenanceAndVacuum(db: SqliteDb, ftsAvailable: boolean, mode: 'optimize' | 'rebuild'): void {
  if (ftsAvailable) {
    db.prepare(`INSERT INTO memories_fts(memories_fts) VALUES('${mode}')`).run();
  }
  db.exec('VACUUM');
}

export interface SyncSearchIndexOptions {
  vaultPath: string;
  vaultId: string;
  searchKey: Buffer;
  diskNonceHex: string | null;
  mutationCounter: number;
  schemaVersion: string;
  docs: SearchIndexDoc[];
  preferredModel?: string;
  platform?: Platform;
}

function openSidecarDb(
  indexPath: string,
  vaultId: string,
  searchKey: Buffer,
  platform: Platform,
): { db: SqliteDb; created: boolean; ftsAvailable: boolean } {
  let db: SqliteDb;
  let created = false;
  if (platform.storage.exists(indexPath)) {
    const raw = platform.storage.readBytes(indexPath);
    const image = decryptSearchIndexBytes(raw, vaultId, searchKey, platform.crypto);
    db = platform.sqlite.openFromImage(image);
    db.pragma('secure_delete = ON');
  } else {
    db = platform.sqlite.createEmpty();
    created = true;
  }
  const ftsAvailable = hasFts5Support(db);
  initSidecarSchema(db, ftsAvailable);
  return { db, created, ftsAvailable };
}

function reconcileSidecarDb(
  db: SqliteDb,
  created: boolean,
  ftsAvailable: boolean,
  indexPath: string,
  options: SyncSearchIndexOptions,
  preferredModel: string,
  platform: Platform,
): SearchSidecarStatus {
  const nonceStamp = options.diskNonceHex ?? 'unsaved';
  const counterStamp = String(options.mutationCounter);
  const existingNonce = getNkxMeta(db, 'indexed_vault_nonce');
  const existingCounter = getNkxMeta(db, 'indexed_mutation_counter');
  const activeModel = preferredModel || getNkxMeta(db, 'embedder_model') || '';

  const needsReconcile =
    created || existingNonce !== nonceStamp || existingCounter !== counterStamp;

  if (needsReconcile) {
    let erasedOrModified = false;
    let removedCount = 0;

    const liveById = new Map<string, SearchIndexDoc>(options.docs.map((d) => [d.id, d]));
    const existingRows = db
      .prepare('SELECT memory_id, entry_hash, content_hash, scope, type, is_paperwork, confirmed_level FROM indexed_docs')
      .all() as Array<{
      memory_id: string;
      entry_hash: string;
      content_hash: string;
      scope: string;
      type: string;
      is_paperwork: number;
      confirmed_level: number;
    }>;
    const existingById = new Map(existingRows.map((r) => [r.memory_id, r]));

    db.transaction(() => {
      for (const row of existingRows) {
        if (!liveById.has(row.memory_id)) {
          if (ftsAvailable) db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(row.memory_id);
          db.prepare('DELETE FROM vectors WHERE memory_id = ?').run(row.memory_id);
          db.prepare('DELETE FROM indexed_docs WHERE memory_id = ?').run(row.memory_id);
          erasedOrModified = true;
          removedCount += 1;
        }
      }

      for (const doc of options.docs) {
        const cur = existingById.get(doc.id);
        const paperworkInt = doc.isPaperwork ? 1 : 0;
        if (!cur) {
          db.prepare(
            `INSERT INTO indexed_docs (memory_id, scope, type, entry_hash, content_hash, is_paperwork, confirmed_level, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(doc.id, doc.scope, doc.type, doc.entryHash, doc.contentHash, paperworkInt, doc.confirmedLevel, doc.createdAt);
          if (ftsAvailable) {
            db.prepare('INSERT INTO memories_fts (memory_id, content) VALUES (?, ?)').run(doc.id, doc.content);
          }
        } else if (cur.content_hash !== doc.contentHash) {
          if (ftsAvailable) {
            db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(doc.id);
            db.prepare('INSERT INTO memories_fts (memory_id, content) VALUES (?, ?)').run(doc.id, doc.content);
          }
          db.prepare('DELETE FROM vectors WHERE memory_id = ? AND content_hash != ?').run(doc.id, doc.contentHash);
          db.prepare(
            `UPDATE indexed_docs
             SET scope = ?, type = ?, entry_hash = ?, content_hash = ?, is_paperwork = ?, confirmed_level = ?, created_at = ?
             WHERE memory_id = ?`,
          ).run(doc.scope, doc.type, doc.entryHash, doc.contentHash, paperworkInt, doc.confirmedLevel, doc.createdAt, doc.id);
          erasedOrModified = true;
        } else if (
          cur.entry_hash !== doc.entryHash ||
          cur.scope !== doc.scope ||
          cur.type !== doc.type ||
          cur.is_paperwork !== paperworkInt ||
          cur.confirmed_level !== doc.confirmedLevel
        ) {
          db.prepare(
            `UPDATE indexed_docs
             SET scope = ?, type = ?, entry_hash = ?, is_paperwork = ?, confirmed_level = ?
             WHERE memory_id = ?`,
          ).run(doc.scope, doc.type, doc.entryHash, paperworkInt, doc.confirmedLevel, doc.id);
        }
      }

      const cov = computeVectorCoverage(db, activeModel);
      setNkxMeta(db, 'nkx_version', NKX_VERSION);
      setNkxMeta(db, 'vault_id', options.vaultId);
      setNkxMeta(db, 'indexed_vault_nonce', nonceStamp);
      setNkxMeta(db, 'indexed_mutation_counter', counterStamp);
      setNkxMeta(db, 'indexed_schema_version', options.schemaVersion);
      setNkxMeta(db, 'embedder_model', activeModel);
      setNkxMeta(db, 'embedder_dim', String(cov.dim));
      setNkxMeta(db, 'vector_coverage', cov.coverage);
      setNkxMeta(db, 'updated_at', new Date().toISOString());
    })();

    if (erasedOrModified) {
      runFtsMaintenanceAndVacuum(db, ftsAvailable, removedCount > 1 ? 'rebuild' : 'optimize');
    }
    writeDbToSidecar(indexPath, options.vaultId, db, options.searchKey, platform);
  }

  const finalModel = activeModel || getNkxMeta(db, 'embedder_model') || '';
  const cov = computeVectorCoverage(db, finalModel);
  const indexedDocsCount = Number(
    ((db.prepare('SELECT COUNT(*) AS n FROM indexed_docs').get() as { n: number })?.n ?? 0),
  );
  return {
    exists: true,
    ftsAvailable,
    vectorCoverage: cov.coverage,
    embedderModel: finalModel,
    embedderDim: cov.dim,
    indexedDocsCount,
    embeddedCount: cov.embeddedCount,
    totalCandidates: cov.totalCandidates,
    indexedVaultNonce: getNkxMeta(db, 'indexed_vault_nonce') ?? null,
    indexedMutationCounter: getNkxMeta(db, 'indexed_mutation_counter') ?? null,
  };
}

/**
 * Opens or creates `index.nkx` under `index.nkx.lock`, reconciling against live
 * `docs` whenever `(indexed_vault_nonce, indexed_mutation_counter)` differs.
 */
export async function syncSearchIndex(options: SyncSearchIndexOptions): Promise<{
  indexPath: string;
  status: SearchSidecarStatus;
}> {
  const platform = options.platform ?? getPlatform();
  const indexPath = searchIndexPathForVault(options.vaultPath);
  return withFileLock(indexPath, () => syncSearchIndexOnLockedPath(indexPath, options, platform));
}

/** Synchronous variant of `syncSearchIndex` for sync CLI/Vault workflows. */
export function syncSearchIndexSync(options: SyncSearchIndexOptions): {
  indexPath: string;
  status: SearchSidecarStatus;
} {
  const platform = options.platform ?? getPlatform();
  const indexPath = searchIndexPathForVault(options.vaultPath);
  return withFileLockSync(indexPath, () => syncSearchIndexOnLockedPath(indexPath, options, platform));
}

function syncSearchIndexOnLockedPath(
  indexPath: string,
  options: SyncSearchIndexOptions,
  platform: Platform,
): { indexPath: string; status: SearchSidecarStatus } {
  const { db, created, ftsAvailable } = openSidecarDb(indexPath, options.vaultId, options.searchKey, platform);
  try {
    const status = reconcileSidecarDb(
      db,
      created,
      ftsAvailable,
      indexPath,
      options,
      options.preferredModel ?? '',
      platform,
    );
    return { indexPath, status };
  } finally {
    db.close();
  }
}

/**
 * Reconciles `index.nkx` if needed and executes FTS5 BM25 + optional vector fetch
 * under `index.nkx.lock`, closing the decrypted SQLite handle cleanly before returning.
 */
export async function querySearchIndex(options: SyncSearchIndexOptions & {
  query: string;
  limit?: number;
  model?: string;
}): Promise<{
  status: SearchSidecarStatus;
  ftsMatches: FtsMatch[];
  vectors: Map<string, { contentHash: string; dim: number; vec: Float32Array }>;
}> {
  const platform = options.platform ?? getPlatform();
  const indexPath = searchIndexPathForVault(options.vaultPath);
  const activeModel = options.model ?? options.preferredModel ?? '';

  return withFileLock(indexPath, () => {
    const { db, created, ftsAvailable } = openSidecarDb(indexPath, options.vaultId, options.searchKey, platform);
    try {
      const status = reconcileSidecarDb(db, created, ftsAvailable, indexPath, options, activeModel, platform);
      const safeQuery = sanitizeFts5Query(options.query);
      const ftsMatches: FtsMatch[] = [];
      if (ftsAvailable && safeQuery) {
        const limit = Math.max(1, options.limit ?? SAVE_HOLD_COVER);
        const rows = db
          .prepare('SELECT memory_id, bm25(memories_fts) AS rank FROM memories_fts WHERE memories_fts MATCH ? ORDER BY rank LIMIT ?')
          .all(safeQuery, limit) as Array<{ memory_id: string; rank: number }>;
        for (const r of rows) {
          ftsMatches.push({ memoryId: r.memory_id, bm25: Number(r.rank) });
        }
      }

      const vectors = new Map<string, { contentHash: string; dim: number; vec: Float32Array }>();
      if (status.embedderModel) {
        const vecRows = db
          .prepare('SELECT memory_id, content_hash, dim, vec FROM vectors WHERE model = ?')
          .all(status.embedderModel) as Array<{ memory_id: string; content_hash: string; dim: number; vec: Uint8Array }>;
        for (const r of vecRows) {
          vectors.set(r.memory_id, {
            contentHash: r.content_hash,
            dim: r.dim,
            vec: decodeVector(r.vec),
          });
        }
      }

      return { status, ftsMatches, vectors };
    } finally {
      db.close();
    }
  });
}

export interface PurgeSearchIndexOptions {
  vaultPath: string;
  vaultId: string;
  searchKey: Buffer;
  memoryIds: readonly string[];
  diskNonceHex?: string | null;
  mutationCounter?: number;
  batch?: boolean;
  platform?: Platform;
}

function executeSidecarPurgeLocked(
  indexPath: string,
  options: PurgeSearchIndexOptions,
  platform: Platform,
): { purged: boolean; unlinkedCorrupt: boolean } {
  if (!platform.storage.exists(indexPath)) return { purged: false, unlinkedCorrupt: false };
  let db: SqliteDb | null = null;
  try {
    const raw = platform.storage.readBytes(indexPath);
    const image = decryptSearchIndexBytes(raw, options.vaultId, options.searchKey, platform.crypto);
    db = platform.sqlite.openFromImage(image);
    db.pragma('secure_delete = ON');
    const ftsAvailable = hasFts5Support(db);

    db.transaction(() => {
      for (const id of options.memoryIds) {
        if (ftsAvailable) db!.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id);
        db!.prepare('DELETE FROM vectors WHERE memory_id = ?').run(id);
        db!.prepare('DELETE FROM indexed_docs WHERE memory_id = ?').run(id);
      }
      const activeModel = getNkxMeta(db!, 'embedder_model') ?? '';
      const cov = computeVectorCoverage(db!, activeModel);
      if (options.diskNonceHex !== undefined) {
        setNkxMeta(db!, 'indexed_vault_nonce', options.diskNonceHex ?? 'unsaved');
      }
      if (options.mutationCounter !== undefined) {
        setNkxMeta(db!, 'indexed_mutation_counter', String(options.mutationCounter));
      }
      setNkxMeta(db!, 'vector_coverage', cov.coverage);
      setNkxMeta(db!, 'embedder_dim', String(cov.dim));
      setNkxMeta(db!, 'updated_at', new Date().toISOString());
    })();

    runFtsMaintenanceAndVacuum(db, ftsAvailable, options.batch || options.memoryIds.length > 1 ? 'rebuild' : 'optimize');
    writeDbToSidecar(indexPath, options.vaultId, db, options.searchKey, platform);
    return { purged: true, unlinkedCorrupt: false };
  } catch {
    unlinkSearchIndexSidecar(indexPath, platform.storage);
    return { purged: false, unlinkedCorrupt: true };
  } finally {
    db?.close();
  }
}

/**
 * Synchronous KS-1 erasure path (`forget`, `deleteProject`, `compactProjectHistory`):
 * acquires `index.nkx.lock` synchronously, deletes FTS5/vector/doc rows, merges away
 * deleted tombstones via `'optimize'` or `'rebuild'`, runs full `VACUUM`, and
 * re-encrypts with a fresh 24-byte nonce. Fail-safe: unlinks `index.nkx` on any error.
 */
export function purgeSearchIndexMemoryIdsSync(options: PurgeSearchIndexOptions): {
  purged: boolean;
  unlinkedCorrupt: boolean;
} {
  if (options.memoryIds.length === 0) return { purged: false, unlinkedCorrupt: false };
  const platform = options.platform ?? getPlatform();
  const indexPath = searchIndexPathForVault(options.vaultPath);
  if (!platform.storage.exists(indexPath)) return { purged: false, unlinkedCorrupt: false };
  try {
    return withFileLockSync(indexPath, () => executeSidecarPurgeLocked(indexPath, options, platform));
  } catch {
    unlinkSearchIndexSidecar(indexPath, platform.storage);
    return { purged: false, unlinkedCorrupt: true };
  }
}

/** Async KS-1 erasure path matching `purgeSearchIndexMemoryIdsSync`. */
export async function purgeSearchIndexMemoryIds(options: PurgeSearchIndexOptions): Promise<{
  purged: boolean;
  unlinkedCorrupt: boolean;
}> {
  if (options.memoryIds.length === 0) return { purged: false, unlinkedCorrupt: false };
  const platform = options.platform ?? getPlatform();
  const indexPath = searchIndexPathForVault(options.vaultPath);
  if (!platform.storage.exists(indexPath)) return { purged: false, unlinkedCorrupt: false };
  try {
    return await withFileLock(indexPath, () => executeSidecarPurgeLocked(indexPath, options, platform));
  } catch {
    unlinkSearchIndexSidecar(indexPath, platform.storage);
    return { purged: false, unlinkedCorrupt: true };
  }
}

/**
 * Snapshot-verify-commit background vector backfill (ADR 0102 §2.6, Fixes KS-2):
 * computes embeddings OUTSIDE `vault.nkv.lock`, then commits under `index.nkx.lock`
 * only if neither `checkAbort()` (`lockEpoch`) nor `vault.nkv`'s header nonce moved.
 */
export async function backfillSearchIndexVectors(options: BackfillVectorsOptions): Promise<BackfillVectorsResult> {
  const platform = options.platform ?? getPlatform();
  const indexPath = searchIndexPathForVault(options.vaultPath);
  const computed: Array<{ id: string; contentHash: string; dim: number; vecBlob: Buffer }> = [];

  for (const cand of options.candidates) {
    if (options.checkAbort?.()) {
      return {
        committed: false,
        aborted: true,
        reason: 'aborted before commit (vault locked or epoch changed)',
        embedded: 0,
        totalCandidates: options.candidates.length,
        vectorCoverage: 'partial',
      };
    }
    const rawVec = await options.embed(cand.content);
    if (options.checkAbort?.()) {
      return {
        committed: false,
        aborted: true,
        reason: 'aborted during embed (vault locked or epoch changed)',
        embedded: 0,
        totalCandidates: options.candidates.length,
        vectorCoverage: 'partial',
      };
    }
    if (!rawVec || rawVec.length === 0) continue;
    computed.push({
      id: cand.id,
      contentHash: cand.contentHash,
      dim: rawVec.length,
      vecBlob: normalizeVector(rawVec),
    });
  }

  return withFileLock(indexPath, () => {
    if (options.checkAbort?.()) {
      return {
        committed: false,
        aborted: true,
        reason: 'aborted before index lock commit',
        embedded: 0,
        totalCandidates: options.candidates.length,
        vectorCoverage: 'partial',
      };
    }

    const currentDiskNonce = readVaultDiskNonceHex(options.vaultPath, platform);
    if (currentDiskNonce !== options.snapshotNonceHex) {
      return {
        committed: false,
        aborted: true,
        reason: 'vault nonce changed since snapshot; discarding stale backfill',
        embedded: 0,
        totalCandidates: options.candidates.length,
        vectorCoverage: 'partial',
      };
    }

    const { db, created, ftsAvailable } = openSidecarDb(indexPath, options.vaultId, options.searchKey, platform);
    try {
      if (!created) {
        const idxNonce = getNkxMeta(db, 'indexed_vault_nonce');
        if (idxNonce !== undefined && idxNonce !== options.snapshotNonceHex) {
          return {
            committed: false,
            aborted: true,
            reason: 'index.nkx nonce differs from snapshot',
            embedded: 0,
            totalCandidates: options.candidates.length,
            vectorCoverage: 'partial',
          };
        }
      }

      const now = new Date().toISOString();
      db.transaction(() => {
        if (created) {
          for (const doc of options.docs) {
            db.prepare(
              `INSERT INTO indexed_docs (memory_id, scope, type, entry_hash, content_hash, is_paperwork, confirmed_level, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              doc.id,
              doc.scope,
              doc.type,
              doc.entryHash,
              doc.contentHash,
              doc.isPaperwork ? 1 : 0,
              doc.confirmedLevel,
              doc.createdAt,
            );
            if (ftsAvailable) {
              db.prepare('INSERT INTO memories_fts (memory_id, content) VALUES (?, ?)').run(doc.id, doc.content);
            }
          }
        }

        const docHashStmt = db.prepare('SELECT content_hash FROM indexed_docs WHERE memory_id = ?');
        const upsertVec = db.prepare(
          `INSERT INTO vectors (memory_id, model, dim, content_hash, vec, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(memory_id, model) DO UPDATE SET dim = excluded.dim, content_hash = excluded.content_hash, vec = excluded.vec, updated_at = excluded.updated_at`,
        );

        let dim = 0;
        for (const item of computed) {
          const row = docHashStmt.get(item.id) as { content_hash: string } | undefined;
          if (!row || row.content_hash !== item.contentHash) continue;
          upsertVec.run(item.id, options.model, item.dim, item.contentHash, item.vecBlob, now);
          if (dim === 0) dim = item.dim;
        }

        const cov = computeVectorCoverage(db, options.model);
        setNkxMeta(db, 'nkx_version', NKX_VERSION);
        setNkxMeta(db, 'vault_id', options.vaultId);
        setNkxMeta(db, 'indexed_vault_nonce', options.snapshotNonceHex);
        setNkxMeta(db, 'indexed_mutation_counter', String(options.snapshotMutationCounter));
        setNkxMeta(db, 'indexed_schema_version', options.schemaVersion);
        setNkxMeta(db, 'embedder_model', options.model);
        setNkxMeta(db, 'embedder_dim', String(cov.dim || dim));
        setNkxMeta(db, 'vector_coverage', cov.coverage);
        setNkxMeta(db, 'updated_at', now);
      })();

      writeDbToSidecar(indexPath, options.vaultId, db, options.searchKey, platform);
      const finalCov = computeVectorCoverage(db, options.model);
      return {
        committed: true,
        aborted: false,
        embedded: finalCov.embeddedCount,
        totalCandidates: finalCov.totalCandidates,
        vectorCoverage: finalCov.coverage,
      };
    } finally {
      db.close();
    }
  });
}
