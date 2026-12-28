import type { SearchHelp } from './search-rules.js';
import type { TidyChange } from './tidy.js';
export const MEMORY_TYPES = [
  'episodic',
  'semantic',
  'procedural',
  'working',
  'identity',
] as const;

export type MemoryType = (typeof MEMORY_TYPES)[number];

export function isMemoryType(value: string): value is MemoryType {
  return (MEMORY_TYPES as readonly string[]).includes(value);
}

export interface MemoryEntry {
  id: string;
  type: MemoryType;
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
  metadata: Record<string, unknown> | null;
}

export interface RememberInput {
  content: string;
  type: MemoryType;
  scope?: string;
  source?: string;
  sourceModel?: string | null;
  confidence?: number;
  dueAt?: string | null;
  expiresAt?: string | null;
  reviewAfter?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface ListFilter {
  type?: MemoryType;
  scope?: string;
  /** Include tombstoned (forgotten) entries. Default false. */
  includeForgotten?: boolean;
  /** Include superseded entries (older versions replaced by an edit). Default
   * false, so a re-scoped memory shows only in its current scope, not twice. */
  includeSuperseded?: boolean;
  /** Capability allowlist: if set, ONLY these scopes are visible, regardless
   * of any `scope` filter. Undefined = full access (the vault owner). This is
   * the enforcement point for scoped connections (M4). */
  allowedScopes?: string[];
}

export interface RetrieveOptions {
  type?: MemoryType;
  scope?: string;
  limit?: number;
  allowedScopes?: string[];
  /** Leave out project documents and archives, which the project tools serve (ADR 0084 D3). */
  skipProjectPaperwork?: boolean;
  /** Search by meaning also lists rows under the cutoff, after every other result, closest first (ADR 0112 D3). */
  showWeak?: boolean;
}

/** A search from a connected AI app (ADR 0112). */
export interface AppSearchOptions {
  type?: MemoryType;
  scope?: string;
  allowedScopes?: string[];
  /** The limit the app asked for, if it did. */
  limit?: number;
  help: SearchHelp;
  /** Offer the whole list when it fits. Off under name masking (D7). */
  wholeList: boolean;
  /** Results when the app names no limit. */
  defaultLimit: number;
}

export interface AppSearch {
  results: MemoryEntry[];
  /** Ids shown in full however long they are: the first of today's order. */
  whole: Set<string>;
  /** Memories searched, after the scope grant and the filters. */
  searched: number;
  /** The rest of what this app may read, when all of it fits (D5); otherwise null. */
  rest: MemoryEntry[] | null;
  mode: 'semantic' | 'keyword';
  reason?: string;
}

/** True when `scope` is permitted by an allowlist (undefined allowlist = all). */
export function scopeAllowed(scope: string, allowedScopes: string[] | undefined): boolean {
  return allowedScopes === undefined || allowedScopes.includes(scope);
}

export interface ScoredEntry {
  entry: MemoryEntry;
  score: number;
  /** Under the meaning cutoff with no shared word; only with showWeak. */
  weak?: true;
}

/**
 * Produces embedding vectors for text. Injected into the vault so the core has
 * no network dependency of its own and tests stay deterministic without Ollama.
 * The concrete implementation lives in @northkeep/librarian (loopback-locked
 * Ollama, nomic-embed-text). `embed` MUST reject/throw when the model is
 * unavailable — the vault catches that and falls back to keyword ranking.
 */
export interface Embedder {
  /** Model identifier. Used as the cache key so vectors from different models never mix. */
  readonly model: string;
  /** Embedding for `text`. Rejects if the model is unreachable. */
  embed(text: string): Promise<number[]>;
}

/**
 * Result of a semantic (embedding-blended) retrieval. Mirrors the loud-degrade
 * shape of librarian's ExtractionResult: when the embedder is unreachable we
 * fall back to keyword ranking and say so, never silently returning worse
 * results dressed up as semantic ones (invariant #6).
 */
export type SemanticRetrieval =
  | { results: ScoredEntry[]; mode: 'semantic'; semanticAvailable: true }
  | { results: ScoredEntry[]; mode: 'keyword'; semanticAvailable: false; reason?: string };

export interface ExportedMemory {
  id: string;
  type: MemoryType;
  content: string;
  scope: string;
  provenance: {
    source: string;
    source_model: string | null;
    confidence: number;
    created_at: string;
    prev_hash: string;
    entry_hash: string;
  };
  validity: {
    valid_from: string | null;
    superseded_at: string | null;
    superseded_by: string | null;
    forgotten_at: string | null;
    due_at?: string | null;
    expires_at?: string | null;
    review_after?: string | null;
  };
  metadata: Record<string, unknown> | null;
}

export const PROJECT_LIFECYCLE_STATUSES = ['active', 'waiting', 'paused', 'done', 'archived'] as const;
export type ProjectLifecycleStatus = (typeof PROJECT_LIFECYCLE_STATUSES)[number];

export interface ProjectStateRecord {
  scope: string;
  status: ProjectLifecycleStatus;
  updated_at: string;
  updated_by: string;
}

export const ENTITY_LINK_PREDICATES = [
  'owns',
  'manages',
  'partner_in',
  'vendor_for',
  'insured_by',
  'about',
] as const;
export type EntityLinkPredicate = (typeof ENTITY_LINK_PREDICATES)[number];

export interface EntityLink {
  id: string;
  memory_id: string;
  subject: string;
  predicate: EntityLinkPredicate;
  object: string;
  scope: string;
  confidence: number;
  created_at: string;
}

export interface AddEntityLinkInput {
  memory_id: string;
  subject: string;
  predicate: EntityLinkPredicate;
  object: string;
  confidence?: number;
  allowedScopes?: string[];
}

/** A scope the user marked Shared (ADR 0038). Absent scope = private. */
export interface ExportedScopeSharing {
  scope: string;
  shared_at: string | null;
}

export interface VaultExport {
  northkeep_export: {
    schema_version: string;
    vault_id: string;
    exported_at: string;
    chain_head: string;
    /** ADR 0103 (1.0): sorted tip hashes of the causal memory DAG. */
    chain_heads?: string[];
    /**
     * Monotonic counter sealed inside the vault (ADR 0038 addendum). Missing
     * on pre-0.4 exports; readers must treat that as 0.
     */
    sync_generation?: number;
  };
  memories: ExportedMemory[];
  /**
   * Scopes marked Shared with Cloud Connect. User state, so invariant #4 says
   * it must survive an export/rebuild — unlike embeddings, which are cache.
   * Exports written before 0.3 have no such key; readers must treat that as
   * "nothing shared" (fail closed), never as "unknown".
   */
  shared_scopes: ExportedScopeSharing[];
  /**
   * ADR 0092: what AI apps reported the user answered, and what became of it.
   * Bookkeeping outside the hash chain. Missing before 0.5; read as none.
   */
  questions?: QuestionRecord[];
  /** ADR 0093: what cleanups in chat changed, oldest first, with no memory text. Missing before it; read as none. */
  tidy?: TidyChange[];
  /** ADR 0102 (0.6): explicit project lifecycle states. Missing before 0.6; read as none. */
  project_states?: ProjectStateRecord[];
  /** ADR 0102 (0.6): typed 1-hop entity relationships. Missing before 0.6; read as none. */
  entity_links?: EntityLink[];
}

export interface QuestionRecord {
  id: string;
  kind: 'pair' | 'confirm';
  pair_key: string | null;
  scope: string;
  first_id: string;
  second_id: string | null;
  state: 'waiting' | 'applied' | 'both' | 'declined' | 'undone' | 'void';
  reason: string | null;
  answer: 'first' | 'second' | 'both' | 'neither' | null;
  /** Which of the pair's two texts, sorted, the answer favours: a, b, both or neither. */
  pick: 'a' | 'b' | 'both' | 'neither' | null;
  said: string;
  correct: string | null;
  correct_id: string | null;
  app: string;
  origin: 'device' | 'cloud';
  cloud_id: string | null;
  unmapped_pulls: number;
  winner_writer: string | null;
  answered_at: string;
  applied: QuestionApplied | null;
  applied_at: string | null;
  decided_at: string | null;
}

/** What an accepted answer wrote, so its undo reverses exactly that. */
export interface QuestionApplied {
  /** The mark written: "chat" for an answer accepted in chat, "user" for a Yes on the phone. */
  mark: 'chat' | 'user';
  /** False when the winner already carried the user's mark, which then stays on undo. */
  mark_written: boolean;
  /** Memories marked replaced, each by `winner_new`. */
  retired: string[];
  /** The favoured memory as it was, and the row the mark was written on. */
  winner: string | null;
  winner_new: string | null;
  /** Rows given the user's mark by a phone Yes on "both". */
  marked: string[];
}

export const SCHEMA_VERSION = '1.0';
export const GENESIS_HASH = '0'.repeat(64);

export type OplogEnvelopeKind = 'scope_op' | 'vault_control' | 'brain_control';

export type OplogOpKind =
  | 'remember'
  | 'supersede'
  | 'confirm'
  | 'archive'
  | 'consolidate'
  | 'restore_consolidation'
  | 'forget'
  | 'page_edit'
  | 'question_resolve'
  | 'tidy'
  | 'scope_mark'
  | 'meta_sync';

export interface OplogEnvelope {
  v: 2;
  envelope_kind: OplogEnvelopeKind;
  target_id: string;
  op_id: string;
  device_id: string;
  device_seq: number;
  hlc: string;
  prev_op_hash: string;
  scope_id: string;
  epoch: number;
  nonce: string;
  payload: string;
  author_sig?: string;
}

export interface OplogOpPayload {
  kind: OplogOpKind;
  scope: string;
  data: Record<string, unknown>;
}

export type BrainControlKind =
  | 'brain_member_add'
  | 'brain_member_revoke'
  | 'brain_epoch_rotate';

export interface BrainRosterMember {
  member_id: string;
  member_signing_pk: string;
  member_kx_pk: string;
  role: 'owner' | 'member';
}

export interface BrainControlPayload {
  kind: BrainControlKind;
  brain_id: string;
  scope_id: string;
  epoch: number;
  prev_control_hash: string;
  owner_signing_pk: string;
  roster: BrainRosterMember[];
  wrapped_scope_keys: Record<string, string>;
}

export interface LwwRegisterRecord {
  entity_kind: string;
  entity_key: string;
  hlc_wall_ms: number;
  hlc_logical: number;
  hlc_device_id: string;
  hlc_op_id: string;
  value_state: string | null;
}

export interface ScopeKeyRecord {
  brain_id: string;
  scope_id: string;
  local_scope_name: string;
  epoch: number;
  scope_key_b64: string;
  active: boolean;
  updated_at: string;
}

export interface BrainIdentityRecord {
  brain_id: string;
  scope_id: string;
  local_scope_name: string;
  role: 'owner' | 'member';
  member_id: string;
  owner_signing_pk: string;
  owner_signing_sk_b64: string | null;
  member_signing_pk: string;
  member_signing_sk_b64: string;
  member_kx_pk: string;
  member_kx_sk_b64: string;
  brain_device_id: string;
  brain_token: string;
  current_epoch: number;
  revoked: boolean;
  created_at: string;
  updated_at: string;
}

/** Thrown when vault_meta.sync_generation is present but not a non-negative integer. */
export class VaultSyncGenerationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultSyncGenerationError';
  }
}
