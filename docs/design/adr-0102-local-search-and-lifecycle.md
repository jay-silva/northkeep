# ADR 0102: Encrypted Local Search Sidecar, Schema 0.6 Lifecycle Extensions, and Capture/Gardener Loops

Status: Proposed (2026-12-01) — awaiting adversarial review and Jay's acceptance.
Short ADR: `SPEC/decisions/0102-local-search-and-lifecycle.md`.

## 1. Problem & Motivation

NorthKeep's current architecture solves local-first encryption, tamper-evident provenance, and opt-in connector sync, but three friction points limit day-to-day usefulness as a personal and professional second brain:

1. **Cold-start and Ollama-dependent semantic search.** ADR 0067 removed the `embeddings` table from `vault.nkv` to stay under the 4 MB sync cap, leaving vectors in a per-handle RAM cache (`this.vectors` in `packages/core/src/vault.ts`). Every cold process re-embeds candidates over loopback Ollama (`retrieveSemantic`), taking ~20 s for ~859 memories, and users without Ollama installed get exact word matching (`packages/core/src/search-rules.ts`) that misses synonyms, stems, and concept queries ("dachshund" vs "dog").
2. **Fragile project status, unindexed dates, and flat memory retrieval.** `packages/core/src/project-board.ts` infers completion via `isProjectDone` regex on line 1 of `Current Status` (`BOARD_DONE_RULE`), dates are swept out of free-text Markdown (`sweepDates`), and there is no typed way to traverse 1-hop relationships between people, businesses, properties, policies, and vendors without asking an LLM to guess.
3. **Passive capture and uncurated drift.** Captures on iOS (voice memos, Action Button, Share Sheet) and local files/PDFs lack a dedicated on-device `inbox` workflow, while stale projects, abandoned `open_sessions` (`packages/mcp-server/src/open-sessions.ts`), approaching deadlines, and unresolved contradictions require manual checking across separate commands.

ADR 0102 addresses all three together while keeping `vault.nkv` compact, text-canonical, and strictly compliant with all seven invariants in `CLAUDE.md`.

---

## 2. Pillar 1: Encrypted Local Search Sidecar (`index.nkx`)

### 2.1 Relationship to `vault.nkv` and ADR 0067

ADR 0067 rejected an encrypted sidecar cache at the time to avoid introducing derived data at rest and new key handling before shipping the 4 MB sync cap fix. ADR 0102 revisits that deferral under the required cryptographic review gate (Invariant #3) because:

- `vault.nkv` remains completely free of vectors and FTS inverted indexes, preserving the 4 MB sync budget and clean `VaultExport` (`SPEC/memory-schema.md`).
- `index.nkx` is **strictly local, never synced, never uploaded to sync-server or Cloud Connect, and never included in JSON or git exports** (Invariant #4).
- `index.nkx` is **100% disposable**: deleting it never loses user state or provenance, and any vault open can deterministically rebuild it from `vault.nkv`.

### 2.2 Storage Location & Wire Format (`NKX1`)

`index.nkx` lives beside the vault file (for `.../vault.nkv`, sibling `.../index.nkx`; if a custom vault filename `<name>.nkv` is used, `<name>.index.nkx`). Unlike `vault.nkv`, **`index.nkx` keeps no `.bak` file** so deleted or forgotten tokens/vectors never linger in a stale backup copy. Writes go to `index.nkx.tmp-<pid>` with `fsync`, then atomic rename over `index.nkx`.

Because `index.nkx` holds derived plaintext index structures (FTS5 lexemes, doc IDs, vector floats, entity references), the entire SQLite image is encrypted at rest using XChaCha20-Poly1305-IETF — matching `vault.nkv`'s whole-image AEAD design rather than per-row encryption so that table sizes, term counts, and vocabulary shapes cannot leak from SQLite pages on disk.

```text
[ magic "NKX1" (4B) | vault_id (36B ASCII UUID) | nonce (24B) | ciphertext ]
```

- **Header as AEAD Associated Data (AD):** The 64-byte header (`magic || vault_id || nonce`) is passed as `aad` to `aeadEncrypt` / `aeadDecrypt`. Any tampering with header bytes or swapping an `index.nkx` from another vault fails authentication immediately.
- **Fresh nonce:** Every write generates a fresh 24-byte random nonce via `provider.randomBytes(NONCE_BYTES)`.
- **No KDF parameters in header:** `index.nkx` never stores Argon2id parameters or salts; opening it requires an already-unlocked `master_key`.

### 2.3 Key Derivation (Libsodium Only — Invariant #3)

Per `SPEC/security-model.md` and `packages/core/src/crypto-provider.ts`, all crypto uses libsodium primitives only (`sodium-native` on Node, `react-native-libsodium` on mobile):

```text
search_key = crypto_generichash(message = "NKX1_SEARCH_KEY", key = master_key)
```

- Implemented via `CryptoProvider.generichashSecure(SEARCH_KEY_LABEL, masterKey)` (keyed BLAKE2b-256, 32-byte output in guarded `sodium_malloc` memory on Node), paralleling `deriveNotesKey` (`'nk-notes-key-v1'`) in `packages/core/src/crypto.ts`.
- Domain separation guarantees `search_key` is cryptographically independent of `master_key`, `notes_key`, and sync keys. Compromising `search_key` alone cannot decrypt `vault.nkv` (though on an unlocked machine `master_key` is already in process memory).
- **Key lifecycle:** Derived when unlocking or opening the vault (before `Vault.openWithKey` zeroes an input buffer, or held on the unlocked handle) and scrubbed via `memzero` (`sodium_memzero`) in `close()`, lock, and error paths.

### 2.4 Internal SQLite Schema (`index.nkx`)

Inside the decrypted in-memory SQLite database (with `PRAGMA secure_delete = ON`):

1. **`nkx_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`**
   - `nkx_version`: `"1"`
   - `vault_id`: must match `vault_meta.vault_id`
   - `indexed_chain_head`: last `vault_meta.chain_head` reflected in `index.nkx`
   - `indexed_sync_generation`: last `vault_meta.sync_generation` reflected in `index.nkx`
   - `indexed_schema_version`: vault `schema_version` at index time
   - `embedder_model`: active embedding model identifier (e.g. `apple:nl-sentence-v1`, `coreml:minilm-l6-v2`, `ollama:nomic-embed-text`)
   - `embedder_dim`: integer vector dimension
   - `updated_at`: ISO 8601 UTC timestamp
2. **`indexed_docs`**
   - `memory_id TEXT PRIMARY KEY`
   - `scope TEXT NOT NULL`
   - `type TEXT NOT NULL`
   - `entry_hash TEXT NOT NULL`
   - `content_hash TEXT NOT NULL` (unkeyed BLAKE2b-256 of normalized `content` for fast skip when embedding)
   - `is_paperwork INTEGER NOT NULL CHECK (is_paperwork IN (0, 1))` (mirrors `isProjectPaperwork` in `packages/core/src/search-rules.ts` so `memory_retrieve` filters project docs/archives in SQL)
   - `confirmed_level INTEGER NOT NULL DEFAULT 0`
   - `created_at TEXT NOT NULL`
3. **`memories_fts`**
   - `CREATE VIRTUAL TABLE memories_fts USING fts5(memory_id UNINDEXED, content, tokenize = 'porter unicode61 remove_diacritics 1')`
   - Supports Porter stemming (`running` ↔ `run`, `policies` ↔ `policy`), prefix queries, phrase matching, and native SQLite `bm25()` scoring.
4. **`vectors`**
   - `memory_id TEXT NOT NULL`
   - `model TEXT NOT NULL`
   - `dim INTEGER NOT NULL`
   - `content_hash TEXT NOT NULL`
   - `vec BLOB NOT NULL` (little-endian IEEE 754 `Float32Array`, normalized to unit length on write for fast dot-product cosine)
   - `updated_at TEXT NOT NULL`
   - `PRIMARY KEY (memory_id, model)`

### 2.5 On-Device Embedders: Zero-Ollama Baseline + Optional Upgrade

Semantic search must work out of the box without requiring the user to install Ollama or configure terminal services:

| Platform | Default Zero-Install Embedder | Optional Upgrade | Fallback (Invariant #6) |
|---|---|---|---|
| **macOS Desktop / CLI** | Bundled small on-device embedder (CoreML / Apple `NaturalLanguage` `NLEmbedding` or bundled small quantized embedding model via native helper) | Localhost Ollama (`nomic-embed-text` via `@northkeep/librarian`) when running | FTS5 Porter + BM25 keyword mode with loud `semanticAvailable: false` banner/note |
| **iOS (`apps/mobile`)** | Apple `NaturalLanguage` (`NLEmbedding`) / CoreML small embedding model (no separate download required; matches `AppleFMModel` OS-resident philosophy in `packages/platform-mobile/src/local-model/apple-fm.ts`) | Future re-linked `LlamaRnModel` embedding support (currently stubbed in `packages/platform-mobile/src/local-model/llama-rn.ts` pending CocoaPods header fix) | FTS5 BM25 keyword mode with loud `semanticAvailable: false` status |
| **Linux / Headless** | Bundled CPU small model if packaged, else none | Localhost Ollama (`nomic-embed-text`) | FTS5 Porter + BM25 keyword mode with loud `semanticAvailable: false` status |

**Rules:**
- Every embedder sets an explicit `model` string (e.g. `apple:nl-en-v1`, `ollama:nomic-embed-text`). Vectors from different models or dimensions are never compared (`WHERE model = ? AND dim = ?`). Switching embedders retains or replaces vectors cleanly by `(memory_id, model)` without touching `vault.nkv`.
- **No network egress:** On-device embedders never call external networks; Ollama remains strictly loopback-bound per ADR 0049.

### 2.6 Hybrid Query Scoring & Lock-Safe Incremental Refresh

- **Query path:**
  1. Filter candidate `memory_id`s inside `index.nkx` by `scope IN (...)` (`allowedScopes` capability grant enforced before scoring, matching `vault.ts` never-leak-existence semantics), `type`, and `skipProjectPaperwork`.
  2. Run `memories_fts` BM25 query (Porter-stemmed) and vector cosine scan over candidate rows in `vectors` (note: for 500–10,000 memories, scanning normalized `Float32Array` blobs in memory takes single-digit milliseconds, avoiding extra native sqlite-vec extension build risk across Mac/iOS).
  3. Combine normalized FTS5 BM25 + cosine similarity with existing ADR 0090 / ADR 0084 rules (`confirmed` boost, `isOldAgentNote` 30-day demotion, relevance floor) and fetch authoritative decrypted `MemoryEntry` rows from `vault.nkv` by ID.
- **Staleness detection & lock hygiene:**
  - On open/search, verify `nkx_meta.vault_id`, `indexed_chain_head`, and `indexed_sync_generation` against `vault.nkv`.
  - **Fast path (match):** Zero re-indexing, zero re-embedding; search runs immediately.
  - **Incremental path (append/supersede/forget):** Compute missing/changed `memory_id`s (live entries absent from `indexed_docs`, or `indexed_docs` rows whose `memory_id` is now superseded/forgotten in `vault.nkv`) and apply delta updates.
  - **Full rebuild path (`sync_generation` changed unexpectedly, `.bak` restored, AEAD decrypt failed, or `nkx_version` mismatch):** Discard `index.nkx`, rebuild FTS5 synchronously in milliseconds, and lazily/incrementally backfill vectors **outside** the `vault.nkv` advisory lock (`packages/core/src/lock.ts`) so slow embedding never triggers `FileLockTimeoutError` for concurrent writers (resolving the contention documented in `KNOWN-LIMITS.md`).

### 2.7 Strict Hygiene: `forget`, `lock`, `wipe`, and Deletion

- **`forget(id)`:** Immediately upon tombstoning a memory in `vault.nkv`, the same lifecycle flow (or before returning to caller) must:
  1. `DELETE FROM memories_fts WHERE memory_id = ?`
  2. `DELETE FROM vectors WHERE memory_id = ?`
  3. `DELETE FROM indexed_docs WHERE memory_id = ?`
  4. Run `PRAGMA incremental_vacuum` (or full `VACUUM` when free pages exceed threshold, with `PRAGMA secure_delete = ON` active) and re-encrypt `index.nkx` with a fresh random nonce so zero traces of forgotten tokens or embeddings remain in `index.nkx`.
  - If `index.nkx` is absent or temporarily unreadable during `forget()`, mark a stale sentinel / delete `index.nkx` outright so a subsequent open never serves a forgotten entry from an unpurged sidecar.
- **`lock` (`northkeep lock` / `/api/lock`):** Zero `search_key` via `memzero`, clear in-memory LRU/vector buffers, close the decrypted handle. Provide an optional strict setting (`wipe_index_on_lock`) to unlink `index.nkx` on lock for high-sensitivity devices; default keeps `index.nkx` encrypted on disk so unlock stays fast.
- **`wipe` / vault deletion / key rotation:** Deleting or wiping a vault securely unlinks `index.nkx` and any `index.nkx.tmp-*`. Rotating the vault passphrase/device secret changes `master_key`, which changes `search_key`; an unreadable `index.nkx` is automatically deleted and rebuilt cleanly under the new `search_key`.

---

## 3. Pillar 2: Schema `0.6` Additive Extensions

### 3.1 Versioning & Migration (`0.5 -> 0.6`)

Following `SPEC/memory-schema.md` ("Minor versions only add optional fields") and `CLAUDE.md`:

- `SCHEMA_VERSION` advances from `'0.5'` to `'0.6'` in `packages/core/src/types.ts`.
- `migrate()` in `packages/core/src/vault.ts` adds a sequential `if (version === '0.5')` step. Older builds refuse `'0.6'` vaults via `VaultSchemaError` rather than silently dropping new fields.
- Mobile coordination: mirror the ADR 0092 sequencing rule (`makeSchemaSteps` / release coordination) so phone builds understand `0.6` before Mac builds migrate vaults to `0.6`.
- **Hash chain unchanged:** `computeEntryHash` (`SPEC/memory-schema.md` v0.2) remains frozen. None of the Schema `0.6` additions alter the hash input of existing or new `memories` rows, so existing provenance chains remain 100% valid with zero rehashing.

### 3.2 Explicit Project Lifecycle Status (`project_states`)

Today `packages/core/src/project-board.ts` derives completion via `isProjectDone(view.status)` matching `/^(?:done|complete|completed)(?:$|[.:!])/i` on the first non-empty line of `Current Status`, while `waiting`, `paused`, and `archived` have no machine-readable state at all.

Schema `0.6` adds a dedicated `project_states` table in `vault.nkv`:

```sql
CREATE TABLE IF NOT EXISTS project_states (
  scope      TEXT PRIMARY KEY,
  status     TEXT NOT NULL CHECK (status IN ('active', 'waiting', 'paused', 'done', 'archived')),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
) WITHOUT ROWID;
```

- **Why a table outside `memories`:** Project lifecycle transitions (`active` -> `paused` -> `active` -> `done` -> `archived`) are mutable user state (like `scopes.shared` and `questions`), not immutable prose revisions. Keeping status in `project_states` avoids appending noisy dummy memories or forcing 16 KiB project-doc rewrites just to pause or archive a project, and costs one SQLite page when empty.
- **Backward-compatible fallback:** When `project_states` has no row for a `project:<slug>` scope:
  - If `isProjectDone(view.status)` is true, treat effective status as `'done'`.
  - Otherwise treat effective status as `'active'`.
- **Board & MCP integration:** `project_board` reports explicit `status` (excluding `done` and `archived` from `stale`, and surfacing `waiting`/`paused` cleanly). Over MCP, AI apps may propose transitions, or transition only under explicit policy/user approval (never silently archiving or marking `done` on read).

### 3.3 Structured Temporal Fields (`due_at`, `expires_at`, `review_after`)

Schema `0.6` adds three nullable ISO 8601 UTC `TEXT` columns to `memories`:

```sql
ALTER TABLE memories ADD COLUMN due_at TEXT;
ALTER TABLE memories ADD COLUMN expires_at TEXT;
ALTER TABLE memories ADD COLUMN review_after TEXT;
CREATE INDEX IF NOT EXISTS idx_memories_temporal
  ON memories(due_at, expires_at, review_after)
  WHERE forgotten_at IS NULL AND superseded_at IS NULL
    AND (due_at IS NOT NULL OR expires_at IS NOT NULL OR review_after IS NOT NULL);
```

- **Semantics:**
  - `due_at`: hard deadline or filing/payment/action due timestamp (e.g., tax filing, permit renewal).
  - `expires_at`: validity expiration timestamp (e.g., driver's license, insurance policy, passport, contract term).
  - `review_after`: soft reminder timestamp to revisit a fact or decision.
- **Mutable bookkeeping:** Like `superseded_at` and `forgotten_at`, temporal fields are excluded from `computeEntryHash` so setting or clearing a reminder date on an existing memory does not break the hash chain.
- **Forget hygiene:** `forget()` must clear `due_at = NULL, expires_at = NULL, review_after = NULL` alongside `content = ''` and `metadata = NULL` so no temporal hint survives erasure.
- **Format validation:** Core validates strict ISO 8601 UTC (`YYYY-MM-DDTHH:mm:ss(.sss)?Z`) or normalized `YYYY-MM-DD` converted to UTC midnight on write.

### 3.4 Lightweight Typed Entity Links (`entity_links`)

To enable deterministic 1-hop relationship traversal (e.g., `"Which insurer covers 42 Ocean Ave?"` or `"Who are my partners in Acme LLC?"`) without LLM graph hallucination:

```sql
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
```

- **Provenance & Scope Isolation:** Every link is anchored to a backing `memory_id` in the same `scope`. Capability grants (`allowedScopes`) filter `entity_links` strictly by `scope IN (...)` — a 1-hop expansion from a `personal` memory can never traverse into a `client:*` or ungranted scope.
- **Controlled Predicate Vocabulary:** Restricted to the 6 core predicates (`owns`, `manages`, `partner_in`, `vendor_for`, `insured_by`, `about`) to prevent unbounded ontology sprawl while covering ownership, management, partnerships, vendors, insurance, and topic attribution.
- **1-Hop Graph Expansion:** During `retrieve` / `retrieveSemantic`, when top hits match a subject or object (or backing `memory_id`) within `allowedScopes`, NorthKeep performs a bounded 1-hop lookup in `entity_links` (same `allowedScopes`, live non-superseded/non-forgotten `memory_id`s) and includes linked facts with deterministic provenance (`via entity_link: <subject> <predicate> <object>`).
- **Forget hygiene:** Inside `forget()`, `DELETE FROM entity_links WHERE memory_id = ?` executes in the same SQLite transaction as the `memories` tombstone update, guaranteeing zero residual entity names or edges outlive a forgotten memory.

### 3.5 Text-Canonical JSON Export (`VaultExport` v0.6)

Invariant #4 requires complete, human-readable JSON export (`packages/core/src/vault.ts` `export()` and `SPEC/memory-schema.md`):

- `northkeep_export.schema_version`: `"0.6"`
- `memories[].validity`: adds optional `due_at`, `expires_at`, `review_after` (`string | null`, defaulting to `null` on pre-0.6 exports).
- Top-level `project_states`: array of `{ scope, status, updated_at, updated_by }`, sorted by `scope`. Omitted or `[]` on pre-0.6 exports.
- Top-level `entity_links`: array of `{ id, memory_id, subject, predicate, object, scope, confidence, created_at }`, sorted by `created_at, id`. Omitted or `[]` on pre-0.6 exports.
- **Round-trip completeness:** Importing a `0.6` export reconstructs `memories` (including temporal fields), `shared_scopes`, `questions`, `tidy`, `project_states`, and `entity_links`, then regenerates `index.nkx` locally from scratch. `index.nkx` is never exported.

---

## 4. Pillar 3: Active Second-Brain Capture & Gardener Loops

### 4.1 Capture: iOS `inbox` Scope & Local Document/PDF Drop

#### A. Dedicated `inbox` Scope
- Introduces a well-known private-by-default scope `inbox` (`scopes` row absent / `shared = 0` per ADR 0038).
- Capture into `inbox` is **append-only staging**: items land as `working` or `episodic` memories with provenance `source` (`ios:voice-memo`, `ios:action-button`, `ios:share-sheet`, `desktop:file-drop`, `cli:capture`) and optional `review_after` set to encourage triage.
- `inbox` is **never auto-shared** to Cloud Connect even if "share projects by default" (ADR 0086) is enabled (since `inbox` is not a `project:<slug>` scope).

#### B. iOS Voice Memo / Action Button / Share Sheet
- **Voice Memo & Action Button (`apps/mobile`):** Records audio locally and transcribes **strictly on-device** using iOS on-device speech recognition (`SFSpeechRecognizer` with `requiresOnDeviceRecognition = true`, or an on-device Whisper/Apple speech pipeline).
  - **Fail closed (Invariant #1 & #6):** Never fall back silently to server-backed dictation/transcription. If on-device speech recognition is unavailable on the device/locale, surface a clear error and retain the audio only locally if the user chooses, without transmitting audio over the network.
  - Raw audio files are temporary capture buffers and deleted immediately after the user confirms or saves the transcribed `inbox` entry (or discarded on cancel).
- **iOS Share Sheet:** Accepts plain text, URLs, or supported files (`.txt`, `.md`, `.csv`, `.json`, `.log`, `.pdf`) via an iOS Share Extension writing into the app group's protected container; ingested into `inbox` only when the vault is unlocked (or queued encrypted under a capture staging key/Apple Data Protection until next unlock, never in plaintext in shared defaults).

#### C. Local Document & PDF Drop (`packages/extract`)
- Desktop and mobile file drops route through `extractText(bytes, filename)` in `packages/extract/src/index.ts`:
  - Supports UTF-8 text (`.txt`, `.md`, `.csv`, `.json`, `.log`) and `.pdf` via bundled serverless `unpdf` (`MAX_OUTPUT_CHARS = 200_000`), making **zero network requests and zero disk scratch writes**.
  - `.docx` remains unsupported today (`UnsupportedFileTypeError`), surfaced plainly to the user.
- Extracted content is stored locally in `inbox` (or a user-selected target scope) as untrusted input: sanitized on display (`tameOneLine` / fence-marker stripping where rendered in summaries) and never sent to any cloud model provider unless the user explicitly sends it through an active redaction tier (Invariant #1a).

### 4.2 Gardener Loop & `brain_brief`

The Gardener is a bounded synthesis and hygiene pass (scheduled locally on Mac while unlocked, or invoked on demand via CLI `northkeep brief` / `northkeep gardener`, Desktop UI, or read-only MCP tool `brain_brief`).

#### Checks Performed (Read-Only Analysis)
1. **Stale & state-mismatched projects:**
   - Finds projects with `project_states.status = 'active'` whose `Log` / `updated_at` exceeds `stale_days` (default 14, reusing `project-board.ts` logic).
   - Flags projects whose `Current Status` prose indicates done/paused/waiting (e.g. `isProjectDone(view.status)` or `"paused"` / `"on hold"` / `"waiting on"`) while `project_states.status` is still `'active'`.
2. **Abandoned `open_sessions` (>48 hours):**
   - Queries `openSessions` (`packages/mcp-server/src/open-sessions.ts`, derived from `~/.northkeep/mcp-calls.log` + `RecordedWriter` provenance).
   - Filters sessions where `now - Date.parse(last_read_at) > 48 * 3600 * 1000` (48 hours) and no write followed.
   - Surfaces them for closure or a brief wrap-up note — **never auto-writing into a project document** (preserving ADR 0052 Claim 2: reads do not plant writes).
3. **Expiring dates, deadlines, & review triggers:**
   - Deterministic SQL query on `memories.due_at`, `memories.expires_at`, and `memories.review_after` within a configurable lookahead window (default 14 days, plus any overdue items), joined with `project-board.ts`'s `dated` rows for backward compatibility.
4. **Unresolved contradictions & pending inbox items:**
   - Counts waiting `questions` (ADR 0092 / ADR 0094), pending Cloud Connect approvals (ADR 0095), and unfiled memories in `inbox`.
   - Optionally (when an on-device local model is available via Ollama or Apple Intelligence), suggests candidate categorizations for `inbox` items or summarizes >48h open session context — **never sending private scopes to cloud providers** (Invariant #1a).

#### `brain_brief` Output Contract
- **Bounded & injection-hardened:** Every rendered line passes `tameBoardText` (`tameOneLine` + `BOARD_FENCE_MARKERS` removal from `project-board.ts`) and strict row/character caps (mirroring ADR 0054's 131,072-byte ceiling).
- **MCP capability & redaction compliance:** When exposed via MCP `brain_brief`, filters strictly by `allowedScopes` (omitting `inbox` and any project/scope outside the caller's grant), applies Tier-1 `maskProjectPayload` / egress masking after truncation, and records a content-free audit row in `mcp-calls.log`.
- **Sections:**
  1. `expiring_and_due` (overdue + next 14 days from `due_at` / `expires_at` / `review_after` / dated actions)
  2. `projects_needing_attention` (stale active projects + status/prose mismatches)
  3. `abandoned_sessions` (`open_sessions` > 48h old)
  4. `inbox_pending` (count + safe one-line previews of unfiled `inbox` items)
  5. `contradictions_and_reviews` (unresolved `questions` / waiting approvals)

#### Human Approval Boundary (Who Decides)
- The Gardener **never** silently archives projects, retires contradictory facts, moves `inbox` items into Shared scopes, or overwrites project prose.
- Every proposed state change (`project_states` transition, `inbox` filing/re-scoping, memory consolidation/retire, or >48h session wrap) is presented as an explicit proposal in the Desktop/Mobile UI, CLI prompt, or existing chat-answer (`memory_resolve` / `memory_tidy_apply`) flow requiring Jay's confirmation.

---

## 5. Security, Invariants, and Review Gate Analysis

Per `CLAUDE.md` **Review gate**, ADR 0102 triggers an adversarial review before implementation merges because it touches:
- **Crypto & key handling** (Invariant #3): derives `search_key` from `master_key` and encrypts/decrypts `index.nkx`.
- **Untrusted input on review surfaces**: iOS Share Sheet, dropped PDFs (`packages/extract`), and `inbox` previews inside `brain_brief`.
- **Who decides**: Gardener proposals and `project_states` transitions.

| Invariant / Rule | How ADR 0102 Complies | Residual Limits (to add to `KNOWN-LIMITS.md` on build) |
|---|---|---|
| **#1 Default private / no plaintext egress** | `index.nkx` never synced/exported; `inbox` private by default; iOS transcription strictly on-device; `packages/extract` has zero network; Gardener runs locally without cloud calls. | If Jay explicitly files an `inbox` item into a Shared scope, it pushes to Cloud Connect on next sync. |
| **#2 Ciphertext-only servers** | Neither sync-server nor Cloud Connect ever receives `index.nkx` or `search_key`. | `project_states` and `entity_links` inside `vault.nkv` sync encrypted like all other vault tables; Cloud Connect does not index `entity_links` unless explicitly added in a later connector ADR. |
| **#3 Libsodium only** | `CryptoProvider.generichashSecure` + `aeadEncrypt`/`aeadDecrypt` (XChaCha20-Poly1305-IETF). Zero hand-rolled crypto. | On an unlocked machine, `search_key` and decrypted `index.nkx` pages live in process RAM (same accepted limit as `vault.nkv` in `SPEC/security-model.md`). |
| **#4 Portable text-canonical JSON** | `VaultExport` v0.6 includes `due_at`/`expires_at`/`review_after`, `project_states`, and `entity_links`. `index.nkx` is excluded and rebuildable. | Pre-0.6 builds refuse 0.6 vaults (`VaultSchemaError`); mobile build order must match ADR 0092. |
| **#5 No telemetry** | Zero telemetry or analytics from capture, Gardener, or search metrics. | — |
| **#6 Degrade privacy/capability loudly** | Missing on-device embedder falls back to FTS5 BM25 with `semanticAvailable: false`; missing on-device speech recognition fails capture rather than using cloud speech. | Apple `NLEmbedding` / CoreML quality vs `nomic-embed-text` differs; `LlamaRnModel` remains stubbed on iOS (`packages/platform-mobile/src/local-model/llama-rn.ts`). |
| **#7 Network dependencies** | No new network dependencies required. | Bundling a CoreML/ONNX model asset (if not using OS-resident `NLEmbedding`) must be packaged offline at build time, never downloaded silently at runtime. |

---

## 6. Adversarial Review Checklist & Acceptance Plan

Before implementation is merged (in separate milestone PRs):

1. **Crypto & Hygiene Audit (code-verified):**
   - Verify `search_key` uses `generichashSecure` with `"NKX1_SEARCH_KEY"` and is scrubbed via `memzero` on `close()`, lock, and every failure path.
   - Verify `forget(id)` purges `memories_fts`, `vectors`, `indexed_docs`, and `entity_links` (plus clears `due_at`/`expires_at`/`review_after`), runs `secure_delete = ON` + vacuum, and leaves no `.bak` of `index.nkx`.
   - Verify `index.nkx` tampering, wrong `vault_id`, or passphrase rotation never bricks `Vault.open()` — `index.nkx` is discarded and rebuilt cleanly.
2. **Sync & Lock Contention Audit:**
   - Verify `@northkeep/sync` ignores `index.nkx` completely and `vault.nkv` size stays well under 4 MB.
   - Verify background embedding updates to `index.nkx` never hold `vault.nkv.lock`.
3. **Capability Grant & Injection Audit:**
   - Verify `entity_links` 1-hop expansion and `brain_brief` strictly enforce `allowedScopes` (no cross-scope existence oracle).
   - Verify hostile PDF/Share-Sheet strings pass `tameBoardText` and fence stripping before reaching any MCP brief or review screen.
4. **Device & Throwaway Vault Acceptance:**
   - Run full Vitest suite (`packages/redact/test/leak.test.ts`, `pnpm test`, `e2e`) on throwaway temp vaults.
   - Verify zero-Ollama semantic search on real Mac hardware and real iPhone hardware (on-device transcription + `NLEmbedding`/CoreML) before removing device-unverified caveats.
