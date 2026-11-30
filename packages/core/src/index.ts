export * from './types.js';
export * from './search-rules.js';
export * from './canonical.js';
export * from './consolidation.js';
export * from './project-handoff.js';
export * from './agent-write-limits.js';
export * from './project-milestones.js';
export * from './project-notes.js';
export * from './project-notes-crypto.js';
export * from './project-export.js';
export * from './project-import.js';
export { flatLine, tameOneLine } from './text-safe.js';
export * from './project-board.js';
export * from './tidy.js';
export {
  KDF_INTERACTIVE,
  KDF_MODERATE,
  DEVICE_SECRET_BYTES,
  SALT_BYTES,
  NONCE_BYTES,
  AEAD_OVERHEAD,
  KEY_BYTES,
  VaultAuthError,
  VaultChangedError,
  VaultSchemaError,
  generateDeviceSecret,
  deriveNotesKey,
  type KdfParams,
} from './crypto.js';
export {
  Vault,
  PROJECT_COMPACT_DEFAULT_KEEP,
  PROJECT_COMPACT_MAX_KEEP,
  onVaultSave,
  type AutoCompaction,
  type ProjectCompaction,
  type ProjectCompactionResult,
  type VaultSaveListener,
  computeEntryHash,
  cosineSimilarity,
  parseSyncGeneration,
  projectScopeInUse,
  isRestoredCopy,
  ClearReplacedError,
  AnswerRefusedError,
  UndoAnswerError,
  type ResolveAnswerInput,
  type CloudAnswerIn,
  type CloudAnswerContext,
  type CloudAnswerTakeIn,
  UNMAPPED_PULLS_VOID,
  type ResolveAnswerResult,
  type WaitingQuestion,
  type VaultHeader,
  type VaultOptions,
} from './vault.js';
export { deriveMasterKey, memzero } from './crypto.js';
export { withFileLock, FileLockTimeoutError, type FileLockOptions } from './lock.js';
export * from './platform.js';
export * from './host-phrase.js';
export { getPlatform, setPlatform, type Platform } from './platform-context.js';
export type { CryptoProvider } from './crypto-provider.js';
export type { SqliteDb, SqliteDriver, SqliteStatement } from './sqlite-driver.js';
export type { VaultStorage } from './vault-storage.js';
export {
  PROJECT_DOC_MAX_CHARS,
  PROJECT_DOC_CAP_MESSAGE,
  PROJECT_LOG_KEEP_ENTRIES,
  PROJECT_LOG_ARCHIVE_HEADING,
  PROJECT_DRAFT_LINE_PREFIX,
  formatLogArchive,
  formatProjectDraftLine,
  isProjectDraft,
  setProjectDraft,
  isProjectLogArchive,
  rollProjectLog,
  splitLogEntries,
  type RolledProjectDoc,
  PROJECT_SCOPE_PREFIX,
  PROJECT_SLUG_PATTERN,
  PROJECT_SECTION_HEADINGS,
  assertProjectDocSize,
  emptyProjectDoc,
  firstNonEmptyLine,
  getProjectSection,
  isProjectScope,
  isValidProjectSlug,
  mergeProjectDoc,
  parseProjectDoc,
  parseProjectSlug,
  projectScope,
  projectSectionKind,
  serializeProjectDoc,
  type ProjectDoc,
  type ProjectDocSection,
  type ProjectDocUpdate,
  type ProjectSectionHeading,
} from './project-doc.js';
export {
  PROJECT_WORKING_MEMORY_MESSAGE,
  ProjectWorkingMemoryError,
  assertNotNewProjectWorkingMemory,
  projectWorkingMemoryMessage,
} from './project-working-memory.js';
export { readNerReply, type NerReplyEntity } from './ner-reply.js';
export * from './answer-rules.js';
