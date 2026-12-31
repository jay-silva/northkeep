import { canonicalJson } from './canonical.js';
import {
  CONSOLIDATION_CONTENT_MAX_CHARS,
  CONSOLIDATION_METADATA_KEY,
  CONSOLIDATION_METADATA_VERSION,
  CONSOLIDATION_REQUEST_MAX_BYTES,
  exactCanonicalJson,
  type ConsolidationHistoryItem,
  type ConsolidationRequest,
  type ConsolidationResult,
  type RestoreConsolidationRequest,
} from './consolidation.js';
import {
  KDF_MODERATE,
  NONCE_BYTES,
  SALT_BYTES,
  VaultAuthError,
  VaultChangedError,
  VaultSchemaError,
  blake2bHex,
  decrypt,
  deriveMasterKey,
  deriveSearchKey,
  encryptWithNonce,
  kdfParamsInBounds,
  memzero,
  randomBytes,
  type KdfParams,
} from './crypto.js';
import type { CryptoProvider } from './crypto-provider.js';
import { getPlatform, type Platform } from './platform-context.js';
import {
  PROJECT_HANDOFF_METADATA_KEY,
  PROJECT_HANDOFF_METADATA_VERSION,
  PROJECT_IMPORT_SOURCE,
  PROJECT_OPERATIONS_LIMIT,
  PROJECT_OPERATIONS_METADATA_KEY,
  PROJECT_PROVENANCE_METADATA_KEY,
  PROJECT_RESTORE_BLANKED_MESSAGE,
  PROJECT_RESTORE_METADATA_KEY,
  PROJECT_DOCUMENT_FORGET_MESSAGE,
  PROJECT_DOCUMENT_REPLACE_MESSAGE,
  PROJECT_DOCUMENT_RETYPE_MESSAGE,
  ProjectHandoffError,
  applyProjectUpdate,
  getProjectView,
  projectDocProblem,
  writeActor,
  projectProvenanceBlock,
  projectEvidenceProblem,
  projectTextProblem,
  readProjectHandoffMetadata,
  readProjectOperations,
  readProjectProvenance,
  validateProjectWriter,
  type ProjectCheckpointRequest,
  type ProjectCheckpointResult,
  type ProjectHandoffMetadata,
  type ProjectReplaceRequest,
  type ProjectUpdateRequest,
  type ProjectWriter,
  type ProjectView,
  type WriteActor,
  type WriteActorOptions,
  type WriterStamp,
} from './project-handoff.js';
import { MilestoneError, assertAgentWriteKeepsPasses, type PassedMilestone } from './project-milestones.js';
import { confirmPassInDocument } from './project-milestones-owner.js';
import { emptyProjectDoc, formatLogArchive, getProjectSection, parseProjectDoc, parseProjectSlug, projectScope, serializeProjectDoc } from './project-doc.js';
import { projectStatusTooLongMessage, sharedEntryCapBytes, sharedEntryTooLargeMessage } from './agent-write-limits.js';
import { assertNotNewProjectWorkingMemory } from './project-working-memory.js';
import { importPlanProblem, projectInUseMessage, type ImportFilePlan } from './project-import.js';
import type { SqliteDb } from './sqlite-driver.js';
import { MEMORIES_06_ALTERS, QUESTIONS_DDL, SCHEMA_06_DDL, SCHEMA_10_DDL, SCHEMA_DDL, SCOPES_10_ALTERS } from './schema.js';
import { OPLOG_RESERVED_SCOPE_PREFIX, compareHlc, parseHlc } from './oplog-crypto.js';
import {
  ENTITY_LINK_PREDICATES,
  GENESIS_HASH,
  MEMORY_TYPES,
  PROJECT_LIFECYCLE_STATUSES,
  SCHEMA_VERSION,
  VaultSyncGenerationError,
  isMemoryType,
  scopeAllowed,
  type AddEntityLinkInput,
  type BrainIdentityRecord,
  type Embedder,
  type EntityLink,
  type EntityLinkPredicate,
  type ExportedMemory,
  type ListFilter,
  type LwwRegisterRecord,
  type MemoryEntry,
  type MemoryType,
  type OplogEnvelope,
  type OplogOpPayload,
  type ProjectLifecycleStatus,
  type ProjectStateRecord,
  type QuestionApplied,
  type QuestionRecord,
  type RememberInput,
  type AppSearch,
  type AppSearchOptions,
  type RetrieveOptions,
  type ScopeKeyRecord,
  type ScoredEntry,
  type SemanticRetrieval,
  type VaultExport,
} from './types.js';
import {
  acceptedOn,
  acceptsInChat,
  ANSWER_CHOICES,
  ANSWER_STATES_PUSH_MAX,
  alreadyAnswered,
  CORRECT_MAX,
  holdsNoteMarker,
  localDay,
  notePhraseFor,
  pairKey,
  pickOf,
  SAID_MAX,
  startsWithNorthKeep,
  waitsForUser,
  writerLabel,
  writerOf,
  type AnswerChoice,
  type NotePhrase,
  type PriorRecord,
  type QuestionState,
  type WaitReason,
} from './answer-rules.js';
import { flatLine, tameOneLine } from './text-safe.js';
import {
  TIDY_ALONE,
  TIDY_CHANGES_KEPT,
  TIDY_DAY_FULL,
  TIDY_DAY_MAX,
  TIDY_ITEMS_MAX,
  TIDY_MEMORIES_MAX,
  TIDY_NOT_LIVE,
  TIDY_PAGE,
  TidyRefusedError,
  parseTidyChanges,
  tidiedOn,
  tidyRows,
  tidyRowsProblem,
  tidyShape,
  type CloudTidyIn,
  type ForgetReach,
  type CloudTidyTakeIn,
  type TidyCaller,
  type TidyChange,
  type TidyItem,
  type TidyItemResult,
  type TidyRow,
  type TidyShape,
  type TidyUndoResult,
} from './tidy.js';
import { ARCHIVE_METADATA_KEY, CONFIRMED_BOOST, CONFIRMED_METADATA_KEY, confirmationLevel, isConfirmed, isLiveLivingPageDoc, isLivingPageDoc, isLivingPageProposal, isMarkedArchive, isProjectPaperwork, lengthPenalty, saveNormalForm, searchTerms, compareSearchResults, weightedMatch, wordWeights, SEARCH_KEPT, fitsWholeList, helpedLimit, helpedTerms, isOldAgentNote, lineFinder, takeTurns } from './search-rules.js';
import {
  LIVING_PAGE_CONFIRM_MESSAGE,
  LIVING_PAGE_FORGET_REFUSAL_MESSAGE,
  LIVING_PAGE_PROPOSAL_SUMMARY_MAX,
  LIVING_PAGE_REPLACE_MESSAGE,
  extractCitedIds,
  formatBrainBrief,
  isProjectScope,
  livingPageCompoundKey,
  livingPageSummaryLine,
  mergeLivingPageSections,
  parseLivingPageDoc,
  parseLivingPageKey,
  parseLivingPageMeta,
  parseLivingPageProposalMeta,
  scrubForgottenCitations,
  serializeLivingPageDoc,
  tamePageTitle,
  validateLivingPageContent,
  type BrainBriefMeItem,
  type LivingPageMeta,
  type LivingPageProposalMeta,
} from './living-page-doc.js';
import {
  LivingPageError,
  assertLivingPageAuthorityPreserved,
  extractLivingPageMeta,
  extractLivingPageProposalMeta,
  toLivingPageSummary,
  type GetLivingPageOptions,
  type ListLivingPageProposalsOptions,
  type ListLivingPagesOptions,
  type ListLivingPagesResult,
  type LivingPageCitationStatus,
  type LivingPageProposalView,
  type LivingPageRevisionSummary,
  type LivingPageSummary,
  type LivingPageView,
  type ProposeLivingPageRefreshInput,
  type UpdateLivingPageInput,
} from './living-pages.js';
import { listProjectViews } from './project-handoff.js';
import {
  backfillSearchIndexVectors,
  docsFromEntries,
  purgeSearchIndexMemoryIdsSync,
  querySearchIndex,
  searchIndexPathForVault,
  syncSearchIndex,
  type BackfillVectorsResult,
  type SearchSidecarStatus,
} from './search-index.js';

/**
 * Vault file format (.nkv) — see SPEC/security-model.md and ADR 0001:
 *   [ magic "NKV1" | salt 16B | opslimit u32LE | memlimit u32LE | nonce 24B | ciphertext ]
 * Ciphertext is XChaCha20-Poly1305 over the serialized SQLite image, with the
 * full header as AEAD associated data. The SQLite database exists only in
 * memory while the vault is open.
 */
const MAGIC = Buffer.from('NKV1', 'ascii');
const HEADER_LENGTH = MAGIC.length + SALT_BYTES + 4 + 4 + NONCE_BYTES;

export interface VaultCredentials {
  passphrase: string;
  deviceSecret: Buffer;
}

export interface VaultOptions extends VaultCredentials {
  path: string;
  /** Override KDF cost (tests only — production uses MODERATE). */
  kdf?: KdfParams;
  /** Platform adapters to use. Defaults to the registered getPlatform(); mobile
   * may pass one directly instead of relying on the module-level default. */
  platform?: Platform;
}

export interface VaultHeader {
  salt: Buffer;
  kdf: KdfParams;
  nonce: Buffer;
  /** The full raw header bytes (the AEAD associated data). */
  raw: Buffer;
}

interface EntryRow {
  id: string;
  type: string;
  content: string;
  scope: string;
  source: string;
  source_model: string | null;
  confidence: number;
  created_at: string;
  valid_from: string | null;
  superseded_at: string | null;
  superseded_by: string | null;
  forgotten_at: string | null;
  due_at?: string | null;
  expires_at?: string | null;
  review_after?: string | null;
  prev_hash: string;
  entry_hash: string;
  metadata: string | null;
}

interface ConsolidationMetadata {
  version: number;
  kind: 'consolidate';
  operation_id: string;
  request_hash: string;
  result_id: string;
  source_ids: string[];
  source_hashes: string[];
  source_snapshot_hashes: string[];
}

interface RestoreMetadata {
  version: number;
  kind: 'restore';
  operation_id: string;
  request_hash: string;
  result_id: string;
  consolidation_result_id: string;
  original_id: string;
  source_ids: string[];
  restored_ids: string[];
  original_metadata: Record<string, unknown> | null;
}

type CurationMetadata = ConsolidationMetadata | RestoreMetadata;

/**
 * After-save hook (ADR 0044). A host process that wants to react to vault
 * writes (the automatic push in @northkeep/sync) registers here once; every
 * successful save() in this process then calls it with the vault path. Purely
 * in-process: another process writing the same file does not fire it. Listener
 * errors are swallowed so a misbehaving observer can never fail a save.
 */
export type VaultSaveListener = (vaultPath: string) => void;
const saveListeners = new Set<VaultSaveListener>();

/** The source stamped on a memory restored from a consolidation. */
export const RESTORED_COPY_SOURCE = 'northkeep:consolidation-recovery';

/** ADR 0095 D5: why a replaced mark could not be cleared. `reason` completes "This can't be undone here: ". */
export class ClearReplacedError extends Error {
  constructor(readonly reason: string) {
    super(`This can't be undone here: ${reason}.`);
    this.name = 'ClearReplacedError';
  }
}

/** ADR 0092 section 2: an answer refused with nothing recorded. The message is fixed NorthKeep text. */
export class AnswerRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AnswerRefusedError';
  }
}

/** ADR 0092 section 9: why an answer could not be undone or marked. `reason` completes "This can't be undone here: ". */
export class UndoAnswerError extends Error {
  constructor(readonly reason: string) {
    super(`This can't be undone here: ${reason}.`);
    this.name = 'UndoAnswerError';
  }
}

/** The input of one answer an app on this device reports. */
export interface ResolveAnswerInput {
  first: string;
  second: string;
  answer: AnswerChoice;
  said: string;
  correct?: string | null;
  /** The reporting app in stored source form, such as "mcp:client-b". */
  app: string;
  /** True while returned text is masked (privacy Tier 1): the answer is recorded and waits. */
  masked?: boolean;
  allowedScopes?: string[];
  now?: Date;
}

/** ADR 0092 section 4: one answer a Cloud app reported, as the connector's pending route delivers it. */
export interface CloudAnswerIn {
  answer_id: string;
  scope: string;
  /** Connector or vault ids, as the Cloud app named them. */
  first_id: string;
  second_id: string;
  answer: string;
  said: string;
  correct: string | null;
  correct_id: string | null;
  /** The Cloud app's reported name, tamed to one line. */
  app: string;
  at: string;
  /** Sealed by the connector from the words the app was shown; the vault checks them against its own words. */
  pair_key?: string | null;
  pick?: string | null;
}

/** What one pull knows that the vault does not yet: the rows it deduplicated or added, and the waiting replaces. */
export interface CloudAnswerContext {
  /** Connector id to vault id. */
  deduped: ReadonlyMap<string, string>;
  added: ReadonlyMap<string, string>;
  /** Ids a waiting Cloud replace names, connector or vault form. */
  replacementIds: ReadonlySet<string>;
  now?: Date;
}

export interface CloudAnswerTakeIn {
  /** Connector record ids to acknowledge once the save, and with vault sync the push, has landed. */
  acks: string[];
  /** The records written or changed by this pull. */
  records: QuestionRecord[];
}

/** An unmapped Cloud answer is dropped after this many pulls. */
export const UNMAPPED_PULLS_VOID = 3;
/** ADR 0111: Cloud Connect's limits on one account's shared memories. */
export const SHARED_ENTRIES_MAX = 5000;
export const SHARED_TOTAL_MAX_BYTES = 4 * 1024 * 1024;

export interface ShareableScope {
  scope: string;
  count: number;
  bytes: number;
  /** Why it cannot be shared: a name Cloud Connect refuses, or a memory over its size limit. */
  blocked: 'name' | 'too_large' | null;
  /** Sharing was turned off for it before, so nothing ticks it for the person. */
  turned_off_before: boolean;
}

export interface ShareableScopes {
  scopes: ShareableScope[];
  shared: { count: number; bytes: number };
}

/** `.` and `..` pass the pattern but vanish from the unshare address, so they could never be unshared. */
export function isShareableScopeName(scope: string): boolean {
  return /^[a-z0-9:_.-]{1,64}$/i.test(scope) && scope !== '.' && scope !== '..';
}

/** A Shared mark one call added, with what it replaced, so a refused share can put it back. */
export interface ShareMark {
  scope: string;
  unshared_at: string | null;
}

export class ShareListChangedError extends Error {
  readonly scope: string;
  constructor(scope: string) {
    super(`"${scope}" changed since this list was shown, so nothing was shared. Look at the list again.`);
    this.name = 'ShareListChangedError';
    this.scope = scope;
  }
}

export const MCP_MILESTONE_CONFIRM_META_KEY = 'allow_mcp_milestone_confirm';

export interface ResolveAnswerResult {
  record: QuestionRecord;
  accepted: boolean;
  reason: WaitReason | null;
  /** The winner as re-saved with the chat mark, when accepted. */
  stored: MemoryEntry | null;
  /** The memory saved from `correct`, for "neither". */
  correctEntry: MemoryEntry | null;
}

/** A waiting pair as the phone list shows it: each side followed to its live head. */
export interface WaitingQuestion {
  record: QuestionRecord;
  first: MemoryEntry;
  second: MemoryEntry;
}

const NOT_LIVE = 'Nothing was recorded: one of these ids is not a live memory you can read.';

/**
 * The copy a restore wrote, not a later edit of it: its restore record names
 * its own id. Only this row's history check breaks when it is marked replaced.
 */
export function isRestoredCopy(row: { id: string; metadata?: Record<string, unknown> | null }): boolean {
  const record = row.metadata?.[CONSOLIDATION_METADATA_KEY];
  if (typeof record !== 'object' || record === null) return false;
  const { kind, result_id: resultId } = record as { kind?: unknown; result_id?: unknown };
  return kind === 'restore' && resultId === row.id;
}

/** Register a save listener; returns the unsubscribe function. */
export function onVaultSave(listener: VaultSaveListener): () => void {
  saveListeners.add(listener);
  return () => {
    saveListeners.delete(listener);
  };
}

/** Superseded project revisions kept per scope by default (ADR 0051). */
export const PROJECT_COMPACT_DEFAULT_KEEP = 5;
export const PROJECT_COMPACT_MAX_KEEP = 1000;

export interface ProjectCompaction {
  project: string;
  /** Superseded, not-yet-forgotten revisions considered in this scope. */
  candidates: number;
  kept: number;
  blanked: number;
  bytes_freed: number;
}

export interface ProjectCompactionResult {
  projects: ProjectCompaction[];
  blanked: number;
  bytes_freed: number;
}

/** What the last write compacted automatically (ADR 0051 Decision 4). */
export interface AutoCompaction {
  project: string;
  blanked: number;
  bytes_freed: number;
}

export class Vault {
  private db: SqliteDb;
  private key: Buffer;
  private readonly salt: Buffer;
  private readonly kdf: KdfParams;
  private readonly platform: Platform;
  readonly path: string;
  private closed = false;
  /** ADR 0097 D3: the nonce of the file this handle opened or last wrote; null when it expects no file yet. */
  private fileNonce: Buffer | null;
  private unsaved = false;
  private autoCompaction: AutoCompaction | null = null;
  private hasSchema06Cache: boolean | null = null;
  private hasSchema10Cache: boolean | null = null;
  private inSidecarBatchPurge = false;
  /** ADR 0067 D1: vectors live in RAM for this handle only, never in the image. */
  private readonly vectors = new Map<string, Float32Array>();

  private constructor(
    vaultPath: string,
    db: SqliteDb,
    key: Buffer,
    salt: Buffer,
    kdf: KdfParams,
    platform: Platform,
    fileNonce: Buffer | null,
  ) {
    this.fileNonce = fileNonce;
    this.path = vaultPath;
    this.db = db;
    this.key = key;
    this.salt = salt;
    this.kdf = kdf;
    this.platform = platform;
  }

  static create(options: VaultOptions): Vault {
    const platform = options.platform ?? getPlatform();
    if (platform.storage.exists(options.path)) {
      throw new Error(`A vault already exists at ${options.path}. Refusing to overwrite it.`);
    }
    const kdf = options.kdf ?? KDF_MODERATE;
    const salt = randomBytes(SALT_BYTES, platform.crypto);
    const key = deriveMasterKey(options.passphrase, options.deviceSecret, salt, kdf, platform.crypto);
    // From here the derived master key is live: if any step below throws, zero
    // it (and close the db) before rethrowing, matching openDecrypting's
    // discipline so a failed create never leaves key material for GC.
    let db: SqliteDb | null = null;
    try {
      db = platform.sqlite.createEmpty();
      db.pragma('foreign_keys = ON');
      // Zeroize freed pages on delete/overwrite (defense-in-depth for forget();
      // the vault image is already encrypted). Set at the same seam as the other
      // PRAGMAs, on create and on every open (openDecrypting).
      db.pragma('secure_delete = ON');
      db.exec(SCHEMA_DDL);
      // A phone that makes no schema step creates the vault an older Mac can still open.
      const holds = platform.makeSchemaSteps === false;
      if (!holds) {
        db.exec(QUESTIONS_DDL);
        for (const stmt of MEMORIES_06_ALTERS) db.exec(stmt);
        db.exec(SCHEMA_06_DDL);
        for (const stmt of SCOPES_10_ALTERS) db.exec(stmt);
        db.exec(SCHEMA_10_DDL);
      }
      const setMeta = db.prepare('INSERT INTO vault_meta (key, value) VALUES (?, ?)');
      setMeta.run('schema_version', holds ? '0.4' : SCHEMA_VERSION);
      setMeta.run('vault_id', uuidv4(platform.crypto));
      setMeta.run('chain_head', GENESIS_HASH);
      setMeta.run('created_at', new Date().toISOString());
      setMeta.run('sync_generation', '0');
      if (!holds) setMeta.run('mutation_counter', '0');
      const vault = new Vault(options.path, db, key, salt, kdf, platform, null);
      vault.save();
      return vault;
    } catch (err) {
      db?.close();
      memzero(key, platform.crypto);
      throw err;
    }
  }

  /** Parses and bounds-checks the plaintext header without decrypting anything. */
  static readHeader(vaultPath: string, platform: Platform = getPlatform()): VaultHeader {
    let file: Buffer;
    try {
      file = platform.storage.readBytes(vaultPath);
    } catch (err) {
      // Keep the read's own reason: on the phone a failed read of a file that exists was reported as "no vault".
      const cause = err instanceof Error ? err.message : String(err);
      if (!platform.storage.exists(vaultPath)) {
        throw new Error(`No vault found at ${vaultPath}. Run "northkeep init" first.`);
      }
      throw new Error(`Could not read the vault file at ${vaultPath}: ${cause}`);
    }
    // Buffer.compare (static) instead of subarray().equals(): on Hermes the
    // Buffer polyfill's subarray returns a plain Uint8Array (no Symbol.species),
    // which has no .equals. Buffer.compare accepts Uint8Array; identical on Node.
    if (file.length < HEADER_LENGTH || Buffer.compare(file.subarray(0, MAGIC.length), MAGIC) !== 0) {
      throw new VaultAuthError(`${vaultPath} is not a NorthKeep vault file.`);
    }
    let offset = MAGIC.length;
    const salt = Buffer.from(file.subarray(offset, offset + SALT_BYTES));
    offset += SALT_BYTES;
    const opslimit = file.readUInt32LE(offset);
    offset += 4;
    const memlimit = file.readUInt32LE(offset);
    offset += 4;
    const nonce = Buffer.from(file.subarray(offset, offset + NONCE_BYTES));
    // KDF params come from the file so old vaults keep opening if defaults
    // change — but they are read BEFORE authentication, so bound them: a
    // tampered header must not be able to demand unbounded Argon2id work.
    const kdf: KdfParams = { opslimit, memlimit };
    if (!kdfParamsInBounds(kdf)) throw new VaultAuthError();
    return { salt, kdf, nonce, raw: Buffer.from(file.subarray(0, HEADER_LENGTH)) };
  }

  static open(options: VaultOptions): Vault {
    const platform = options.platform ?? getPlatform();
    const header = Vault.readHeader(options.path, platform);
    const key = deriveMasterKey(
      options.passphrase,
      options.deviceSecret,
      header.salt,
      header.kdf,
      platform.crypto,
    );
    return Vault.openDecrypting(options.path, key, header, platform);
  }

  /**
   * Opens with an already-derived master key (background/MCP access after
   * `northkeep unlock`). Skips Argon2id entirely. Takes ownership of the key
   * buffer on success AND failure — callers must pass a copy if they reuse it.
   */
  static openWithKey(vaultPath: string, masterKey: Buffer, platform: Platform = getPlatform()): Vault {
    let header: VaultHeader;
    try {
      header = Vault.readHeader(vaultPath, platform);
    } catch (err) {
      memzero(masterKey, platform.crypto); // ownership promise holds even pre-decrypt
      throw err;
    }
    return Vault.openDecrypting(vaultPath, masterKey, header, platform);
  }

  private static openDecrypting(
    vaultPath: string,
    key: Buffer,
    header: VaultHeader,
    platform: Platform,
  ): Vault {
    const file = platform.storage.readBytes(vaultPath);
    const ciphertext = Buffer.from(file.subarray(HEADER_LENGTH));
    let image: Buffer;
    try {
      image = decrypt(ciphertext, key, header.nonce, header.raw, platform.crypto);
    } catch (err) {
      memzero(key, platform.crypto);
      throw err;
    }
    // (The image buffer itself is left to GC — RAM-resident plaintext while
    // unlocked is an accepted, documented limit.)
    let db: SqliteDb | null = null;
    try {
      db = platform.sqlite.openFromImage(image);
      db.pragma('foreign_keys = ON');
      // Zeroize freed pages on delete/overwrite (defense-in-depth for forget()).
      db.pragma('secure_delete = ON');
      // The nonce read at open, before migrate() saves: that save must find the file it read.
      const vault = new Vault(vaultPath, db, key, header.salt, header.kdf, platform, header.nonce);
      vault.migrate();
      return vault;
    } catch (err) {
      db?.close();
      memzero(key, platform.crypto);
      throw err;
    }
  }

  /**
   * Opens a Vault from an already-decrypted SQLite snapshot image (ADR 0103 v2 rebase/inspect).
   * Copies `masterKey` (caller retains ownership of their buffer).
   */
  static openFromSnapshotImage(
    vaultPath: string,
    image: Buffer,
    masterKey: Buffer,
    header: { salt: Buffer; kdf: KdfParams; fileNonce?: Buffer | null },
    platform: Platform = getPlatform(),
  ): Vault {
    const keyCopy = Buffer.from(masterKey);
    let db: SqliteDb | null = null;
    try {
      db = platform.sqlite.openFromImage(image);
      db.pragma('foreign_keys = ON');
      db.pragma('secure_delete = ON');
      const vault = new Vault(
        vaultPath,
        db,
        keyCopy,
        Buffer.from(header.salt),
        header.kdf,
        platform,
        header.fileNonce ?? null,
      );
      vault.migrate();
      return vault;
    } catch (err) {
      db?.close();
      memzero(keyCopy, platform.crypto);
      throw err;
    }
  }

  /**
   * In-place schema upgrades for vaults created by older releases. Steps apply
   * SEQUENTIALLY — a 0.1 vault walks 0.1 → 0.2 → 0.3 → 0.4 in one open — and each
   * step stamps its version before the single save() at the end, so a
   * mid-migration crash re-runs from the last stamped version on next open.
   */
  private migrate(forceSchemaSteps = false, persist = true): void {
    let version = this.getMeta('schema_version');
    if (version === SCHEMA_VERSION) return;
    const from = version;
    if (version === '0.1') {
      // 0.1 → 0.2: add the forgotten_at tombstone column, and rehash the
      // chain under the 0.2 rule (mutable bookkeeping fields left out of the
      // hash input). Pre-release rule change — see SPEC/memory-schema.md.
      this.db.exec('ALTER TABLE memories ADD COLUMN forgotten_at TEXT');
      const rows = this.db.prepare('SELECT * FROM memories ORDER BY rowid ASC').all() as EntryRow[];
      const update = this.db.prepare(
        'UPDATE memories SET prev_hash = ?, entry_hash = ? WHERE id = ?',
      );
      let prev = GENESIS_HASH;
      for (const row of rows) {
        const entry = rowToEntry(row);
        entry.prev_hash = prev;
        const hash = computeEntryHash(entry, this.platform.crypto);
        update.run(prev, hash, entry.id);
        prev = hash;
      }
      this.setMeta('chain_head', prev);
      this.setMeta('schema_version', '0.2');
      version = '0.2';
    }
    if (version === '0.2') {
      // 0.2 → 0.3: per-scope sharing state (ADR 0038). The table is created
      // EMPTY — migration must never mark anything shared; existing sidecar
      // shares are folded in explicitly by @northkeep/sync, not here.
      this.db.exec(`CREATE TABLE IF NOT EXISTS scopes (
        scope     TEXT PRIMARY KEY,
        shared    INTEGER NOT NULL DEFAULT 0 CHECK (shared IN (0, 1)),
        shared_at TEXT
      )`);
      this.setMeta('schema_version', '0.3');
      version = '0.3';
    }
    if (version === '0.3') {
      // 0.3 → 0.4: seal a monotonic sync_generation inside the vault (ADR 0038
      // addendum). Seed 0 if missing. Never increment here or in save().
      if (this.getMetaOptional('sync_generation') === undefined) {
        this.setMeta('sync_generation', '0');
      }
      this.setMeta('schema_version', '0.4');
      version = '0.4';
    }
    if (version === '0.4') {
      // ADR 0092: the phone reads 0.4 and 0.5 and leaves the step to a Mac.
      if (!forceSchemaSteps && this.platform.makeSchemaSteps === false) {
        if (from !== '0.4') this.save();
        return;
      }
      // 0.4 → 0.5: the questions table (ADR 0092), created empty.
      this.db.exec(QUESTIONS_DDL);
      this.setMeta('schema_version', '0.5');
      version = '0.5';
    }
    if (version === '0.5') {
      // ADR 0102 KS-5: mobile builds with makeSchemaSteps === false keep 0.5 intact until Mac migrates.
      if (!forceSchemaSteps && this.platform.makeSchemaSteps === false) {
        if (from !== '0.5') this.save();
        return;
      }
      const existingCols = new Set(
        (this.db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (!existingCols.has('due_at')) this.db.exec(MEMORIES_06_ALTERS[0]!);
      if (!existingCols.has('expires_at')) this.db.exec(MEMORIES_06_ALTERS[1]!);
      if (!existingCols.has('review_after')) this.db.exec(MEMORIES_06_ALTERS[2]!);
      this.db.exec(MEMORIES_06_ALTERS[3]!);
      this.db.exec(SCHEMA_06_DDL);
      if (this.getMetaOptional('mutation_counter') === undefined) {
        this.setMeta('mutation_counter', '0');
      }
      this.setMeta('schema_version', '0.6');
      this.hasSchema06Cache = null;
      version = '0.6';
    }
    if (version === '0.6') {
      if (!forceSchemaSteps && this.platform.makeSchemaSteps === false) {
        if (from !== '0.6') this.save();
        return;
      }
      const scopeCols = new Set(
        (this.db.prepare('PRAGMA table_info(scopes)').all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (!scopeCols.has('unshared_at')) this.db.exec(SCOPES_10_ALTERS[0]!);
      this.db.exec(SCHEMA_10_DDL);
      this.setMeta('schema_version', '1.0');
      this.hasSchema10Cache = null;
      version = '1.0';
    }
    if (version !== SCHEMA_VERSION) {
      throw new VaultSchemaError(
        `Vault schema ${version} is newer than this build understands (${SCHEMA_VERSION}). Update NorthKeep.`,
      );
    }
    if (persist && !this.path.startsWith(':memory:')) this.save();
    console.error(`northkeep: migrated vault schema ${from} → ${SCHEMA_VERSION}`);
  }

  /**
   * Explicitly advances a held-back mobile vault (`makeSchemaSteps === false`)
   * to Schema 1.0 when opting into or adopting Delta Sync (v2).
   */
  ensureSchema10(persist = true): void {
    this.assertOpen();
    if (this.hasSchema10Support()) return;
    this.migrate(true, persist);
  }

  /** True while the image still holds the pre-ADR 0067 embeddings table. */
  hasLegacyEmbeddingsTable(): boolean {
    this.assertOpen();
    const row = this.db
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'embeddings'")
      .get();
    return row !== undefined && row !== null;
  }

  /**
   * ADR 0067 D2/D3: drops the legacy embeddings table and reclaims free pages so
   * the synced image carries neither. PRAGMAs are read through prepare(): the
   * phone driver's pragma() returns nothing.
   */
  private compactImage(): void {
    let vacuum = false;
    if (this.hasLegacyEmbeddingsTable()) {
      this.db.exec('DROP TABLE embeddings');
      vacuum = true;
    } else {
      const free = pragmaNumber(this.db, 'freelist_count');
      const pages = pragmaNumber(this.db, 'page_count');
      vacuum = pages > 0 && free * 4 > pages;
    }
    if (vacuum) this.db.exec('VACUUM');
  }

  /**
   * True when the last save() failed: this open vault then holds changes the file does not.
   * Save again before telling any server it may drop its copy.
   */
  get lastSaveFailed(): boolean {
    return this.unsaved;
  }

  /** Serialize → encrypt with a fresh nonce → atomic replace, keeping the previous file as .bak. */
  save(): void {
    this.assertOpen();
    this.unsaved = true;
    // Invariant (ADR 0067 D3): core never saves inside a transaction. VACUUM
    // would throw there on the phone, whose driver cannot report the state.
    if (this.db.inTransaction === true) throw new Error('Vault.save() was called inside a transaction.');
    this.bumpMutationCounter();
    this.compactImage();
    const image = this.platform.sqlite.serialize(this.db);
    const header = Buffer.alloc(HEADER_LENGTH);
    MAGIC.copy(header, 0);
    this.salt.copy(header, MAGIC.length);
    header.writeUInt32LE(this.kdf.opslimit, MAGIC.length + SALT_BYTES);
    header.writeUInt32LE(this.kdf.memlimit, MAGIC.length + SALT_BYTES + 4);
    // The nonce lives inside the header, and the header is the AEAD associated
    // data — so the nonce must be in place before encrypting.
    const nonce = randomBytes(NONCE_BYTES, this.platform.crypto);
    nonce.copy(header, MAGIC.length + SALT_BYTES + 8);
    const ciphertext = encryptWithNonce(image, this.key, nonce, header, this.platform.crypto);
    this.assertFileUnchanged();
    // Atomic replace (temp + fsync + rename + .bak) lives behind the storage seam.
    try {
      this.platform.storage.writeAtomic(this.path, Buffer.concat([header, ciphertext]));
    } catch (err) {
      // A write can fail after the new file is in place (the directory fsync): then it is ours.
      try {
        if (this.diskNonce()?.equals(nonce) === true) this.fileNonce = nonce;
      } catch {
        // The caller needs the write's own error, not this read's.
      }
      throw err;
    }
    this.fileNonce = nonce;
    this.unsaved = false;
    for (const listener of saveListeners) {
      try {
        listener(this.path);
      } catch {
        // An observer must never turn a completed save into a failure.
      }
    }
  }

  /**
   * ADR 0097 D3: refuse to write over a file someone else wrote. Every save
   * stamps a fresh nonce in the header, so a different one, or a file that
   * appeared or vanished, means another writer.
   */
  private assertFileUnchanged(): void {
    if (this.platform.checkFileBeforeSave === false) return;
    const onDisk = this.diskNonce();
    const same = onDisk === null || this.fileNonce === null ? onDisk === this.fileNonce : Buffer.compare(onDisk, this.fileNonce) === 0;
    if (!same) throw new VaultChangedError();
  }

  /** The nonce in the file's header now: null with no file, empty when the file is too short to be a vault. */
  private diskNonce(): Buffer | null {
    const storage = this.platform.storage;
    if (!storage.exists(this.path)) return null;
    const head = storage.readHead ? storage.readHead(this.path, HEADER_LENGTH) : storage.readBytes(this.path);
    const at = MAGIC.length + SALT_BYTES + 8;
    return head.length >= HEADER_LENGTH ? Buffer.from(head.subarray(at, at + NONCE_BYTES)) : Buffer.alloc(0);
  }

  remember(input: RememberInput): MemoryEntry {
    this.assertOpen();
    const targetScope = input.scope?.trim() || 'personal';
    this.assertNotReservedScope(targetScope);
    // Projects are created only by the project writes, which check the document (ADR 0065).
    assertNotNewProjectWorkingMemory(null, { type: input.type, scope: targetScope });
    if (!input.content || input.content.trim().length === 0) {
      throw new Error('Memory content must not be empty.');
    }
    if (!isMemoryType(input.type)) {
      throw new Error(
        `Invalid memory type "${input.type}". Must be one of: episodic, semantic, procedural, working, identity.`,
      );
    }
    const confidence = input.confidence ?? 1.0;
    if (confidence < 0 || confidence > 1) {
      throw new Error('Confidence must be between 0.0 and 1.0.');
    }
    const has06 = this.hasSchema06Support();
    const dueAt = normalizeOptionalIso(input.dueAt, 'dueAt');
    const expiresAt = normalizeOptionalIso(input.expiresAt, 'expiresAt');
    const reviewAfter = normalizeOptionalIso(input.reviewAfter, 'reviewAfter');
    if (!has06 && (dueAt !== null || expiresAt !== null || reviewAfter !== null)) {
      throw new Error(SCHEMA_06_UPGRADE_REQUIRED);
    }
    const now = new Date().toISOString();
    const entry: MemoryEntry = {
      id: uuidv4(this.platform.crypto),
      type: input.type,
      content: input.content,
      scope: input.scope?.trim() || 'personal',
      source: input.source?.trim() || 'cli',
      source_model: input.sourceModel ?? null,
      confidence,
      created_at: now,
      valid_from: now,
      superseded_at: null,
      superseded_by: null,
      forgotten_at: null,
      ...(dueAt !== null ? { due_at: dueAt } : {}),
      ...(expiresAt !== null ? { expires_at: expiresAt } : {}),
      ...(reviewAfter !== null ? { review_after: reviewAfter } : {}),
      prev_hash: this.creationPrevHashForScope(input.scope?.trim() || 'personal'),
      entry_hash: '',
      // Hash the storage form: a JSON round-trip applies toJSON semantics
      // (Dates etc.) now, so the hash matches what a reopen will read back.
      metadata:
        input.metadata == null
          ? null
          : (JSON.parse(JSON.stringify(input.metadata)) as Record<string, unknown>),
    };
    entry.entry_hash = computeEntryHash(entry, this.platform.crypto);

    this.prepareEntryInsert().run(this.entryParams(entry));
    this.setMeta('chain_head', entry.entry_hash);
    this.bumpMutationCounter();
    return entry;
  }

  /**
   * Tombstones an entry: the content is irrecoverably blanked, but the row —
   * with its original hashes — stays so the provenance chain remains intact
   * and the deletion itself is visible ("an entry in this scope was forgotten
   * on this date"). Accepts a full id or an unambiguous prefix.
   */
  forget(idOrPrefix: string, options: WriteActorOptions, allowedScopes?: string[]): MemoryEntry {
    this.assertOpen();
    const actor = writeActor(options);
    const prefix = idOrPrefix.trim();
    if (prefix.length < 4) {
      throw new Error('Provide at least 4 characters of the memory id.');
    }
    // UUID charset only: LIKE metacharacters (%, _) in the prefix would act
    // as wildcards and could irreversibly forget an entry the caller never
    // named.
    if (!/^[0-9a-f-]{4,36}$/i.test(prefix)) {
      throw new Error('Memory ids contain only hex characters and dashes.');
    }
    // Scope the id lookup to the grant so out-of-grant entries don't even
    // affect the match count (no cross-scope existence/count oracle).
    let sql = "SELECT * FROM memories WHERE id LIKE ? || '%' AND forgotten_at IS NULL";
    const args: string[] = [prefix];
    if (allowedScopes !== undefined) {
      if (allowedScopes.length === 0) throw new Error(`No memory found matching id "${prefix}".`);
      sql += ` AND scope IN (${allowedScopes.map(() => '?').join(', ')})`;
      args.push(...allowedScopes);
    }
    const matches = this.db.prepare(`${sql} ORDER BY rowid ASC`).all(...args) as EntryRow[];
    if (matches.length === 0) throw new Error(`No memory found matching id "${prefix}".`);
    if (matches.length > 1) {
      throw new Error(`Id prefix "${prefix}" matches ${matches.length} memories. Be more specific.`);
    }
    const row = matches[0]!;
    if (actor === 'agent' && isLiveProjectDocument(row)) throw new Error(PROJECT_DOCUMENT_FORGET_MESSAGE);
    const entryRow = rowToEntry(row);
    if (actor === 'agent' && isLiveLivingPageDoc(entryRow)) throw new Error(LIVING_PAGE_FORGET_REFUSAL_MESSAGE);
    if (actor === 'agent' && isLivingPageProposal(entryRow)) {
      throw new Error('Pending Living Page proposals cannot be deleted with memory_forget. Accept or dismiss them from NorthKeep.');
    }
    const forgottenAt = new Date().toISOString();
    const serverId = connectorRowId(entryRow.metadata);
    const forgottenPage = extractLivingPageMeta(entryRow);
    let auto: AutoCompaction | null = null;
    this.autoCompaction = null;
    const has06 = this.hasSchema06Support();
    this.db.transaction(() => {
      const lineage = isLivingPageDoc(entryRow) ? null : this.collectForgetLineage(row.id);
      if (has06) {
        this.db
          .prepare("UPDATE memories SET content = '', metadata = NULL, forgotten_at = ?, due_at = NULL, expires_at = NULL, review_after = NULL WHERE id = ?")
          .run(forgottenAt, row.id);
        this.db.prepare('DELETE FROM entity_links WHERE memory_id = ?').run(row.id);
      } else {
        this.db
          .prepare("UPDATE memories SET content = '', metadata = NULL, forgotten_at = ? WHERE id = ?")
          .run(forgottenAt, row.id);
      }
      if (serverId !== null) {
        const ids = this.forgottenConnectorIds().filter((id) => id !== serverId);
        ids.push(serverId);
        this.setMeta(FORGOTTEN_CONNECTOR_IDS_KEY, JSON.stringify(ids.slice(-FORGOTTEN_CONNECTOR_IDS_KEPT)));
      }
      if (forgottenPage !== null) {
        this.markDeletedLivingPage(entryRow.scope, forgottenPage.key);
      }
      if (lineage !== null && lineage.size > 0) {
        auto = this.scrubLivingPagesForForgotten(lineage, forgottenAt);
      }
      this.bumpMutationCounter();
    })();
    this.finishAutoCompaction(auto);
    if (!this.inSidecarBatchPurge) {
      this.purgeSidecarSync([row.id], false);
    }
    return { ...entryRow, content: '', metadata: null, forgotten_at: forgottenAt };
  }

  /**
   * Forgets the memories a person picked, all or none. One already gone is skipped.
   * The caller persists with one save(). Returns the ids forgotten.
   */
  forgetAll(ids: string[], options: WriteActorOptions): string[] {
    this.assertOpen();
    const live = this.db.prepare('SELECT 1 FROM memories WHERE id = ? AND forgotten_at IS NULL');
    const forgotten: string[] = [];
    this.inSidecarBatchPurge = true;
    try {
      this.db.transaction(() => {
        for (const id of new Set(ids)) {
          if (live.get(id) === undefined) continue;
          this.forget(id, options);
          forgotten.push(id);
        }
      })();
    } finally {
      this.inSidecarBatchPurge = false;
    }
    if (forgotten.length > 0) this.purgeSidecarSync(forgotten, false);
    return forgotten;
  }

  /**
   * Re-scopes a memory by supersession. `scope` is part of an entry's hash and
   * the vault is an append-only ledger, so we never mutate the original in
   * place — that would rewrite history and break the chain. Instead we append a
   * new entry in the new scope and mark the original `superseded_by` it. The
   * move is preserved, not erased: the old entry lingers as history (visible in
   * export and verifyChain), and only the new one appears in list/retrieve.
   * Accepts a full id or an unambiguous prefix; returns the new live entry.
   * No-op (returns the original) if it is already in the target scope.
   */
  rescope(idOrPrefix: string, newScope: string, allowedScopes?: string[]): MemoryEntry {
    this.assertOpen();
    const scope = newScope.trim();
    if (scope.length === 0) throw new Error('New scope must not be empty.');
    this.assertNotReservedScope(scope);
    // Capability: a scoped connection cannot move a memory into a scope outside
    // its grant (that would carry it past the allowlist). resolveEditable
    // enforces the read side — it can only touch entries it can see.
    if (allowedScopes !== undefined && !allowedScopes.includes(scope)) {
      throw new Error(`Scope "${scope}" is outside this connection's grant.`);
    }
    const old = this.resolveEditable(idOrPrefix, allowedScopes);
    if (isLiveLivingPageDoc(old)) throw new Error(LIVING_PAGE_REPLACE_MESSAGE);
    if (isLivingPageProposal(old)) {
      throw new Error('Pending Living Page proposals cannot be moved across scopes.');
    }
    if (old.scope === scope) return old; // already there — nothing to do
    if (this.isSharedBrainScope(old.scope) || this.isSharedBrainScope(scope)) {
      throw new Error('Cannot rescope directly across personal and Shared Brain boundaries; copy explicitly instead.');
    }
    assertNotNewProjectWorkingMemory(old, { type: old.type, scope });
    return this.supersedeEntry(old, { scope });
  }

  /** Every write in `work` is kept, or none is when it throws. The caller still saves. */
  allOrNothing<T>(work: () => T): T {
    this.assertOpen();
    return this.db.transaction(work)();
  }

  /**
   * Edits a memory's content, scope, and/or type by supersession — the same
   * append-only mechanism as rescope. Nothing is mutated in place: the original
   * is kept as superseded history and the provenance chain stays valid (see
   * ADR 0015). Provide only the fields to change. Returns the new live entry, or
   * the original unchanged if the patch is a no-op. Accepts a full id or an
   * unambiguous prefix.
   */
  editMemory(
    idOrPrefix: string,
    patch: {
      content?: string;
      scope?: string;
      type?: MemoryType;
      dueAt?: string | null;
      expiresAt?: string | null;
      reviewAfter?: string | null;
    },
    options: WriteActorOptions & WriterStamp,
    allowedScopes?: string[],
  ): MemoryEntry {
    this.assertOpen();
    const actor = writeActor(options);
    const changes: {
      content?: string;
      scope?: string;
      type?: MemoryType;
      due_at?: string | null;
      expires_at?: string | null;
      review_after?: string | null;
    } = {};
    if (patch.content !== undefined) {
      if (patch.content.trim().length === 0) throw new Error('Memory content must not be empty.');
      changes.content = patch.content;
    }
    if (patch.scope !== undefined) {
      const s = patch.scope.trim();
      if (s.length === 0) throw new Error('Scope must not be empty.');
      this.assertNotReservedScope(s);
      // Same capability guard as rescope: can't move into an ungranted scope.
      if (allowedScopes !== undefined && !allowedScopes.includes(s)) {
        throw new Error(`Scope "${s}" is outside this connection's grant.`);
      }
      changes.scope = s;
    }
    if (patch.type !== undefined) {
      if (!isMemoryType(patch.type)) {
        throw new Error(
          `Invalid memory type "${patch.type}". Must be one of: ${MEMORY_TYPES.join(', ')}.`,
        );
      }
      changes.type = patch.type;
    }
    if (patch.dueAt !== undefined) changes.due_at = patch.dueAt;
    if (patch.expiresAt !== undefined) changes.expires_at = patch.expiresAt;
    if (patch.reviewAfter !== undefined) changes.review_after = patch.reviewAfter;
    if (
      changes.content === undefined &&
      changes.scope === undefined &&
      changes.type === undefined &&
      changes.due_at === undefined &&
      changes.expires_at === undefined &&
      changes.review_after === undefined
    ) {
      throw new Error('Provide at least one of content, scope, type, or temporal fields to edit.');
    }
    const old = this.resolveEditable(idOrPrefix, allowedScopes);
    const wouldChange =
      (changes.content !== undefined && changes.content !== old.content) ||
      (changes.scope !== undefined && changes.scope !== old.scope) ||
      (changes.type !== undefined && changes.type !== old.type) ||
      (changes.due_at !== undefined && changes.due_at !== (old.due_at ?? null)) ||
      (changes.expires_at !== undefined && changes.expires_at !== (old.expires_at ?? null)) ||
      (changes.review_after !== undefined && changes.review_after !== (old.review_after ?? null));
    if (!wouldChange) return old; // nothing actually differs
    const after = { type: changes.type ?? old.type, scope: changes.scope ?? old.scope, content: changes.content ?? old.content };
    if (isLiveLivingPageDoc(old) || isLivingPageDoc({ ...after, metadata: old.metadata })) {
      throw new Error(LIVING_PAGE_REPLACE_MESSAGE);
    }
    if (isLivingPageProposal(old) || isLivingPageProposal({ ...after, metadata: old.metadata })) {
      throw new Error('Pending Living Page proposals cannot be edited directly; submit a new proposal or accept/dismiss it.');
    }
    const wasDocument = isLiveProjectDocument(old);
    if (actor === 'agent' && wasDocument && (after.type !== old.type || after.scope !== old.scope)) {
      throw new Error(PROJECT_DOCUMENT_RETYPE_MESSAGE);
    }
    assertNotNewProjectWorkingMemory(old, after);
    // An assistant can shorten its own text; an oversize shared row would block every later push.
    if (actor === 'agent' && changes.content !== undefined && this.sharedScopes().includes(after.scope)) {
      const tooLarge = sharedEntryTooLargeMessage(after.scope, after.content);
      if (tooLarge !== null) throw new Error(tooLarge);
    }
    return this.db.transaction(() => {
      if (isLiveProjectDocument({ ...after, superseded_at: null, forgotten_at: null })) {
        const problem = projectDocProblem(after.content);
        if (problem !== null) throw new Error(`${problem} Nothing was saved.`);
        if (actor === 'agent') assertAgentWriteKeepsPasses(wasDocument ? old.content : null, after.content);
        // The same summary limit as project_update, so a raw edit cannot route around it.
        if (actor === 'agent') {
          const status = getProjectSection(parseProjectDoc(after.content), 'Current Status') ?? '';
          const before = wasDocument ? getProjectSection(parseProjectDoc(old.content), 'Current Status') ?? '' : null;
          const long = status !== before ? projectStatusTooLongMessage(status) : null;
          if (long !== null) throw new Error(long);
        }
      }
      return this.supersedeEntry(old, changes, actor, null, options);
    })();
  }

  /**
   * ADR 0085 D2: save new text as the replacement of one live memory, under
   * every editMemory guard. A project document changes through the project
   * tools, and a scope named with the save must be the old memory's own, so
   * text cannot land in a scope the caller did not name.
   */
  replaceMemory(
    idOrPrefix: string,
    input: { content: string; type: MemoryType; scope?: string },
    options: WriteActorOptions & WriterStamp,
    allowedScopes?: string[],
  ): { entry: MemoryEntry; changed: boolean } {
    this.assertOpen();
    const old = this.resolveEditable(idOrPrefix, allowedScopes);
    if (isProjectPaperwork(old)) throw new Error(PROJECT_DOCUMENT_REPLACE_MESSAGE);
    if (isLivingPageDoc(old)) throw new Error(LIVING_PAGE_REPLACE_MESSAGE);
    if (isLivingPageProposal(old)) throw new Error('Pending Living Page proposals cannot be replaced directly.');
    if (input.scope !== undefined && (input.scope.trim() || 'personal') !== old.scope) {
      throw new Error(`The memory to replace is in the "${old.scope}" scope, not "${input.scope.trim() || 'personal'}". Nothing was saved.`);
    }
    // The same text, give or take outer whitespace and one closing full stop, is not a new version.
    if (saveNormalForm(input.content) === saveNormalForm(old.content) && input.type === old.type) return { entry: old, changed: false };
    const entry = this.editMemory(old.id, { content: input.content, type: input.type }, options, allowedScopes);
    // Said by identity: the caller must not guess from an id prefix or a clock whether a row was written.
    return { entry, changed: entry.id !== old.id };
  }

  /**
   * ADR 0085 D4: mark one live memory as replaced by another that already
   * exists, for a replace a cloud app asked for and the user confirmed.
   * supersedeEntry cannot do this: it always writes a new row.
   */
  markReplaced(oldId: string, newId: string): MemoryEntry {
    this.assertOpen();
    const old = this.resolveEditable(oldId);
    const next = this.resolveEditable(newId);
    if (old.id === next.id) throw new Error('A memory cannot replace itself.');
    if (isProjectPaperwork(old) || isProjectPaperwork(next)) throw new Error(PROJECT_DOCUMENT_REPLACE_MESSAGE);
    if (isLivingPageDoc(old) || isLivingPageDoc(next)) throw new Error(LIVING_PAGE_REPLACE_MESSAGE);
    if (isLivingPageProposal(old) || isLivingPageProposal(next)) throw new Error('Pending Living Page proposals cannot be replaced directly.');
    if (old.scope !== next.scope) throw new Error('A memory can only replace one in its own scope.');
    // A restored copy's history check expects an edit, not a link to an older row: marking it breaks the consolidation screen.
    if (isRestoredCopy(old)) throw new Error('A memory restored from a consolidation cannot be replaced this way.');
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db.prepare('UPDATE memories SET superseded_at = ?, superseded_by = ? WHERE id = ?').run(now, next.id, old.id);
      this.markLivingPagesDirtyForIds([old.id], now);
    })();
    return { ...old, superseded_at: now, superseded_by: next.id };
  }

  /**
   * ADR 0095 D5: undo markReplaced. Clears the mark on `id` only while it still
   * says `expectedBy`; never guesses whether an edit or a consolidation set it.
   * Both columns are outside the row hash, so the chain stays valid.
   */
  clearReplaced(id: string, expectedBy: string): MemoryEntry {
    this.assertOpen();
    const rows = new Map(this.list({ includeSuperseded: true, includeForgotten: true }).map((e) => [e.id, e]));
    const old = rows.get(id);
    const next = rows.get(expectedBy);
    if (old === undefined || next === undefined) throw new ClearReplacedError('one of the two memories is not in this vault');
    if (old.forgotten_at !== null) throw new ClearReplacedError('the memory was forgotten');
    if (next.forgotten_at !== null) throw new ClearReplacedError('the memory that replaced it was forgotten');
    if (old.superseded_by !== next.id) throw new ClearReplacedError('it was changed since');
    // A combined memory or a restored copy: clearing its source would leave both live and break the restore.
    if (next.metadata && Object.hasOwn(next.metadata, CONSOLIDATION_METADATA_KEY)) throw new ClearReplacedError('it was combined with other memories');
    if (old.scope !== next.scope || isProjectPaperwork(old) || isProjectPaperwork(next)) throw new ClearReplacedError('it was not replaced this way');
    this.db.prepare('UPDATE memories SET superseded_at = NULL, superseded_by = NULL WHERE id = ? AND superseded_by = ?').run(old.id, next.id);
    return { ...old, superseded_at: null, superseded_by: null };
  }

  // ------------------------------------------------------------ ADR 0092 answers

  /** False on a 0.4 vault a phone opened: the step to 0.5 is a Mac's. */
  hasQuestions(): boolean {
    this.assertOpen();
    return this.db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'questions'").get() !== undefined;
  }

  private requireQuestions(): void {
    if (!this.hasQuestions()) throw new AnswerRefusedError('Nothing was recorded: this vault needs a newer NorthKeep on your Mac first.');
  }

  /** Every record, oldest first; none on a vault without the table. */
  questionRecords(filter: { pairKey?: string; cloudId?: string; id?: string } = {}): QuestionRecord[] {
    this.assertOpen();
    if (!this.hasQuestions()) return [];
    const clauses: string[] = [];
    const args: string[] = [];
    if (filter.pairKey !== undefined) { clauses.push('pair_key = ?'); args.push(filter.pairKey); }
    if (filter.cloudId !== undefined) { clauses.push('cloud_id = ?'); args.push(filter.cloudId); }
    if (filter.id !== undefined) { clauses.push('id = ?'); args.push(filter.id); }
    const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`;
    const rows = this.db.prepare(`SELECT * FROM questions${where} ORDER BY answered_at ASC, id ASC`).all(...args) as QuestionRow[];
    return rows.map(rowToQuestion);
  }

  private questionById(id: string): QuestionRecord {
    const rec = this.questionRecords({ id })[0];
    if (rec === undefined) throw new UndoAnswerError('there is no such answer');
    return rec;
  }

  private insertQuestion(rec: QuestionRecord): void {
    this.db
      .prepare(
        `INSERT INTO questions (id, kind, pair_key, scope, first_id, second_id, state, reason, answer, pick, said, correct,
           correct_id, app, origin, cloud_id, unmapped_pulls, winner_writer, answered_at, applied, applied_at, decided_at)
         VALUES (@id, @kind, @pair_key, @scope, @first_id, @second_id, @state, @reason, @answer, @pick, @said, @correct,
           @correct_id, @app, @origin, @cloud_id, @unmapped_pulls, @winner_writer, @answered_at, @applied, @applied_at, @decided_at)`,
      )
      .run({ ...rec, applied: rec.applied === null ? null : JSON.stringify(rec.applied) });
  }

  private updateQuestion(id: string, fields: Partial<Omit<QuestionRecord, 'id'>>): void {
    const keys = Object.keys(fields) as (keyof typeof fields)[];
    if (keys.length === 0) return;
    const values: Record<string, unknown> = { id };
    for (const k of keys) values[k] = k === 'applied' ? (fields.applied == null ? null : JSON.stringify(fields.applied)) : fields[k];
    this.db.prepare(`UPDATE questions SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run(values);
  }

  /** Any row by exact id, live or not. */
  private rowById(id: string): MemoryEntry | null {
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as EntryRow | undefined;
    return row === undefined ? null : rowToEntry(row);
  }

  /** The memory a summary cites, even an older version; null for a deleted one, a summary or a suggestion. */
  citedMemory(id: string): { content: string; changed: boolean } | null {
    this.assertOpen();
    const row = this.rowById(id);
    if (row === null || row.forgotten_at !== null || isLivingPageDoc(row) || isLivingPageProposal(row)) return null;
    const head = this.liveHead(id)!;
    // A move to another folder makes a new row with the same words: nothing changed for the reader.
    return { content: row.content, changed: head.superseded_at !== null || head.forgotten_at !== null || head.content !== row.content };
  }

  /** Follows `superseded_by` to the newest row; null when the id is not in this vault. The head may be forgotten. */
  liveHead(id: string): MemoryEntry | null {
    this.assertOpen();
    let row = this.rowById(id);
    const seen = new Set<string>();
    while (row !== null && row.superseded_by !== null && !seen.has(row.id)) {
      seen.add(row.id);
      const next = this.rowById(row.superseded_by);
      if (next === null) break;
      row = next;
    }
    return row;
  }

  /**
   * The newest version of this very memory: edits, confirmations and marks only.
   * Never a memory it was replaced by or combined into, even one with the same
   * text. A replaced row returns itself, superseded.
   */
  private ownHead(id: string): MemoryEntry | null {
    let row = this.rowById(id);
    const retired = new Set(this.tidyChanges().flatMap((c) => (c.kind !== 'set_aside' && c.undone_at === null ? c.from : [])));
    while (row !== null && row.superseded_by !== null && !retired.has(row.id)) {
      const next = this.rowById(row.superseded_by);
      // An edit writes the new row at the moment it retires the old one; a link to a row already there is a replacement.
      if (next === null || next.created_at !== row.superseded_at || next.valid_from !== row.valid_from) break;
      if (next.metadata != null && Object.hasOwn(next.metadata, CONSOLIDATION_METADATA_KEY)) break;
      row = next;
    }
    return row;
  }

  /** The records of one pair, given its two current texts. */
  pairRecords(scope: string, textA: string, textB: string): QuestionRecord[] {
    return this.questionRecords({ pairKey: pairKey(scope, textA, textB, this.platform.crypto) });
  }

  /**
   * Section 1: the pair's earlier records, matched by its current texts or by
   * the rows each side was edited from, so an Undo or No outlives a changed
   * word. Picks are restated against the current texts.
   */
  private pairHistory(first: MemoryEntry, second: MemoryEntry, key: string, exclude?: string): PriorRecord[] {
    const back = new Map<string, string[]>();
    const links = this.db.prepare('SELECT id, superseded_by FROM memories WHERE superseded_by IS NOT NULL').all() as { id: string; superseded_by: string }[];
    for (const link of links) back.set(link.superseded_by, [...(back.get(link.superseded_by) ?? []), link.id]);
    const pastOf = (id: string): Set<string> => {
      const seen = new Set([id]);
      const queue = [id];
      while (queue.length > 0) {
        for (const prev of back.get(queue.pop()!) ?? []) {
          if (!seen.has(prev)) {
            seen.add(prev);
            queue.push(prev);
          }
        }
      }
      return seen;
    };
    const pastFirst = pastOf(first.id);
    const pastSecond = pastOf(second.id);
    const near = [...pastFirst, ...pastSecond];
    // A long edit history reads every record rather than build a query past SQLite's parameter limit.
    const candidates =
      near.length > 400
        ? this.questionRecords()
        : (this.db
            .prepare(`SELECT * FROM questions WHERE pair_key = ? OR first_id IN (${near.map(() => '?').join(', ')}) OR second_id IN (${near.map(() => '?').join(', ')})`)
            .all(key, ...near, ...near) as QuestionRow[]).map(rowToQuestion);
    const out: PriorRecord[] = [];
    for (const r of candidates) {
      if (r.kind !== 'pair' || r.state === 'void' || r.id === exclude || r.reason === 'unmapped') continue;
      if (r.pair_key === key) {
        out.push(priorOf(r));
        continue;
      }
      if (r.second_id === null) continue;
      const kept = pastFirst.has(r.first_id) && pastSecond.has(r.second_id);
      if (!kept && !(pastSecond.has(r.first_id) && pastFirst.has(r.second_id))) continue;
      const side = r.answer === 'first' || r.answer === 'second' ? ((r.answer === 'first') === kept ? 'first' : 'second') : r.answer;
      out.push({ state: r.state as QuestionState, pick: side === null ? r.pick : pickOf(side, first.content, second.content), app: r.app });
    }
    return out;
  }

  private acceptedToday(today: string): number {
    return acceptedOn(this.getMetaOptional('answers_day'), this.getMetaOptional('answers_accepted'), today);
  }

  private countAccepted(today: string): void {
    const n = this.acceptedToday(today) + 1;
    this.setMeta('answers_day', today);
    this.setMeta('answers_accepted', String(n));
  }

  /**
   * ADR 0092 sections 2 to 4: one answer an app on this device reports. Refuses
   * with nothing recorded, or records it and, when section 3 allows, applies it
   * in the same transaction: the winner gets the chat mark, the other memory is
   * marked replaced, never forgotten.
   */
  resolveAnswer(input: ResolveAnswerInput): ResolveAnswerResult {
    this.assertOpen();
    this.requireQuestions();
    const now = input.now ?? new Date();
    const first = this.liveReadable(input.first, input.allowedScopes);
    const second = this.liveReadable(input.second, input.allowedScopes);
    assertSettleable(first, second);
    const said = checkSaid(input.said);
    const correct = checkCorrect(input.answer, input.correct);
    const key = pairKey(first.scope, first.content, second.content, this.platform.crypto);
    const prior = this.pairHistory(first, second, key);
    const pick = pickOf(input.answer, first.content, second.content);
    if (alreadyAnswered(prior, input.app, pick)) throw new AnswerRefusedError('Nothing was recorded: this pair is already answered.');
    const winner = input.answer === 'first' ? first : input.answer === 'second' ? second : null;
    const loser = input.answer === 'first' ? second : input.answer === 'second' ? first : null;
    const writer = winner === null ? null : writerOf(winner);
    const today = localDay(now);
    const decision = acceptsInChat({
      masked: input.masked === true,
      prior,
      level2: waitsForUser({
        texts: [first.content, second.content, ...(correct === null ? [] : [correct])],
        userConfirmed: isConfirmed(first.metadata) || isConfirmed(second.metadata),
        replacementWaiting: false,
      }),
      pick,
      winnerWriter: writer,
      reportingApp: input.app,
      acceptedToday: this.acceptedToday(today),
    });
    const at = now.toISOString();
    const record: QuestionRecord = {
      id: `q_${randomBytes(8, this.platform.crypto).toString('hex')}`,
      kind: 'pair',
      pair_key: key,
      scope: first.scope,
      first_id: first.id,
      second_id: second.id,
      state: 'waiting',
      reason: null,
      answer: input.answer,
      pick,
      said,
      correct,
      correct_id: null,
      app: input.app,
      origin: 'device',
      cloud_id: null,
      unmapped_pulls: 0,
      winner_writer: writer === null ? null : writerLabel(writer),
      answered_at: at,
      applied: null,
      applied_at: null,
      decided_at: null,
    };
    return this.db.transaction((): ResolveAnswerResult => {
      let correctEntry: MemoryEntry | null = null;
      if (correct !== null) {
        correctEntry = this.remember({ content: correct, type: first.type === second.type ? first.type : 'semantic', scope: first.scope, source: input.app });
        record.correct_id = correctEntry.id;
      }
      if (!decision.accept) {
        record.reason = decision.reason;
        this.insertQuestion(record);
        return { record, accepted: false, reason: decision.reason, stored: null, correctEntry };
      }
      const done = this.applyChatAnswer(record, winner, loser, at, today);
      Object.assign(record, done.fields);
      this.insertQuestion(record);
      return { record, accepted: true, reason: null, stored: done.stored, correctEntry };
    })();
  }

  /**
   * Section 4, both surfaces: the winner is re-saved with the chat mark and the
   * other memory marked replaced, never forgotten; "both" changes no memory.
   * Counts toward the day. The caller writes the returned fields.
   */
  private applyChatAnswer(
    record: QuestionRecord,
    winner: MemoryEntry | null,
    loser: MemoryEntry | null,
    at: string,
    today: string,
  ): { stored: MemoryEntry | null; fields: Pick<QuestionRecord, 'state' | 'applied' | 'applied_at'> } {
    let stored: MemoryEntry | null = null;
    let fields: Pick<QuestionRecord, 'state' | 'applied' | 'applied_at'> = { state: 'both', applied: null, applied_at: at };
    if (winner !== null && loser !== null) {
      stored = this.supersedeEntry(winner, {}, 'owner', { [CONFIRMED_METADATA_KEY]: { by: 'chat', app: record.app, at, question: record.id } });
      this.markReplaced(loser.id, stored.id);
      fields = {
        state: 'applied',
        applied: { mark: 'chat', mark_written: true, retired: [loser.id], winner: winner.id, winner_new: stored.id, marked: [] },
        applied_at: at,
      };
    }
    this.countAccepted(today);
    return { stored, fields };
  }

  /**
   * ADR 0092 section 4, at a pull: takes in the answers Cloud apps reported,
   * maps their ids to this vault's rows, re-checks section 3 from this
   * vault's own rows and applies what it accepts. Earlier pulls' unmapped
   * answers are tried again first. Writes no save; the caller saves, then
   * acknowledges `acks`. An answer already taken in is acknowledged again,
   * never taken twice.
   */
  takeInCloudAnswers(answers: readonly CloudAnswerIn[], ctx: CloudAnswerContext): CloudAnswerTakeIn {
    this.assertOpen();
    if (!this.hasQuestions()) return { acks: [], records: [] };
    const now = ctx.now ?? new Date();
    const byServerId = this.rowsByServerId();
    return this.db.transaction((): CloudAnswerTakeIn => {
      const acks: string[] = [];
      const records: QuestionRecord[] = [];
      for (const rec of this.questionRecords()) {
        if (rec.origin === 'cloud' && rec.state === 'waiting' && rec.reason === 'unmapped') records.push(this.settleCloudAnswer(rec, ctx, byServerId, now));
      }
      for (const answer of answers) {
        if (typeof answer.answer_id !== 'string' || answer.answer_id === '') continue;
        if (this.questionRecords({ cloudId: answer.answer_id }).length === 0) {
          const rec = this.cloudRecord(answer, now);
          this.insertQuestion(rec);
          records.push(rec.state === 'void' ? rec : this.settleCloudAnswer(rec, ctx, byServerId, now));
        }
        acks.push(answer.answer_id);
      }
      return { acks, records };
    })();
  }

  /** A new Cloud record; void at once when its words fail the device's own checks. */
  private cloudRecord(answer: CloudAnswerIn, now: Date): QuestionRecord {
    const at = now.toISOString();
    const app = tameOneLine(typeof answer.app === 'string' ? answer.app : '', 200) || 'a Cloud app';
    const choice = ANSWER_CHOICES.includes(answer.answer as AnswerChoice) ? (answer.answer as AnswerChoice) : null;
    let said = '';
    let correct: string | null = null;
    let refused = choice === null;
    if (choice !== null) {
      try {
        said = checkSaid(answer.said);
        correct = checkCorrect(choice, answer.correct);
      } catch (err) {
        if (!(err instanceof AnswerRefusedError)) throw err;
        refused = true;
      }
    }
    const reportedAt = typeof answer.at === 'string' && !Number.isNaN(Date.parse(answer.at)) ? new Date(answer.at).toISOString() : at;
    const sealedPick = (['a', 'b', 'both', 'neither'] as const).find((p) => p === answer.pick) ?? null;
    return {
      id: `q_${randomBytes(8, this.platform.crypto).toString('hex')}`,
      kind: 'pair',
      // Until it settles, the pair key and pick are the connector's; settling compares them with this vault's own.
      pair_key: typeof answer.pair_key === 'string' && /^[0-9a-f]{64}$/.test(answer.pair_key) ? answer.pair_key : null,
      scope: typeof answer.scope === 'string' ? answer.scope.trim() : '',
      first_id: String(answer.first_id ?? ''),
      second_id: String(answer.second_id ?? ''),
      state: refused ? 'void' : 'waiting',
      reason: refused ? 'refused' : 'unmapped',
      answer: refused ? null : choice,
      pick: sealedPick,
      said,
      correct,
      correct_id: typeof answer.correct_id === 'string' && answer.correct_id !== '' ? answer.correct_id : null,
      app,
      origin: 'cloud',
      cloud_id: answer.answer_id,
      unmapped_pulls: 0,
      winner_writer: null,
      answered_at: reportedAt,
      applied: null,
      applied_at: null,
      decided_at: refused ? at : null,
    };
  }

  /** The earliest row carrying each connector id: an edit copies the id, so a later row means the memory changed. */
  private rowsByServerId(): Map<string, string> {
    const out = new Map<string, string>();
    const rows = this.db.prepare("SELECT id, metadata FROM memories WHERE metadata LIKE '%server_id%' ORDER BY rowid ASC").all() as { id: string; metadata: string }[];
    for (const row of rows) {
      let serverId: unknown;
      try {
        serverId = (JSON.parse(row.metadata) as { connector?: { server_id?: unknown } }).connector?.server_id;
      } catch {
        continue;
      }
      if (typeof serverId === 'string' && !out.has(serverId)) out.set(serverId, row.id);
    }
    return out;
  }

  /** Section 4 step 2, in order: deduplicated this pull, a vault row, a pulled row's connector id, added this pull. */
  private mapConnectorId(id: string, ctx: CloudAnswerContext, byServerId: ReadonlyMap<string, string>): string | null {
    return ctx.deduped.get(id) ?? (this.rowById(id) !== null ? id : null) ?? byServerId.get(id) ?? ctx.added.get(id) ?? null;
  }

  /** Section 4 steps 2 to 6 for one Cloud record. */
  private settleCloudAnswer(rec: QuestionRecord, ctx: CloudAnswerContext, byServerId: ReadonlyMap<string, string>, now: Date): QuestionRecord {
    const at = now.toISOString();
    const write = (fields: Partial<Omit<QuestionRecord, 'id'>>): QuestionRecord => {
      this.updateQuestion(rec.id, fields);
      return { ...rec, ...fields };
    };
    const voided = (reason: string, fields: Partial<Omit<QuestionRecord, 'id'>> = {}) => write({ ...fields, state: 'void', reason, decided_at: at });
    const reported = [rec.first_id, rec.second_id ?? ''];
    const forgotten = new Set(this.forgottenConnectorIds());
    if (rec.answer === null || reported.some((id) => id === '')) return voided('refused');
    if (reported.some((id) => forgotten.has(id))) return voided('gone');
    const mapped = reported.map((id) => this.mapConnectorId(id, ctx, byServerId));
    if (mapped[0] === null || mapped[1] === null) {
      const pulls = rec.unmapped_pulls + 1;
      if (pulls >= UNMAPPED_PULLS_VOID) return voided('unmapped', { unmapped_pulls: pulls });
      return write({ state: 'waiting', reason: 'unmapped', unmapped_pulls: pulls });
    }
    const [firstId, secondId] = mapped as [string, string];
    const correctId = rec.correct_id === null ? null : (this.mapConnectorId(rec.correct_id, ctx, byServerId) ?? rec.correct_id);
    const ids = { first_id: firstId, second_id: secondId, correct_id: correctId };
    const first = this.liveHead(firstId);
    const second = this.liveHead(secondId);
    if (first === null || second === null || first.forgotten_at !== null || second.forgotten_at !== null) return voided('gone', ids);
    if (first.id === second.id) return voided('same_row', ids);
    // A Cloud app reaches Shared collections only; the claim is checked here, not taken from the connector.
    if (first.scope !== rec.scope || !this.sharedScopes().includes(first.scope)) return voided('refused', ids);
    try {
      assertSettleable(first, second);
    } catch (err) {
      if (!(err instanceof AnswerRefusedError)) throw err;
      return voided('refused', ids);
    }
    const key = pairKey(first.scope, first.content, second.content, this.platform.crypto);
    const pick = pickOf(rec.answer, first.content, second.content);
    const keyed = { ...ids, pair_key: key, pick };
    if (first.id !== firstId || second.id !== secondId) return write({ ...keyed, state: 'waiting', reason: 'changed' });
    // Same two texts on opposite ids: the app was shown a swapped pair, so the answer means the other memory.
    if (rec.pair_key === key && rec.pick !== pick) return voided('mismatch', keyed);
    const seenHere = rec.pair_key === key;
    const prior = this.pairHistory(first, second, key, rec.id);
    if (alreadyAnswered(prior, rec.app, pick)) return voided('answered', keyed);
    const winner = rec.answer === 'first' ? first : rec.answer === 'second' ? second : null;
    const loser = rec.answer === 'first' ? second : rec.answer === 'second' ? first : null;
    const writer = winner === null ? null : writerOf(winner);
    const named = [...reported, firstId, secondId];
    const today = localDay(now);
    const decision = acceptsInChat({
      masked: false,
      prior,
      level2: waitsForUser({
        texts: [first.content, second.content, ...(rec.correct === null ? [] : [rec.correct])],
        userConfirmed: isConfirmed(first.metadata) || isConfirmed(second.metadata),
        replacementWaiting: named.some((id) => ctx.replacementIds.has(id)),
      }),
      pick,
      winnerWriter: writer,
      reportingApp: rec.app,
      acceptedToday: this.acceptedToday(today),
    });
    const settled = { ...keyed, winner_writer: writer === null ? null : writerLabel(writer) };
    // Other words than this vault's for these ids, or none sealed: the phone shows the user this vault's words.
    if (!seenHere) return write({ ...settled, state: 'waiting', reason: 'changed' });
    if (!decision.accept) return write({ ...settled, state: 'waiting', reason: decision.reason });
    const done = this.applyChatAnswer({ ...rec, ...settled }, winner, loser, at, today);
    return write({ ...settled, ...done.fields, reason: null });
  }

  // ------------------------------------------------------------ ADR 0093 cleanup in chat

  /** One page of the memories a cleanup may touch. A cursor names the last row seen; it may have been retired since. */
  tidyScan(options: { scope?: string; cursor?: string; allowedScopes?: string[]; now?: Date } = {}): { rows: TidyRow[]; next_cursor: string | null; total: number } {
    this.assertOpen();
    const live = this.list({ scope: options.scope, allowedScopes: options.allowedScopes });
    const shared = new Set(this.sharedScopes());
    const now = (options.now ?? new Date()).getTime();
    const all = tidyRows(live, shared, now);
    let start = 0;
    if (options.cursor !== undefined) {
      const cursor = options.cursor;
      const at = this.rowById(cursor);
      const inGrant = at !== null && (options.allowedScopes === undefined || options.allowedScopes.includes(at.scope)) && (options.scope === undefined || options.scope === at.scope);
      if (at === null || !inGrant || at.forgotten_at !== null) throw new TidyRefusedError('that place in the list is gone; start again without a cursor');
      const found = all.findIndex((row) => row.id === cursor);
      if (found !== -1) start = found + 1;
      else {
        // Retired, set aside or made paperwork since: its old place, worked out among the rows that are left.
        const order = tidyRows([...live, { ...at, superseded_at: null, superseded_by: null, metadata: null }], shared, now);
        const place = order.findIndex((row) => row.id === cursor);
        start = place === -1 ? 0 : place;
      }
    }
    const rows = all.slice(start, start + TIDY_PAGE);
    return { rows, next_cursor: start + rows.length < all.length ? rows[rows.length - 1]!.id : null, total: all.length };
  }

  /** The change list, newest first; inside a grant when one is given. */
  tidyChanges(allowedScopes?: string[]): TidyChange[] {
    this.assertOpen();
    const all = parseTidyChanges(this.getMetaOptional(TIDY_CHANGES_KEY)).reverse();
    return allowedScopes === undefined ? all : all.filter((c) => allowedScopes.includes(c.scope));
  }

  private writeTidyChanges(oldestFirst: TidyChange[]): void {
    this.setMeta(TIDY_CHANGES_KEY, JSON.stringify(oldestFirst.slice(-TIDY_CHANGES_KEPT)));
  }

  private addTidyChange(change: TidyChange): void {
    this.writeTidyChanges([...parseTidyChanges(this.getMetaOptional(TIDY_CHANGES_KEY)), change]);
  }

  private tidyRoom(now: Date): number {
    return Math.max(0, TIDY_DAY_MAX - (tidiedOn(this.getMetaOptional(TIDY_DAY_KEY), localDay(now)) ?? TIDY_DAY_MAX));
  }

  /** A damaged count is a full day, written back so the next day is open again. True when the caller has to save. */
  private repairTidyDay(now: Date): boolean {
    const day = localDay(now);
    if (tidiedOn(this.getMetaOptional(TIDY_DAY_KEY), day) !== null) return false;
    this.setMeta(TIDY_DAY_KEY, JSON.stringify({ day, n: TIDY_DAY_MAX }));
    return true;
  }

  private countTidied(n: number, now: Date): void {
    const day = localDay(now);
    this.setMeta(TIDY_DAY_KEY, JSON.stringify({ day, n: (tidiedOn(this.getMetaOptional(TIDY_DAY_KEY), day) ?? TIDY_DAY_MAX) + n }));
  }

  /** The rules about the rows themselves, both routes. */
  private tidyProblem(shape: TidyShape, changed: MemoryEntry[], keep: MemoryEntry | null, alone: boolean, masked: boolean): string | null {
    const rows = tidyRowsProblem(shape, changed, keep);
    if (rows !== null) return rows;
    if (!alone && changed.some((row) => isConfirmed(row.metadata))) return TIDY_ALONE;
    if (shape.kind === 'combine') {
      if (masked) return 'return masking is on, so a combined text could hold masked words; use set_aside or keep_one';
      const scope = changed[0]!.scope;
      if (this.sharedScopes().includes(scope) && sharedEntryTooLargeMessage(scope, shape.text!) !== null) return 'the text is too long for a collection shared with connected apps';
    }
    return null;
  }

  /**
   * Applies what the user agreed to in chat. Each item stands alone: one that
   * is refused changes nothing and the others still run. Nothing is forgotten
   * and nothing is confirmed. The caller saves once, when `wrote`.
   */
  applyTidy(input: { items: readonly TidyItem[]; said: string; check?: boolean } & TidyCaller): { results: TidyItemResult[]; left_today: number; wrote: boolean } {
    this.assertOpen();
    const now = input.now ?? new Date();
    const said = tidySaid(input.said);
    if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > TIDY_ITEMS_MAX) {
      throw new TidyRefusedError(`Nothing was changed: send 1 to ${TIDY_ITEMS_MAX} items.`);
    }
    const shapes = input.items.map((item): TidyShape | TidyRefusedError => {
      try {
        return tidyShape(item);
      } catch (err) {
        if (err instanceof TidyRefusedError) return err;
        throw err;
      }
    });
    const named = shapes.flatMap((s) => (s instanceof TidyRefusedError ? [] : [...(s.keep === null ? [] : [s.keep]), ...s.changed]));
    if (named.length > TIDY_MEMORIES_MAX) throw new TidyRefusedError(`Nothing was changed: at most ${TIDY_MEMORIES_MAX} memories in one call.`);
    const seen = new Set<string>();
    let wrote = input.check !== true && this.repairTidyDay(now);
    let room = this.tidyRoom(now);
    const results = shapes.map((shape, i): TidyItemResult => {
      const kind = String(input.items[i]?.kind ?? '');
      const refused = (why: string): TidyItemResult => ({ applied: false, kind, refused: why });
      if (shape instanceof TidyRefusedError) return refused(shape.message);
      const ids = shape.keep === null ? shape.changed : [shape.keep, ...shape.changed];
      if (ids.some((id) => seen.has(id.toLowerCase()))) return refused('another item in this call names one of its memories');
      for (const id of ids) seen.add(id.toLowerCase());
      let changed: MemoryEntry[];
      let keep: MemoryEntry | null;
      try {
        changed = shape.changed.map((id) => this.liveReadable(id, input.allowedScopes));
        keep = shape.keep === null ? null : this.liveReadable(shape.keep, input.allowedScopes);
      } catch (err) {
        if (err instanceof AnswerRefusedError) return refused(TIDY_NOT_LIVE);
        throw err;
      }
      const problem = this.tidyProblem(shape, changed, keep, input.items.length === 1, input.masked === true);
      if (problem !== null) return refused(problem);
      if (changed.length > room) return refused(TIDY_DAY_FULL);
      room -= changed.length;
      if (input.check === true) return { applied: true, kind: shape.kind, change: null, changed: shape.changed, new_ids: [], kept: shape.keep };
      const change = this.db.transaction(() =>
        this.writeTidy(shape, changed, keep, { app: input.app, said, sourceModel: input.sourceModel ?? null, metadata: null, cloudId: null, now }),
      )();
      wrote = true;
      return {
        applied: true,
        kind: shape.kind,
        change: change.id,
        changed: change.from,
        new_ids: shape.kind === 'keep_one' ? [] : change.to,
        kept: shape.keep,
      };
    });
    return { results, left_today: room, wrote };
  }

  /** The writes of one checked item, its change row and its share of the day. Call inside a transaction. */
  private writeTidy(
    shape: TidyShape,
    changed: MemoryEntry[],
    keep: MemoryEntry | null,
    ctx: { app: string; said: string; sourceModel: string | null; metadata: Record<string, unknown> | null; cloudId: string | null; now: Date },
  ): TidyChange {
    const at = ctx.now.toISOString();
    const questions = this.closeQuestionsAbout(new Set(changed.map((row) => row.id)), at);
    let to: string[];
    if (shape.kind === 'set_aside') {
      to = changed.map((row) => this.supersedeEntry(row, {}, 'owner', { [ARCHIVE_METADATA_KEY]: { by: 'chat', at } }).id);
    } else {
      const survivor =
        keep ??
        this.remember({
          content: shape.text!,
          type: changed[0]!.type,
          scope: changed[0]!.scope,
          source: ctx.app,
          sourceModel: ctx.sourceModel ?? undefined,
          confidence: TIDY_COMBINED_CONFIDENCE,
          ...(ctx.metadata === null ? {} : { metadata: ctx.metadata }),
        });
      for (const row of changed) this.markReplaced(row.id, survivor.id);
      to = [survivor.id];
    }
    const change: TidyChange = {
      id: `tdy_${randomBytes(8, this.platform.crypto).toString('hex')}`,
      at,
      kind: shape.kind,
      scope: changed[0]!.scope,
      app: ctx.app,
      said: ctx.said,
      reason: shape.reason,
      state: 'applied',
      refused: null,
      from: changed.map((row) => row.id),
      to,
      questions,
      cloud_id: ctx.cloudId,
      undone_at: null,
      undone_by: null,
      undone_said: null,
    };
    this.addTidyChange(change);
    this.countTidied(changed.length, ctx.now);
    if (shape.kind === 'set_aside') {
      this.markLivingPagesDirtyForIds(changed.map((row) => row.id), at);
    }
    return change;
  }

  /** ADR 0092 questions waiting on these rows: a Yes on an old card would now act on another memory. */
  private closeQuestionsAbout(ids: ReadonlySet<string>, at: string): TidyChange['questions'] {
    const closed: TidyChange['questions'] = [];
    for (const rec of this.questionRecords()) {
      if (rec.kind !== 'pair' || rec.state !== 'waiting') continue;
      const sides = [rec.first_id, rec.second_id].filter((id): id is string => id !== null && id !== '');
      if (!sides.some((id) => ids.has(this.liveHead(id)?.id ?? ''))) continue;
      this.updateQuestion(rec.id, { state: 'void', reason: 'changed', decided_at: at });
      closed.push({ id: rec.id, reason: rec.reason });
    }
    return closed;
  }

  /**
   * Puts back what one change did, as far as the vault still allows: the first
   * rows return with their ids and dates. A row forgotten or replaced again
   * since is left alone. Columns outside the entry hash only, plus one re-save
   * without the mark for a set-aside row edited since.
   */
  undoTidy(changeId: string, input: { by: 'chat'; said: string; allowedScopes?: string[]; now?: Date } | { by: 'owner'; now?: Date }): TidyUndoResult {
    this.assertOpen();
    const said = input.by === 'chat' ? tidySaid(input.said) : null;
    const granted = input.by === 'chat' ? input.allowedScopes : undefined;
    const all = parseTidyChanges(this.getMetaOptional(TIDY_CHANGES_KEY));
    const change = all.find((c) => c.id === changeId);
    const inGrant = change !== undefined && (granted === undefined || granted.includes(change.scope));
    if (change === undefined || !inGrant) throw new TidyRefusedError('there is no such change');
    if (change.state !== 'applied') throw new TidyRefusedError('it was never applied');
    if (change.undone_at !== null) throw new TidyRefusedError('it was already undone');
    const at = (input.now ?? new Date()).toISOString();
    const result = this.db.transaction((): TidyUndoResult => {
      const restored = change.kind === 'set_aside' ? this.undoSetAside(change, at, input.by) : this.undoRetired(change);
      if (restored.length === 0) throw new TidyRefusedError('none of its memories can come back: they were forgotten or changed since');
      let combinedStays = false;
      if (change.kind === 'combine') {
        const combined = this.rowById(change.to[0] ?? '');
        const head = combined === null ? null : this.liveHead(combined.id);
        if (combined !== null && combined.forgotten_at === null && combined.superseded_at === null) {
          this.db.prepare('UPDATE memories SET superseded_at = ?, superseded_by = ? WHERE id = ?').run(at, restored[0], combined.id);
        } else combinedStays = head !== null && head.forgotten_at === null;
      }
      if (this.hasQuestions()) {
        for (const q of change.questions) {
          const rec = this.questionRecords({ id: q.id })[0];
          const sidesHere = rec !== undefined && [rec.first_id, rec.second_id].every((id) => {
            const side = id === null ? null : this.liveHead(id);
            return side !== null && side.forgotten_at === null && side.scope === change.scope;
          });
          if (sidesHere && rec.state === 'void' && rec.reason === 'changed' && rec.decided_at === change.at) {
            this.updateQuestion(q.id, { state: 'waiting', reason: q.reason, decided_at: null });
          }
        }
      }
      const undone: TidyChange = { ...change, undone_at: at, undone_by: input.by, undone_said: said };
      this.writeTidyChanges(all.map((c) => (c.id === change.id ? undone : c)));
      this.markLivingPagesDirtyForIds([...change.from, ...change.to], at);
      return { change: undone, restored, left: change.from.length - restored.length, combined_stays: combinedStays };
    })();
    return result;
  }

  private undoSetAside(change: TidyChange, at: string, by: 'chat' | 'owner'): string[] {
    const restored: string[] = [];
    change.from.forEach((id, i) => {
      const original = this.rowById(id);
      const marked = this.rowById(change.to[i] ?? '');
      if (original === null || marked === null || original.superseded_by !== marked.id) return;
      if (marked.forgotten_at === null && marked.superseded_at === null) {
        if (original.forgotten_at !== null) return;
        this.db.prepare('UPDATE memories SET superseded_at = NULL, superseded_by = NULL WHERE id = ?').run(original.id);
        this.db.prepare('UPDATE memories SET superseded_at = ?, superseded_by = ? WHERE id = ?').run(at, original.id, marked.id);
        restored.push(original.id);
        return;
      }
      const head = this.ownHead(marked.id);
      if (head === null || head.forgotten_at !== null || head.superseded_at !== null) return;
      // Moved since: that collection may be outside the app's grant, so only the user's own button follows it there.
      if (by === 'chat' && head.scope !== change.scope) return;
      // Edited or confirmed since: the newest text stays and only this mark goes, never one the user set.
      const mark = head.metadata?.[ARCHIVE_METADATA_KEY] as { by?: unknown } | undefined;
      if (mark?.by !== 'chat') return;
      restored.push(this.supersedeEntry(head, {}, 'owner', null, {}, [ARCHIVE_METADATA_KEY]).id);
    });
    return restored;
  }

  private undoRetired(change: TidyChange): string[] {
    const survivor = change.to[0];
    const restored: string[] = [];
    for (const id of change.from) {
      const row = this.rowById(id);
      if (row === null || row.forgotten_at !== null || row.superseded_by !== survivor) continue;
      this.db.prepare('UPDATE memories SET superseded_at = NULL, superseded_by = NULL WHERE id = ?').run(id);
      restored.push(id);
    }
    return restored;
  }

  /**
   * What a Cloud forget of `id` reaches through cleanups: the same memory under
   * its set-aside and put-back ids, and every combined text made from it, step
   * after step. An edited text is another memory. Null when nothing is left to ask.
   */
  forgetReach(id: string): ForgetReach | null {
    this.assertOpen();
    const row = this.rowById(id);
    if (row === null || row.forgotten_at !== null) return null;
    const changes = this.tidyChanges().filter((c) => c.state === 'applied');
    let touched = false;
    const versions = (start: MemoryEntry): MemoryEntry[] => {
      const found = new Map<string, MemoryEntry>([[start.id, start]]);
      const queue = [start];
      for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
        const next: string[] = [];
        for (const c of changes) {
          if (c.kind !== 'set_aside') continue;
          c.from.forEach((from, i) => {
            if (from === at.id && c.to[i] !== undefined) next.push(c.to[i]!);
            if (c.to[i] === at.id) next.push(from);
          });
        }
        if (next.length > 0) touched = true;
        const own = at.superseded_by === null ? null : this.rowById(at.superseded_by);
        if (own !== null && own.created_at === at.superseded_at && own.valid_from === at.valid_from) next.push(own.id);
        for (const nextId of next) {
          const entry = found.has(nextId) ? null : this.rowById(nextId);
          if (entry === null || entry.forgotten_at !== null || entry.content !== start.content || entry.scope !== start.scope) continue;
          if (entry.metadata != null && Object.hasOwn(entry.metadata, CONSOLIDATION_METADATA_KEY)) continue;
          found.set(entry.id, entry);
          queue.push(entry);
        }
      }
      return [...found.values()];
    };
    const erase = new Map<string, MemoryEntry>(versions(row).map((e) => [e.id, e]));
    const undo = new Set<string>();
    const combined = new Map<string, MemoryEntry>();
    const walked = new Set<string>(erase.keys());
    let frontier = [...erase.keys()];
    while (frontier.length > 0) {
      const here = new Set(frontier);
      frontier = [];
      for (const c of changes) {
        if (c.kind === 'set_aside' || !c.from.some((from) => here.has(from))) continue;
        touched = true;
        if (c.kind !== 'combine') continue;
        if (c.undone_at === null) undo.add(c.id);
        const text = this.rowById(c.to[0] ?? '');
        if (text === null || text.forgotten_at !== null) continue;
        for (const version of versions(text)) {
          if (walked.has(version.id)) continue;
          walked.add(version.id);
          frontier.push(version.id);
          // A combined text the user confirmed is theirs now; it stays, as an edited one does.
          if (confirmationLevel(version.metadata) < 2) combined.set(version.id, version);
        }
      }
    }
    if (!touched && row.superseded_at !== null && !changes.some((c) => c.to.includes(id))) return null;
    return {
      shown: row,
      rows: [...erase.keys()],
      combined: [...combined.keys()],
      undo: changes.flatMap((c) => (undo.has(c.id) ? [c.id] : [])),
      combined_live: [...combined.values()].find((e) => e.superseded_at === null) ?? null,
    };
  }

  /**
   * The user's yes to a Cloud forget: combined texts that held the memory are
   * undone, newest first, so the other memories in them return, then every row
   * reached is forgotten. False when nothing was left to forget.
   */
  forgetReached(id: string): boolean {
    const reach = this.forgetReach(id);
    if (reach === null) return false;
    this.db.transaction(() => {
      for (const change of reach.undo) {
        try {
          this.undoTidy(change, { by: 'owner' });
        } catch (err) {
          // Nothing of that change can come back; the forget still stands.
          if (!(err instanceof TidyRefusedError)) throw err;
        }
      }
      for (const row of [...reach.combined, ...reach.rows]) this.forget(row, { actor: 'owner' });
    })();
    return true;
  }

  /**
   * At a pull: the cleanups a Cloud app reported, in order, every rule checked
   * again against this vault's own rows. Nothing waits for a yes: a record is
   * applied, refused (and listed), or left on the connector by the daily cap.
   * The caller saves, pushes the result, then acknowledges `acks`.
   */
  takeInCloudTidies(records: readonly CloudTidyIn[], ctx: CloudAnswerContext): CloudTidyTakeIn {
    this.assertOpen();
    const now = ctx.now ?? new Date();
    const byServerId = this.rowsByServerId();
    return this.db.transaction((): CloudTidyTakeIn => {
      const out: CloudTidyTakeIn = { acks: [], applied: 0, refused: 0, undone: 0, undo_refused: 0, deferred: 0, wrote: this.repairTidyDay(now) };
      const undoneHere = new Set(records.flatMap((r) => (r.kind === 'undo' ? [r.of] : [])));
      for (const rec of records) {
        const known = this.tidyChanges().find((c) => c.cloud_id === rec.record_id);
        if (rec.kind === 'apply') {
          const outcome = known !== undefined ? 'known' : this.takeInTidy(rec, ctx, byServerId, now);
          if (outcome === 'applied' || outcome === 'refused') {
            out[outcome] += 1;
            out.wrote = true;
          }
          if (outcome === 'deferred' && !undoneHere.has(rec.record_id)) out.deferred += 1;
          else out.acks.push(rec.record_id);
          continue;
        }
        const target = this.tidyChanges().find((c) => c.cloud_id === rec.of);
        // The undo is about the collection its change is in, whatever scope the record claims.
        if (target !== undefined && target.state === 'applied' && target.undone_at === null && this.sharedScopes().includes(target.scope)) {
          try {
            this.undoTidy(target.id, { by: 'chat', said: rec.said, now });
            out.undone += 1;
            out.wrote = true;
          } catch (err) {
            if (!(err instanceof TidyRefusedError)) throw err;
            this.refuseCloudUndo(rec, target, err.message, now, out);
          }
        } else if (target !== undefined && target.state === 'applied' && target.undone_at === null) {
          this.refuseCloudUndo(rec, target, 'its collection is not shared any more', now, out);
        }
        out.acks.push(rec.record_id);
      }
      return out;
    })();
  }

  /** A Cloud Undo the Mac cannot do is listed with its reason, once per change and reason. */
  private refuseCloudUndo(rec: Extract<CloudTidyIn, { kind: 'undo' }>, target: TidyChange, why: string, now: Date, out: CloudTidyTakeIn): void {
    if (this.tidyChanges().some((c) => c.undo_of === target.id && c.refused === why)) return;
    let said = '';
    try {
      said = tidySaid(rec.said);
    } catch (err) {
      if (!(err instanceof TidyRefusedError)) throw err;
    }
    this.addTidyChange({
      id: `tdy_${randomBytes(8, this.platform.crypto).toString('hex')}`,
      at: now.toISOString(),
      kind: target.kind,
      scope: target.scope,
      app: `connector:${tameOneLine(typeof rec.app === 'string' ? rec.app : '', 200) || 'a Cloud app'}`,
      said,
      reason: '',
      state: 'refused',
      refused: why,
      from: [],
      to: [],
      questions: [],
      cloud_id: rec.record_id,
      undone_at: null,
      undone_by: null,
      undone_said: null,
      undo_of: target.id,
    });
    out.undo_refused += 1;
    out.wrote = true;
  }

  /**
   * True for a text a pull must not fold a new save into: it is set aside here,
   * or a cleanup in this pull retires it, so folding would lose the save.
   */
  tidyTakesAway(records: readonly CloudTidyIn[]): (entry: MemoryEntry) => boolean {
    const going = new Set<string>();
    for (const rec of records) {
      if (rec.kind !== 'apply') continue;
      const changed = [rec.item.ids, rec.item.retire].flatMap((ids): unknown[] => (Array.isArray(ids) ? ids : []));
      for (const id of changed) {
        if (typeof id === 'string' && Object.hasOwn(rec.hashes, id.trim())) going.add(`${rec.scope}\n${rec.hashes[id.trim()]}`);
      }
    }
    return (entry) => isMarkedArchive(entry.metadata) || (going.size > 0 && going.has(`${entry.scope}\n${blake2bHex(entry.content, this.platform.crypto)}`));
  }

  private takeInTidy(
    rec: Extract<CloudTidyIn, { kind: 'apply' }>,
    ctx: CloudAnswerContext,
    byServerId: ReadonlyMap<string, string>,
    now: Date,
  ): 'applied' | 'refused' | 'deferred' {
    const app = tameOneLine(typeof rec.app === 'string' ? rec.app : '', 200) || 'a Cloud app';
    let said = '';
    let shape: TidyShape | null = null;
    const refuse = (why: string): 'refused' => {
      const kind = shape?.kind ?? 'set_aside';
      this.addTidyChange({
        id: `tdy_${randomBytes(8, this.platform.crypto).toString('hex')}`,
        at: now.toISOString(),
        kind,
        scope: flatLine(String(rec.scope)).slice(0, 256),
        app,
        said,
        reason: shape?.reason ?? '',
        state: 'refused',
        refused: why,
        from: [],
        to: [],
        questions: [],
        cloud_id: rec.record_id,
        undone_at: null,
        undone_by: null,
        undone_said: null,
      });
      return 'refused';
    };
    try {
      said = tidySaid(rec.said);
      shape = tidyShape(rec.item, false);
    } catch (err) {
      if (!(err instanceof TidyRefusedError)) throw err;
      return refuse(err.message);
    }
    const share = this.sharedScopeRows().find((r) => r.scope === rec.scope);
    if (share === undefined) return refuse('its collection is not shared any more');
    if (Number.isNaN(Date.parse(rec.at)) || (share.shared_at !== null && Date.parse(share.shared_at) > Date.parse(rec.at))) {
      return refuse('its collection was shared again after it was made');
    }
    const forgotten = new Set(this.forgottenConnectorIds());
    const rows = new Map<string, MemoryEntry>();
    for (const id of shape.keep === null ? shape.changed : [shape.keep, ...shape.changed]) {
      const mapped = forgotten.has(id) ? null : this.mapConnectorId(id, ctx, byServerId);
      const head = mapped === null ? null : this.ownHead(mapped);
      if (head === null || head.forgotten_at !== null || head.superseded_at !== null) return refuse('one of its memories is gone');
      if (head.scope !== rec.scope) return refuse('one of its memories moved to another collection');
      if (!Object.hasOwn(rec.hashes, id) || rec.hashes[id] !== blake2bHex(head.content, this.platform.crypto)) return refuse('one of its memories changed since');
      rows.set(id, head);
    }
    if (new Set([...rows.values()].map((row) => row.id)).size !== rows.size) return refuse('two of its memories are one memory here');
    const changed = shape.changed.map((id) => rows.get(id)!);
    const keep = shape.keep === null ? null : rows.get(shape.keep)!;
    const problem = this.tidyProblem(shape, changed, keep, rec.alone === true, false);
    if (problem !== null) return refuse(problem);
    if (changed.length > this.tidyRoom(now)) return 'deferred';
    const checked = shape;
    this.db.transaction(() =>
      this.writeTidy(checked, changed, keep, {
        app: `connector:${app}`,
        said,
        sourceModel: null,
        metadata: { connector: { app } },
        cloudId: rec.record_id,
        now,
      }),
    )();
    return 'applied';
  }

  /**
   * The pair states a push carries for the connector's note (section 8):
   * Shared collections only, no words, no ids. One line per pair and state,
   * newest pairs first, within the connector's limit. Null on a vault
   * without the table.
   */
  answerStatesForPush(scopes: readonly string[]): { pair_key: string; state: string; at: string }[] | null {
    this.assertOpen();
    if (!this.hasQuestions()) return null;
    const shared = new Set(scopes);
    const byPair = new Map<string, Map<string, string>>();
    for (const r of this.questionRecords()) {
      if (r.kind !== 'pair' || r.pair_key === null || r.state === 'void' || r.reason === 'unmapped' || !shared.has(r.scope)) continue;
      const at = r.decided_at ?? r.applied_at ?? r.answered_at;
      const states = byPair.get(r.pair_key) ?? new Map<string, string>();
      if ((states.get(r.state) ?? '') < at) states.set(r.state, at);
      byPair.set(r.pair_key, states);
    }
    const newest = (states: Map<string, string>) => [...states.values()].reduce((a, b) => (a > b ? a : b));
    const pairs = [...byPair].sort(([, x], [, y]) => newest(y).localeCompare(newest(x)));
    const out: { pair_key: string; state: string; at: string }[] = [];
    for (const [pair_key, states] of pairs) {
      if (out.length + states.size > ANSWER_STATES_PUSH_MAX) break;
      for (const [state, at] of states) out.push({ pair_key, state, at });
    }
    return out;
  }

  /** A live memory by its exact id, inside the caller's grant. */
  private liveReadable(id: string, allowedScopes?: string[]): MemoryEntry {
    const row = typeof id === 'string' ? this.rowById(id.trim()) : null;
    if (row === null || row.forgotten_at !== null || row.superseded_at !== null) throw new AnswerRefusedError(NOT_LIVE);
    if (allowedScopes !== undefined && !allowedScopes.includes(row.scope)) throw new AnswerRefusedError(NOT_LIVE);
    return row;
  }

  /**
   * ADR 0092 section 9: re-saves the live head of `id` without its mark, by an
   * owner write. Refuses unless the mark is `expected`; with `question`, only
   * the mark that answer wrote.
   */
  removeMark(id: string, expected: 'chat' | 'user', question?: string): MemoryEntry {
    this.assertOpen();
    const head = this.liveHead(this.rowById(id.trim())?.id ?? this.resolveEditable(id).id);
    if (head === null || head.forgotten_at !== null) throw new UndoAnswerError('the memory was forgotten');
    const mark = head.metadata?.[CONFIRMED_METADATA_KEY] as { by?: unknown; question?: unknown } | undefined;
    if (typeof mark !== 'object' || mark === null || mark.by !== expected) {
      throw new UndoAnswerError(expected === 'chat' ? 'this memory has no chat mark' : 'this memory is not confirmed by you');
    }
    if (question !== undefined && mark.question !== undefined && mark.question !== question) {
      throw new UndoAnswerError('a later answer marked this memory');
    }
    const next = this.db.transaction(() => this.supersedeEntry(head, {}, 'owner', null, {}, [CONFIRMED_METADATA_KEY]))();
    // ADR 0094: a matching record of one fact to confirm is undone with its mark.
    if (this.hasQuestions()) {
      this.db
        .prepare("UPDATE questions SET state = 'undone', decided_at = ? WHERE kind = 'confirm' AND state = 'applied' AND first_id = ?")
        .run(new Date().toISOString(), head.id);
    }
    return next;
  }

  /**
   * ADR 0092 section 9: reverses what an accepted answer wrote. The retired
   * memory comes back with its id, text, dates and source; the mark goes. Once
   * undone, no later answer about the pair settles in chat.
   */
  undoAnswer(recordId: string): QuestionRecord {
    this.assertOpen();
    this.requireQuestions();
    const rec = this.questionById(recordId);
    if (rec.state !== 'applied' && rec.state !== 'both') throw new UndoAnswerError('it was not accepted');
    return this.db.transaction((): QuestionRecord => {
      const applied = rec.applied;
      if (rec.state === 'applied' && applied !== null) {
        // Reading through to the survivor would take the user's mark off another memory.
        if ([applied.winner_new, ...applied.marked].some((id) => id !== null && this.tidyRetired(id))) {
          throw new UndoAnswerError('a cleanup replaced the memory it marked; undo that cleanup first');
        }
        const winnerNew = applied.winner_new;
        if (winnerNew !== null && applied.retired.length > 0) {
          const head = this.liveHead(winnerNew);
          // Bringing the old memory back would undo the user's own forget.
          if (head === null || head.forgotten_at !== null) throw new UndoAnswerError('the memory that replaced it was forgotten');
          for (const retired of applied.retired) {
            const row = this.rowById(retired);
            // A retired memory forgotten since stays forgotten; the mark still goes.
            if (row === null || row.forgotten_at !== null) continue;
            if (row.superseded_by !== winnerNew) throw new UndoAnswerError('it was changed since');
            this.clearReplaced(retired, winnerNew);
          }
          if (applied.mark_written) this.removeMarkIfThere(winnerNew, applied.mark, rec.id);
        }
        for (const marked of applied.marked) this.removeMarkIfThere(marked, 'user', rec.id);
      }
      const decided = new Date().toISOString();
      this.updateQuestion(rec.id, { state: 'undone', decided_at: decided });
      return { ...rec, state: 'undone', decided_at: decided };
    })();
  }

  /** True when a cleanup still in effect replaced this memory by another one. */
  private tidyRetired(id: string): boolean {
    const head = this.ownHead(id);
    if (head === null || head.superseded_by === null) return false;
    return this.tidyChanges().some((c) => c.state === 'applied' && c.kind !== 'set_aside' && c.undone_at === null && c.from.includes(head.id) && c.to[0] === head.superseded_by);
  }

  /** An app's edit already dropped a chat mark: then there is nothing to remove. */
  private removeMarkIfThere(id: string, mark: 'chat' | 'user', question: string): void {
    const head = this.ownHead(id);
    const current = head?.metadata?.[CONFIRMED_METADATA_KEY] as { by?: unknown; question?: unknown } | undefined;
    if (head === null || head.forgotten_at !== null || head.superseded_at !== null || typeof current !== 'object' || current === null) return;
    if (current.by !== mark) return;
    if (mark === 'chat' && current.question !== question) return;
    this.removeMark(head.id, mark);
  }

  /** ADR 0092 section 1: returned pairs that already have a record, by id and fixed words, for the note. */
  answeredAmong(entries: readonly MemoryEntry[]): { first: string; second: string; phrase: NotePhrase }[] {
    if (entries.length < 2 || !this.hasQuestions()) return [];
    const byKey = new Map<string, QuestionRecord[]>();
    for (const r of this.questionRecords()) {
      if (r.pair_key === null || r.state === 'void' || r.reason === 'unmapped') continue;
      byKey.set(r.pair_key, [...(byKey.get(r.pair_key) ?? []), r]);
    }
    if (byKey.size === 0) return [];
    const out: { first: string; second: string; phrase: NotePhrase }[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        const a = entries[i]!;
        const b = entries[j]!;
        if (a.scope !== b.scope) continue;
        const records = byKey.get(pairKey(a.scope, a.content, b.content, this.platform.crypto));
        const phrase = records === undefined ? null : notePhraseFor(records);
        if (phrase !== null) out.push({ first: a.id, second: b.id, phrase });
      }
    }
    return out;
  }

  /** ADR 0092 section 11: waiting pairs whose two sides still reach two live memories. */
  waitingQuestions(): WaitingQuestion[] {
    const out: WaitingQuestion[] = [];
    for (const record of this.questionRecords()) {
      if (record.kind !== 'pair' || record.state !== 'waiting' || record.reason === 'unmapped' || record.second_id === null) continue;
      const first = this.liveHead(record.first_id);
      const second = this.liveHead(record.second_id);
      if (first === null || second === null || first.forgotten_at !== null || second.forgotten_at !== null || first.id === second.id) continue;
      out.push({ record, first, second });
    }
    return out;
  }

  /**
   * The phone's Yes on a waiting answer: applied with the user's own mark. For
   * "both" each memory gets it; for "neither" the saved right fact gets it and
   * both memories are retired.
   */
  applyWaitingAnswer(recordId: string, expected?: { first: string; second: string }): QuestionRecord {
    this.assertOpen();
    this.requireQuestions();
    const rec = this.questionById(recordId);
    const item = this.waitingQuestions().find((w) => w.record.id === rec.id);
    if (item === undefined) throw new UndoAnswerError('it was decided or changed since');
    if (expected !== undefined && (item.first.id !== expected.first || item.second.id !== expected.second)) {
      throw new UndoAnswerError('it was changed since');
    }
    return this.db.transaction((): QuestionRecord => {
      const at = new Date().toISOString();
      let applied: QuestionApplied;
      const state: QuestionRecord['state'] = 'applied';
      const confirmFresh = (row: MemoryEntry): MemoryEntry => (isConfirmed(row.metadata) ? row : this.confirmMemory(row.id));
      if (rec.answer === 'both') {
        const marked: string[] = [];
        for (const side of [item.first, item.second]) {
          const after = confirmFresh(side);
          if (after.id !== side.id) marked.push(after.id);
        }
        applied = { mark: 'user', mark_written: false, retired: [], winner: null, winner_new: null, marked };
      } else if (rec.answer === 'neither') {
        const fact = rec.correct_id === null ? null : this.liveHead(rec.correct_id);
        if (fact === null || fact.forgotten_at !== null) throw new UndoAnswerError('the right fact it saved was forgotten');
        const after = confirmFresh(fact);
        for (const side of [item.first, item.second]) this.markReplaced(side.id, after.id);
        applied = { mark: 'user', mark_written: after.id !== fact.id, retired: [item.first.id, item.second.id], winner: fact.id, winner_new: after.id, marked: [] };
      } else {
        const winner = rec.answer === 'first' ? item.first : item.second;
        const loser = rec.answer === 'first' ? item.second : item.first;
        const after = confirmFresh(winner);
        this.markReplaced(loser.id, after.id);
        // A mark the user gave before stays when this is undone.
        applied = { mark: 'user', mark_written: after.id !== winner.id, retired: [loser.id], winner: winner.id, winner_new: after.id, marked: [] };
      }
      this.updateQuestion(rec.id, { state, applied, applied_at: at, decided_at: at });
      // Each other waiting report on this pair is settled by this Yes.
      if (rec.pair_key !== null) {
        this.db
          .prepare("UPDATE questions SET state = 'declined', decided_at = ? WHERE pair_key = ? AND state = 'waiting' AND reason IS NOT 'unmapped' AND id != ?")
          .run(at, rec.pair_key, rec.id);
      }
      return { ...rec, state, applied, applied_at: at, decided_at: at };
    })();
  }

  /** The phone's No on a waiting answer: no memory changes. */
  declineAnswer(recordId: string): QuestionRecord {
    this.assertOpen();
    this.requireQuestions();
    const rec = this.questionById(recordId);
    if (rec.state !== 'waiting') throw new UndoAnswerError('it was decided since');
    const at = new Date().toISOString();
    this.updateQuestion(rec.id, { state: 'declined', decided_at: at });
    return { ...rec, state: 'declined', decided_at: at };
  }

  /**
   * ADR 0084 D4/D7: the user vouches for a memory. Supersedes it with the same
   * content plus the confirmed marker; a no-op if it is already confirmed.
   * Only the app and CLI call this; no agent tool reaches it.
   */
  confirmMemory(idOrPrefix: string): MemoryEntry {
    this.assertOpen();
    const old = this.resolveEditable(idOrPrefix);
    if (isConfirmed(old.metadata)) return old;
    if (isLiveProjectDocument(old)) throw new Error('A project document cannot be confirmed; confirm the facts in it as separate memories.');
    if (isLiveLivingPageDoc(old)) throw new Error(LIVING_PAGE_CONFIRM_MESSAGE);
    if (isLivingPageProposal(old)) throw new Error(LIVING_PAGE_CONFIRM_MESSAGE);
    return this.supersedeEntry(old, {}, 'owner', { [CONFIRMED_METADATA_KEY]: { by: 'user', at: new Date().toISOString() } });
  }

  /**
   * ADR 0084 D3: marks old project paperwork saved as an ordinary memory (such
   * as Decisions moved out of a full project document) so search skips it.
   * The row stays readable by id and in exports. CLI and app only.
   */
  markArchive(idOrPrefix: string): MemoryEntry {
    this.assertOpen();
    const old = this.resolveEditable(idOrPrefix);
    if (isMarkedArchive(old.metadata)) return old;
    return this.supersedeEntry(old, {}, 'owner', { [ARCHIVE_METADATA_KEY]: { by: 'user', at: new Date().toISOString() } });
  }

  /** Atomic revision-bound project update used by the legacy local project tool. */
  updateProject(request: ProjectUpdateRequest, options: WriteActorOptions, allowedScopes?: string[]): ProjectView {
    this.assertOpen();
    return this.writeProject(request, writeActor(options), allowedScopes, null).current;
  }

  /**
   * ADR 0063: writes whole document text as the new head, bound to the head
   * the caller read, with the same supersede guard as updateProject. The
   * connector down-sync and "take theirs" use it for a cloud document, and
   * restoreProjectRevision for an old revision. `expected_revision: null`
   * creates, and refuses when a head already exists.
   */
  replaceProjectContent(request: ProjectReplaceRequest, options: WriteActorOptions, allowedScopes?: string[]): ProjectView {
    this.assertOpen();
    const actor = writeActor(options);
    let scope: string;
    try { scope = projectScope(request.project); } catch { throw new ProjectHandoffError('invalid_request', 'Project slug is invalid.'); }
    if (allowedScopes !== undefined && !allowedScopes.includes(scope)) throw new ProjectHandoffError('scope_denied', 'Project scope is outside this connection grant.');
    if (typeof request.content !== 'string' || request.content.trim().length === 0) throw new ProjectHandoffError('invalid_request', 'Project document must not be empty.');
    if (request.writer !== undefined) validateProjectWriter(request.writer);
    this.autoCompaction = null;
    let auto: AutoCompaction | null = null;
    this.db.transaction(() => {
      const heads = this.list({ type: 'working', scope, allowedScopes });
      if (heads.length > 1) throw new ProjectHandoffError('project_conflict', 'Project has multiple current documents.');
      const old = heads[0] ?? null;
      if (old === null && request.expected_revision !== null) throw new ProjectHandoffError('stale_project', 'Project changed after it was read.');
      if (old !== null && request.expected_revision !== old.id) {
        let current: ProjectView | undefined;
        try { current = getProjectView(this, request.project, allowedScopes); } catch { /* report without it */ }
        throw new ProjectHandoffError('stale_project', 'Project changed after it was read.', current);
      }
      const problem = projectDocProblem(request.content);
      if (problem !== null) throw new ProjectHandoffError('invalid_request', problem);
      if (actor === 'agent') agentRule(() => assertAgentWriteKeepsPasses(old?.content ?? null, request.content));
      const now = new Date().toISOString();
      const built: Record<string, unknown> = old?.metadata ? (JSON.parse(JSON.stringify(old.metadata)) as Record<string, unknown>) : {};
      for (const key of [PROJECT_HANDOFF_METADATA_KEY, PROJECT_PROVENANCE_METADATA_KEY, PROJECT_RESTORE_METADATA_KEY, 'connector']) delete built[key];
      Object.assign(built, request.metadata ?? {});
      if (request.writer !== undefined) built[PROJECT_PROVENANCE_METADATA_KEY] = projectProvenanceBlock(request.writer, now);
      const head = this.makeProjectEntry('working', request.content, scope, request.source, Object.keys(built).length === 0 ? null : built, this.getMeta('chain_head'), now);
      this.prepareEntryInsert().run(this.entryParams(head));
      if (old) {
        const changed = this.db.prepare('UPDATE memories SET superseded_at=?, superseded_by=? WHERE id=? AND forgotten_at IS NULL AND superseded_at IS NULL').run(now, head.id, old.id).changes;
        if (changed !== 1) throw new ProjectHandoffError('stale_project', 'Project changed before the update could be applied.');
        auto = this.autoCompactScope(scope);
      }
      this.setMeta('chain_head', head.entry_hash);
      // A document the reader cannot parse must not become the head; this rolls the write back.
      getProjectView(this, request.project, allowedScopes);
    })();
    this.finishAutoCompaction(auto);
    return getProjectView(this, request.project, allowedScopes, { history: true });
  }

  /**
   * ADR 0063 D4: writes a superseded revision's exact text back as a new
   * head. Refuses a stale head, the current head, and a revision whose text
   * compaction blanked. The Log is not edited, so the restore is exact.
   */
  restoreProjectRevision(request: { project: string; revision: string; expected_revision: string; writer?: ProjectWriter }, allowedScopes?: string[]): ProjectView {
    this.assertOpen();
    let scope: string;
    try { scope = projectScope(request.project); } catch { throw new ProjectHandoffError('invalid_request', 'Project slug is invalid.'); }
    const row = this.list({ scope, type: 'working', includeSuperseded: true, includeForgotten: true, allowedScopes }).find((e) => e.id === request.revision);
    if (!row) throw new ProjectHandoffError('not_found', 'That version of the project was not found.');
    if (row.forgotten_at !== null) throw new ProjectHandoffError('not_found', PROJECT_RESTORE_BLANKED_MESSAGE);
    if (row.superseded_at === null) throw new ProjectHandoffError('invalid_request', 'That version is already the current document.');
    // Restore is the user's action on the desktop or in the CLI; it may undo a pass (ADR 0065 Decision 3).
    return this.replaceProjectContent({
      project: request.project,
      expected_revision: request.expected_revision,
      content: row.content,
      source: 'northkeep:project-restore',
      metadata: { [PROJECT_RESTORE_METADATA_KEY]: { from_revision: row.id } },
      ...(request.writer !== undefined ? { writer: request.writer } : {}),
    }, { actor: 'owner' }, allowedScopes);
  }

  // ---- ADR 0101: Living Pages ----

  private allLiveLivingPages(allowedScopes?: string[]): Array<{ entry: MemoryEntry; meta: LivingPageMeta }> {
    const out: Array<{ entry: MemoryEntry; meta: LivingPageMeta }> = [];
    for (const entry of this.list({ type: 'working', allowedScopes })) {
      if (isProjectScope(entry.scope)) continue;
      const meta = extractLivingPageMeta(entry);
      if (meta !== null) out.push({ entry, meta });
    }
    return out;
  }

  private citationStatusFor(ids: readonly string[]): LivingPageCitationStatus[] {
    const stmt = this.db.prepare('SELECT id, superseded_at, forgotten_at FROM memories WHERE id = ?');
    return ids.map((id) => {
      const row = stmt.get(id) as { id: string; superseded_at: string | null; forgotten_at: string | null } | undefined;
      if (!row) return { id, status: 'missing' };
      if (row.forgotten_at !== null) return { id, status: 'forgotten' };
      if (row.superseded_at !== null) return { id, status: 'superseded' };
      return { id, status: 'live' };
    });
  }

  private buildLivingPageView(
    entry: MemoryEntry,
    meta: LivingPageMeta,
    revisions?: LivingPageRevisionSummary[],
  ): LivingPageView {
    const doc = parseLivingPageDoc(entry.content);
    return {
      key: meta.key,
      kind: meta.kind,
      slug: meta.slug,
      title: meta.title,
      entity_kind: meta.entity_kind,
      scope: entry.scope,
      revision: entry.id,
      content: entry.content,
      sections: doc.sections,
      dirty: meta.dirty_since !== null || meta.needs_rebuild,
      dirty_since: meta.dirty_since,
      needs_rebuild: meta.needs_rebuild,
      user_edited_at: meta.user_edited_at,
      last_compiled_at: meta.last_compiled_at,
      cited_ids: meta.cited_ids,
      compiler: meta.compiler,
      updated_at: entry.created_at,
      citation_status: this.citationStatusFor(meta.cited_ids),
      ...(revisions ? { revisions } : {}),
    };
  }

  private livingPageRevisionsFor(scope: string, pageKey: string, allowedScopes?: string[]): LivingPageRevisionSummary[] {
    const rows = this.list({ scope, type: 'working', includeSuperseded: true, includeForgotten: false, allowedScopes });
    const out: LivingPageRevisionSummary[] = [];
    for (const row of rows) {
      const meta = extractLivingPageMeta(row);
      if (meta === null || meta.key !== pageKey) continue;
      out.push({
        revision: row.id,
        created_at: row.created_at,
        source: row.source,
        needs_rebuild: meta.needs_rebuild,
        dirty_since: meta.dirty_since,
        user_edited_at: meta.user_edited_at,
        compiler: meta.compiler,
      });
    }
    return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  listLivingPages(options: ListLivingPagesOptions = {}): ListLivingPagesResult {
    this.assertOpen();
    if (options.scope !== undefined && isProjectScope(options.scope)) {
      throw new LivingPageError('invalid_request', 'Project scopes contain project documents, not Living Pages. Use project_list or project_get.');
    }
    if (options.scope !== undefined && !scopeAllowed(options.scope, options.allowedScopes)) {
      throw new LivingPageError('scope_denied', `Scope "${options.scope}" is outside this connection grant.`);
    }
    const items = this.allLiveLivingPages(options.allowedScopes)
      .filter(({ entry, meta }) => {
        if (options.kind !== undefined && meta.kind !== options.kind) return false;
        if (options.scope !== undefined && entry.scope !== options.scope) return false;
        if (options.staleOnly === true && meta.dirty_since === null && !meta.needs_rebuild) return false;
        return true;
      })
      .map(({ entry, meta }) => toLivingPageSummary(entry, meta))
      .sort((a, b) =>
        b.updated_at.localeCompare(a.updated_at) ||
        a.scope.localeCompare(b.scope) ||
        a.key.localeCompare(b.key),
      );
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    let start = 0;
    if (options.cursor !== undefined && options.cursor !== '') {
      const idx = items.findIndex((p) => `${p.scope}\0${p.key}` === options.cursor || p.revision === options.cursor);
      start = idx === -1 ? items.length : idx + 1;
    }
    const slice = items.slice(start, start + limit);
    const last = slice[slice.length - 1];
    const nextCursor = start + slice.length < items.length && last ? `${last.scope}\0${last.key}` : null;
    return { pages: slice, next_cursor: nextCursor, total: items.length };
  }

  getLivingPage(input: { key: string; scope?: string }, options: GetLivingPageOptions = {}): LivingPageView {
    this.assertOpen();
    const parsedKey = parseLivingPageKey(input.key);
    if (!parsedKey) {
      throw new LivingPageError('invalid_request', `Invalid Living Page key "${input.key}".`);
    }
    const targetScope = input.scope?.trim() || options.scope?.trim();
    if (targetScope !== undefined && isProjectScope(targetScope)) {
      throw new LivingPageError('invalid_request', 'Project scopes contain project documents, not Living Pages. Use project_get.');
    }
    if (targetScope !== undefined && !scopeAllowed(targetScope, options.allowedScopes)) {
      throw new LivingPageError('scope_denied', `Scope "${targetScope}" is outside this connection grant.`);
    }

    const matches = this.allLiveLivingPages(options.allowedScopes).filter(({ entry, meta }) =>
      meta.key === parsedKey.key && (targetScope === undefined || entry.scope === targetScope),
    );
    if (matches.length === 0) {
      throw new LivingPageError('not_found', `No Living Page found for "${parsedKey.key}".`);
    }
    const scopes = [...new Set(matches.map((m) => m.entry.scope))];
    if (scopes.length > 1) {
      throw new LivingPageError(
        'page_conflict',
        `Multiple collections hold Living Page "${parsedKey.key}" (${scopes.join(', ')}). Pass scope to select one.`,
      );
    }
    if (matches.length > 1) {
      throw new LivingPageError('page_conflict', `Living Page "${parsedKey.key}" has multiple current heads.`);
    }
    const resolvedScope = scopes[0]!;
    const head = matches[0]!;

    if (options.revision !== undefined) {
      const revRows = this.list({
        scope: resolvedScope,
        type: 'working',
        includeSuperseded: true,
        includeForgotten: true,
        allowedScopes: options.allowedScopes,
      });
      const rev = revRows.find((r) => r.id === options.revision);
      if (!rev) throw new LivingPageError('not_found', `Revision "${options.revision}" was not found for "${parsedKey.key}".`);
      if (rev.forgotten_at !== null) throw new LivingPageError('not_found', PROJECT_RESTORE_BLANKED_MESSAGE);
      const revMeta = extractLivingPageMeta(rev);
      if (!revMeta || revMeta.key !== parsedKey.key) {
        throw new LivingPageError('not_found', `Revision "${options.revision}" does not belong to "${parsedKey.key}".`);
      }
      return this.buildLivingPageView(rev, revMeta);
    }

    const revisions = options.history ? this.livingPageRevisionsFor(resolvedScope, parsedKey.key, options.allowedScopes) : undefined;
    return this.buildLivingPageView(head.entry, head.meta, revisions);
  }

  updateLivingPage(input: UpdateLivingPageInput, allowedScopes?: string[]): LivingPageView {
    this.assertOpen();
    const parsedKey = parseLivingPageKey(input.key);
    if (!parsedKey) throw new LivingPageError('invalid_request', `Invalid Living Page key "${input.key}".`);
    const scope = (input.scope?.trim() || 'personal');
    if (isProjectScope(scope)) {
      throw new LivingPageError('invalid_request', 'Living Pages live inside collection scopes (personal, work, client:*), never project:* scopes.');
    }
    if (!scopeAllowed(scope, allowedScopes)) {
      throw new LivingPageError('scope_denied', `Scope "${scope}" is outside this connection grant.`);
    }
    const tamedTitle = tamePageTitle(input.title);
    if (!tamedTitle) throw new LivingPageError('invalid_request', 'Living Page title must not be empty.');
    const nowIso = (input.now ?? new Date()).toISOString();

    let nextContent = input.content;
    if (nextContent === undefined && input.sections === undefined) {
      throw new LivingPageError('invalid_request', 'Provide Living Page content or sections to update.');
    }

    this.autoCompaction = null;
    let auto: AutoCompaction | null = null;
    this.db.transaction(() => {
      const matches = this.allLiveLivingPages(allowedScopes).filter(({ entry, meta }) =>
        entry.scope === scope && meta.key === parsedKey.key,
      );
      if (matches.length > 1) {
        throw new LivingPageError('page_conflict', `Living Page "${parsedKey.key}" has multiple current heads.`);
      }
      const current = matches[0] ?? null;
      if (current === null && input.expectedRevision !== null) {
        throw new LivingPageError('stale_page', `Living Page "${parsedKey.key}" does not exist yet or changed.`);
      }
      if (current !== null && input.expectedRevision !== current.entry.id) {
        throw new LivingPageError(
          'stale_page',
          `Living Page "${parsedKey.key}" changed after it was read.`,
          this.buildLivingPageView(current.entry, current.meta),
        );
      }

      if (nextContent === undefined && input.sections !== undefined) {
        const baseDoc = current ? parseLivingPageDoc(current.entry.content) : { preamble: '', sections: [] };
        nextContent = serializeLivingPageDoc(mergeLivingPageSections(baseDoc, input.sections));
      }
      let citedIds: string[];
      try {
        citedIds = validateLivingPageContent(nextContent!);
      } catch (err) {
        throw new LivingPageError('invalid_request', err instanceof Error ? err.message : String(err));
      }

      if (this.sharedScopes().includes(scope)) {
        const tooLarge = sharedEntryTooLargeMessage(scope, nextContent!, { isLivingPage: true });
        if (tooLarge !== null) throw new LivingPageError('invalid_request', tooLarge);
      }

      const liveConfirmed = new Set<string>();
      const confRows = this.db
        .prepare("SELECT id, metadata FROM memories WHERE scope = ? AND forgotten_at IS NULL AND superseded_at IS NULL AND metadata IS NOT NULL")
        .all(scope) as Array<{ id: string; metadata: string }>;
      for (const r of confRows) {
        try {
          if (confirmationLevel(JSON.parse(r.metadata) as Record<string, unknown>) === 2) liveConfirmed.add(r.id);
        } catch { /* ignore */ }
      }

      assertLivingPageAuthorityPreserved({
        actor: input.actor,
        oldContent: current?.entry.content ?? null,
        oldMeta: current?.meta ?? null,
        newContent: nextContent!,
        newCitedIds: citedIds,
        liveConfirmedIdsInScope: liveConfirmed,
      });

      const nextMeta = parseLivingPageMeta({
        version: 1,
        key: parsedKey.key,
        kind: parsedKey.kind,
        slug: parsedKey.slug,
        title: tamedTitle,
        entity_kind: input.entityKind !== undefined ? input.entityKind : (current?.meta.entity_kind ?? null),
        last_compiled_at: nowIso,
        dirty_since: null,
        needs_rebuild: false,
        user_edited_at: input.actor === 'owner' ? nowIso : (current?.meta.user_edited_at ?? null),
        cited_ids: citedIds,
        compiler: input.compiler !== undefined ? input.compiler : (current?.meta.compiler ?? null),
      });
      if (!nextMeta) throw new LivingPageError('invalid_request', 'Invalid Living Page metadata.');

      const built: Record<string, unknown> = current?.entry.metadata
        ? (JSON.parse(JSON.stringify(current.entry.metadata)) as Record<string, unknown>)
        : {};
      delete built.connector;
      built.page = nextMeta;

      const head = this.makeProjectEntry(
        'working',
        nextContent!,
        scope,
        input.source?.trim() || (input.actor === 'owner' ? 'northkeep:page-edit' : 'mcp'),
        built,
        this.getMeta('chain_head'),
        nowIso,
      );
      this.prepareEntryInsert().run(this.entryParams(head));
      if (current) {
        const changed = this.db
          .prepare('UPDATE memories SET superseded_at=?, superseded_by=? WHERE id=? AND forgotten_at IS NULL AND superseded_at IS NULL')
          .run(nowIso, head.id, current.entry.id).changes;
        if (changed !== 1) throw new LivingPageError('stale_page', `Living Page "${parsedKey.key}" changed before the save could complete.`);
        auto = this.autoCompactLivingPage(scope, parsedKey.key, nowIso);
      }
      this.clearDeletedLivingPage(scope, parsedKey.key);
      this.setMeta('chain_head', head.entry_hash);
    })();
    this.finishAutoCompaction(auto);
    return this.getLivingPage({ key: parsedKey.key, scope }, { allowedScopes, history: true });
  }

  replaceLivingPageContent(
    input: {
      key: string;
      scope: string;
      content: string;
      page: LivingPageMeta;
      expectedRevision: string | null;
      source: string;
      metadata?: Record<string, unknown>;
    },
    allowedScopes?: string[],
  ): LivingPageView {
    this.assertOpen();
    const parsedKey = parseLivingPageKey(input.key);
    const meta = parseLivingPageMeta(input.page);
    if (!parsedKey || !meta || meta.key !== parsedKey.key) {
      throw new LivingPageError('invalid_request', 'Living Page key or metadata is invalid.');
    }
    if (isProjectScope(input.scope)) {
      throw new LivingPageError('invalid_request', 'Living Pages cannot live in project:* scopes.');
    }
    if (!scopeAllowed(input.scope, allowedScopes)) {
      throw new LivingPageError('scope_denied', `Scope "${input.scope}" is outside this connection grant.`);
    }
    if (typeof input.content !== 'string' || input.content.trim().length === 0) {
      throw new LivingPageError('invalid_request', 'Living Page content must not be empty.');
    }
    if (input.content.length > 16384) {
      throw new LivingPageError('invalid_request', 'Living Page content exceeds 16384 characters.');
    }
    this.autoCompaction = null;
    let auto: AutoCompaction | null = null;
    this.db.transaction(() => {
      const matches = this.allLiveLivingPages(allowedScopes).filter(({ entry, meta: m }) =>
        entry.scope === input.scope && m.key === parsedKey.key,
      );
      if (matches.length > 1) throw new LivingPageError('page_conflict', `Living Page "${parsedKey.key}" has multiple current heads.`);
      const current = matches[0] ?? null;
      if (current === null && input.expectedRevision !== null) {
        throw new LivingPageError('stale_page', `Living Page "${parsedKey.key}" changed after it was read.`);
      }
      if (current !== null && input.expectedRevision !== current.entry.id) {
        throw new LivingPageError(
          'stale_page',
          `Living Page "${parsedKey.key}" changed after it was read.`,
          this.buildLivingPageView(current.entry, current.meta),
        );
      }
      const nowIso = new Date().toISOString();
      const built: Record<string, unknown> = current?.entry.metadata
        ? (JSON.parse(JSON.stringify(current.entry.metadata)) as Record<string, unknown>)
        : {};
      delete built.connector;
      Object.assign(built, input.metadata ?? {});
      built.page = meta;
      const head = this.makeProjectEntry('working', input.content, input.scope, input.source, built, this.getMeta('chain_head'), nowIso);
      this.prepareEntryInsert().run(this.entryParams(head));
      if (current) {
        const changed = this.db
          .prepare('UPDATE memories SET superseded_at=?, superseded_by=? WHERE id=? AND forgotten_at IS NULL AND superseded_at IS NULL')
          .run(nowIso, head.id, current.entry.id).changes;
        if (changed !== 1) throw new LivingPageError('stale_page', `Living Page "${parsedKey.key}" changed before the update could be applied.`);
        auto = this.autoCompactLivingPage(input.scope, parsedKey.key, nowIso);
      }
      this.clearDeletedLivingPage(input.scope, parsedKey.key);
      this.setMeta('chain_head', head.entry_hash);
    })();
    this.finishAutoCompaction(auto);
    return this.getLivingPage({ key: parsedKey.key, scope: input.scope }, { allowedScopes, history: true });
  }

  // ---- ADR 0105: Agent-as-Gardener refresh proposals ----

  private toProposalView(entry: MemoryEntry, meta: LivingPageProposalMeta): LivingPageProposalView {
    return {
      id: entry.id,
      key: meta.key,
      scope: meta.scope,
      title: meta.title,
      entity_kind: meta.entity_kind,
      base_revision: meta.base_revision,
      content: entry.content,
      summary: meta.summary,
      cited_ids: meta.cited_ids,
      proposed_by: meta.proposed_by,
      proposed_at: meta.proposed_at,
    };
  }

  proposeLivingPageRefresh(input: ProposeLivingPageRefreshInput, allowedScopes?: string[]): LivingPageProposalView {
    this.assertOpen();
    const parsedKey = parseLivingPageKey(input.key);
    if (!parsedKey) throw new LivingPageError('invalid_request', `Invalid Living Page key "${input.key}".`);
    const scope = input.scope?.trim() || 'personal';
    if (isProjectScope(scope)) {
      throw new LivingPageError('invalid_request', 'Living Pages live inside collection scopes (personal, work, client:*), never project:* scopes.');
    }
    if (!scopeAllowed(scope, allowedScopes)) {
      throw new LivingPageError('scope_denied', `Scope "${scope}" is outside this connection grant.`);
    }
    const tamedTitle = tamePageTitle(input.title);
    if (!tamedTitle) throw new LivingPageError('invalid_request', 'Living Page title must not be empty.');
    const tamedSummary = tameOneLine(input.summary ?? '', LIVING_PAGE_PROPOSAL_SUMMARY_MAX);
    if (!tamedSummary) throw new LivingPageError('invalid_request', 'Proposal summary must not be empty.');

    let citedIds: string[];
    try {
      citedIds = validateLivingPageContent(input.content);
    } catch (err) {
      throw new LivingPageError('invalid_request', err instanceof Error ? err.message : String(err));
    }

    if (this.sharedScopes().includes(scope)) {
      const tooLarge = sharedEntryTooLargeMessage(scope, input.content, { isLivingPage: true });
      if (tooLarge !== null) throw new LivingPageError('invalid_request', tooLarge);
    }

    const nowIso = (input.now ?? new Date()).toISOString();
    const proposedBy = tameOneLine(input.proposedBy ?? 'agent', 80) || 'agent';

    let created!: MemoryEntry;
    let proposalMeta!: LivingPageProposalMeta;

    this.db.transaction(() => {
      const matches = this.allLiveLivingPages(allowedScopes).filter(({ entry, meta }) =>
        entry.scope === scope && meta.key === parsedKey.key,
      );
      if (matches.length > 1) {
        throw new LivingPageError('page_conflict', `Living Page "${parsedKey.key}" has multiple current heads.`);
      }
      const current = matches[0] ?? null;
      if (current === null && input.expectedRevision !== null) {
        throw new LivingPageError('stale_page', `Living Page "${parsedKey.key}" does not exist yet or changed.`);
      }
      if (current !== null && input.expectedRevision !== current.entry.id) {
        throw new LivingPageError(
          'stale_page',
          `Living Page "${parsedKey.key}" changed after it was read.`,
          this.buildLivingPageView(current.entry, current.meta),
        );
      }

      const liveConfirmed = new Set<string>();
      const confRows = this.db
        .prepare("SELECT id, metadata FROM memories WHERE scope = ? AND forgotten_at IS NULL AND superseded_at IS NULL AND metadata IS NOT NULL")
        .all(scope) as Array<{ id: string; metadata: string }>;
      for (const r of confRows) {
        try {
          if (confirmationLevel(JSON.parse(r.metadata) as Record<string, unknown>) === 2) liveConfirmed.add(r.id);
        } catch { /* ignore */ }
      }

      assertLivingPageAuthorityPreserved({
        actor: 'agent',
        oldContent: current?.entry.content ?? null,
        oldMeta: current?.meta ?? null,
        newContent: input.content,
        newCitedIds: citedIds,
        liveConfirmedIdsInScope: liveConfirmed,
      });

      const meta = parseLivingPageProposalMeta({
        version: 1,
        key: parsedKey.key,
        scope,
        title: tamedTitle,
        entity_kind: input.entityKind !== undefined ? input.entityKind : (current?.meta.entity_kind ?? null),
        base_revision: current ? current.entry.id : null,
        summary: tamedSummary,
        cited_ids: citedIds,
        proposed_by: proposedBy,
        proposed_at: nowIso,
      });
      if (!meta) throw new LivingPageError('invalid_request', 'Invalid Living Page proposal metadata.');
      proposalMeta = meta;

      const priorProposals = this.list({ scope, type: 'working', allowedScopes }).filter((row) => {
        const pm = extractLivingPageProposalMeta(row);
        return pm !== null && pm.key === parsedKey.key;
      });

      const head = this.makeProjectEntry(
        'working',
        input.content,
        scope,
        input.source?.trim() || 'mcp:proposal',
        { page_proposal: meta },
        this.getMeta('chain_head'),
        nowIso,
      );
      this.prepareEntryInsert().run(this.entryParams(head));
      this.setMeta('chain_head', head.entry_hash);

      for (const prior of priorProposals) {
        this.db
          .prepare('UPDATE memories SET superseded_at=?, superseded_by=? WHERE id=? AND forgotten_at IS NULL AND superseded_at IS NULL')
          .run(nowIso, head.id, prior.id);
      }
      created = head;
    })();

    return this.toProposalView(created, proposalMeta);
  }

  listLivingPageProposals(options: ListLivingPageProposalsOptions = {}): LivingPageProposalView[] {
    this.assertOpen();
    if (options.scope !== undefined && isProjectScope(options.scope)) {
      throw new LivingPageError('invalid_request', 'Project scopes contain project documents, not Living Page proposals.');
    }
    const out: LivingPageProposalView[] = [];
    for (const entry of this.list({ scope: options.scope, type: 'working', allowedScopes: options.allowedScopes })) {
      if (isProjectScope(entry.scope)) continue;
      const meta = extractLivingPageProposalMeta(entry);
      if (meta === null) continue;
      if (options.key !== undefined && meta.key !== options.key) continue;
      out.push(this.toProposalView(entry, meta));
    }
    out.sort((a, b) => b.proposed_at.localeCompare(a.proposed_at));
    return out;
  }

  acceptLivingPageProposal(proposalId: string, allowedScopes?: string[]): LivingPageView {
    this.assertOpen();
    const row = this.getEntry(proposalId);
    if (!row || row.forgotten_at !== null || row.superseded_at !== null) {
      throw new LivingPageError('not_found', `Proposal "${proposalId}" was not found or is no longer active.`);
    }
    if (!scopeAllowed(row.scope, allowedScopes)) {
      throw new LivingPageError('scope_denied', `Scope "${row.scope}" is outside this connection grant.`);
    }
    const meta = extractLivingPageProposalMeta(row);
    if (meta === null) {
      throw new LivingPageError('invalid_request', `Memory "${proposalId}" is not a Living Page proposal.`);
    }
    const saved = this.updateLivingPage(
      {
        key: meta.key,
        scope: meta.scope,
        title: meta.title,
        content: row.content,
        entityKind: meta.entity_kind,
        expectedRevision: meta.base_revision,
        actor: 'owner',
        source: 'northkeep:proposal-accept',
        compiler: meta.proposed_by,
      },
      allowedScopes,
    );
    const nowIso = new Date().toISOString();
    this.db
      .prepare('UPDATE memories SET content = ?, metadata = NULL, forgotten_at = ? WHERE id = ? AND forgotten_at IS NULL')
      .run('', nowIso, row.id);
    return saved;
  }

  dismissLivingPageProposal(proposalId: string, allowedScopes?: string[]): { dismissed: boolean; id: string } {
    this.assertOpen();
    const row = this.getEntry(proposalId);
    if (!row || row.forgotten_at !== null || row.superseded_at !== null) {
      throw new LivingPageError('not_found', `Proposal "${proposalId}" was not found or is no longer active.`);
    }
    if (!scopeAllowed(row.scope, allowedScopes)) {
      throw new LivingPageError('scope_denied', `Scope "${row.scope}" is outside this connection grant.`);
    }
    const meta = extractLivingPageProposalMeta(row);
    if (meta === null) {
      throw new LivingPageError('invalid_request', `Memory "${proposalId}" is not a Living Page proposal.`);
    }
    const nowIso = new Date().toISOString();
    this.db
      .prepare('UPDATE memories SET content = ?, metadata = NULL, forgotten_at = ? WHERE id = ? AND forgotten_at IS NULL')
      .run('', nowIso, row.id);
    return { dismissed: true, id: proposalId };
  }

  buildBrainBriefData(options: { allowedScopes?: string[] } = {}): string {
    this.assertOpen();
    const allowed = options.allowedScopes;
    const disputedIds = new Set<string>();
    if (this.hasQuestions()) {
      for (const q of this.questionRecords()) {
        if (q.state !== 'waiting') continue;
        if (allowed !== undefined && !allowed.includes(q.scope)) continue;
        const h1 = this.liveHead(q.first_id);
        if (h1 && h1.forgotten_at === null) disputedIds.add(h1.id);
        const h2 = q.second_id ? this.liveHead(q.second_id) : null;
        if (h2 && h2.forgotten_at === null) disputedIds.add(h2.id);
      }
    }

    const pages = this.listLivingPages({ allowedScopes: allowed, limit: 200 }).pages;
    const meCited = new Set<string>();
    for (const p of pages) {
      if (p.kind !== 'me') continue;
      const view = this.getLivingPage({ key: p.key, scope: p.scope }, { allowedScopes: allowed });
      for (const id of view.cited_ids) meCited.add(id);
    }

    const meFacts: BrainBriefMeItem[] = [];
    const seenMe = new Set<string>();
    for (const entry of this.list({ allowedScopes: allowed })) {
      if (entry.superseded_at !== null || isProjectPaperwork(entry) || isLivingPageDoc(entry) || isLivingPageProposal(entry)) continue;
      if (entry.type !== 'identity' && !meCited.has(entry.id)) continue;
      const lvl = confirmationLevel(entry.metadata);
      const authority: BrainBriefMeItem['authority'] | null = disputedIds.has(entry.id)
        ? 'disputed'
        : lvl === 2
          ? 'confirmed_by_user'
          : lvl === 1
            ? 'confirmed_in_chat'
            : null;
      if (!authority || seenMe.has(entry.id)) continue;
      seenMe.add(entry.id);
      meFacts.push({ id: entry.id, authority, text: entry.content, scope: entry.scope });
    }

    const projects = listProjectViews(this, allowed).map((p) => ({
      slug: p.project,
      scope: p.scope,
      summary_line: p.status ?? '',
      active: true,
      updated_at: p.updated_at ?? '',
    }));

    return formatBrainBrief({
      meFacts,
      pages: pages.map((p) => ({
        key: p.key,
        kind: p.kind,
        title: p.title,
        scope: p.scope,
        summary_line: p.summary_line,
        dirty: p.dirty,
        needs_rebuild: p.needs_rebuild,
        updated_at: p.updated_at,
      })),
      projects,
    });
  }

  /** Collect all lineage ids (edits, set_aside aliases, combines) derived from `rootId`. */
  private collectForgetLineage(rootId: string): Set<string> {
    const lineage = new Set<string>([rootId]);
    const queue = [rootId];
    const backStmt = this.db.prepare('SELECT id FROM memories WHERE superseded_by = ?');
    const changes = parseTidyChanges(this.getMetaOptional(TIDY_CHANGES_KEY)).filter((c) => c.state === 'applied');
    for (let currentId = queue.shift(); currentId !== undefined; currentId = queue.shift()) {
      const cur = this.rowById(currentId);
      const push = (id: string) => {
        if (!lineage.has(id)) {
          lineage.add(id);
          queue.push(id);
        }
      };
      if (cur?.superseded_by) {
        const next = this.rowById(cur.superseded_by);
        if (next) {
          push(next.id);
        }
      }
      for (const prev of backStmt.all(currentId) as Array<{ id: string }>) {
        if (cur) {
          push(prev.id);
        }
      }
      for (const c of changes) {
        if (c.kind === 'set_aside') {
          c.from.forEach((f, i) => {
            if (f === currentId && c.to[i]) push(c.to[i]!);
            if (c.to[i] === currentId) push(f);
          });
        } else if (c.kind === 'combine' && c.from.includes(currentId) && c.to[0]) {
          push(c.to[0]);
        }
      }
    }
    return lineage;
  }

  /**
   * ADR 0101 §7.3 (W-2): scrub any live Living Page referencing forgotten ids.
   * Runs inside the caller's transaction.
   */
  private scrubLivingPagesForForgotten(lineageIds: ReadonlySet<string>, nowIso: string): AutoCompaction | null {
    if (lineageIds.size === 0) return null;
    let lastAuto: AutoCompaction | null = null;
    const rows = this.db
      .prepare("SELECT * FROM memories WHERE type = 'working' AND forgotten_at IS NULL AND superseded_at IS NULL AND metadata IS NOT NULL")
      .all() as EntryRow[];
    for (const raw of rows) {
      const entry = rowToEntry(raw);
      if (isProjectScope(entry.scope)) continue;
      const meta = extractLivingPageMeta(entry);
      if (meta === null) continue;
      const contentCited = extractCitedIds(entry.content);
      const citesAny =
        meta.cited_ids.some((id) => lineageIds.has(id)) ||
        contentCited.some((id) => lineageIds.has(id));
      if (!citesAny) continue;
      const scrubbed = scrubForgottenCitations(entry.content, meta, lineageIds, nowIso);
      if (!scrubbed.changed) continue;
      const built: Record<string, unknown> = entry.metadata
        ? (JSON.parse(JSON.stringify(entry.metadata)) as Record<string, unknown>)
        : {};
      built.page = scrubbed.page;
      const next = this.makeProjectEntry('working', scrubbed.content, entry.scope, 'northkeep:forget-scrub', built, this.getMeta('chain_head'), nowIso);
      this.prepareEntryInsert().run(this.entryParams(next));
      this.db.prepare('UPDATE memories SET superseded_at = ?, superseded_by = ? WHERE id = ?').run(nowIso, next.id, entry.id);
      this.setMeta('chain_head', next.entry_hash);
      lastAuto = this.autoCompactLivingPage(entry.scope, meta.key, nowIso) ?? lastAuto;
    }
    return lastAuto;
  }

  /** Mark any live Living Page citing any of `affectedIds` dirty for recompile. Runs inside caller tx. */
  private markLivingPagesDirtyForIds(affectedIds: readonly string[], nowIso: string): void {
    if (affectedIds.length === 0) return;
    const affected = new Set(affectedIds);
    const rows = this.db
      .prepare("SELECT * FROM memories WHERE type = 'working' AND forgotten_at IS NULL AND superseded_at IS NULL AND metadata IS NOT NULL")
      .all() as EntryRow[];
    for (const raw of rows) {
      const entry = rowToEntry(raw);
      if (isProjectScope(entry.scope)) continue;
      const meta = extractLivingPageMeta(entry);
      if (meta === null || meta.dirty_since !== null) continue;
      const contentCited = extractCitedIds(entry.content);
      if (!meta.cited_ids.some((id) => affected.has(id)) && !contentCited.some((id) => affected.has(id))) continue;
      const nextMeta: LivingPageMeta = { ...meta, dirty_since: nowIso };
      const built: Record<string, unknown> = entry.metadata
        ? (JSON.parse(JSON.stringify(entry.metadata)) as Record<string, unknown>)
        : {};
      built.page = nextMeta;
      const next = this.makeProjectEntry('working', entry.content, entry.scope, 'northkeep:page-dirty', built, this.getMeta('chain_head'), nowIso);
      this.prepareEntryInsert().run(this.entryParams(next));
      this.db.prepare('UPDATE memories SET superseded_at = ?, superseded_by = ? WHERE id = ?').run(nowIso, next.id, entry.id);
      this.setMeta('chain_head', next.entry_hash);
    }
  }

  private autoCompactLivingPage(scope: string, pageKey: string, nowIso: string): AutoCompaction | null {
    const rows = this.db
      .prepare(
        "SELECT id, content, metadata FROM memories WHERE scope = ? AND type = 'working' " +
          "AND superseded_at IS NOT NULL AND forgotten_at IS NULL AND metadata IS NOT NULL ORDER BY created_at DESC, rowid DESC",
      )
      .all(scope) as Array<{ id: string; content: string; metadata: string }>;
    const candidates: Array<{ id: string; content: string }> = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.metadata) as Record<string, unknown>;
        if (parseLivingPageMeta(parsed?.page)?.key === pageKey) {
          candidates.push({ id: row.id, content: row.content });
        }
      } catch { /* ignore */ }
    }
    const beyond = candidates.slice(PROJECT_COMPACT_DEFAULT_KEEP);
    if (beyond.length === 0) return null;
    this.blankRevisions(beyond.map((r) => r.id), nowIso);
    let bytes = 0;
    for (const r of beyond) bytes += Buffer.byteLength(r.content, 'utf8');
    return { project: pageKey, blanked: beyond.length, bytes_freed: bytes };
  }

  /**
   * True when project:<slug> holds any unforgotten row, superseded ones
   * included. Import refuses on this, not on the working document alone, so
   * archives left behind by a forgotten document are never duplicated.
   */
  projectScopeInUse(slug: string): boolean {
    this.assertOpen();
    let scope: string;
    try { scope = projectScope(slug); } catch { throw new ProjectHandoffError('invalid_request', 'Project slug is invalid.'); }
    return this.db.prepare('SELECT 1 FROM memories WHERE scope = ? AND forgotten_at IS NULL LIMIT 1').get(scope) !== undefined;
  }

  /**
   * The ids of the project's current document and every version it grew from,
   * oldest last. Empty when there is no document. A project deleted or moved
   * away and made again shares none, so data kept outside the vault can tell.
   */
  projectLineage(slug: string): string[] {
    this.assertOpen();
    const rows = this.db.prepare("SELECT id, superseded_by, superseded_at IS NULL AND forgotten_at IS NULL AS live FROM memories WHERE scope = ? AND type = 'working' ORDER BY created_at DESC, rowid DESC").all(projectScope(slug)) as Array<{ id: string; superseded_by: string | null; live: number }>;
    const before = new Map<string, string[]>();
    for (const row of rows) if (row.superseded_by !== null) before.set(row.superseded_by, [...(before.get(row.superseded_by) ?? []), row.id]);
    const line = new Set(rows.filter((row) => row.live === 1).map((row) => row.id));
    for (const id of line) for (const earlier of before.get(id) ?? []) line.add(earlier);
    return [...line];
  }

  /**
   * ADR 0053 Decision 10's write, one transaction. Never merges, so a slug
   * with any entries is refused. No provenance block: import is not a host
   * write. Archives go first so rowid order matches. Caller saves.
   */
  importProject(plan: ImportFilePlan, allowedScopes?: string[]): ProjectView {
    this.assertOpen();
    const problem = importPlanProblem(plan);
    if (problem !== null) throw new ProjectHandoffError('invalid_request', problem);
    const scope = projectScope(plan.slug);
    if (allowedScopes !== undefined && !allowedScopes.includes(scope)) throw new ProjectHandoffError('scope_denied', 'Project scope is outside this connection grant.');
    this.db.transaction(() => {
      if (this.projectScopeInUse(plan.slug)) {
        throw new ProjectHandoffError('stale_project', projectInUseMessage(plan.slug));
      }
      const now = new Date().toISOString();
      const insert = this.prepareEntryInsert();
      let chain = this.getMeta('chain_head');
      const rows: Array<[MemoryType, string, string]> = [
        ...plan.archives.map((content) => ['episodic', content, 'northkeep:project-log-archive'] as [MemoryType, string, string]),
        ...plan.overflow_parts.map((content) => ['episodic', content, 'northkeep:project-import-overflow'] as [MemoryType, string, string]),
        ['working', plan.document, PROJECT_IMPORT_SOURCE],
      ];
      for (const [type, content, source] of rows) {
        const entry = this.makeProjectEntry(type, content, scope, source, null, chain, now);
        insert.run(this.entryParams(entry));
        chain = entry.entry_hash;
      }
      this.setMeta('chain_head', chain);
    })();
    return getProjectView(this, plan.slug, allowedScopes, { history: true });
  }

  /**
   * Forgets every entry in a project's scope: the live document, its earlier
   * revisions, log archives and handoff receipts. Same tombstone semantics as
   * forget() per entry (content blanked, chain intact), inside one transaction.
   * The caller persists with one save(). Returns the number of entries forgotten.
   */
  deleteProject(project: string, allowedScopes?: string[]): number {
    this.assertOpen();
    let scope: string;
    try { scope = projectScope(project); } catch { throw new ProjectHandoffError('invalid_request', 'Project slug is invalid.'); }
    if (allowedScopes !== undefined && !allowedScopes.includes(scope)) throw new ProjectHandoffError('scope_denied', 'Project scope is outside this connection grant.');
    let count = 0;
    const forgottenIds: string[] = [];
    this.inSidecarBatchPurge = true;
    try {
      this.db.transaction(() => {
        const entries = this.list({ scope, includeSuperseded: true, allowedScopes });
        // Archives or overflow left after the document was forgotten still block import, so they must be deletable.
        if (!entries.some((e) => !e.forgotten_at)) throw new ProjectHandoffError('not_found', 'Project was not found.');
        for (const entry of entries) {
          if (entry.forgotten_at) continue;
          this.forget(entry.id, { actor: 'owner' }, allowedScopes);
          forgottenIds.push(entry.id);
          count += 1;
        }
        if (this.hasSchema06Support()) {
          this.db.prepare('DELETE FROM project_states WHERE scope = ?').run(scope);
          this.db.prepare('DELETE FROM entity_links WHERE scope = ?').run(scope);
        }
        this.bumpMutationCounter();
      })();
    } finally {
      this.inSidecarBatchPurge = false;
    }
    this.purgeSidecarSync(forgottenIds, true);
    return count;
  }

  /**
   * Blanks old superseded project revisions (ADR 0051 Decision 1). Candidates
   * are `working` rows in slug-valid project scopes that are superseded and not
   * already forgotten; the newest `keep` per scope stay, as does any revision a
   * handoff receipt on a surviving row still names, so a recent retry and the
   * current lineage keep working. Blanking uses the same tombstone UPDATE as forget(), so the hash
   * chain and the export stay valid. VACUUM releases the freed pages, without
   * which the next save() would re-serialize them. The caller persists with one
   * save().
   */
  compactProjectHistory(options: { project?: string; keep?: number; dryRun?: boolean } = {}): ProjectCompactionResult {
    this.assertOpen();
    const keep = options.keep ?? PROJECT_COMPACT_DEFAULT_KEEP;
    if (!Number.isInteger(keep) || keep < 1 || keep > PROJECT_COMPACT_MAX_KEEP) {
      throw new Error(`Keep must be a whole number between 1 and ${PROJECT_COMPACT_MAX_KEEP}.`);
    }
    const only = options.project === undefined ? null : projectScope(options.project);
    const scopes = (this.db
      .prepare("SELECT DISTINCT scope FROM memories WHERE scope LIKE 'project:%' ORDER BY scope")
      .all() as Array<{ scope: string }>)
      .map((row) => row.scope)
      .filter((scope) => parseProjectSlug(scope) !== null && (only === null || scope === only));
    if (only !== null && !scopes.includes(only)) scopes.push(only);

    const projects: ProjectCompaction[] = [];
    const doomed: string[] = [];
    for (const scope of scopes) {
      const plan = this.planScopeCompaction(scope, keep);
      doomed.push(...plan.ids);
      projects.push({
        project: parseProjectSlug(scope)!,
        candidates: plan.candidates,
        kept: plan.candidates - plan.ids.length,
        blanked: plan.ids.length,
        bytes_freed: plan.bytes,
      });
    }
    const result: ProjectCompactionResult = {
      projects,
      blanked: doomed.length,
      bytes_freed: projects.reduce((sum, p) => sum + p.bytes_freed, 0),
    };
    if (options.dryRun === true || doomed.length === 0) return result;

    // Check the chain BEFORE mutating: a vault that was already broken must
    // say so and keep its rows, so the post-VACUUM check below is meaningful.
    const before = this.verifyChain();
    if (!before.ok) throw new Error(`Nothing was compacted: this vault's chain does not verify (${before.error}).`);

    const forgottenAt = new Date().toISOString();
    this.db.transaction(() => {
      this.blankRevisions(doomed, forgottenAt);
    })();
    // VACUUM rebuilds the image so serialize() drops the freed pages. It cannot
    // run inside a transaction, hence after it.
    this.db.exec('VACUUM');
    const chain = this.verifyChain();
    if (!chain.ok) throw new Error(`Compaction was abandoned unsaved because the vault chain no longer verifies: ${chain.error}`);
    this.purgeSidecarSync(doomed, true);
    return result;
  }

  /**
   * Picks the superseded project revisions this scope may lose: everything past
   * the newest `keep`, minus any a handoff receipt on a surviving row still
   * names. Pure selection, so both the manual operation and the automatic path
   * share one rule. Only survivors' receipts count: every checkpoint names its
   * base, so letting a protected row's own receipt protect in turn would chain
   * back through the whole history and nothing would ever be blanked.
   */
  private planScopeCompaction(scope: string, keep: number): { ids: string[]; bytes: number; candidates: number } {
    const candidates = this.db
      .prepare(
        "SELECT id, content FROM memories WHERE scope = ? AND type = 'working' " +
          'AND superseded_at IS NOT NULL AND forgotten_at IS NULL ORDER BY created_at DESC, rowid DESC',
      )
      .all(scope) as Array<{ id: string; content: string }>;
    const beyond = candidates.slice(keep);
    const referenced = this.receiptReferences(scope, new Set(beyond.map((row) => row.id)));
    const blanking = beyond.filter((row) => !referenced.has(row.id));
    let bytes = 0;
    for (const row of blanking) bytes += Buffer.byteLength(row.content, 'utf8');
    return { ids: blanking.map((row) => row.id), bytes, candidates: candidates.length };
  }

  /**
   * Tombstones the named rows the way forget() does, with one exception: the
   * writer block survives the text. Who wrote a revision is the record ADR 0052
   * publishes, and compacting history must not silently delete it. Every other
   * key, the handoff receipt included, still goes. Runs in the caller's
   * transaction.
   */
  private blankRevisions(ids: string[], forgottenAt: string): void {
    if (ids.length === 0) return;
    const has06 = this.hasSchema06Support();
    const read = this.db.prepare('SELECT metadata FROM memories WHERE id = ?');
    const blank = this.db.prepare(
      has06
        ? "UPDATE memories SET content = '', metadata = ?, forgotten_at = ?, due_at = NULL, expires_at = NULL, review_after = NULL WHERE id = ?"
        : "UPDATE memories SET content = '', metadata = ?, forgotten_at = ? WHERE id = ?",
    );
    const delLinks = has06 ? this.db.prepare('DELETE FROM entity_links WHERE memory_id = ?') : null;
    for (const id of ids) {
      const row = read.get(id) as { metadata: string | null } | undefined;
      blank.run(keptProvenanceMetadata(row?.metadata ?? null), forgottenAt, id);
      delLinks?.run(id);
    }
    this.bumpMutationCounter();
  }

  /**
   * ADR 0051 Decision 4: history stays bounded at every write. Runs inside the
   * caller's transaction, and deliberately skips verifyChain, which is too slow
   * for a write path; the manual operation keeps those checks.
   */
  private autoCompactScope(scope: string): AutoCompaction | null {
    const project = parseProjectSlug(scope);
    if (project === null) return null;
    const plan = this.planScopeCompaction(scope, PROJECT_COMPACT_DEFAULT_KEEP);
    if (plan.ids.length === 0) return null;
    this.blankRevisions(plan.ids, new Date().toISOString());
    return { project, blanked: plan.ids.length, bytes_freed: plan.bytes };
  }

  /**
   * Publishes what was blanked, once the supersession has actually committed, and
   * reclaims the pages. A rolled-back write never reaches here, so the report can
   * never name rows that still hold content.
   */
  private finishAutoCompaction(report: AutoCompaction | null): void {
    if (report === null) return;
    this.autoCompaction = report;
    if (this.db.inTransaction !== true) this.db.exec('VACUUM');
  }

  /** What the last write compacted automatically, or null if it compacted nothing. */
  lastAutoCompaction(): AutoCompaction | null {
    return this.autoCompaction;
  }

  /**
   * Revision ids a handoff receipt in this scope still names (base, result,
   * archives), read only from rows outside `skip`: the rows compaction may
   * blank do not get to protect anything.
   */
  private receiptReferences(scope: string, skip: Set<string>): Set<string> {
    const referenced = new Set<string>();
    const rows = this.db
      .prepare('SELECT id, metadata FROM memories WHERE scope = ? AND metadata IS NOT NULL')
      .all(scope) as Array<{ id: string; metadata: string }>;
    for (const row of rows) {
      if (skip.has(row.id)) continue;
      let meta: unknown;
      try { meta = JSON.parse(row.metadata); } catch { continue; }
      if (!meta || typeof meta !== 'object') continue;
      const receipt = (meta as Record<string, unknown>)[PROJECT_HANDOFF_METADATA_KEY];
      if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) continue;
      const fields = receipt as Record<string, unknown>;
      for (const key of ['base_revision', 'result_id']) {
        if (typeof fields[key] === 'string') referenced.add(fields[key] as string);
      }
      if (Array.isArray(fields.archive_ids)) {
        for (const id of fields.archive_ids) if (typeof id === 'string') referenced.add(id);
      }
    }
    return referenced;
  }

  /** Atomic, idempotent checkpoint/wrap mutation. The caller persists with one save(). */
  checkpointProject(request: ProjectCheckpointRequest, options: WriteActorOptions, allowedScopes?: string[]): ProjectCheckpointResult {
    this.assertOpen();
    const actor = writeActor(options);
    let scope:string;try{scope=projectScope(request.project);}catch{throw new ProjectHandoffError('invalid_request','Project slug is invalid.');}
    if(allowedScopes!==undefined&&!allowedScopes.includes(scope))throw new ProjectHandoffError('scope_denied','Project scope is outside this connection grant.');
    if (request.vault_id !== this.getVaultId()) throw new ProjectHandoffError('invalid_request', 'Vault id does not match this vault.');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(request.operation_id)) throw new ProjectHandoffError('invalid_request', 'Operation id must be a lowercase RFC 4122 UUID.');
    if (request.mode !== 'checkpoint' && request.mode !== 'wrap') throw new ProjectHandoffError('invalid_request', 'Invalid project handoff mode.');
    if (typeof request.expected_revision !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(request.expected_revision) || typeof request.status !== 'string' || typeof request.completed !== 'string' || typeof request.next_actions !== 'string') throw new ProjectHandoffError('invalid_request','Checkpoint requires a valid revision, status, completed work, and next actions.');
    if(request.writer!==undefined)validateProjectWriter(request.writer);
    const completedProblem=projectTextProblem(request.completed,'completed',false);
    if(completedProblem!==null)throw new ProjectHandoffError('invalid_request',completedProblem);
    const evidenceProblem=projectEvidenceProblem(request);
    if(evidenceProblem!==null)throw new ProjectHandoffError('invalid_request',evidenceProblem);
    const logical = {
      vault_id: request.vault_id, project: request.project, mode: request.mode,
      expected_revision: request.expected_revision, status: request.status, completed: request.completed,
      next_actions: request.next_actions,
      ...(request.decision !== undefined ? { decision: request.decision } : {}),
      ...(request.open_questions !== undefined ? { open_questions: request.open_questions } : {}),
      ...(request.agent_detail !== undefined ? { agent_detail: request.agent_detail } : {}),
      ...(request.files !== undefined ? { files: request.files } : {}),
      ...(request.milestone_passed !== undefined ? { milestone_passed: request.milestone_passed } : {}),
      ...(request.evidence !== undefined ? { evidence: request.evidence } : {}),
    };
    const fingerprint = blake2bHex(exactCanonicalJson(logical), this.platform.crypto);
    // draft:false is derived from the mode, so replay rebuilds the same content.
    const update:ProjectUpdateRequest={project:request.project,expected_revision:request.expected_revision,status:request.status,next_actions:request.next_actions,log_entry:`${request.mode==='checkpoint'?'Checkpoint':'Wrap up'}: ${request.completed}${request.evidence!==undefined?`\n  Evidence for ${request.milestone_passed}: ${request.evidence}`:''}`,...(request.decision!==undefined?{decision:request.decision}:{}),...(request.open_questions!==undefined?{open_questions:request.open_questions}:{}),...(request.agent_detail!==undefined?{agent_detail:request.agent_detail}:{}),...(request.files!==undefined?{files:request.files}:{}),...(request.mode==='wrap'?{draft:false}:{}),...(request.writer!==undefined?{writer:request.writer}:{}),...(request.milestone_passed!==undefined?{milestone_passed:request.milestone_passed}:{})};
    const matches: Array<{entry:MemoryEntry;meta:ProjectHandoffMetadata}> = []; const copied:Array<{entry:MemoryEntry;raw:Record<string,unknown>}>=[];
    const ledgerHits:Array<{scope:string;fingerprint:string}>=[]; let malformedLedger=false;
    for (const entry of this.list({ includeForgotten:true, includeSuperseded:true, allowedScopes })) {
      if(entry.type==='working'&&entry.superseded_at===null&&entry.forgotten_at===null&&parseProjectSlug(entry.scope)!==null){
        const ledger=readProjectOperations(entry,request.operation_id);
        if(ledger.malformedCarriesId)malformedLedger=true;
        for(const record of ledger.records)if(record.operation_id===request.operation_id)ledgerHits.push({scope:entry.scope,fingerprint:record.request_fingerprint});
      }
      const raw=entry.metadata?.[PROJECT_HANDOFF_METADATA_KEY];
      if(!raw||typeof raw!=='object'||Array.isArray(raw)||(raw as Record<string,unknown>).operation_id!==request.operation_id)continue;
      if((raw as Record<string,unknown>).result_id!==entry.id){copied.push({entry,raw:raw as Record<string,unknown>});continue;}
      let meta:ProjectHandoffMetadata|null;
      try { meta=readProjectHandoffMetadata(entry); } catch { throw new ProjectHandoffError('operation_conflict','Malformed or copied project handoff receipt.'); }
      if(meta?.operation_id===request.operation_id)matches.push({entry,meta});
    }
    if (matches.length) {
      if (matches.length!==1) throw new ProjectHandoffError('operation_conflict','Ambiguous project handoff operation.');
      const {entry,meta}=matches[0]!;
      for(const copy of copied){let cursor=entry;const seen=new Set<string>();while(cursor.id!==copy.entry.id&&cursor.superseded_by){if(seen.has(cursor.id))break;seen.add(cursor.id);const next=this.getEntry(cursor.superseded_by);if(!next)break;cursor=next;}if(cursor.id!==copy.entry.id||copy.entry.scope!==entry.scope||exactCanonicalJson(copy.raw)!==exactCanonicalJson(meta))throw new ProjectHandoffError('operation_conflict','Unrelated copied project handoff receipt metadata was found.');}
      if(meta.result_id!==entry.id||meta.project!==request.project||meta.base_revision!==request.expected_revision||meta.mode!==request.mode||meta.request_fingerprint!==fingerprint)throw new ProjectHandoffError('operation_conflict','Operation id was already used for a different project request.');
      if(entry.scope!==scope||entry.type!=='working'||entry.source!=='northkeep:project-handoff'||entry.forgotten_at!==null||entry.created_at!==meta.saved_at||computeEntryHash(entry,this.platform.crypto)!==entry.entry_hash)throw new ProjectHandoffError('operation_conflict','Persisted project handoff result is invalid.');
      const base=this.getEntry(meta.base_revision);if(!base||base.scope!==scope||base.superseded_by!==entry.id||base.superseded_at!==entry.created_at)throw new ProjectHandoffError('operation_conflict','Persisted project handoff lineage is invalid.');
      // Compaction blanked the base, so the content can no longer be rebuilt and
      // checked. The save did land; say so plainly instead of reporting a mismatch.
      if(base.forgotten_at!==null){let current:ProjectView|undefined;try{current=getProjectView(this,request.project,allowedScopes);}catch{}throw new ProjectHandoffError('stale_project','This save was already applied, and the version it started from has since been compacted, so it cannot be replayed. Read the project again; send any new save with a new operation id.',current);}
      const expected=applyProjectUpdate(base.content,update,new Date(meta.saved_at));
      if(entry.content!==expected.content||new Set(meta.archive_ids).size!==meta.archive_ids.length||meta.archive_ids.length!==(expected.archives.length?1:0))throw new ProjectHandoffError('operation_conflict','Persisted project handoff content does not match its request.');
      for(const id of meta.archive_ids){const archive=this.getEntry(id);const expectedContent=formatLogArchive(request.project,expected.archives,new Date(meta.saved_at));if(!archive||archive.scope!==scope||archive.type!=='episodic'||archive.source!=='northkeep:project-log-archive'||archive.created_at!==meta.saved_at||archive.content!==expectedContent||computeEntryHash(archive,this.platform.crypto)!==archive.entry_hash)throw new ProjectHandoffError('operation_conflict','Project handoff receipt archive is invalid.');}
      const receipt={operation_id:meta.operation_id,project:meta.project,mode:meta.mode,base_revision:meta.base_revision,result_revision:meta.result_id,request_fingerprint:meta.request_fingerprint,archive_ids:[...meta.archive_ids],saved_at:meta.saved_at,local_only:true as const};
      return {receipt,current:getProjectView(this,request.project,allowedScopes),replayed:true};
    }
    // ADR 0062 Decision 3: past the receipts, the ledgers on live heads answer, then copied receipts.
    const appliedAndCompacted=():never=>{let current:ProjectView|undefined;try{current=getProjectView(this,request.project,allowedScopes);}catch{}throw new ProjectHandoffError('stale_project','This save was already applied and has since been compacted, so it cannot be replayed. Read the project again; send any new save with a new operation id.',current);};
    if(malformedLedger)throw new ProjectHandoffError('operation_conflict','Malformed project operation record.');
    if(ledgerHits.length){
      if(ledgerHits.every((hit)=>hit.scope===scope&&hit.fingerprint===fingerprint))appliedAndCompacted();
      throw new ProjectHandoffError('operation_conflict','Operation id was already used for a different project request.');
    }
    if(copied.length){
      const proven=copied.every(({entry,raw})=>{if(entry.scope!==scope||typeof raw.result_id!=='string')return false;const original=this.getEntry(raw.result_id);return original!==null&&original.scope===scope&&original.forgotten_at!==null;});
      if(!proven)throw new ProjectHandoffError('operation_conflict','Operation receipt metadata exists without its original result.');
      if(copied.every(({raw})=>raw.request_fingerprint===fingerprint))appliedAndCompacted();
      throw new ProjectHandoffError('operation_conflict','Operation id was already used for a different project request.');
    }
    return this.writeProject(update,actor,allowedScopes,{operation_id:request.operation_id,mode:request.mode,fingerprint});
  }

  private writeProject(request:ProjectUpdateRequest,actor:WriteActor,allowedScopes:string[]|undefined,handoff:{operation_id:string;mode:'checkpoint'|'wrap';fingerprint:string}|null):ProjectCheckpointResult {
    let scope:string;try{scope=projectScope(request.project);}catch{throw new ProjectHandoffError('invalid_request','Project slug is invalid.');}
    if(allowedScopes!==undefined&&!allowedScopes.includes(scope))throw new ProjectHandoffError('scope_denied','Project scope is outside this connection grant.');
    if(!Object.hasOwn(request,'expected_revision')||(request.expected_revision!==null&&(typeof request.expected_revision!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(request.expected_revision))))throw new ProjectHandoffError('invalid_request','expected_revision must be an exact revision UUID or null for creation.');
    if(request.writer!==undefined)validateProjectWriter(request.writer);
    const updateKeys=['what_why','status','next_actions','decision','log_entry','open_questions','agent_detail','files','title','draft','milestones','milestone_passed'] as const;
    if(!updateKeys.some((key)=>request[key]!==undefined))throw new ProjectHandoffError('invalid_request','Project update has no changes.');
    if(actor==='agent'&&typeof request.status==='string'){const long=projectStatusTooLongMessage(request.status);if(long!==null)throw new ProjectHandoffError('invalid_request',long);}
    let receipt!:ProjectCheckpointResult['receipt'];
    let auto:AutoCompaction|null=null;
    this.autoCompaction=null;
    this.db.transaction(()=>{
      const heads=this.list({type:'working',scope,allowedScopes});
      if(heads.length>1)throw new ProjectHandoffError('project_conflict','Project has multiple current documents.');
      const old=heads[0]??null;
      if(!old&&request.expected_revision!==null)throw new ProjectHandoffError('not_found','Project was not found.');
      if(old&&request.expected_revision!==old.id){let current:ProjectView|undefined;try{current=getProjectView(this,request.project,allowedScopes);}catch{}throw new ProjectHandoffError('stale_project','Project changed after it was read.',current);}
      if(!old&&request.expected_revision!==null)throw new ProjectHandoffError('stale_project','Project revision is stale.');
      // One clock for the text and the row, so a replay from saved_at rebuilds the same bytes.
      const now=new Date().toISOString();
      const base=old?.content??serializeProjectDoc(emptyProjectDoc()); const merged=applyProjectUpdate(base,request,new Date(now));
      const problem=projectDocProblem(merged.content); if(problem!==null)throw new ProjectHandoffError('invalid_request',problem);
      if(actor==='agent')agentRule(()=>assertAgentWriteKeepsPasses(old?.content??null,merged.content,merged.passed));
      const insert=this.prepareEntryInsert(); const archiveIds:string[]=[]; let chain=this.getMeta('chain_head');
      if(merged.archives.length){const archive=this.makeProjectEntry('episodic',formatLogArchive(request.project,merged.archives,new Date(now)),scope,'northkeep:project-log-archive',null,chain,now);insert.run(this.entryParams(archive));chain=archive.entry_hash;archiveIds.push(archive.id);}
      const resultId=uuidv4(this.platform.crypto);
      // Both reserved blocks are rebuilt from this write, never inherited.
      const built:Record<string,unknown>=old?.metadata?JSON.parse(JSON.stringify(old.metadata)) as Record<string,unknown>:{};
      delete built[PROJECT_HANDOFF_METADATA_KEY];delete built[PROJECT_PROVENANCE_METADATA_KEY];
      if(handoff){
        built[PROJECT_HANDOFF_METADATA_KEY]={version:PROJECT_HANDOFF_METADATA_VERSION,operation_id:handoff.operation_id,result_id:resultId,project:request.project,base_revision:request.expected_revision as string,mode:handoff.mode,request_fingerprint:handoff.fingerprint,archive_ids:archiveIds,saved_at:now};
        // Malformed records and a non-array ledger are dropped here (ADR 0062 Decision 6); a plain update carries the ledger as is.
        built[PROJECT_OPERATIONS_METADATA_KEY]=[...readProjectOperations({metadata:built}).records,{operation_id:handoff.operation_id,request_fingerprint:handoff.fingerprint,saved_at:now}].slice(-PROJECT_OPERATIONS_LIMIT);
      }
      if(request.writer!==undefined)built[PROJECT_PROVENANCE_METADATA_KEY]=projectProvenanceBlock(request.writer,now);
      const meta:Record<string,unknown>|null=Object.keys(built).length===0?null:built;
      const head=this.makeProjectEntry('working',merged.content,scope,handoff?'northkeep:project-handoff':'northkeep:project-update',meta,chain,now,resultId);insert.run(this.entryParams(head));
      if(old){const changed=this.db.prepare('UPDATE memories SET superseded_at=?, superseded_by=? WHERE id=? AND forgotten_at IS NULL AND superseded_at IS NULL').run(now,head.id,old.id).changes;if(changed!==1)throw new ProjectHandoffError('stale_project','Project changed before the update could be applied.');}
      if(old)auto=this.autoCompactScope(scope);
      this.setMeta('chain_head',head.entry_hash);
      receipt={operation_id:handoff?.operation_id??'',project:request.project,mode:handoff?.mode??'checkpoint',base_revision:request.expected_revision??'',result_revision:head.id,request_fingerprint:handoff?.fingerprint??'',archive_ids:archiveIds,saved_at:now,local_only:true};
    })();
    this.finishAutoCompaction(auto);
    return {receipt,current:getProjectView(this,request.project,allowedScopes),replayed:false};
  }

  private makeProjectEntry(type:MemoryType,content:string,scope:string,source:string,metadata:Record<string,unknown>|null,prevHash:string,now:string,id=uuidv4(this.platform.crypto)):MemoryEntry {
    const entry:MemoryEntry={id,type,content,scope,source,source_model:null,confidence:1,created_at:now,valid_from:now,superseded_at:null,superseded_by:null,forgotten_at:null,prev_hash:prevHash,entry_hash:'',metadata:metadata===null?null:JSON.parse(JSON.stringify(metadata)) as Record<string,unknown>};
    entry.entry_hash=computeEntryHash(entry,this.platform.crypto); return entry;
  }

  /** Atomically replaces 2-8 exact private source snapshots with one linked head. */
  consolidateMemories(request: ConsolidationRequest): ConsolidationResult {
    this.assertOpen();
    const requestHash = this.consolidationRequestHash('consolidate', request);
    const retry = this.findConsolidationOperation(request.operation_id);
    if (retry !== null) {
      if (retry.kind !== 'consolidate' || retry.requestHash !== requestHash) {
        throw new Error('Operation id was already used for a different consolidation request.');
      }
      return this.validateConsolidationRetry(retry, request);
    }
    this.assertConsolidationRequest(request);

    const now = new Date().toISOString();
    const resultId = uuidv4(this.platform.crypto);
    const result: MemoryEntry = {
      id: resultId,
      type: request.sources[0]!.type,
      content: request.content,
      scope: request.sources[0]!.scope,
      source: 'northkeep:consolidation',
      source_model: null,
      confidence: 1,
      created_at: now,
      valid_from: now,
      superseded_at: null,
      superseded_by: null,
      forgotten_at: null,
      prev_hash: this.creationPrevHashForScope(request.sources[0]!.scope),
      entry_hash: '',
      metadata: {
        [CONSOLIDATION_METADATA_KEY]: {
          version: CONSOLIDATION_METADATA_VERSION,
          kind: 'consolidate',
          operation_id: request.operation_id,
          request_hash: requestHash,
          result_id: resultId,
          source_ids: request.sources.map((source) => source.id),
          source_hashes: request.sources.map((source) => source.entry_hash),
          source_snapshot_hashes: request.sources.map((source) => this.snapshotHash(source)),
        },
      },
    };
    result.entry_hash = computeEntryHash(result, this.platform.crypto);

    const insert = this.prepareEntryInsert();
    const mark = this.db.prepare(
      `UPDATE memories SET superseded_at = ?, superseded_by = ?
       WHERE id = ? AND forgotten_at IS NULL AND superseded_at IS NULL`,
    );
    this.db.transaction(() => {
      this.assertSourcesStillApplicable(request.sources);
      insert.run(this.entryParams(result));
      for (const source of request.sources) {
        if (mark.run(now, result.id, source.id).changes !== 1) {
          throw new Error(`Memory ${source.id} changed before consolidation could be applied.`);
        }
      }
      this.setMeta('chain_head', result.entry_hash);
    })();
    return { operation_id: request.operation_id, kind: 'consolidate', result, sources: request.sources, restored_entries: [] };
  }

  /** Restores complete copies of a consolidation's historical sources atomically. */
  restoreConsolidation(request: RestoreConsolidationRequest): ConsolidationResult {
    this.assertOpen();
    const requestHash = this.consolidationRequestHash('restore', request);
    const retry = this.findConsolidationOperation(request.operation_id);
    if (retry !== null) {
      if (retry.kind !== 'restore' || retry.requestHash !== requestHash) {
        throw new Error('Operation id was already used for a different consolidation request.');
      }
      return this.validateRestoreRetry(retry, request);
    }
    this.assertOperationId(request.operation_id);
    if (request.vault_id !== this.getVaultId()) throw new Error('Vault id does not match this vault.');
    if (request.result_id !== request.expected_result.id) throw new Error('Result id does not match its snapshot.');
    const result = this.getEntry(request.result_id);
    if (!result || exactCanonicalJson(result) !== exactCanonicalJson(request.expected_result)) {
      throw new Error('Consolidated result changed after confirmation.');
    }
    const lineage = this.readConsolidationMetadata(result, 'consolidate');
    if (lineage.result_id !== result.id || result.forgotten_at !== null || result.superseded_at !== null) {
      throw new Error('Consolidated result is not an unrestored operation head.');
    }
    if (this.isScopeShared(result.scope) || result.scope.startsWith('project:')) {
      throw new Error('Consolidation restore requires a private, non-project scope.');
    }
    const sources = this.validatePersistedConsolidation(result, lineage).storedSources;
    const now = new Date().toISOString();
    const restoredIds = sources.map(() => uuidv4(this.platform.crypto));
    const restored: MemoryEntry[] = [];
    let previous = this.getMeta('chain_head');
    for (let index = 0; index < sources.length; index += 1) {
      const source = sources[index]!;
      const id = restoredIds[index]!;
      const entry: MemoryEntry = {
        id,
        type: source.type,
        content: source.content,
        scope: source.scope,
        source: RESTORED_COPY_SOURCE,
        source_model: source.source_model,
        confidence: source.confidence,
        created_at: now,
        valid_from: source.valid_from,
        superseded_at: null,
        superseded_by: null,
        forgotten_at: null,
        prev_hash: previous,
        entry_hash: '',
        metadata: this.restoredMetadata(source.metadata, {
          version: CONSOLIDATION_METADATA_VERSION,
          kind: 'restore',
          operation_id: request.operation_id,
          request_hash: requestHash,
          result_id: id,
          consolidation_result_id: result.id,
          original_id: source.id,
          source_ids: lineage.source_ids,
          restored_ids: restoredIds,
        }),
      };
      entry.entry_hash = computeEntryHash(entry, this.platform.crypto);
      restored.push(entry);
      previous = entry.entry_hash;
    }
    const insert = this.prepareEntryInsert();
    const mark = this.db.prepare(
      `UPDATE memories SET superseded_at = ?, superseded_by = ?
       WHERE id = ? AND forgotten_at IS NULL AND superseded_at IS NULL`,
    );
    this.db.transaction(() => {
      const current = this.getEntry(result.id);
      if (!current || exactCanonicalJson(current) !== exactCanonicalJson(request.expected_result)) {
        throw new Error('Consolidated result changed before restore could be applied.');
      }
      for (const source of sources) {
        const live = this.getEntry(source.id);
        if (!live || exactCanonicalJson(live) !== exactCanonicalJson(source) || computeEntryHash(live, this.platform.crypto) !== live.entry_hash || live.forgotten_at !== null || live.superseded_by !== result.id || live.superseded_at !== result.created_at) {
          throw new Error(`Consolidation source ${source.id} changed before restore could be applied.`);
        }
      }
      for (const entry of restored) insert.run(this.entryParams(entry));
      if (mark.run(now, restored[0]!.id, result.id).changes !== 1) {
        throw new Error('Consolidated result changed before restore could be applied.');
      }
      this.setMeta('chain_head', restored.at(-1)!.entry_hash);
    })();
    const updatedResult = { ...result, superseded_at: now, superseded_by: restored[0]!.id };
    return { operation_id: request.operation_id, kind: 'restore', result: updatedResult, sources, restored_entries: restored };
  }

  consolidationHistory(): ConsolidationHistoryItem[] {
    this.assertOpen();
    const entries = this.list({ includeForgotten: true, includeSuperseded: true });
    const items: ConsolidationHistoryItem[] = [];
    for (const result of entries) {
      const meta = this.tryReadConsolidationMetadata(result);
      if (!meta || meta.kind !== 'consolidate' || meta.result_id !== result.id) continue;
      const sources = this.validatePersistedConsolidation(result, meta, true).storedSources;
      const restored = entries.filter((entry) => {
        const recovery = this.tryReadConsolidationMetadata(entry);
        return recovery?.kind === 'restore' && recovery.consolidation_result_id === result.id && recovery.result_id === entry.id;
      });
      if (restored.length === meta.source_ids.length) this.validateRestoredSet(restored, meta.source_ids, result.id, true);
      items.push({
        operation_id: meta.operation_id,
        result,
        sources,
        restored_entries: restored,
        can_restore: result.forgotten_at === null && result.superseded_at === null && !result.scope.startsWith('project:') && !this.isScopeShared(result.scope) && sources.every((source) => source.forgotten_at === null && !this.isScopeShared(source.scope)),
      });
    }
    return items;
  }

  private assertConsolidationRequest(request: ConsolidationRequest): void {
    this.assertOperationId(request.operation_id);
    if (request.vault_id !== this.getVaultId()) throw new Error('Vault id does not match this vault.');
    if (request.sources.length < 2 || request.sources.length > 8) {
      throw new Error('Consolidation requires 2-8 source memories.');
    }
    if (request.content.trim().length === 0) throw new Error('Consolidated content must not be empty.');
    if (request.content.length > CONSOLIDATION_CONTENT_MAX_CHARS) {
      throw new Error(`Consolidated content exceeds ${CONSOLIDATION_CONTENT_MAX_CHARS} characters.`);
    }
    if (new TextEncoder().encode(exactCanonicalJson(request)).length > CONSOLIDATION_REQUEST_MAX_BYTES) {
      throw new Error('Consolidation request exceeds 256 KiB.');
    }
    const ids = new Set(request.sources.map((source) => source.id));
    if (ids.size !== request.sources.length) throw new Error('Consolidation sources must be unique.');
    const first = request.sources[0]!;
    if (first.scope.startsWith('project:')) throw new Error('Project memories cannot be consolidated.');
    if (this.isScopeShared(first.scope)) throw new Error('Shared memories cannot be consolidated.');
    for (const source of request.sources) {
      if (source.scope !== first.scope) throw new Error('Consolidation sources must share one scope.');
      if (source.type !== first.type) throw new Error('Consolidation sources must share one type.');
      this.assertSourceMetadataAuthentic(source);
    }
    this.assertSourcesStillApplicable(request.sources);
  }

  private assertSourcesStillApplicable(sources: MemoryEntry[]): void {
    for (const expected of sources) {
      const current = this.getEntry(expected.id);
      if (!current || exactCanonicalJson(current) !== exactCanonicalJson(expected)) {
        throw new Error(`Memory ${expected.id} changed after confirmation.`);
      }
      if (current.forgotten_at !== null || current.superseded_at !== null) {
        throw new Error(`Memory ${expected.id} is not live.`);
      }
      if (current.scope.startsWith('project:') || this.isScopeShared(current.scope)) {
        throw new Error(`Memory ${expected.id} is not in a private, non-project scope.`);
      }
    }
  }

  private consolidationRequestHash(kind: 'consolidate' | 'restore', request: ConsolidationRequest | RestoreConsolidationRequest): string {
    const exact = exactCanonicalJson({ action: kind, version: CONSOLIDATION_METADATA_VERSION, request });
    if (new TextEncoder().encode(exact).length > CONSOLIDATION_REQUEST_MAX_BYTES) {
      throw new Error('Consolidation request exceeds 256 KiB.');
    }
    return blake2bHex(
      exact,
      this.platform.crypto,
    );
  }

  private snapshotHash(entry: MemoryEntry): string {
    return blake2bHex(exactCanonicalJson(entry), this.platform.crypto);
  }

  private assertOperationId(value: string): void {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) {
      throw new Error('Operation id must be a lowercase RFC 4122 UUID.');
    }
  }

  private getEntry(id: string): MemoryEntry | null {
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as EntryRow | undefined;
    return row ? rowToEntry(row) : null;
  }

  isScopeShared(scope: string): boolean {
    const row = this.db.prepare('SELECT shared FROM scopes WHERE scope = ?').get(scope) as { shared: number } | undefined;
    return row?.shared === 1;
  }

  private prepareEntryInsert() {
    if (this.hasSchema06Support()) {
      return this.db.prepare(
        `INSERT INTO memories
         (id, type, content, scope, source, source_model, confidence, created_at,
          valid_from, superseded_at, superseded_by, forgotten_at, due_at, expires_at, review_after, prev_hash, entry_hash, metadata)
         VALUES (@id, @type, @content, @scope, @source, @source_model, @confidence,
                 @created_at, @valid_from, @superseded_at, @superseded_by, @forgotten_at,
                 @due_at, @expires_at, @review_after, @prev_hash, @entry_hash, @metadata)`,
      );
    }
    return this.db.prepare(
      `INSERT INTO memories
       (id, type, content, scope, source, source_model, confidence, created_at,
        valid_from, superseded_at, superseded_by, forgotten_at, prev_hash, entry_hash, metadata)
       VALUES (@id, @type, @content, @scope, @source, @source_model, @confidence,
               @created_at, @valid_from, @superseded_at, @superseded_by, @forgotten_at,
               @prev_hash, @entry_hash, @metadata)`,
    );
  }

  private entryParams(entry: MemoryEntry): Record<string, unknown> {
    return {
      ...entry,
      due_at: entry.due_at ?? null,
      expires_at: entry.expires_at ?? null,
      review_after: entry.review_after ?? null,
      metadata: entry.metadata === null ? null : JSON.stringify(entry.metadata),
    };
  }

  private restoredMetadata(original: Record<string, unknown> | null, recovery: Omit<RestoreMetadata, 'original_metadata'>): Record<string, unknown> {
    const metadata = original === null
      ? {}
      : (JSON.parse(JSON.stringify(original)) as Record<string, unknown>);
    metadata[CONSOLIDATION_METADATA_KEY] = { ...recovery, original_metadata: original };
    return metadata;
  }

  private assertSourceMetadataAuthentic(entry: MemoryEntry): void {
    if (!entry.metadata || !Object.hasOwn(entry.metadata, CONSOLIDATION_METADATA_KEY)) return;
    const metadata = this.tryReadConsolidationMetadata(entry);
    if (!metadata) throw new Error('Source contains malformed reserved consolidation metadata.');
    const original = this.getEntry(metadata.result_id);
    if (!original || computeEntryHash(original, this.platform.crypto) !== original.entry_hash) {
      throw new Error('Source contains unauthenticated consolidation metadata.');
    }
    const originalMetadata = this.tryReadConsolidationMetadata(original);
    if (!originalMetadata || exactCanonicalJson(originalMetadata) !== exactCanonicalJson(metadata)) {
      throw new Error('Source contains copied metadata without its recorded operation result.');
    }
    let cursor = original;
    const seen = new Set<string>();
    while (cursor.id !== entry.id) {
      if (seen.has(cursor.id) || cursor.superseded_by === null) {
        throw new Error('Source consolidation metadata is not on its recorded edit lineage.');
      }
      seen.add(cursor.id);
      const next = this.getEntry(cursor.superseded_by);
      if (!next) throw new Error('Source consolidation metadata has incomplete edit lineage.');
      cursor = next;
    }
  }

  private tryReadConsolidationMetadata(entry: MemoryEntry): CurationMetadata | null {
    const raw = entry.metadata?.[CONSOLIDATION_METADATA_KEY];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const value = raw as Record<string, unknown>;
    if (value.version !== CONSOLIDATION_METADATA_VERSION || (value.kind !== 'consolidate' && value.kind !== 'restore')) {
      throw new Error('Malformed reserved consolidation metadata.');
    }
    const strings = ['operation_id', 'request_hash', 'result_id'];
    if (strings.some((key) => typeof value[key] !== 'string')) throw new Error('Malformed reserved consolidation metadata.');
    this.assertOperationId(value.operation_id as string);
    if (!/^[0-9a-f]{64}$/.test(value.request_hash as string)) throw new Error('Malformed reserved consolidation metadata.');
    if (value.kind === 'consolidate') {
      if (!isStringArray(value.source_ids) || !isStringArray(value.source_hashes) || !isStringArray(value.source_snapshot_hashes)) {
        throw new Error('Malformed reserved consolidation metadata.');
      }
      if (value.source_ids.length < 2 || value.source_ids.length > 8 || value.source_ids.length !== value.source_hashes.length || value.source_ids.length !== value.source_snapshot_hashes.length) {
        throw new Error('Malformed reserved consolidation metadata.');
      }
      if (new Set(value.source_ids).size !== value.source_ids.length) throw new Error('Malformed reserved consolidation metadata.');
      return value as unknown as ConsolidationMetadata;
    }
    if (typeof value.consolidation_result_id !== 'string' || typeof value.original_id !== 'string' || !isStringArray(value.source_ids) || !isStringArray(value.restored_ids) || value.source_ids.length !== value.restored_ids.length || !Object.hasOwn(value, 'original_metadata') || (value.original_metadata !== null && (typeof value.original_metadata !== 'object' || Array.isArray(value.original_metadata)))) {
      throw new Error('Malformed reserved consolidation metadata.');
    }
    return value as unknown as RestoreMetadata;
  }

  private readConsolidationMetadata(entry: MemoryEntry, kind: 'consolidate'): ConsolidationMetadata;
  private readConsolidationMetadata(entry: MemoryEntry, kind: 'restore'): RestoreMetadata;
  private readConsolidationMetadata(entry: MemoryEntry, kind: CurationMetadata['kind']): CurationMetadata {
    const metadata = this.tryReadConsolidationMetadata(entry);
    if (!metadata || metadata.kind !== kind) throw new Error(`Memory ${entry.id} has no valid ${kind} lineage.`);
    if (metadata.result_id !== entry.id) throw new Error('Copied or malformed operation metadata is not an operation result.');
    if (entry.forgotten_at === null && computeEntryHash(entry, this.platform.crypto) !== entry.entry_hash) {
      throw new Error('Operation result hash is invalid.');
    }
    return metadata;
  }

  private findConsolidationOperation(operationId: string): { kind: CurationMetadata['kind']; requestHash: string; entries: MemoryEntry[] } | null {
    this.assertOperationId(operationId);
    const matches: MemoryEntry[] = [];
    let kind: CurationMetadata['kind'] | null = null;
    let requestHash: string | null = null;
    for (const entry of this.list({ includeForgotten: true, includeSuperseded: true })) {
      const metadata = this.tryReadConsolidationMetadata(entry);
      if (!metadata || metadata.operation_id !== operationId || metadata.result_id !== entry.id) continue;
      if ((kind !== null && kind !== metadata.kind) || (requestHash !== null && requestHash !== metadata.request_hash)) {
        throw new Error('Ambiguous consolidation operation metadata.');
      }
      kind = metadata.kind;
      requestHash = metadata.request_hash;
      matches.push(entry);
    }
    return kind === null ? null : { kind, requestHash: requestHash!, entries: matches };
  }

  private validateConsolidationRetry(operation: { entries: MemoryEntry[] }, request: ConsolidationRequest): ConsolidationResult {
    if (operation.entries.length !== 1) throw new Error('Malformed consolidation operation result set.');
    const result = operation.entries[0]!;
    const meta = this.readConsolidationMetadata(result, 'consolidate');
    if (meta.source_ids.join('\0') !== request.sources.map((source) => source.id).join('\0') || meta.source_snapshot_hashes.some((hash, i) => hash !== this.snapshotHash(request.sources[i]!))) {
      throw new Error('Persisted consolidation does not match the complete request.');
    }
    const sources = this.validatePersistedConsolidation(result, meta).originalSnapshots;
    if (exactCanonicalJson(sources) !== exactCanonicalJson(request.sources) || result.content !== request.content) throw new Error('Persisted consolidation result does not match the complete request.');
    return { operation_id: meta.operation_id, kind: 'consolidate', result, sources, restored_entries: [] };
  }

  private validateRestoreRetry(operation: { entries: MemoryEntry[] }, request: RestoreConsolidationRequest): ConsolidationResult {
    const firstMeta = this.readConsolidationMetadata(operation.entries[0]!, 'restore');
    this.validateRestoredSet(operation.entries, firstMeta.source_ids, firstMeta.consolidation_result_id);
    const result = this.getEntry(firstMeta.consolidation_result_id);
    if (!result || result.superseded_by !== firstMeta.restored_ids[0]) throw new Error('Persisted restore result link is invalid.');
    const expected = { ...result, superseded_at: null, superseded_by: null };
    if (request.result_id !== result.id || exactCanonicalJson(expected) !== exactCanonicalJson(request.expected_result)) {
      throw new Error('Persisted restore does not match the complete request.');
    }
    const consolidateMeta = this.readConsolidationMetadata(expected, 'consolidate');
    if (exactCanonicalJson(firstMeta.source_ids) !== exactCanonicalJson(consolidateMeta.source_ids)) throw new Error('Persisted restore source membership is invalid.');
    const sources = this.validatePersistedConsolidation(expected, consolidateMeta).storedSources;
    const byId = new Map(operation.entries.map((entry) => [entry.id, entry]));
    const restored = firstMeta.restored_ids.map((id) => byId.get(id)!);
    return { operation_id: firstMeta.operation_id, kind: 'restore', result, sources, restored_entries: restored };
  }

  private validatePersistedConsolidation(result: MemoryEntry, meta: ConsolidationMetadata, allowForgotten = false): { storedSources: MemoryEntry[]; originalSnapshots: MemoryEntry[] } {
    if (!result.metadata || Object.keys(result.metadata).length !== 1 || result.source !== 'northkeep:consolidation' || result.source_model !== null || result.confidence !== 1 || result.valid_from !== result.created_at || result.forgotten_at !== null || computeEntryHash(result, this.platform.crypto) !== result.entry_hash) {
      throw new Error('Persisted consolidation result shape is invalid.');
    }
    const storedSources = meta.source_ids.map((id, index) => {
      const source = this.getEntry(id);
      const forgottenOkay = allowForgotten && source?.forgotten_at !== null;
      if (!source || (!forgottenOkay && (source.forgotten_at !== null || computeEntryHash(source, this.platform.crypto) !== source.entry_hash)) || source.entry_hash !== meta.source_hashes[index] || source.superseded_by !== result.id || source.superseded_at !== result.created_at || source.type !== result.type || source.scope !== result.scope) {
        throw new Error('Persisted consolidation lineage is incomplete or invalid.');
      }
      return source;
    });
    const originalSnapshots = storedSources.map((source, index) => {
      const snapshot = { ...source, superseded_at: null, superseded_by: null };
      if (source.forgotten_at === null && this.snapshotHash(snapshot) !== meta.source_snapshot_hashes[index]) throw new Error('Persisted consolidation source snapshot is invalid.');
      return snapshot;
    });
    if (storedSources.every((source) => source.forgotten_at === null)) {
      const recomputed = this.consolidationRequestHash('consolidate', { vault_id: this.getVaultId(), operation_id: meta.operation_id, sources: originalSnapshots, content: result.content });
      if (recomputed !== meta.request_hash) throw new Error('Persisted consolidation request fingerprint is invalid.');
    }
    return { storedSources, originalSnapshots };
  }

  private validateRestoredSet(entries: MemoryEntry[], sourceIds: string[], consolidationResultId: string, allowSuperseded = false): void {
    if (entries.length !== sourceIds.length) throw new Error('Persisted restore result set is incomplete.');
    const first = this.readConsolidationMetadata(entries[0]!, 'restore');
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    if (new Set(sourceIds).size !== sourceIds.length || new Set(first.restored_ids).size !== first.restored_ids.length || first.restored_ids.some((id) => !byId.has(id))) {
      throw new Error('Persisted restore result set is invalid.');
    }
    const consolidationResult = this.getEntry(consolidationResultId);
    if (!consolidationResult || consolidationResult.superseded_at !== entries[0]!.created_at || consolidationResult.superseded_by !== first.restored_ids[0]) {
      throw new Error('Persisted restore result relationship is invalid.');
    }
    for (let index = 0; index < first.restored_ids.length; index += 1) {
      const entry = byId.get(first.restored_ids[index]!)!;
      const meta = this.readConsolidationMetadata(entry, 'restore');
      if (meta.operation_id !== first.operation_id || meta.request_hash !== first.request_hash || meta.consolidation_result_id !== consolidationResultId || meta.original_id !== sourceIds[index] || exactCanonicalJson(meta.restored_ids) !== exactCanonicalJson(first.restored_ids) || exactCanonicalJson(meta.source_ids) !== exactCanonicalJson(sourceIds)) {
        throw new Error('Persisted restore metadata is inconsistent.');
      }
      if (index > 0 && entry.prev_hash !== byId.get(first.restored_ids[index - 1]!)!.entry_hash) {
        throw new Error('Persisted restore insertion links are invalid.');
      }
      const original = this.getEntry(sourceIds[index]!);
      const forgottenOriginalOkay = allowSuperseded && original?.forgotten_at !== null;
      if (!original || (!forgottenOriginalOkay && (original.forgotten_at !== null || computeEntryHash(original, this.platform.crypto) !== original.entry_hash))) {
        throw new Error('Persisted restore original is missing or invalid.');
      }
      if (forgottenOriginalOkay) continue;
      const supersededOkay = allowSuperseded && entry.superseded_at !== null && entry.superseded_by !== null;
      if (entry.type !== original.type || entry.content !== original.content || entry.scope !== original.scope || entry.source !== RESTORED_COPY_SOURCE || entry.source_model !== original.source_model || entry.confidence !== original.confidence || entry.valid_from !== original.valid_from || entry.forgotten_at !== null || (!supersededOkay && (entry.superseded_at !== null || entry.superseded_by !== null)) || entry.created_at !== entries[0]!.created_at || exactCanonicalJson(meta.original_metadata) !== exactCanonicalJson(original.metadata)) {
        throw new Error('Persisted restored entry does not reproduce its original source.');
      }
      if (supersededOkay) {
        const successor = this.getEntry(entry.superseded_by!);
        if (!successor || successor.created_at !== entry.superseded_at) throw new Error('Persisted restored entry edit link is invalid.');
        this.assertSourceMetadataAuthentic(successor);
      }
      const expectedMetadata = original.metadata === null
        ? {}
        : (JSON.parse(JSON.stringify(original.metadata)) as Record<string, unknown>);
      expectedMetadata[CONSOLIDATION_METADATA_KEY] = meta;
      if (exactCanonicalJson(entry.metadata) !== exactCanonicalJson(expectedMetadata)) {
        throw new Error('Persisted restored entry metadata is invalid.');
      }
    }
    if (entries[0]!.prev_hash !== GENESIS_HASH) {
      const parent = this.db
        .prepare('SELECT id FROM memories WHERE entry_hash = ?')
        .get(entries[0]!.prev_hash) as { id: string } | undefined;
      if (!parent || byId.has(parent.id)) {
        throw new Error('Persisted restore first insertion link is invalid.');
      }
      // Verify no cycle back into the restored set.
      const visited = new Set<string>(first.restored_ids);
      let cursorHash: string | null = entries[0]!.prev_hash;
      while (cursorHash && cursorHash !== GENESIS_HASH) {
        const ancestor = this.db
          .prepare('SELECT id, prev_hash FROM memories WHERE entry_hash = ?')
          .get(cursorHash) as { id: string; prev_hash: string } | undefined;
        if (!ancestor || visited.has(ancestor.id)) {
          throw new Error('Persisted restore first insertion link is invalid.');
        }
        visited.add(ancestor.id);
        cursorHash = ancestor.prev_hash;
      }
    } else if (!this.hasSchema10Support()) {
      const predecessor = this.db.prepare(
        'SELECT entry_hash FROM memories WHERE rowid < (SELECT rowid FROM memories WHERE id = ?) ORDER BY rowid DESC LIMIT 1',
      ).get(first.restored_ids[0]) as { entry_hash: string } | undefined;
      if (predecessor) {
        throw new Error('Persisted restore first insertion link is invalid.');
      }
    }
  }

  /**
   * Resolves the single live, non-superseded entry named by a full id or an
   * unambiguous prefix, honoring the read-side scope allowlist. Same id guards
   * as forget(). Shared by the supersede-based edits (rescope, editMemory).
   */
  private resolveEditable(idOrPrefix: string, allowedScopes?: string[]): MemoryEntry {
    const prefix = idOrPrefix.trim();
    if (prefix.length < 4) {
      throw new Error('Provide at least 4 characters of the memory id.');
    }
    if (!/^[0-9a-f-]{4,36}$/i.test(prefix)) {
      throw new Error('Memory ids contain only hex characters and dashes.');
    }
    let sql =
      "SELECT * FROM memories WHERE id LIKE ? || '%' AND forgotten_at IS NULL AND superseded_at IS NULL";
    const args: string[] = [prefix];
    if (allowedScopes !== undefined) {
      if (allowedScopes.length === 0) throw new Error(`No memory found matching id "${prefix}".`);
      sql += ` AND scope IN (${allowedScopes.map(() => '?').join(', ')})`;
      args.push(...allowedScopes);
    }
    const matches = this.db.prepare(`${sql} ORDER BY rowid ASC`).all(...args) as EntryRow[];
    if (matches.length === 0) throw new Error(`No memory found matching id "${prefix}".`);
    if (matches.length > 1) {
      throw new Error(`Id prefix "${prefix}" matches ${matches.length} memories. Be more specific.`);
    }
    return rowToEntry(matches[0]!);
  }

  /**
   * Appends a replacement for `old` with `patch` applied and marks the original
   * superseded_by it — the append-only edit primitive. The chain stays valid
   * because superseded_* are excluded from the hash (like forgotten_at). Both
   * writes run in one transaction so a crash can't leave two live copies.
   */
  private supersedeEntry(
    old: MemoryEntry,
    patch: { content?: string; scope?: string; type?: MemoryType; due_at?: string | null; expires_at?: string | null; review_after?: string | null },
    actor: WriteActor = 'owner',
    addMetadata: Record<string, unknown> | null = null,
    stamp: WriterStamp = {},
    dropMetadata: readonly string[] = [],
  ): MemoryEntry {
    const has06 = this.hasSchema06Support();
    const now = new Date().toISOString();
    // ADR 0085 D1: the row an AI app writes names that app, not the first writer.
    const stamped = actor === 'agent' && stamp.source !== undefined && stamp.source.trim() !== '';
    const dueAt = patch.due_at !== undefined ? patch.due_at : (old.due_at ?? null);
    const expiresAt = patch.expires_at !== undefined ? patch.expires_at : (old.expires_at ?? null);
    const reviewAfter = patch.review_after !== undefined ? patch.review_after : (old.review_after ?? null);
    const next: MemoryEntry = {
      id: uuidv4(this.platform.crypto),
      type: patch.type ?? old.type,
      content: patch.content ?? old.content,
      scope: patch.scope ?? old.scope,
      source: stamped ? stamp.source!.trim() : old.source,
      source_model: stamped ? stamp.sourceModel ?? null : old.source_model,
      confidence: old.confidence,
      created_at: now,
      valid_from: old.valid_from,
      superseded_at: null,
      superseded_by: null,
      forgotten_at: null,
      ...(dueAt !== null ? { due_at: dueAt } : {}),
      ...(expiresAt !== null ? { expires_at: expiresAt } : {}),
      ...(reviewAfter !== null ? { review_after: reviewAfter } : {}),
      prev_hash: this.creationPrevHashForScope(patch.scope ?? old.scope),
      entry_hash: '',
      metadata:
        old.metadata == null
          ? null
          : (JSON.parse(JSON.stringify(old.metadata)) as Record<string, unknown>),
    };
    // A generic edit is not the recorded writer, so the block never carries over.
    if (next.metadata !== null && PROJECT_PROVENANCE_METADATA_KEY in next.metadata) {
      delete next.metadata[PROJECT_PROVENANCE_METADATA_KEY];
      if (Object.keys(next.metadata).length === 0) next.metadata = null;
    }
    // ADR 0084 D4: only the user can vouch for text; an agent's rewrite starts unconfirmed.
    if (actor === 'agent' && next.metadata !== null && CONFIRMED_METADATA_KEY in next.metadata) {
      delete next.metadata[CONFIRMED_METADATA_KEY];
      if (Object.keys(next.metadata).length === 0) next.metadata = null;
    }
    if (addMetadata !== null) next.metadata = { ...(next.metadata ?? {}), ...addMetadata };
    // ADR 0092 removeMark: the owner path can take a key away, not only add one.
    if (next.metadata !== null && dropMetadata.length > 0) {
      for (const key of dropMetadata) delete next.metadata[key];
      if (Object.keys(next.metadata).length === 0) next.metadata = null;
    }
    next.entry_hash = computeEntryHash(next, this.platform.crypto);
    this.autoCompaction = null;
    let auto: AutoCompaction | null = null;

    const insert = this.prepareEntryInsert();
    const markSuperseded = this.db.prepare(
      has06
        ? 'UPDATE memories SET superseded_at = ?, superseded_by = ?, due_at = NULL, expires_at = NULL, review_after = NULL WHERE id = ?'
        : 'UPDATE memories SET superseded_at = ?, superseded_by = ? WHERE id = ?',
    );
    this.db.transaction(() => {
      insert.run(this.entryParams(next));
      this.setMeta('chain_head', next.entry_hash);
      markSuperseded.run(now, next.id, old.id);
      if (has06) {
        if (isProjectPaperwork(old) || isLivingPageDoc(old) || isLivingPageProposal(old)) {
          this.db.prepare('DELETE FROM entity_links WHERE memory_id = ?').run(old.id);
        } else {
          this.db
            .prepare('UPDATE entity_links SET memory_id = ?, scope = ? WHERE memory_id = ?')
            .run(next.id, next.scope, old.id);
        }
      }
      // The superseded row keeps the old scope and type, so a project document
      // edited or moved away still leaves a revision behind in its project scope.
      if (old.type === 'working') {
        const pageMeta = extractLivingPageMeta(old);
        if (pageMeta) auto = this.autoCompactLivingPage(old.scope, pageMeta.key, now);
        else auto = this.autoCompactScope(old.scope);
      }
      this.bumpMutationCounter();
    })();
    this.finishAutoCompaction(auto);
    return next;
  }

  /**
   * Cloud Connect row ids of memories forgotten here. A forget blanks the row,
   * so without this list a pull whose acknowledgement failed could not tell a
   * forgotten memory from a new one and added it again. Kept in vault settings,
   * which older builds ignore and vault sync carries to other devices.
   */
  forgottenConnectorIds(): string[] {
    this.assertOpen();
    const raw = this.getMetaOptional(FORGOTTEN_CONNECTOR_IDS_KEY);
    if (raw === undefined) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  }

  private livingPageTombstoneTag(scope: string, pageKey: string): string {
    return blake2bHex(`nk-page-del:${this.getVaultId()}:${livingPageCompoundKey(scope, pageKey)}`);
  }

  private deletedLivingPageTags(): string[] {
    const raw = this.getMetaOptional(FORGOTTEN_LIVING_PAGES_KEY);
    if (raw === undefined) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === 'string') : [];
    } catch {
      return [];
    }
  }

  private markDeletedLivingPage(scope: string, pageKey: string): void {
    const tag = this.livingPageTombstoneTag(scope, pageKey);
    const next = this.deletedLivingPageTags().filter((t) => t !== tag);
    next.push(tag);
    this.setMeta(FORGOTTEN_LIVING_PAGES_KEY, JSON.stringify(next.slice(-FORGOTTEN_LIVING_PAGES_KEPT)));
  }

  private clearDeletedLivingPage(scope: string, pageKey: string): void {
    const tag = this.livingPageTombstoneTag(scope, pageKey);
    const current = this.deletedLivingPageTags();
    if (!current.includes(tag)) return;
    this.setMeta(FORGOTTEN_LIVING_PAGES_KEY, JSON.stringify(current.filter((t) => t !== tag)));
  }

  hasDeletedLivingPage(scope: string, pageKey: string): boolean {
    this.assertOpen();
    return this.deletedLivingPageTags().includes(this.livingPageTombstoneTag(scope, pageKey));
  }

  /** Live rows a search ranks; with skipProjectPaperwork, project documents and archives are left out (ADR 0084 D3). */
  private searchCandidates(options: RetrieveOptions): MemoryEntry[] {
    return this.list({
      type: options.type,
      scope: options.scope,
      allowedScopes: options.allowedScopes,
    }).filter((entry) => entry.superseded_at === null && !(options.skipProjectPaperwork === true && (isProjectPaperwork(entry) || isLivingPageDoc(entry) || isLivingPageProposal(entry))));
  }

  /**
   * Keyword retrieval: term overlap + recency + type priority. Honest about
   * what it is — semantic (embedding) retrieval arrives with the local-model
   * milestone. Excludes forgotten and superseded entries.
   */
  retrieve(query: string, options: RetrieveOptions = {}): ScoredEntry[] {
    this.assertOpen();
    const limit = options.limit ?? 8;
    const queryTerms = searchTerms(query);
    if (queryTerms.size === 0) return [];
    const rows = this.searchCandidates(options).map((entry) => ({ entry, entryTerms: searchTerms(entry.content) }));
    const weights = wordWeights(queryTerms, rows.map((row) => row.entryTerms));
    const now = Date.now();
    const scored: ScoredEntry[] = [];
    for (const { entry, entryTerms } of rows) {
      const match = keywordMatch(weights, entry, entryTerms);
      if (match === 0) continue;
      scored.push({ entry, score: match * bonusFactor(entry, now) });
    }
    scored.sort((a, b) => compareSearchResults(a, b, now));
    return scored.slice(0, limit);
  }

  /**
   * Semantic retrieval: ranks by *meaning* using local embeddings, blended with
   * the same keyword/recency/type signal as retrieve(). Additive and
   * graceful-degrading — if `embedder` is unreachable (or the query can't be
   * embedded) it returns the exact keyword result and reports mode 'keyword'
   * with semanticAvailable=false, so a caller/UI can say "semantic unavailable
   * — using keyword" (invariant #6). NEVER throws out: any embedding failure is
   * caught and downgraded to keyword.
   *
   * This is a separate async method rather than a `semantic` flag on retrieve()
   * because retrieve() is synchronous and part of the stable surface (converse,
   * existing tests) — embedding requires awaiting the loopback Ollama call.
   *
   * Embeddings are DISPOSABLE CACHE (invariant #4): computed lazily, held in
   * this handle's RAM only (ADR 0067), never saved or exported, safe to drop
   * (clearEmbeddingCache) and regenerate. They never touch any entry hash or the provenance chain.
   */
  async retrieveSemantic(
    query: string,
    embedder: Embedder,
    options: RetrieveOptions = {},
  ): Promise<SemanticRetrieval> {
    this.assertOpen();
    // Always compute the keyword baseline first: it's our guaranteed fallback
    // and never worse than what retrieve() would have returned on its own.
    const keyword = this.retrieve(query, options);
    const queryTerms = searchTerms(query);
    if (queryTerms.size === 0) {
      // Empty or stopword-only query — retrieve() already returns []; nothing to embed.
      return { results: keyword, mode: 'keyword', semanticAvailable: false, reason: 'empty query' };
    }
    let queryVec: Float32Array;
    try {
      const raw = await embedder.embed(query);
      if (!Array.isArray(raw) || raw.length === 0) {
        return {
          results: keyword,
          mode: 'keyword',
          semanticAvailable: false,
          reason: 'embedder returned an empty vector',
        };
      }
      queryVec = Float32Array.from(raw);
    } catch (err) {
      return {
        results: keyword,
        mode: 'keyword',
        semanticAvailable: false,
        reason: errText(err),
      };
    }
    try {
      const results = await this.semanticRank(queryTerms, queryVec, embedder, options);
      return { results, mode: 'semantic', semanticAvailable: true };
    } catch (err) {
      // A candidate embedding failed partway through — degrade loudly, don't throw.
      return {
        results: keyword,
        mode: 'keyword',
        semanticAvailable: false,
        reason: `semantic ranking failed: ${errText(err)}`,
      };
    }
  }

  /** Cosine-blended scoring over the candidate set. Assumes the query vector is
   * in hand; may throw if a candidate embedding can't be produced (the caller
   * turns that into a keyword fallback). */
  private async semanticRank(
    queryTerms: Set<string>,
    queryVec: Float32Array,
    embedder: Embedder,
    options: RetrieveOptions,
  ): Promise<ScoredEntry[]> {
    const limit = options.limit ?? 8;
    const rows = this.searchCandidates(options).map((entry) => ({ entry, entryTerms: searchTerms(entry.content) }));
    const weights = wordWeights(queryTerms, rows.map((row) => row.entryTerms));
    const now = Date.now();
    const dim = queryVec.length;
    const scored: ScoredEntry[] = [];
    const weak: ScoredEntry[] = [];
    for (const { entry, entryTerms } of rows) {
      let vec = this.getCachedEmbedding(entry.id, embedder.model, dim);
      if (vec === null) {
        const raw = await embedder.embed(entry.content);
        vec = Float32Array.from(raw);
        this.putCachedEmbedding(entry.id, embedder.model, vec);
      }
      const sem = Math.max(0, cosineSimilarity(queryVec, vec));
      // Keyword component: the same match as retrieve(), which may be 0 here
      // (a purely-semantic hit like "car" ~ "vehicle" contributes via `sem`).
      const match = keywordMatch(weights, entry, entryTerms);
      // Relevance gate: keep an entry only if it shares a keyword OR is
      // genuinely close in meaning, so a query that matches nothing doesn't
      // drag in unrelated filler.
      if (match === 0 && sem < SEMANTIC_FLOOR) {
        if (options.showWeak === true) weak.push({ entry, score: sem, weak: true });
        continue;
      }
      scored.push({ entry, score: (SEMANTIC_WEIGHT * sem + match) * bonusFactor(entry, now) });
    }
    scored.sort((a, b) => compareSearchResults(a, b, now));
    weak.sort((a, b) => b.score - a.score);
    return [...scored, ...weak].slice(0, limit);
  }

  /** Word ranking over the query and the app's help. Age is left out here: with this many words
   * nearly every row matches something, and old notes would never be picked. */
  private helpedRank(terms: ReadonlySet<string>, candidates: readonly MemoryEntry[]): MemoryEntry[] {
    const rows = candidates.map((entry) => ({ entry, entryTerms: searchTerms(entry.content) }));
    const weights = wordWeights(terms, rows.map((row) => row.entryTerms));
    const now = Date.now();
    return rows
      .map(({ entry, entryTerms }) => ({ entry, score: keywordMatch(weights, entry, entryTerms) * bonusFactor(entry, now) }))
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((row) => row.entry);
  }

  /** A connected app's search (ADR 0112): today's order and a word ranking over the app's guesses take turns. */
  async searchForApp(query: string, embedder: Embedder, options: AppSearchOptions): Promise<AppSearch> {
    this.assertOpen();
    const { type, scope, allowedScopes, help } = options;
    const candidates = this.searchCandidates({ type, scope, allowedScopes, skipProjectPaperwork: true });
    const byId = candidates.find((entry) => entry.id === query.trim());
    if (byId) return { results: [byId], whole: new Set([byId.id]), searched: candidates.length, rest: null, mode: 'keyword' };
    const today = await this.retrieveSemantic(query, embedder, {
      type, scope, allowedScopes, skipProjectPaperwork: true, showWeak: true, limit: Number.MAX_SAFE_INTEGER,
    });
    const place = new Map(candidates.map((entry) => [entry.id, entry]));
    const strong = today.results.filter((row) => row.weak !== true).map((row) => row.entry.id);
    const isLine = lineFinder(query);
    const exact = candidates.filter((entry) => isLine(entry.content)).map((entry) => entry.id);
    const own = [...new Set([...exact, ...today.results.map((row) => row.entry.id)])];
    const terms = helpedTerms(query, help);
    const helped = terms === null ? [] : this.helpedRank(terms, candidates).map((entry) => entry.id);
    const asked = options.limit ?? options.defaultLimit;
    const picked = takeTurns(own, helped, helpedLimit(asked, terms !== null)).map((id) => place.get(id)!);
    const now = Date.now();
    const results = [...picked.filter((entry) => !isOldAgentNote(entry, now)), ...picked.filter((entry) => isOldAgentNote(entry, now))];
    const readable = type === undefined && scope === undefined
      ? candidates
      : this.searchCandidates({ allowedScopes, skipProjectPaperwork: true });
    const shown = new Set(results.map((entry) => entry.id));
    const rest = options.wholeList && options.limit === undefined && fitsWholeList(readable.map((entry) => entry.content))
      ? candidates.filter((entry) => !shown.has(entry.id))
      : null;
    return {
      results,
      whole: new Set([...exact.slice(0, 1), ...strong.slice(0, options.limit ?? SEARCH_KEPT)]),
      searched: candidates.length,
      rest,
      mode: today.mode,
      ...(today.mode === 'keyword' && today.reason !== undefined ? { reason: today.reason } : {}),
    };
  }

  private purgeSidecarSync(memoryIds: readonly string[], batch: boolean): void {
    if (memoryIds.length === 0) return;
    const indexPath = searchIndexPathForVault(this.path);
    if (!this.platform.storage.exists(indexPath)) return;
    const searchKey = deriveSearchKey(this.key, this.platform.crypto);
    try {
      purgeSearchIndexMemoryIdsSync({
        vaultPath: this.path,
        vaultId: this.getVaultId(),
        searchKey,
        memoryIds,
        diskNonceHex: this.getDiskNonceHex(),
        mutationCounter: this.getMutationCounter(),
        batch,
        platform: this.platform,
      });
    } finally {
      memzero(searchKey, this.platform.crypto);
    }
  }

  /**
   * Ensures `index.nkx` exists beside `vault.nkv` and is reconciled against the
   * current `(diskNonceHex, mutation_counter)` snapshot (ADR 0102).
   */
  async syncSearchIndex(options: { model?: string } = {}): Promise<{ indexPath: string; status: SearchSidecarStatus }> {
    this.assertOpen();
    const docs = docsFromEntries(this.list({ includeSuperseded: false }), this.platform.crypto);
    const searchKey = deriveSearchKey(this.key, this.platform.crypto);
    try {
      return await syncSearchIndex({
        vaultPath: this.path,
        vaultId: this.getVaultId(),
        searchKey,
        diskNonceHex: this.getDiskNonceHex(),
        mutationCounter: this.getMutationCounter(),
        schemaVersion: this.getMeta('schema_version'),
        docs,
        preferredModel: options.model,
        platform: this.platform,
      });
    } finally {
      memzero(searchKey, this.platform.crypto);
    }
  }

  /**
   * Reconciles and queries `index.nkx` (FTS5 Porter + BM25, plus persisted vectors
   * when `embedder` is provided). Enforces Invariant #6 strictly: partial or missing
   * vector coverage never claims `{ mode: 'semantic', semanticAvailable: true }`.
   */
  async searchWithSidecar(
    query: string,
    options: RetrieveOptions & { embedder?: Embedder } = {},
  ): Promise<SemanticRetrieval & { sidecarStatus?: SearchSidecarStatus }> {
    this.assertOpen();
    const limit = options.limit ?? 8;
    const keywordFallback = this.retrieve(query, options);
    const candidates = this.searchCandidates(options);
    const docs = docsFromEntries(this.list({ includeSuperseded: false }), this.platform.crypto);
    const searchKey = deriveSearchKey(this.key, this.platform.crypto);

    try {
      const queried = await querySearchIndex({
        vaultPath: this.path,
        vaultId: this.getVaultId(),
        searchKey,
        diskNonceHex: this.getDiskNonceHex(),
        mutationCounter: this.getMutationCounter(),
        schemaVersion: this.getMeta('schema_version'),
        docs,
        query,
        limit: Math.max(limit * 4, 32),
        model: options.embedder?.model,
        platform: this.platform,
      });

      const candidateMap = new Map(candidates.map((e) => [e.id, e]));
      const now = Date.now();
      const queryTerms = searchTerms(query);
      const docTerms = candidates.map((entry) => searchTerms(entry.content));
      const weights = wordWeights(queryTerms, docTerms);
      const ftsScoreById = new Map<string, number>();

      if (queried.status.ftsAvailable) {
        const filteredFts = queried.ftsMatches.filter((m) => candidateMap.has(m.memoryId));
        filteredFts.forEach((m, idx) => {
          // SQLite bm25() is negative (more negative = stronger rank). Combine inverse
          // rank position + positive magnitude so Porter-stemmed hits score reliably > 0.
          const rankScore = 0.65 / (1 + idx * 0.25) + Math.min(0.35, Math.abs(m.bm25) * 0.05);
          ftsScoreById.set(m.memoryId, rankScore);
        });
      }

      const ftsOrKeywordResults = (() => {
        if (!queried.status.ftsAvailable) return keywordFallback;
        const entryTermsById = new Map<string, Set<string>>();
        for (let i = 0; i < candidates.length; i += 1) {
          entryTermsById.set(candidates[i]!.id, docTerms[i]!);
        }
        const scored: ScoredEntry[] = [];
        for (const entry of candidates) {
          const fts = ftsScoreById.get(entry.id) ?? 0;
          const kw = queryTerms.size > 0 ? keywordMatch(weights, entry, entryTermsById.get(entry.id)!) : 0;
          const match = Math.max(fts, kw);
          if (match === 0) continue;
          scored.push({ entry, score: match * bonusFactor(entry, now) });
        }
        scored.sort((a, b) => compareSearchResults(a, b, now));
        return scored.slice(0, limit);
      })();

      if (!options.embedder) {
        return {
          results: ftsOrKeywordResults,
          mode: 'keyword',
          semanticAvailable: false,
          reason: queried.status.ftsAvailable ? 'fts5 keyword search (no embedder)' : 'keyword fallback (FTS5 unavailable)',
          sidecarStatus: queried.status,
        };
      }

      if (queryTerms.size === 0 && ftsScoreById.size === 0) {
        return {
          results: [],
          mode: 'keyword',
          semanticAvailable: false,
          reason: 'empty query',
          sidecarStatus: queried.status,
        };
      }

      if (queried.status.totalCandidates > 0 && queried.status.vectorCoverage !== 'complete') {
        return {
          results: ftsOrKeywordResults,
          mode: 'keyword',
          semanticAvailable: false,
          reason: `semantic index building (${queried.status.embeddedCount}/${queried.status.totalCandidates} ready)`,
          sidecarStatus: queried.status,
        };
      }

      let queryVec: Float32Array;
      try {
        const raw = await options.embedder.embed(query);
        if (!Array.isArray(raw) || raw.length === 0) {
          return {
            results: ftsOrKeywordResults,
            mode: 'keyword',
            semanticAvailable: false,
            reason: 'embedder returned an empty vector',
            sidecarStatus: queried.status,
          };
        }
        queryVec = Float32Array.from(raw);
      } catch (err) {
        return {
          results: ftsOrKeywordResults,
          mode: 'keyword',
          semanticAvailable: false,
          reason: errText(err),
          sidecarStatus: queried.status,
        };
      }

      const scored: ScoredEntry[] = [];
      for (const entry of candidates) {
        const fts = ftsScoreById.get(entry.id) ?? 0;
        const kw = queryTerms.size > 0 ? keywordMatch(weights, entry, searchTerms(entry.content)) : 0;
        const baseMatch = Math.max(fts, kw);
        const vecEntry = queried.vectors.get(entry.id);
        const sem = vecEntry ? Math.max(0, cosineSimilarity(queryVec, vecEntry.vec)) : 0;
        if (baseMatch === 0 && sem < SEMANTIC_FLOOR) continue;
        scored.push({ entry, score: (SEMANTIC_WEIGHT * sem + baseMatch) * bonusFactor(entry, now) });
      }
      scored.sort((a, b) => compareSearchResults(a, b, now));
      return {
        results: scored.slice(0, limit),
        mode: 'semantic',
        semanticAvailable: true,
        sidecarStatus: queried.status,
      };
    } finally {
      memzero(searchKey, this.platform.crypto);
    }
  }

  /**
   * Computes missing vector embeddings outside `vault.nkv.lock` and commits via
   * snapshot-verify-commit under `index.nkx.lock` (ADR 0102 §2.6, Fixes KS-2).
   */
  async backfillSearchIndex(
    embedder: Embedder,
    options: { checkAbort?: () => boolean } = {},
  ): Promise<BackfillVectorsResult> {
    this.assertOpen();
    const diskNonce = this.getDiskNonceHex();
    if (!diskNonce) {
      throw new Error('Cannot backfill search index for an unsaved vault.');
    }
    const docs = docsFromEntries(this.list({ includeSuperseded: false }), this.platform.crypto);
    const candidates = docs
      .filter((d) => !d.isPaperwork)
      .map((d) => ({ id: d.id, content: d.content, contentHash: d.contentHash }));
    const searchKey = deriveSearchKey(this.key, this.platform.crypto);
    try {
      return await backfillSearchIndexVectors({
        vaultPath: this.path,
        vaultId: this.getVaultId(),
        searchKey,
        model: embedder.model,
        embed: (text) => embedder.embed(text),
        snapshotNonceHex: diskNonce,
        snapshotMutationCounter: this.getMutationCounter(),
        schemaVersion: this.getMeta('schema_version'),
        docs,
        candidates,
        checkAbort: options.checkAbort,
        platform: this.platform,
      });
    } finally {
      memzero(searchKey, this.platform.crypto);
    }
  }

  /**
   * Drops every cached embedding (the entire disposable cache), including a
   * legacy pre-ADR 0067 table. Safe at any time: the next retrieveSemantic()
   * regenerates vectors on demand. Content, hashes and export are unchanged.
   */
  clearEmbeddingCache(): void {
    this.assertOpen();
    this.vectors.clear();
    this.db.exec('DROP TABLE IF EXISTS embeddings');
  }

  /** Cached vector for (memory, model), or null on miss / dim mismatch. */
  private getCachedEmbedding(memoryId: string, model: string, expectedDim: number): Float32Array | null {
    const vec = this.vectors.get(vectorKey(memoryId, model));
    return vec !== undefined && vec.length === expectedDim ? vec : null;
  }

  /** Caches a vector for (memory, model) in RAM. No hash, no chain, no disk. */
  private putCachedEmbedding(memoryId: string, model: string, vec: Float32Array): void {
    this.vectors.set(vectorKey(memoryId, model), vec);
  }

  list(filter: ListFilter = {}): MemoryEntry[] {
    this.assertOpen();
    const clauses: string[] = [];
    const params: Record<string, string> = {};
    if (filter.type) {
      clauses.push('type = @type');
      params.type = filter.type;
    }
    if (filter.scope) {
      clauses.push('scope = @scope');
      params.scope = filter.scope;
    }
    if (!filter.includeForgotten) {
      clauses.push('forgotten_at IS NULL');
    }
    if (!filter.includeSuperseded) {
      clauses.push('superseded_at IS NULL');
    }
    // Capability enforcement: an allowlist caps what's visible no matter what
    // scope filter was requested. An empty allowlist sees nothing.
    if (filter.allowedScopes !== undefined) {
      if (filter.allowedScopes.length === 0) return [];
      const names = filter.allowedScopes.map((_, i) => `@as${i}`);
      clauses.push(`scope IN (${names.join(', ')})`);
      filter.allowedScopes.forEach((s, i) => (params[`as${i}`] = s));
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM memories ${where} ORDER BY rowid ASC`)
      .all(params) as EntryRow[];
    return rows.map(rowToEntry);
  }

  /** Distinct scopes present in the vault (live entries), sorted. Excludes
   * superseded rows so a scope you've moved your last memory out of doesn't
   * linger as a ghost — matches the live-only default of list(). */
  scopes(): string[] {
    this.assertOpen();
    const rows = this.db
      .prepare(
        'SELECT DISTINCT scope FROM memories WHERE forgotten_at IS NULL AND superseded_at IS NULL ORDER BY scope',
      )
      .all() as Array<{ scope: string }>;
    return rows.map((r) => r.scope);
  }

  /**
   * All known personal scope names on this vault (built-ins, all scopes seen in
   * memories/scopes, and any custom scopes announced via v2 control ops), used to
   * derive per-scope keys for personal v2 op-log sync and rebase.
   */
  knownPersonalScopeNames(): string[] {
    this.assertOpen();
    const names = new Set<string>(['personal', 'work', 'inbox', 'home', 'health', 'finance', 'learning']);
    for (const r of this.db.prepare('SELECT DISTINCT scope FROM memories').all() as Array<{ scope: string }>) {
      if (r.scope) names.add(r.scope);
    }
    for (const r of this.db.prepare('SELECT scope FROM scopes').all() as Array<{ scope: string }>) {
      if (r.scope) names.add(r.scope);
    }
    if (this.hasSchema10Support()) {
      for (const r of this.db
        .prepare("SELECT DISTINCT entity_key FROM sync_lww_registers WHERE entity_kind IN ('scope_share', 'scope_announce')")
        .all() as Array<{ entity_key: string }>) {
        if (r.entity_key) names.add(r.entity_key);
      }
    }
    return [...names].sort();
  }

  /**
   * Scopes marked Shared with Cloud Connect (ADR 0038), sorted. Lives in the
   * vault — not a sidecar — so the marks travel with the vault through sync and
   * every device answers this identically. No row / shared=0 means private.
   */
  sharedScopes(): string[] {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT scope FROM scopes WHERE shared = 1 ORDER BY scope')
      .all() as Array<{ scope: string }>;
    return rows.map((r) => r.scope);
  }

  /** Shared rows with their timestamps — the export/rebuild shape. */
  sharedScopeRows(): Array<{ scope: string; shared_at: string | null }> {
    this.assertOpen();
    return this.db
      .prepare('SELECT scope, shared_at FROM scopes WHERE shared = 1 ORDER BY scope')
      .all() as Array<{ scope: string; shared_at: string | null }>;
  }

  /**
   * Mark a scope Shared or private again. Persists via the caller's next
   * save(), like remember(). Unsharing DELETES the row rather than flipping the
   * flag, so the table only ever describes shares — an empty table and a fresh
   * vault are indistinguishable, which keeps "default private" structural.
   */
  setScopeShared(scope: string, shared: boolean, sharedAt?: string): void {
    this.assertOpen();
    const s = scope.trim();
    if (s.length === 0) throw new Error('Scope must not be empty.');
    this.assertNotReservedScope(s);
    if (shared && s === 'inbox') {
      throw new Error('The inbox scope is private staging and cannot be shared.');
    }
    if (shared && this.isSharedBrainScope(s)) {
      throw new Error('Shared Brain scopes cannot be shared with Cloud Connect (ADR 0103).');
    }
    const has10 = this.hasSchema10Support();
    if (shared) {
      // N6 choke point: only stamp shared_at on a private→shared transition
      // (no row or shared=0). An already-shared row keeps its timestamp unless
      // the caller passes an explicit sharedAt (export rebuild).
      const existing = this.db
        .prepare('SELECT shared, shared_at FROM scopes WHERE scope = ?')
        .get(s) as { shared: number; shared_at: string | null } | undefined;
      const alreadyShared = existing !== undefined && existing.shared === 1;
      const stamp =
        sharedAt !== undefined
          ? sharedAt
          : alreadyShared
            ? existing.shared_at
            : new Date().toISOString();
      if (has10) {
        this.db
          .prepare(
            'INSERT INTO scopes (scope, shared, shared_at, unshared_at) VALUES (?, 1, ?, NULL) ' +
              'ON CONFLICT(scope) DO UPDATE SET shared = 1, shared_at = excluded.shared_at, unshared_at = NULL',
          )
          .run(s, stamp);
      } else {
        this.db
          .prepare(
            'INSERT INTO scopes (scope, shared, shared_at) VALUES (?, 1, ?) ' +
              'ON CONFLICT(scope) DO UPDATE SET shared = 1, shared_at = excluded.shared_at',
          )
          .run(s, stamp);
      }
    } else if (has10) {
      const nowIso = new Date().toISOString();
      this.db
        .prepare(
          'INSERT INTO scopes (scope, shared, shared_at, unshared_at) VALUES (?, 0, NULL, ?) ' +
            'ON CONFLICT(scope) DO UPDATE SET shared = 0, shared_at = NULL, unshared_at = excluded.unshared_at',
        )
        .run(s, nowIso);
    } else {
      this.db.prepare('DELETE FROM scopes WHERE scope = ?').run(s);
    }
    this.bumpMutationCounter();
  }

  /**
   * ADR 0111 D2: every private scope Share all may offer, and what is shared
   * already, measured the way Cloud Connect measures a push.
   */
  shareableScopes(): ShareableScopes {
    this.assertOpen();
    const rows = new Map(
      (this.db.prepare(`SELECT scope, shared${this.hasSchema10Support() ? ', unshared_at' : ''} FROM scopes`).all() as Array<{
        scope: string;
        shared: number;
        unshared_at?: string | null;
      }>).map((r) => [r.scope, r]),
    );
    const byScope = new Map<string, ShareableScope>();
    const shared = { count: 0, bytes: 0 };
    for (const e of this.list()) {
      const bytes = Buffer.byteLength(e.content, 'utf8');
      if (rows.get(e.scope)?.shared === 1) {
        shared.count += 1;
        shared.bytes += bytes;
        continue;
      }
      if (e.scope === 'inbox' || e.scope.startsWith(OPLOG_RESERVED_SCOPE_PREFIX) || this.isSharedBrainScope(e.scope)) continue;
      const at = byScope.get(e.scope) ?? {
        scope: e.scope,
        count: 0,
        bytes: 0,
        blocked: isShareableScopeName(e.scope) ? null : ('name' as const),
        turned_off_before: Boolean(rows.get(e.scope)?.unshared_at),
      };
      at.count += 1;
      at.bytes += bytes;
      if (at.blocked === null && bytes > sharedEntryCapBytes(e.scope, { isLivingPage: isLivingPageDoc(e) })) at.blocked = 'too_large';
      byScope.set(e.scope, at);
    }
    return { scopes: [...byScope.values()].sort((a, b) => (a.scope < b.scope ? -1 : 1)), shared };
  }

  /**
   * ADR 0111 D3: mark exactly the scopes the person ticked, as a delta. Throws
   * ShareListChangedError, marking nothing, when a scope is no longer offered
   * or holds more than the list showed. Returns the marks this call added; the
   * caller saves, and undoes only those if the push is refused.
   */
  shareListed(listed: ReadonlyArray<{ scope: string; count: number }>): ShareMark[] {
    const offered = new Map(this.shareableScopes().scopes.map((s) => [s.scope, s]));
    const already = new Set(this.sharedScopes());
    const add: string[] = [];
    for (const { scope, count } of listed) {
      if (already.has(scope)) continue;
      const now = offered.get(scope);
      if (now === undefined || now.blocked !== null || now.count > count) throw new ShareListChangedError(scope);
      if (!add.includes(scope)) add.push(scope);
    }
    return this.markScopesShared(add);
  }

  /** Mark scopes Shared, refusing a name that could never be unshared. Returns only the marks it added. */
  markScopesShared(scopes: readonly string[]): ShareMark[] {
    this.assertOpen();
    const already = new Set(this.sharedScopes());
    const add = scopes.map((s) => s.trim()).filter((s) => !already.has(s));
    const bad = add.find((s) => !isShareableScopeName(s));
    if (bad !== undefined) {
      throw new Error(`"${bad}" cannot be shared. Use only letters, numbers and : _ . - in the name, up to 64 characters.`);
    }
    return add.map((scope) => {
      const row = this.hasSchema10Support()
        ? (this.db.prepare('SELECT unshared_at FROM scopes WHERE scope = ?').get(scope) as { unshared_at: string | null } | undefined)
        : undefined;
      this.setScopeShared(scope, true);
      return { scope, unshared_at: row?.unshared_at ?? null };
    });
  }

  /** Put back what these marks replaced. A failed share is not the person turning sharing off. */
  undoShareMarks(marks: readonly ShareMark[]): void {
    for (const { scope, unshared_at } of marks) {
      this.setScopeShared(scope, false);
      if (this.hasSchema10Support()) this.db.prepare('UPDATE scopes SET unshared_at = ? WHERE scope = ?').run(unshared_at, scope);
    }
  }

  private assertNotReservedScope(scope: string): void {
    if (scope.startsWith(OPLOG_RESERVED_SCOPE_PREFIX)) {
      throw new Error(`Scope "${scope}" uses reserved internal prefix "${OPLOG_RESERVED_SCOPE_PREFIX}".`);
    }
  }

  isSharedBrainScope(scope: string): boolean {
    this.assertOpen();
    if (!this.hasSchema10Support()) return false;
    const hit = this.db
      .prepare('SELECT 1 AS ok FROM brain_identities WHERE local_scope_name = ? LIMIT 1')
      .get(scope.trim());
    return hit !== undefined && hit !== null;
  }

  /** True when the open vault DB has all Schema 1.0 op-log & shared-brain tables (ADR 0103). */
  hasSchema10Support(): boolean {
    this.assertOpen();
    if (this.hasSchema10Cache !== null) return this.hasSchema10Cache;
    const tables = (
      this.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('oplog_pending', 'oplog_applied', 'oplog_heads', 'sync_lww_registers', 'scope_keys', 'brain_identities')",
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    const cols = (this.db.prepare('PRAGMA table_info(scopes)').all() as Array<{ name: string }>).map((c) => c.name);
    const ok =
      cols.includes('unshared_at') &&
      tables.includes('oplog_pending') &&
      tables.includes('oplog_applied') &&
      tables.includes('oplog_heads') &&
      tables.includes('sync_lww_registers') &&
      tables.includes('scope_keys') &&
      tables.includes('brain_identities');
    this.hasSchema10Cache = ok;
    return ok;
  }

  /** True when the open vault DB has all Schema 0.6 tables and temporal columns (KS-5). */
  hasSchema06Support(): boolean {
    this.assertOpen();
    if (this.hasSchema06Cache !== null) return this.hasSchema06Cache;
    const tables = (
      this.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('project_states', 'entity_links')")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    const cols = (this.db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map((c) => c.name);
    const ok =
      tables.includes('project_states') &&
      tables.includes('entity_links') &&
      cols.includes('due_at') &&
      cols.includes('expires_at') &&
      cols.includes('review_after');
    this.hasSchema06Cache = ok;
    return ok;
  }

  /** Monotonic mutation counter sealed in vault_meta for index.nkx staleness checks (ADR 0102 KS-2). */
  getMutationCounter(): number {
    this.assertOpen();
    const raw = this.getMetaOptional('mutation_counter');
    if (raw === undefined) return 0;
    const parsed = Number.parseInt(raw, 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  }

  private bumpMutationCounter(): number {
    if (!this.hasSchema06Support() && this.getMetaOptional('mutation_counter') === undefined) return 0;
    const next = this.getMutationCounter() + 1;
    this.setMeta('mutation_counter', String(next));
    return next;
  }

  /** Hex of the 24-byte header nonce observed on disk for this handle (null if unsaved). */
  getDiskNonceHex(): string | null {
    this.assertOpen();
    return this.fileNonce ? this.fileNonce.toString('hex') : null;
  }

  setProjectState(
    project: string,
    status: ProjectLifecycleStatus,
    updatedBy = 'owner',
    allowedScopes?: string[],
  ): ProjectStateRecord {
    this.assertOpen();
    if (!this.hasSchema06Support()) throw new Error(SCHEMA_06_UPGRADE_REQUIRED);
    let scope: string;
    try {
      scope = projectScope(project);
    } catch {
      throw new ProjectHandoffError('invalid_request', 'Project slug is invalid.');
    }
    if (allowedScopes !== undefined && !allowedScopes.includes(scope)) {
      throw new ProjectHandoffError('scope_denied', 'Project scope is outside this connection grant.');
    }
    if (!(PROJECT_LIFECYCLE_STATUSES as readonly string[]).includes(status)) {
      throw new ProjectHandoffError(
        'invalid_request',
        `Invalid project state "${status}". Use one of: ${PROJECT_LIFECYCLE_STATUSES.join(', ')}.`,
      );
    }
    const updatedAt = new Date().toISOString();
    const by = updatedBy.trim() || 'owner';
    this.db
      .prepare(
        `INSERT INTO project_states (scope, status, updated_at, updated_by)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .run(scope, status, updatedAt, by);
    this.bumpMutationCounter();
    return { scope, status, updated_at: updatedAt, updated_by: by };
  }

  getProjectState(projectOrScope: string, allowedScopes?: string[]): ProjectStateRecord | null {
    this.assertOpen();
    if (!this.hasSchema06Support()) return null;
    const trimmed = projectOrScope.trim();
    const scope = trimmed.startsWith('project:') ? trimmed : projectScope(trimmed);
    if (allowedScopes !== undefined && !allowedScopes.includes(scope)) return null;
    const row = this.db
      .prepare('SELECT scope, status, updated_at, updated_by FROM project_states WHERE scope = ?')
      .get(scope) as ProjectStateRecord | undefined;
    return row ?? null;
  }

  listProjectStates(allowedScopes?: string[]): ProjectStateRecord[] {
    this.assertOpen();
    if (!this.hasSchema06Support()) return [];
    const rows = this.db
      .prepare('SELECT scope, status, updated_at, updated_by FROM project_states ORDER BY scope ASC')
      .all() as ProjectStateRecord[];
    return allowedScopes === undefined ? rows : rows.filter((r) => allowedScopes.includes(r.scope));
  }

  addEntityLink(input: AddEntityLinkInput): EntityLink {
    this.assertOpen();
    if (!this.hasSchema06Support()) throw new Error(SCHEMA_06_UPGRADE_REQUIRED);
    if (!(ENTITY_LINK_PREDICATES as readonly string[]).includes(input.predicate)) {
      throw new Error(`Invalid predicate "${input.predicate}". Must be one of: ${ENTITY_LINK_PREDICATES.join(', ')}.`);
    }
    const subject = input.subject.trim();
    const object = input.object.trim();
    if (subject.length === 0 || object.length === 0) {
      throw new Error('Entity link subject and object must not be empty.');
    }
    const confidence = input.confidence ?? 1.0;
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw new Error('Entity link confidence must be between 0.0 and 1.0.');
    }
    const mem = this.getEntry(input.memory_id);
    if (!mem || !scopeAllowed(mem.scope, input.allowedScopes) || mem.forgotten_at !== null || mem.superseded_at !== null) {
      throw new Error('Cannot attach entity link to a missing, forgotten, or superseded memory.');
    }
    if (isProjectPaperwork(mem) || isLivingPageDoc(mem) || isLivingPageProposal(mem)) {
      throw new Error('Entity links must attach to Layer-1 memories, not project documents, Living Pages, or pending proposals.');
    }
    const link: EntityLink = {
      id: uuidv4(this.platform.crypto),
      memory_id: mem.id,
      subject,
      predicate: input.predicate,
      object,
      scope: mem.scope,
      confidence,
      created_at: new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO entity_links (id, memory_id, subject, predicate, object, scope, confidence, created_at)
         VALUES (@id, @memory_id, @subject, @predicate, @object, @scope, @confidence, @created_at)`,
      )
      .run({ ...link });
    this.bumpMutationCounter();
    return link;
  }

  listEntityLinks(options: {
    scope?: string;
    memory_id?: string;
    subject?: string;
    object?: string;
    predicate?: EntityLinkPredicate;
    allowedScopes?: string[];
  } = {}): EntityLink[] {
    this.assertOpen();
    if (!this.hasSchema06Support()) return [];
    const clauses = ['m.forgotten_at IS NULL', 'm.superseded_at IS NULL', 'l.scope = m.scope'];
    const params: unknown[] = [];
    if (options.allowedScopes !== undefined) {
      if (options.allowedScopes.length === 0) return [];
      clauses.push(`l.scope IN (${options.allowedScopes.map(() => '?').join(', ')})`);
      params.push(...options.allowedScopes);
    }
    if (options.scope !== undefined) {
      clauses.push('l.scope = ?');
      params.push(options.scope.trim());
    }
    if (options.memory_id !== undefined) {
      clauses.push('l.memory_id = ?');
      params.push(options.memory_id.trim());
    }
    if (options.subject !== undefined) {
      clauses.push('LOWER(l.subject) = LOWER(?)');
      params.push(options.subject.trim());
    }
    if (options.object !== undefined) {
      clauses.push('LOWER(l.object) = LOWER(?)');
      params.push(options.object.trim());
    }
    if (options.predicate !== undefined) {
      clauses.push('l.predicate = ?');
      params.push(options.predicate);
    }
    return this.db
      .prepare(
        `SELECT l.id, l.memory_id, l.subject, l.predicate, l.object, l.scope, l.confidence, l.created_at
         FROM entity_links l
         JOIN memories m ON m.id = l.memory_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY l.created_at ASC, l.id ASC`,
      )
      .all(...params) as EntityLink[];
  }

  removeEntityLink(id: string, allowedScopes?: string[]): boolean {
    this.assertOpen();
    if (!this.hasSchema06Support()) return false;
    const row = this.db.prepare('SELECT id, scope FROM entity_links WHERE id = ?').get(id) as
      | { id: string; scope: string }
      | undefined;
    if (!row) return false;
    if (allowedScopes !== undefined && !allowedScopes.includes(row.scope)) return false;
    const res = this.db.prepare('DELETE FROM entity_links WHERE id = ?').run(id);
    if (res.changes > 0) this.bumpMutationCounter();
    return res.changes > 0;
  }

  expandEntityLinks(
    entity: string,
    options: { scope?: string; allowedScopes?: string[]; limit?: number } = {},
  ): Array<{ link: EntityLink; memory: MemoryEntry }> {
    this.assertOpen();
    if (!this.hasSchema06Support()) return [];
    const target = entity.trim().toLowerCase();
    if (target.length === 0) return [];
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    const clauses = [
      'm.forgotten_at IS NULL',
      'm.superseded_at IS NULL',
      'l.scope = m.scope',
      '(LOWER(l.subject) = ? OR LOWER(l.object) = ?)',
    ];
    const params: unknown[] = [target, target];
    if (options.scope !== undefined) {
      clauses.push('l.scope = ?');
      params.push(options.scope.trim());
    }
    if (options.allowedScopes !== undefined) {
      if (options.allowedScopes.length === 0) return [];
      clauses.push(`l.scope IN (${options.allowedScopes.map(() => '?').join(', ')})`);
      params.push(...options.allowedScopes);
    }
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT l.id AS link_id, l.memory_id AS link_memory_id, l.subject AS link_subject,
                l.predicate AS link_predicate, l.object AS link_object, l.scope AS link_scope,
                l.confidence AS link_confidence, l.created_at AS link_created_at,
                m.*
         FROM entity_links l
         JOIN memories m ON m.id = l.memory_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY l.confidence DESC, l.created_at DESC
         LIMIT ?`,
      )
      .all(...params) as Array<EntryRow & {
        link_id: string;
        link_memory_id: string;
        link_subject: string;
        link_predicate: EntityLinkPredicate;
        link_object: string;
        link_scope: string;
        link_confidence: number;
        link_created_at: string;
      }>;
    return rows.map((r) => ({
      link: {
        id: r.link_id,
        memory_id: r.link_memory_id,
        subject: r.link_subject,
        predicate: r.link_predicate,
        object: r.link_object,
        scope: r.link_scope,
        confidence: r.link_confidence,
        created_at: r.link_created_at,
      },
      memory: rowToEntry(r),
    }));
  }

  listTemporalDue(options: { scope?: string; allowedScopes?: string[]; before?: string } = {}): MemoryEntry[] {
    this.assertOpen();
    if (!this.hasSchema06Support()) return [];
    const clauses = [
      'forgotten_at IS NULL',
      'superseded_at IS NULL',
      '(due_at IS NOT NULL OR expires_at IS NOT NULL OR review_after IS NOT NULL)',
    ];
    const params: unknown[] = [];
    if (options.scope !== undefined) {
      clauses.push('scope = ?');
      params.push(options.scope.trim());
    }
    if (options.allowedScopes !== undefined) {
      if (options.allowedScopes.length === 0) return [];
      clauses.push(`scope IN (${options.allowedScopes.map(() => '?').join(', ')})`);
      params.push(...options.allowedScopes);
    }
    const rows = this.db
      .prepare(`SELECT * FROM memories WHERE ${clauses.join(' AND ')} ORDER BY COALESCE(due_at, expires_at, review_after) ASC`)
      .all(...params) as EntryRow[];
    const entries = rows.map(rowToEntry);
    if (options.before === undefined) return entries;
    const cutoff = Date.parse(options.before);
    if (!Number.isFinite(cutoff)) return entries;
    return entries.filter((e) => {
      const dates = [e.due_at, e.expires_at, e.review_after].filter((d): d is string => typeof d === 'string');
      return dates.some((d) => Date.parse(d) <= cutoff);
    });
  }

  /**
   * Shared Brains keep an isolated hash chain rooted at GENESIS_HASH so no
   * private personal `entry_hash` ever leaks into a Shared Brain collaborator's DAG.
   */
  private creationPrevHashForScope(scope: string): string {
    if (this.hasSchema10Support() && this.getBrainByLocalScope(scope) !== null) {
      const tip = this.db
        .prepare('SELECT entry_hash FROM memories WHERE scope = ? ORDER BY rowid DESC LIMIT 1')
        .get(scope) as { entry_hash: string } | undefined;
      return tip ? tip.entry_hash : GENESIS_HASH;
    }
    return this.getMeta('chain_head');
  }

  /** Bind local review state to the vault, even if another file replaces its path. */
  getVaultId(): string {
    this.assertOpen();
    return this.getMeta('vault_id');
  }

  /** Vault file path on disk (or `:memory:` label in tests). */
  getPath(): string {
    return this.path;
  }

  /** Read an op-log or Shared Brain cursor/meta value (`oplog_*` / `brain_*`). */
  getSyncMeta(key: string): string | undefined {
    this.assertOpen();
    if (!key.startsWith('oplog_') && !key.startsWith('brain_')) {
      throw new Error(`Invalid sync meta key "${key}".`);
    }
    return this.getMetaOptional(key);
  }

  /** Persist an op-log or Shared Brain cursor/meta value (`oplog_*` / `brain_*`). */
  setSyncMeta(key: string, value: string): void {
    this.assertOpen();
    if (!key.startsWith('oplog_') && !key.startsWith('brain_')) {
      throw new Error(`Invalid sync meta key "${key}".`);
    }
    this.setMeta(key, value);
  }

  /**
   * Integer sync generation sealed in vault_meta (ADR 0038 addendum). Missing
   * key reads as 0. Invalid value (NaN, negative, non-integer) throws so the
   * pull path can fail closed without replacing the local vault.
   */
  getSyncGeneration(): number {
    this.assertOpen();
    const raw = this.getMetaOptional('sync_generation');
    if (raw === undefined) return 0;
    return parseSyncGeneration(raw);
  }

  /**
   * Increment sync_generation by 1. Persists via the caller's next save().
   * Integer math, never a TEXT compare.
   */
  bumpSyncGeneration(): void {
    this.assertOpen();
    this.setMeta('sync_generation', String(this.getSyncGeneration() + 1));
  }

  /**
   * Set sync_generation to an exact non-negative integer (export rebuild and
   * phone LWW conflict re-push). Persists via the caller's next save().
   */
  setSyncGeneration(value: number): void {
    this.assertOpen();
    if (!Number.isInteger(value) || value < 0) {
      throw new VaultSyncGenerationError(
        `sync_generation must be a non-negative integer, got ${String(value)}.`,
      );
    }
    this.setMeta('sync_generation', String(value));
  }

  /** True after a sidecar/SecureStore fold has been applied to this vault. */
  isSidecarFoldDone(): boolean {
    this.assertOpen();
    return this.getMetaOptional('sidecar_fold_done') === '1';
  }

  /** Pin the one-time sidecar fold. Persists via the caller's next save(). */
  markSidecarFoldDone(): void {
    this.assertOpen();
    this.setMeta('sidecar_fold_done', '1');
  }

  /**
   * ADR 0106: opt-in vault setting (off by default) allowing connected local
   * MCP hosts granted a project scope to confirm its current or agent-passed
   * milestone as `(you)`. Only the owner (app UI or interactive CLI) flips it.
   */
  allowMcpMilestoneConfirm(): boolean {
    this.assertOpen();
    return this.getMetaOptional(MCP_MILESTONE_CONFIRM_META_KEY) === '1';
  }

  /** Toggle ADR 0106's local MCP milestone confirmation setting; caller saves. */
  setAllowMcpMilestoneConfirm(enabled: boolean): void {
    this.assertOpen();
    this.setMeta(MCP_MILESTONE_CONFIRM_META_KEY, enabled ? '1' : '0');
    this.bumpMutationCounter();
  }

  /**
   * Confirm a project milestone from a local MCP session (ADR 0106).
   * Enforces opt-in gate, scope grant, revision CAS, and confirmPassInDocument.
   */
  confirmProjectMilestoneViaMcp(
    request: {
      project: string;
      id: string;
      expected_revision: string;
      writer?: ProjectWriter;
      source?: string;
    },
    allowedScopes?: string[],
  ): { passed: PassedMilestone; current: ProjectView } {
    this.assertOpen();
    let scope: string;
    try {
      scope = projectScope(request.project);
    } catch {
      throw new ProjectHandoffError('invalid_request', 'Project slug is invalid.');
    }
    if (allowedScopes !== undefined && !allowedScopes.includes(scope)) {
      throw new ProjectHandoffError('scope_denied', 'Project scope is outside this connection grant.');
    }
    if (!this.allowMcpMilestoneConfirm()) {
      throw new ProjectHandoffError(
        'scope_denied',
        'MCP milestone confirmation is off for this vault. Turn on "Let connected AI apps confirm milestones" in NorthKeep (Connect) or run "northkeep projects mcp-confirm on" to enable it.',
      );
    }
    const view = getProjectView(this, request.project, allowedScopes);
    if (view.revision !== request.expected_revision) {
      throw new ProjectHandoffError('stale_project', 'Project changed after it was read.', view);
    }
    const { content, passed } = confirmPassInDocument(view.content, request.id, new Date().toISOString());
    const current = this.replaceProjectContent(
      {
        project: request.project,
        expected_revision: view.revision,
        content,
        source: request.source ?? 'mcp:milestone-confirm',
        ...(request.writer !== undefined ? { writer: request.writer } : {}),
      },
      { actor: 'owner' },
      allowedScopes,
    );
    return { passed, current };
  }

  // --- Schema 1.0 Op-Log Sync, LWW Registers & Shared Brains (ADR 0103) ---

  listOplogPending(targetId?: string): Array<{
    local_seq: number;
    target_id: string;
    op_id: string;
    scope_id: string;
    epoch: number;
    envelope: OplogEnvelope;
    created_at: string;
  }> {
    this.assertOpen();
    if (!this.hasSchema10Support()) return [];
    const sql =
      targetId === undefined
        ? 'SELECT * FROM oplog_pending ORDER BY local_seq ASC'
        : 'SELECT * FROM oplog_pending WHERE target_id = ? ORDER BY local_seq ASC';
    const rows = (targetId === undefined ? this.db.prepare(sql).all() : this.db.prepare(sql).all(targetId)) as Array<{
      local_seq: number;
      target_id: string;
      op_id: string;
      scope_id: string;
      epoch: number;
      envelope_json: string;
      created_at: string;
    }>;
    return rows.map((r) => ({
      local_seq: r.local_seq,
      target_id: r.target_id,
      op_id: r.op_id,
      scope_id: r.scope_id,
      epoch: r.epoch,
      envelope: JSON.parse(r.envelope_json) as OplogEnvelope,
      created_at: r.created_at,
    }));
  }

  enqueueOplogPending(envelope: OplogEnvelope): void {
    this.assertOpen();
    if (!this.hasSchema10Support()) throw new Error('Schema 1.0 required for op-log sync.');
    this.db
      .prepare(
        `INSERT OR REPLACE INTO oplog_pending (target_id, op_id, scope_id, epoch, envelope_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        envelope.target_id,
        envelope.op_id,
        envelope.scope_id,
        envelope.epoch,
        JSON.stringify(envelope),
        new Date().toISOString(),
      );
    this.bumpMutationCounter();
  }

  replaceOplogPendingEnvelope(envelope: OplogEnvelope): void {
    this.enqueueOplogPending(envelope);
  }

  clearOplogPending(opIds: readonly string[]): number {
    this.assertOpen();
    if (!this.hasSchema10Support() || opIds.length === 0) return 0;
    let cleared = 0;
    const del = this.db.prepare('DELETE FROM oplog_pending WHERE op_id = ?');
    this.db.transaction(() => {
      for (const id of opIds) {
        cleared += del.run(id).changes;
      }
      if (cleared > 0) this.bumpMutationCounter();
    })();
    return cleared;
  }

  isOplogApplied(targetId: string, opId: string): boolean {
    this.assertOpen();
    if (!this.hasSchema10Support()) return false;
    const row = this.db
      .prepare('SELECT 1 AS ok FROM oplog_applied WHERE target_id = ? AND op_id = ?')
      .get(targetId, opId);
    return row !== undefined && row !== null;
  }

  recordOplogApplied(meta: {
    target_id: string;
    op_id: string;
    device_id: string;
    device_seq: number;
    hlc: string;
    op_hash: string;
  }): void {
    this.assertOpen();
    if (!this.hasSchema10Support()) return;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO oplog_applied (target_id, op_id, device_id, device_seq, hlc, op_hash)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(meta.target_id, meta.op_id, meta.device_id, meta.device_seq, meta.hlc, meta.op_hash);
  }

  getOplogHead(targetId: string, scopeId: string, deviceId: string): { last_seq: number; last_op_hash: string } | null {
    this.assertOpen();
    if (!this.hasSchema10Support()) return null;
    const row = this.db
      .prepare('SELECT last_seq, last_op_hash FROM oplog_heads WHERE target_id = ? AND scope_id = ? AND device_id = ?')
      .get(targetId, scopeId, deviceId) as { last_seq: number; last_op_hash: string } | undefined;
    return row ?? null;
  }

  setOplogHead(targetId: string, scopeId: string, deviceId: string, lastSeq: number, lastOpHash: string): void {
    this.assertOpen();
    if (!this.hasSchema10Support()) return;
    this.db
      .prepare(
        `INSERT INTO oplog_heads (target_id, scope_id, device_id, last_seq, last_op_hash)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(target_id, scope_id, device_id)
         DO UPDATE SET last_seq = excluded.last_seq, last_op_hash = excluded.last_op_hash`,
      )
      .run(targetId, scopeId, deviceId, lastSeq, lastOpHash);
  }

  listOplogHeads(targetId?: string): Array<{
    target_id: string;
    scope_id: string;
    device_id: string;
    last_seq: number;
    last_op_hash: string;
  }> {
    this.assertOpen();
    if (!this.hasSchema10Support()) return [];
    const sql =
      targetId === undefined
        ? 'SELECT target_id, scope_id, device_id, last_seq, last_op_hash FROM oplog_heads ORDER BY target_id ASC, scope_id ASC, device_id ASC'
        : 'SELECT target_id, scope_id, device_id, last_seq, last_op_hash FROM oplog_heads WHERE target_id = ? ORDER BY scope_id ASC, device_id ASC';
    return (targetId === undefined ? this.db.prepare(sql).all() : this.db.prepare(sql).all(targetId)) as Array<{
      target_id: string;
      scope_id: string;
      device_id: string;
      last_seq: number;
      last_op_hash: string;
    }>;
  }

  /** Header salt + KDF parameters (no key material) for snapshot staging. */
  getHeaderParams(): { salt: Buffer; kdf: KdfParams; fileNonce: Buffer | null } {
    this.assertOpen();
    return {
      salt: Buffer.from(this.salt),
      kdf: { ...this.kdf },
      fileNonce: this.fileNonce ? Buffer.from(this.fileNonce) : null,
    };
  }

  /** Exports a compacted, serialized SQLite image for v2 encrypted snapshots (ADR 0103). */
  exportSnapshotImage(): Buffer {
    this.assertOpen();
    if (this.db.inTransaction !== true) this.db.exec('VACUUM');
    return Buffer.from(this.platform.sqlite.serialize(this.db));
  }

  /**
   * Exports strictly the Shared Brain scope's rows (`brainId`, `localScopeName`) —
   * structurally never serializing personal scopes or personal vault_meta into a Shared Brain snapshot.
   */
  exportBrainScopeSnapshot(
    brainId: string,
    localScopeName: string,
  ): {
    memories: Array<Record<string, unknown>>;
    questions: Array<Record<string, unknown>>;
    lwwRegisters: LwwRegisterRecord[];
    heads: Array<{ target_id: string; scope_id: string; device_id: string; last_seq: number; last_op_hash: string }>;
  } {
    this.assertOpen();
    const memories = this.db
      .prepare('SELECT * FROM memories WHERE scope = ? ORDER BY rowid ASC')
      .all(localScopeName) as Array<Record<string, unknown>>;
    const memIds = new Set(memories.map((m) => String(m.id)));
    const questions = this.db
      .prepare('SELECT * FROM questions WHERE scope = ?')
      .all(localScopeName) as Array<Record<string, unknown>>;
    const qIds = new Set(questions.map((q) => String(q.id)));
    const allLww = this.listLwwRegisters();
    const lwwRegisters = allLww.filter((r) => {
      if (r.entity_kind === 'question_state') return qIds.has(r.entity_key);
      if (r.entity_kind === 'project_head') {
        return localScopeName === `project:${r.entity_key}`;
      }
      if (r.entity_kind === 'memory_confirm' || r.entity_kind === 'memory_archive' || r.entity_kind === 'memory_forget' || r.entity_kind === 'memory_supersede_winner') {
        return memIds.has(r.entity_key);
      }
      return false;
    });
    const heads = this.listOplogHeads(brainId);
    return { memories, questions, lwwRegisters, heads };
  }

  /**
   * Replaces ONLY the given Shared Brain local scope from a decrypted `brain_snapshot_v1`
   * without touching any personal scopes, vault_meta, or unrelated brains.
   */
  applyBrainScopeSnapshot(params: {
    brainId: string;
    localScopeName: string;
    memories: Array<Record<string, unknown>>;
    questions?: Array<Record<string, unknown>>;
    lwwRegisters: LwwRegisterRecord[];
    heads: Array<{ target_id: string; scope_id: string; device_id: string; last_seq: number; last_op_hash: string }>;
  }): void {
    this.assertOpen();
    if (!this.hasSchema10Support()) throw new Error('Schema 1.0 required for Shared Brains.');
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM questions WHERE scope = ?').run(params.localScopeName);
      this.db.prepare('UPDATE memories SET superseded_by = NULL WHERE scope = ?').run(params.localScopeName);
      this.db.prepare('DELETE FROM memories WHERE scope = ?').run(params.localScopeName);
      this.db.prepare('DELETE FROM oplog_heads WHERE target_id = ?').run(params.brainId);

      const ins = this.db.prepare(
        `INSERT INTO memories (
           id, type, content, scope, source, source_model, confidence, created_at,
           valid_from, superseded_at, superseded_by, forgotten_at, prev_hash, entry_hash,
           metadata, due_at, expires_at, review_after
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const m of params.memories) {
        ins.run(
          m.id,
          m.type,
          m.content,
          typeof m.scope === 'string' && m.scope ? m.scope : params.localScopeName,
          m.source,
          m.source_model ?? null,
          m.confidence ?? 1.0,
          m.created_at,
          m.valid_from ?? null,
          m.superseded_at ?? null,
          m.forgotten_at ?? null,
          m.prev_hash,
          m.entry_hash,
          m.metadata ?? null,
          m.due_at ?? null,
          m.expires_at ?? null,
          m.review_after ?? null,
        );
      }
      const updSup = this.db.prepare('UPDATE memories SET superseded_by = ? WHERE id = ?');
      for (const m of params.memories) {
        if (typeof m.superseded_by === 'string' && m.superseded_by) {
          updSup.run(m.superseded_by, m.id);
        }
      }
      if (params.questions) {
        const insQ = this.db.prepare(
          `INSERT INTO questions (
             id, kind, pair_key, scope, first_id, second_id, state, reason, answer, pick,
             said, correct, correct_id, app, origin, cloud_id, unmapped_pulls, winner_writer,
             answered_at, applied, applied_at, decided_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const q of params.questions) {
          insQ.run(
            q.id,
            q.kind,
            q.pair_key ?? null,
            params.localScopeName,
            q.first_id,
            q.second_id ?? null,
            q.state,
            q.reason ?? null,
            q.answer ?? null,
            q.pick ?? null,
            q.said ?? '',
            q.correct ?? null,
            q.correct_id ?? null,
            q.app ?? 'sync',
            q.origin ?? 'device',
            q.cloud_id ?? null,
            q.unmapped_pulls ?? 0,
            q.winner_writer ?? null,
            q.answered_at ?? new Date().toISOString(),
            q.applied ?? null,
            q.applied_at ?? null,
            q.decided_at ?? null,
          );
        }
      }
      for (const lww of params.lwwRegisters) {
        this.setLwwRegister(lww);
      }
      for (const h of params.heads) {
        if (h.target_id === params.brainId) {
          this.setOplogHead(h.target_id, h.scope_id, h.device_id, h.last_seq, h.last_op_hash);
        }
      }
      this.bumpMutationCounter();
    });
    tx();
  }

  getLwwRegister(entityKind: string, entityKey: string): LwwRegisterRecord | null {
    this.assertOpen();
    if (!this.hasSchema10Support()) return null;
    const row = this.db
      .prepare('SELECT * FROM sync_lww_registers WHERE entity_kind = ? AND entity_key = ?')
      .get(entityKind, entityKey) as LwwRegisterRecord | undefined;
    return row ?? null;
  }

  setLwwRegister(record: LwwRegisterRecord): void {
    this.assertOpen();
    if (!this.hasSchema10Support()) return;
    this.db
      .prepare(
        `INSERT INTO sync_lww_registers
           (entity_kind, entity_key, hlc_wall_ms, hlc_logical, hlc_device_id, hlc_op_id, value_state)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(entity_kind, entity_key) DO UPDATE SET
           hlc_wall_ms = excluded.hlc_wall_ms,
           hlc_logical = excluded.hlc_logical,
           hlc_device_id = excluded.hlc_device_id,
           hlc_op_id = excluded.hlc_op_id,
           value_state = excluded.value_state`,
      )
      .run(
        record.entity_kind,
        record.entity_key,
        record.hlc_wall_ms,
        record.hlc_logical,
        record.hlc_device_id,
        record.hlc_op_id,
        record.value_state,
      );
  }

  listLwwRegisters(): LwwRegisterRecord[] {
    this.assertOpen();
    if (!this.hasSchema10Support()) return [];
    return this.db
      .prepare('SELECT * FROM sync_lww_registers ORDER BY entity_kind ASC, entity_key ASC')
      .all() as LwwRegisterRecord[];
  }

  upsertScopeKey(rec: ScopeKeyRecord): void {
    this.assertOpen();
    if (!this.hasSchema10Support()) throw new Error('Schema 1.0 required for scope_keys.');
    this.db
      .prepare(
        `INSERT INTO scope_keys (brain_id, scope_id, local_scope_name, epoch, scope_key_b64, active, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_id, epoch) DO UPDATE SET
           scope_key_b64 = excluded.scope_key_b64,
           active = excluded.active,
           updated_at = excluded.updated_at`,
      )
      .run(
        rec.brain_id,
        rec.scope_id,
        rec.local_scope_name,
        rec.epoch,
        rec.scope_key_b64,
        rec.active ? 1 : 0,
        rec.updated_at,
      );
    this.bumpMutationCounter();
  }

  getScopeKey(scopeId: string, epoch?: number): ScopeKeyRecord | null {
    this.assertOpen();
    if (!this.hasSchema10Support()) return null;
    const row =
      epoch !== undefined
        ? (this.db
            .prepare('SELECT * FROM scope_keys WHERE scope_id = ? AND epoch = ?')
            .get(scopeId, epoch) as (Omit<ScopeKeyRecord, 'active'> & { active: number }) | undefined)
        : (this.db
            .prepare('SELECT * FROM scope_keys WHERE scope_id = ? AND active = 1 ORDER BY epoch DESC LIMIT 1')
            .get(scopeId) as (Omit<ScopeKeyRecord, 'active'> & { active: number }) | undefined);
    if (!row) return null;
    return { ...row, active: row.active === 1 };
  }

  listScopeKeys(): ScopeKeyRecord[] {
    this.assertOpen();
    if (!this.hasSchema10Support()) return [];
    const rows = this.db
      .prepare('SELECT * FROM scope_keys ORDER BY local_scope_name ASC, epoch ASC')
      .all() as Array<Omit<ScopeKeyRecord, 'active'> & { active: number }>;
    return rows.map((r) => ({ ...r, active: r.active === 1 }));
  }

  upsertBrainIdentity(rec: BrainIdentityRecord): void {
    this.assertOpen();
    if (!this.hasSchema10Support()) throw new Error('Schema 1.0 required for brain_identities.');
    this.db
      .prepare(
        `INSERT INTO brain_identities (
           brain_id, scope_id, local_scope_name, role, member_id,
           owner_signing_pk, owner_signing_sk_b64, member_signing_pk, member_signing_sk_b64,
           member_kx_pk, member_kx_sk_b64, brain_device_id, brain_token, current_epoch, revoked, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(brain_id) DO UPDATE SET
           current_epoch = excluded.current_epoch,
           revoked = excluded.revoked,
           updated_at = excluded.updated_at`,
      )
      .run(
        rec.brain_id,
        rec.scope_id,
        rec.local_scope_name,
        rec.role,
        rec.member_id,
        rec.owner_signing_pk,
        rec.owner_signing_sk_b64,
        rec.member_signing_pk,
        rec.member_signing_sk_b64,
        rec.member_kx_pk,
        rec.member_kx_sk_b64,
        rec.brain_device_id,
        rec.brain_token,
        rec.current_epoch,
        rec.revoked ? 1 : 0,
        rec.created_at,
        rec.updated_at,
      );
    this.bumpMutationCounter();
  }

  private mapBrainIdentityRow(row: Omit<BrainIdentityRecord, 'revoked'> & { revoked: number }): BrainIdentityRecord {
    return { ...row, revoked: row.revoked === 1 };
  }

  getBrainIdentity(brainId: string): BrainIdentityRecord | null {
    this.assertOpen();
    if (!this.hasSchema10Support()) return null;
    const row = this.db.prepare('SELECT * FROM brain_identities WHERE brain_id = ?').get(brainId) as
      | (Omit<BrainIdentityRecord, 'revoked'> & { revoked: number })
      | undefined;
    return row ? this.mapBrainIdentityRow(row) : null;
  }

  getBrainByLocalScope(localScopeName: string): BrainIdentityRecord | null {
    this.assertOpen();
    if (!this.hasSchema10Support()) return null;
    const row = this.db.prepare('SELECT * FROM brain_identities WHERE local_scope_name = ?').get(localScopeName) as
      | (Omit<BrainIdentityRecord, 'revoked'> & { revoked: number })
      | undefined;
    return row ? this.mapBrainIdentityRow(row) : null;
  }

  listBrainIdentities(): BrainIdentityRecord[] {
    this.assertOpen();
    if (!this.hasSchema10Support()) return [];
    const rows = this.db.prepare('SELECT * FROM brain_identities ORDER BY created_at ASC').all() as Array<
      Omit<BrainIdentityRecord, 'revoked'> & { revoked: number }
    >;
    return rows.map((r) => this.mapBrainIdentityRow(r));
  }

  /**
   * Deterministic op-log fold (ADR 0103 §6.2): applies one verified remote op
   * inside a single SQLite transaction, preserving creation-immutable hashes
   * and enforcing absorbing forget tombstones + non-destructive conflicts.
   */
  applyRemoteOp(
    opPayload: OplogOpPayload,
    meta: { targetId: string; opId: string; scopeId: string; deviceId: string; deviceSeq: number; hlc: string; opHash: string },
  ): { applied: boolean; parentForgottenConflict?: boolean; pairConflictId?: string; projectConflict?: string } {
    this.assertOpen();
    if (!this.hasSchema10Support()) throw new Error('Schema 1.0 required for applyRemoteOp.');
    if (this.isOplogApplied(meta.targetId, meta.opId)) {
      return { applied: false };
    }

    const ts = parseHlc(meta.hlc);
    const incomingTuple = { wall_ms: ts.wall_ms, logical: ts.logical, device_id: meta.deviceId, op_id: meta.opId };
    let parentForgottenConflict = false;
    let pairConflictId: string | undefined;
    let projectConflict: string | undefined;

    this.db.transaction(() => {
      const { kind, scope, data } = opPayload;
      if (kind === 'remember') {
        const entry = data.entry as MemoryEntry;
        const existing = this.getEntry(entry.id);
        const forgottenReg = this.getLwwRegister('memory_forget', entry.id);
        if (!existing && !forgottenReg) {
          this.prepareEntryInsert().run(this.entryParams(entry));
          const tips = this.getChainHeads();
          if (tips.includes(entry.entry_hash)) {
            this.setMeta('chain_head', entry.entry_hash);
          }
        }
      } else if (kind === 'forget') {
        const memoryId = String(data.id ?? '');
        const forgottenAt = String(data.forgotten_at ?? new Date(ts.wall_ms).toISOString());
        const existing = this.getEntry(memoryId);
        if (existing) {
          this.db
            .prepare(
              "UPDATE memories SET content = '', metadata = NULL, forgotten_at = ?, due_at = NULL, expires_at = NULL, review_after = NULL WHERE id = ?",
            )
            .run(forgottenAt, memoryId);
          this.db.prepare('DELETE FROM entity_links WHERE memory_id = ?').run(memoryId);
          if (existing.superseded_by) {
            const child = this.getEntry(existing.superseded_by);
            if (child && child.forgotten_at === null) {
              parentForgottenConflict = true;
              this.setLwwRegister({
                entity_kind: 'review_required',
                entity_key: child.id,
                hlc_wall_ms: incomingTuple.wall_ms,
                hlc_logical: incomingTuple.logical,
                hlc_device_id: incomingTuple.device_id,
                hlc_op_id: incomingTuple.op_id,
                value_state: 'parent_forgotten',
              });
            }
          }
        }
        this.setLwwRegister({
          entity_kind: 'memory_forget',
          entity_key: memoryId,
          hlc_wall_ms: incomingTuple.wall_ms,
          hlc_logical: incomingTuple.logical,
          hlc_device_id: incomingTuple.device_id,
          hlc_op_id: incomingTuple.op_id,
          value_state: forgottenAt,
        });
      } else if (kind === 'supersede') {
        const oldId = String(data.old_id ?? '');
        const nextEntry = data.entry as MemoryEntry;
        const supersededAt = String(data.superseded_at ?? nextEntry.created_at);
        if (!this.getEntry(nextEntry.id)) {
          this.prepareEntryInsert().run(this.entryParams(nextEntry));
          const tips = this.getChainHeads();
          if (tips.includes(nextEntry.entry_hash)) {
            this.setMeta('chain_head', nextEntry.entry_hash);
          }
        }
        const oldRow = this.getEntry(oldId);
        const forgottenReg = this.getLwwRegister('memory_forget', oldId);
        if (oldRow?.forgotten_at !== null && oldRow !== undefined || forgottenReg !== null) {
          parentForgottenConflict = true;
          this.setLwwRegister({
            entity_kind: 'review_required',
            entity_key: nextEntry.id,
            hlc_wall_ms: incomingTuple.wall_ms,
            hlc_logical: incomingTuple.logical,
            hlc_device_id: incomingTuple.device_id,
            hlc_op_id: incomingTuple.op_id,
            value_state: 'parent_forgotten',
          });
        } else if (oldRow) {
          const prevWinner = this.getLwwRegister('memory_supersede_winner', oldId);
          if (!oldRow.superseded_by) {
            this.db
              .prepare('UPDATE memories SET superseded_at = ?, superseded_by = ?, due_at = NULL, expires_at = NULL, review_after = NULL WHERE id = ?')
              .run(supersededAt, nextEntry.id, oldId);
            this.setLwwRegister({
              entity_kind: 'memory_supersede_winner',
              entity_key: oldId,
              hlc_wall_ms: incomingTuple.wall_ms,
              hlc_logical: incomingTuple.logical,
              hlc_device_id: incomingTuple.device_id,
              hlc_op_id: incomingTuple.op_id,
              value_state: nextEntry.id,
            });
          } else if (oldRow.superseded_by !== nextEntry.id) {
            const existingWinner = oldRow.superseded_by;
            const wins =
              !prevWinner ||
              compareHlc(incomingTuple, {
                wall_ms: prevWinner.hlc_wall_ms,
                logical: prevWinner.hlc_logical,
                device_id: prevWinner.hlc_device_id,
                op_id: prevWinner.hlc_op_id,
              }) > 0;
            if (wins) {
              this.db
                .prepare('UPDATE memories SET superseded_at = ?, superseded_by = ? WHERE id = ?')
                .run(supersededAt, nextEntry.id, oldId);
              this.setLwwRegister({
                entity_kind: 'memory_supersede_winner',
                entity_key: oldId,
                hlc_wall_ms: incomingTuple.wall_ms,
                hlc_logical: incomingTuple.logical,
                hlc_device_id: incomingTuple.device_id,
                hlc_op_id: incomingTuple.op_id,
                value_state: nextEntry.id,
              });
            }
            // Keep both E1 and E2 live; emit pair conflict record.
            pairConflictId = existingWinner;
            if (this.hasQuestions()) {
              const qid = uuidv4(this.platform.crypto);
              const existingEntry = this.getEntry(existingWinner);
              const pk = pairKey(scope, existingEntry?.content ?? existingWinner, nextEntry.content, this.platform.crypto);
              const already = this.db.prepare('SELECT id FROM questions WHERE pair_key = ?').get(pk);
              if (!already) {
                this.db
                  .prepare(
                    `INSERT INTO questions (id, kind, pair_key, scope, first_id, second_id, state, reason, said, app, origin, answered_at)
                     VALUES (?, 'pair', ?, ?, ?, ?, 'waiting', 'Concurrent offline edit', ?, 'sync-v2', 'device', ?)`,
                  )
                  .run(qid, pk, scope, existingWinner, nextEntry.id, nextEntry.content.slice(0, SAID_MAX), supersededAt);
              }
            }
          }
        }
      } else if (kind === 'page_edit') {
        const project = String(data.project ?? parseProjectSlug(scope) ?? '');
        const nextEntry = data.entry as MemoryEntry;
        const baseRevision = (data.base_revision as string | null | undefined) ?? null;
        if (!this.getEntry(nextEntry.id)) {
          this.prepareEntryInsert().run(this.entryParams(nextEntry));
          const tips = this.getChainHeads();
          if (tips.includes(nextEntry.entry_hash)) {
            this.setMeta('chain_head', nextEntry.entry_hash);
          }
        }
        const currentHeads = this.db
          .prepare("SELECT id, created_at FROM memories WHERE scope = ? AND type = 'working' AND forgotten_at IS NULL AND superseded_at IS NULL AND id != ?")
          .all(scope, nextEntry.id) as Array<{ id: string; created_at: string }>;
        if (currentHeads.length > 0) {
          const curHead = currentHeads[0]!;
          if (baseRevision === curHead.id) {
            this.db
              .prepare('UPDATE memories SET superseded_at = ?, superseded_by = ? WHERE id = ?')
              .run(nextEntry.created_at, nextEntry.id, curHead.id);
          } else {
            // Concurrent divergence: keep deterministic winner by HLC, preserve both revisions, record conflict.
            const prevReg = this.getLwwRegister('project_head', project);
            const wins =
              !prevReg ||
              compareHlc(incomingTuple, {
                wall_ms: prevReg.hlc_wall_ms,
                logical: prevReg.hlc_logical,
                device_id: prevReg.hlc_device_id,
                op_id: prevReg.hlc_op_id,
              }) > 0;
            if (wins) {
              this.db
                .prepare('UPDATE memories SET superseded_at = ?, superseded_by = ? WHERE id = ?')
                .run(nextEntry.created_at, nextEntry.id, curHead.id);
              this.setLwwRegister({
                entity_kind: 'project_head',
                entity_key: project,
                hlc_wall_ms: incomingTuple.wall_ms,
                hlc_logical: incomingTuple.logical,
                hlc_device_id: incomingTuple.device_id,
                hlc_op_id: incomingTuple.op_id,
                value_state: nextEntry.id,
              });
            }
            projectConflict = project;
            this.setMeta(`project_conflict:${project}`, JSON.stringify({ head_a: curHead.id, head_b: nextEntry.id, detected_at: new Date().toISOString() }));
          }
        } else {
          this.setLwwRegister({
            entity_kind: 'project_head',
            entity_key: project,
            hlc_wall_ms: incomingTuple.wall_ms,
            hlc_logical: incomingTuple.logical,
            hlc_device_id: incomingTuple.device_id,
            hlc_op_id: incomingTuple.op_id,
            value_state: nextEntry.id,
          });
        }
      } else if (kind === 'scope_mark') {
        const targetScope = String(data.scope ?? '');
        if (targetScope && (data.announce_only === true || !this.getLwwRegister('scope_announce', targetScope))) {
          this.setLwwRegister({
            entity_kind: 'scope_announce',
            entity_key: targetScope,
            hlc_wall_ms: incomingTuple.wall_ms,
            hlc_logical: incomingTuple.logical,
            hlc_device_id: incomingTuple.device_id,
            hlc_op_id: incomingTuple.op_id,
            value_state: '1',
          });
        }
        if (data.announce_only !== true) {
        const sharedVal = data.shared === true;
        const reg = this.getLwwRegister('scope_share', targetScope);
        const cmp = reg
          ? compareHlc(incomingTuple, {
              wall_ms: reg.hlc_wall_ms,
              logical: reg.hlc_logical,
              device_id: reg.hlc_device_id,
              op_id: reg.hlc_op_id,
            })
          : 1;
        const sameWallLogical =
          reg !== null &&
          incomingTuple.wall_ms === reg.hlc_wall_ms &&
          incomingTuple.logical === reg.hlc_logical;
        // Fail closed: if concurrent equal (wall_ms, logical) disagrees on shared state, or remote explicitly wins with higher HLC, converge deterministically.
        if (sameWallLogical && reg && reg.value_state !== (sharedVal ? '1' : '0')) {
          this.setScopeShared(targetScope, false);
          const win = cmp > 0 ? incomingTuple : {
            wall_ms: reg.hlc_wall_ms,
            logical: reg.hlc_logical,
            device_id: reg.hlc_device_id,
            op_id: reg.hlc_op_id,
          };
          this.setLwwRegister({
            entity_kind: 'scope_share',
            entity_key: targetScope,
            hlc_wall_ms: win.wall_ms,
            hlc_logical: win.logical,
            hlc_device_id: win.device_id,
            hlc_op_id: win.op_id,
            value_state: '0',
          });
        } else if (cmp > 0) {
          this.setScopeShared(targetScope, sharedVal, sharedVal ? String(data.shared_at ?? new Date(ts.wall_ms).toISOString()) : undefined);
          this.setLwwRegister({
            entity_kind: 'scope_share',
            entity_key: targetScope,
            hlc_wall_ms: incomingTuple.wall_ms,
            hlc_logical: incomingTuple.logical,
            hlc_device_id: incomingTuple.device_id,
            hlc_op_id: incomingTuple.op_id,
            value_state: sharedVal ? '1' : '0',
          });
        }
        }
      } else if (kind === 'meta_sync') {
        if (data.scope_key) {
          this.upsertScopeKey(data.scope_key as ScopeKeyRecord);
        }
        if (data.brain_identity) {
          this.upsertBrainIdentity(data.brain_identity as BrainIdentityRecord);
        }
      }

      this.recordOplogApplied({
        target_id: meta.targetId,
        op_id: meta.opId,
        device_id: meta.deviceId,
        device_seq: meta.deviceSeq,
        hlc: meta.hlc,
        op_hash: meta.opHash,
      });
      this.setOplogHead(meta.targetId, meta.scopeId, meta.deviceId, meta.deviceSeq, meta.opHash);
      this.bumpMutationCounter();
    })();

    return { applied: true, parentForgottenConflict, pairConflictId, projectConflict };
  }

  /** Returns the current DAG tip hashes (out-degree 0, or `[GENESIS_HASH]` on empty vault). */
  getChainHeads(): string[] {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT prev_hash, entry_hash FROM memories ORDER BY rowid ASC')
      .all() as Array<{ prev_hash: string; entry_hash: string }>;
    if (rows.length === 0) return [GENESIS_HASH];
    const parents = new Set<string>();
    for (const r of rows) {
      if (r.prev_hash !== GENESIS_HASH) parents.add(r.prev_hash);
    }
    const heads = new Set<string>();
    for (const r of rows) {
      if (!parents.has(r.entry_hash)) heads.add(r.entry_hash);
    }
    if (heads.size === 0) return [rows[rows.length - 1]!.entry_hash];
    return [...heads].sort();
  }

  /**
   * Replays the hash chain / acyclic causal DAG over all entries (ADR 0103 Schema 1.0).
   */
  verifyChain(): { ok: boolean; error?: string } {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT * FROM memories ORDER BY rowid ASC')
      .all() as EntryRow[];
    const metaHead = this.getMeta('chain_head');
    if (rows.length === 0) {
      return metaHead === GENESIS_HASH
        ? { ok: true }
        : { ok: false, error: 'Chain head does not match empty vault.' };
    }

    const entries = rows.map(rowToEntry);
    const byHash = new Map<string, MemoryEntry>();
    for (const entry of entries) {
      if (byHash.has(entry.entry_hash)) {
        return { ok: false, error: `Entry ${entry.id} duplicates entry_hash ${entry.entry_hash}.` };
      }
      if (entry.forgotten_at === null) {
        const expected = computeEntryHash(entry, this.platform.crypto);
        if (entry.entry_hash !== expected) {
          return { ok: false, error: `Entry ${entry.id} hash does not match its content.` };
        }
      } else if (entry.metadata !== null && !isProvenanceOnlyMetadata(entry.metadata)) {
        return { ok: false, error: `Forgotten entry ${entry.id} carries metadata beyond its writer block.` };
      }
      byHash.set(entry.entry_hash, entry);
    }

    const referencedParents = new Set<string>();
    for (const entry of entries) {
      if (entry.prev_hash !== GENESIS_HASH) {
        if (!byHash.has(entry.prev_hash)) {
          return { ok: false, error: `Entry ${entry.id} breaks the chain: prev_hash mismatch.` };
        }
        referencedParents.add(entry.prev_hash);
      }
    }

    // Cycle check across ancestor links.
    const state = new Map<string, 1 | 2>();
    for (const entry of entries) {
      if (state.get(entry.entry_hash) === 2) continue;
      const pathNodes: string[] = [];
      let cur: string | null = entry.entry_hash;
      while (cur && cur !== GENESIS_HASH) {
        const st = state.get(cur);
        if (st === 1) {
          return { ok: false, error: 'Memory hash DAG contains a cycle.' };
        }
        if (st === 2) break;
        state.set(cur, 1);
        pathNodes.push(cur);
        const node = byHash.get(cur);
        cur = node ? node.prev_hash : null;
      }
      for (const h of pathNodes) state.set(h, 2);
    }

    const tips = entries.filter((e) => !referencedParents.has(e.entry_hash)).map((e) => e.entry_hash);
    if (tips.length === 0 || !tips.includes(metaHead)) {
      return { ok: false, error: 'Chain head does not match the last entry.' };
    }
    return { ok: true };
  }

  /** Complete, human-readable export per SPEC/memory-schema.md. Embeddings are never exported. */
  export(): VaultExport {
    this.assertOpen();
    const memories: ExportedMemory[] = this.list({
      includeForgotten: true,
      includeSuperseded: true,
    }).map((entry) => ({
      id: entry.id,
      type: entry.type,
      content: entry.content,
      scope: entry.scope,
      provenance: {
        source: entry.source,
        source_model: entry.source_model,
        confidence: entry.confidence,
        created_at: entry.created_at,
        prev_hash: entry.prev_hash,
        entry_hash: entry.entry_hash,
      },
      validity: {
        valid_from: entry.valid_from,
        superseded_at: entry.superseded_at,
        superseded_by: entry.superseded_by,
        forgotten_at: entry.forgotten_at,
        ...(entry.due_at !== undefined ? { due_at: entry.due_at } : {}),
        ...(entry.expires_at !== undefined ? { expires_at: entry.expires_at } : {}),
        ...(entry.review_after !== undefined ? { review_after: entry.review_after } : {}),
      },
      metadata: entry.metadata,
    }));
    const projectStates = this.listProjectStates();
    const entityLinks = this.listEntityLinks();
    const chainHeads = this.getChainHeads();
    return {
      northkeep_export: {
        schema_version: this.getMeta('schema_version'),
        vault_id: this.getMeta('vault_id'),
        exported_at: new Date().toISOString(),
        chain_head: this.getMeta('chain_head'),
        ...(this.hasSchema10Support() ? { chain_heads: chainHeads } : {}),
        sync_generation: this.getSyncGeneration(),
      },
      memories,
      // Sharing marks are user state, not derived cache, so invariant #4 says
      // they survive a rebuild. Only shares are listed; absence = private.
      shared_scopes: this.sharedScopeRows().map((r) => ({ scope: r.scope, shared_at: r.shared_at })),
      // ADR 0092: what apps reported and what became of it is user state too.
      ...(this.hasQuestions() ? { questions: this.questionRecords() } : {}),
      // ADR 0093: what cleanups in chat changed, oldest first.
      ...(this.getMetaOptional(TIDY_CHANGES_KEY) === undefined ? {} : { tidy: this.tidyChanges().reverse() }),
      ...(projectStates.length > 0 ? { project_states: projectStates } : {}),
      ...(entityLinks.length > 0 ? { entity_links: entityLinks } : {}),
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.vectors.clear();
    this.db.close();
    memzero(this.key, this.platform.crypto);
  }

  private getMeta(key: string): string {
    const row = this.getMetaOptional(key);
    if (row === undefined) throw new Error(`Vault is missing required metadata "${key}".`);
    return row;
  }

  private getMetaOptional(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM vault_meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  private setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO vault_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Vault is closed.');
  }
}

/**
 * Hash input per SPEC v0.2: the immutable-at-creation fields plus prev_hash.
 * Mutable bookkeeping (superseded_at, superseded_by, forgotten_at) is
 * deliberately excluded — those fields change after the fact, and hashing
 * them would break the chain on every legitimate supersede/forget.
 */
/** Read-only: whether import would refuse this slug. Lets a dry run say "exists" without writing. */
export function projectScopeInUse(vault: Vault, slug: string): boolean {
  return vault.projectScopeInUse(slug);
}

export function computeEntryHash(entry: MemoryEntry, provider?: CryptoProvider): string {
  return blake2bHex(
    canonicalJson({
      id: entry.id,
      type: entry.type,
      content: entry.content,
      scope: entry.scope,
      source: entry.source,
      source_model: entry.source_model,
      confidence: entry.confidence,
      created_at: entry.created_at,
      valid_from: entry.valid_from,
      metadata: entry.metadata,
      prev_hash: entry.prev_hash,
    }),
    provider ?? getPlatform().crypto,
  );
}

/**
 * RFC 4122 v4 UUID built from platform random bytes — replaces node:crypto's
 * randomUUID so vault.ts carries no Node dependency (the ids are random; there is
 * no byte-exact contract to preserve, only the v4 shape).
 */
/** The live project document: the one working row in a valid project scope. */
const FORGOTTEN_CONNECTOR_IDS_KEY = 'forgotten_connector_ids';
/** Enough for any backlog of unacknowledged rows; old ids fall off the front. */
const FORGOTTEN_CONNECTOR_IDS_KEPT = 2000;
const FORGOTTEN_LIVING_PAGES_KEY = 'forgotten_living_pages';
const FORGOTTEN_LIVING_PAGES_KEPT = 200;
const TIDY_CHANGES_KEY = 'tidy_changes';
const TIDY_DAY_KEY = 'tidy_day';
/** A combined text is an app's wording, so it starts a little below a saved fact. */
const TIDY_COMBINED_CONFIDENCE = 0.9;

/** The Cloud Connect row a memory was pulled from, if any. The id is random and says nothing about the memory. */
function connectorRowId(metadata: Record<string, unknown> | null): string | null {
  const connector = metadata?.connector;
  const serverId = typeof connector === 'object' && connector !== null ? (connector as { server_id?: unknown }).server_id : undefined;
  return typeof serverId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(serverId) ? serverId : null;
}

function isLiveProjectDocument(row: { type: string; scope: string; superseded_at: string | null; forgotten_at: string | null }): boolean {
  return row.type === 'working' && parseProjectSlug(row.scope) !== null && row.superseded_at === null && row.forgotten_at === null;
}

/** The agent write rule refuses as a project refusal, so callers see invalid_request. */
function agentRule(check: () => void): void {
  try {
    check();
  } catch (error) {
    if (error instanceof MilestoneError) throw new ProjectHandoffError('invalid_request', error.message);
    throw error;
  }
}

function uuidv4(provider: CryptoProvider): string {
  const b = provider.randomBytes(16);
  b[6] = (b[6]! & 0x0f) | 0x40; // version 4
  b[8] = (b[8]! & 0x3f) | 0x80; // variant 10xx
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface QuestionRow extends Omit<QuestionRecord, 'applied'> {
  applied: string | null;
}

function rowToQuestion(row: QuestionRow): QuestionRecord {
  return { ...row, applied: row.applied === null ? null : (JSON.parse(row.applied) as QuestionApplied) };
}

function priorOf(r: QuestionRecord): PriorRecord {
  return { state: r.state as QuestionState, pick: r.pick, app: r.app };
}

/** ADR 0092 section 2: what markReplaced refuses, refused before anything is recorded. */
function assertSettleable(first: MemoryEntry, second: MemoryEntry): void {
  if (first.id === second.id) throw new AnswerRefusedError('Nothing was recorded: both ids name the same memory.');
  if (first.scope !== second.scope) throw new AnswerRefusedError('Nothing was recorded: the two memories are in different collections.');
  if (isProjectPaperwork(first) || isProjectPaperwork(second)) {
    throw new AnswerRefusedError('Nothing was recorded: project paperwork is settled with the project tools.');
  }
  if (isLivingPageDoc(first) || isLivingPageDoc(second)) {
    throw new AnswerRefusedError('Nothing was recorded: Living Pages are updated with page_update.');
  }
  if (isLivingPageProposal(first) || isLivingPageProposal(second)) {
    throw new AnswerRefusedError('Nothing was recorded: pending Living Page proposals cannot be settled this way.');
  }
  if (isRestoredCopy(first) || isRestoredCopy(second)) {
    throw new AnswerRefusedError('Nothing was recorded: a memory restored from a consolidation cannot be settled this way.');
  }
}

/** The user's words as one line; never text that reads as NorthKeep's own. */
function checkSaid(said: unknown): string {
  const line = typeof said === 'string' ? flatLine(said) : '';
  if (line === '') throw new AnswerRefusedError("Nothing was recorded: said must hold the user's own words.");
  if (line.length > SAID_MAX) throw new AnswerRefusedError(`Nothing was recorded: said is longer than ${SAID_MAX} characters.`);
  if (startsWithNorthKeep(line) || holdsNoteMarker(line)) throw new AnswerRefusedError("Nothing was recorded: said must hold the user's own words.");
  return line;
}

/** The same checks as an answer's words, in the cleanup's own wording. */
function tidySaid(said: unknown): string {
  try {
    return checkSaid(said);
  } catch (err) {
    if (err instanceof AnswerRefusedError) throw new TidyRefusedError(err.message.replace('Nothing was recorded', 'Nothing was changed'));
    throw err;
  }
}

function checkCorrect(answer: AnswerChoice, correct: unknown): string | null {
  const given = typeof correct === 'string' && correct.trim() !== '';
  if (answer !== 'neither') {
    if (given) throw new AnswerRefusedError('Nothing was recorded: correct goes only with the answer neither.');
    return null;
  }
  if (!given) throw new AnswerRefusedError('Nothing was recorded: the answer neither needs the right fact in correct.');
  const text = (correct as string).trim();
  if (text.length > CORRECT_MAX) throw new AnswerRefusedError(`Nothing was recorded: correct is longer than ${CORRECT_MAX} characters.`);
  if (startsWithNorthKeep(text) || holdsNoteMarker(text)) throw new AnswerRefusedError('Nothing was recorded: correct must hold the right fact.');
  return text;
}

const SCHEMA_06_UPGRADE_REQUIRED = 'This vault uses schema < 0.6. Open and migrate it on NorthKeep desktop before using Schema 0.6 features.';

function normalizeOptionalIso(value: string | null | undefined, label: string): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (!Number.isFinite(Date.parse(trimmed))) {
    throw new Error(`Invalid ISO timestamp for ${label}: "${value}".`);
  }
  return trimmed;
}

function rowToEntry(row: EntryRow): MemoryEntry {
  return {
    id: row.id,
    type: row.type as MemoryEntry['type'],
    content: row.content,
    scope: row.scope,
    source: row.source,
    source_model: row.source_model,
    confidence: row.confidence,
    created_at: row.created_at,
    valid_from: row.valid_from,
    superseded_at: row.superseded_at,
    superseded_by: row.superseded_by,
    forgotten_at: row.forgotten_at ?? null,
    ...(row.due_at !== undefined && row.due_at !== null ? { due_at: row.due_at } : {}),
    ...(row.expires_at !== undefined && row.expires_at !== null ? { expires_at: row.expires_at } : {}),
    ...(row.review_after !== undefined && row.review_after !== null ? { review_after: row.review_after } : {}),
    prev_hash: row.prev_hash,
    entry_hash: row.entry_hash,
    metadata: row.metadata === null ? null : (JSON.parse(row.metadata) as Record<string, unknown>),
  };
}

/**
 * The metadata a blanked revision keeps, serialized: a lone, well-formed writer
 * block, or null. A malformed block is dropped rather than kept, so a blanked
 * row can never carry something verifyChain would then reject.
 */
function keptProvenanceMetadata(raw: string | null): string | null {
  if (raw === null) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const block = (parsed as Record<string, unknown>)[PROJECT_PROVENANCE_METADATA_KEY];
  if (block === undefined) return null;
  const only = { [PROJECT_PROVENANCE_METADATA_KEY]: block };
  return isProvenanceOnlyMetadata(only) ? JSON.stringify(only) : null;
}

/** Exactly one key, the writer block, and a block a reader accepts. */
function isProvenanceOnlyMetadata(metadata: Record<string, unknown>): boolean {
  const keys = Object.keys(metadata);
  if (keys.length !== 1 || keys[0] !== PROJECT_PROVENANCE_METADATA_KEY) return false;
  return readProjectProvenance({ metadata } as MemoryEntry) !== null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/**
 * ADR 0090 D3: a confirmed memory is not marked down for length. Cut, it lost
 * half its confirmed boost too and fell behind fresh notes that only repeated
 * the question.
 */
function keywordMatch(weights: ReadonlyMap<string, number>, entry: MemoryEntry, entryTerms: ReadonlySet<string>): number {
  const share = weightedMatch(weights, entryTerms);
  return isConfirmed(entry.metadata) ? share : share * (1 - lengthPenalty(entryTerms.size));
}

/**
 * ADR 0090 D2: recency, type and the confirmed boost multiply the match. Added
 * to it, they outweighed it, and any row that touched the query could win.
 */
function bonusFactor(entry: MemoryEntry, now: number): number {
  const ageDays = Math.max(0, now - Date.parse(entry.created_at)) / 86_400_000;
  const recency = 0.3 * Math.exp(-ageDays / 30);
  // ADR 0092: an answer accepted in chat gets half the boost and keeps the length penalty.
  const level = confirmationLevel(entry.metadata);
  const boost = level === 2 ? CONFIRMED_BOOST : level === 1 ? CONFIRMED_BOOST / 2 : 0;
  return 1 + recency + (TYPE_PRIORITY[entry.type] ?? 0) + boost;
}

const TYPE_PRIORITY: Record<string, number> = {
  identity: 0.15,
  semantic: 0.1,
  procedural: 0.05,
};

/** How strongly cosine similarity (0..1) counts relative to the keyword signal.
 * Keyword overlap tops out near 1.0, recency at 0.3, type at 0.15 — a weight of
 * 0.7 lets meaning meaningfully re-rank without steamrolling exact matches. */
const SEMANTIC_WEIGHT = 0.7;
/** Minimum cosine for a keyword-less entry to survive as a semantic-only hit.
 * Measured for nomic-embed-text: 0.6 dropped about half of correct paraphrases,
 * and below 0.5 unrelated rows fill the results. Another model needs its own. */
const SEMANTIC_FLOOR = 0.52;

/** Cosine similarity of two vectors; 0 on length mismatch or a zero vector. */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Parse a vault_meta sync_generation TEXT value as a non-negative integer.
 * Rejects NaN, negatives, and non-integers (including "10.0" / "1e2") so a
 * TEXT compare can never sneak through.
 */
export function parseSyncGeneration(raw: string): number {
  if (!/^(0|[1-9]\d*)$/.test(raw)) {
    throw new VaultSyncGenerationError(
      `Vault sync_generation is invalid (${JSON.stringify(raw)}). Local vault was not changed.`,
    );
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < 0 || !Number.isSafeInteger(n)) {
    throw new VaultSyncGenerationError(
      `Vault sync_generation is invalid (${JSON.stringify(raw)}). Local vault was not changed.`,
    );
  }
  return n;
}

function vectorKey(memoryId: string, model: string): string {
  return `${model}\u0000${memoryId}`;
}

/** Reads a numeric PRAGMA as a row: both drivers return rows from prepare().get(). */
function pragmaNumber(db: SqliteDb, name: string): number {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined | null;
  const value = row ? Object.values(row)[0] : undefined;
  return typeof value === 'number' ? value : Number(value ?? 0);
}
