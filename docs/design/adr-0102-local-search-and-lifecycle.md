# ADR 0102: Encrypted Local Search Sidecar, Schema 0.6 Lifecycle Extensions, and Capture/Gardener Loops

Status: Proposed (2026-12-01) — Round 1 NOT CLEARED -> Recheck CLEARED WITH WOUNDS (0 kill shots; 2 wounds + 1 scar-tissue note resolved here; awaiting Jay's acceptance).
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

### 2.2 Storage Location, Sidecar Cleanup & Wire Format (`NKX1`)

`index.nkx` lives beside the vault file (for `.../vault.nkv`, sibling `.../index.nkx`; for a custom `<name>.nkv`, `<name>.index.nkx`). Unlike `vault.nkv`, **`index.nkx` keeps no `.bak` copy** so deleted or forgotten tokens/vectors never linger in a stale backup. Writes acquire a dedicated `index.nkx.lock` (separate from `vault.nkv.lock`), write `index.nkx.tmp-<pid>` with `fsync`, and atomically rename over `index.nkx`.

To ensure clean wipe/rotation across desktop and mobile:
- `VaultStorage` (`packages/core/src/vault-storage.ts`) adds an optional `unlink?(path: string): void` (plus temp-glob cleanup on Node) so core/session wipe paths remove `index.nkx` and any `index.nkx.tmp-*`.
- On mobile, `vaultSidecarPaths()` (`apps/mobile/src/lib/paths.ts`) must include `index.nkx` and `index.nkx.tmp` beside `vault.nkv` so `signOutWipe()` (`apps/mobile/src/lib/vault-session.tsx`) deletes all search sidecar artifacts.

Because `index.nkx` holds derived plaintext index structures (FTS5 lexemes, doc IDs, vector floats), the entire SQLite image is encrypted at rest using XChaCha20-Poly1305-IETF — matching `vault.nkv`'s whole-image AEAD design rather than per-row encryption so that table sizes, term counts, and vocabulary shapes cannot leak from SQLite pages on disk.

```text
[ magic "NKX1" (4B) | vault_id (36B ASCII UUID) | nonce (24B) | ciphertext ]
```

- **Header as AEAD Associated Data (AD):** The 64-byte header (`magic || vault_id || nonce`) is passed as `aad` to `aeadEncrypt` / `aeadDecrypt`. Any tampering with header bytes or swapping an `index.nkx` from another vault fails authentication immediately.
- **Fresh nonce:** Every write generates a fresh 24-byte random nonce via `provider.randomBytes(NONCE_BYTES)`.
- **No KDF parameters in header:** `index.nkx` never stores Argon2id parameters or salts; opening it requires an already-unlocked `master_key`.

### 2.3 Key Derivation & RAM Lifecycle (Libsodium Only — Invariant #3)

Per `SPEC/security-model.md` and `packages/core/src/crypto-provider.ts`, all crypto uses libsodium primitives only (`sodium-native` on Node, `react-native-libsodium` on mobile):

```text
search_key = crypto_generichash(message = "NKX1_SEARCH_KEY", key = master_key)
```

- Implemented via `deriveSearchKey(masterKey, provider)` in `packages/core/src/crypto.ts` using `provider.generichash(SEARCH_KEY_LABEL, masterKey)` (matching `deriveNotesKey` with `'nk-notes-key-v1'`) — or `provider.generichashSecure(SEARCH_KEY_LABEL, masterKey)` when held for a session on Node (`sodium_malloc` guarded memory; byte-identical output on mobile per `CryptoProvider`).
- Domain separation (`"NKX1_SEARCH_KEY"`) guarantees `search_key` is cryptographically independent of `master_key`, `notes_key`, and sync keys.
- **Key & session lifecycle (`UiSession` + CLI + mobile):**
  - On `apps/web/src/session.ts`, `UiSession` derives `search_key` via a `searchKey()` helper (mirroring `notesKey()`), or caches it strictly while unlocked, and zeroes both `heldKey` and any cached `search_key` / index handle / vector buffers in `UiSession.lock()`.
  - `UiSession.lock()` also increments a monotonic `lockEpoch` and clears in-memory index buffers so any in-flight background backfill sees `lockEpoch` changed, aborts before writing, and zeroes its key copy via `memzero` (`sodium_memzero`).

### 2.4 Internal SQLite Schema (`index.nkx`)

Inside the decrypted in-memory SQLite database (with `PRAGMA secure_delete = ON` set on creation and every open):

1. **`nkx_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`**
   - `nkx_version`: `"1"`
   - `vault_id`: must match `vault_meta.vault_id`
   - `indexed_vault_nonce`: hex of the 24-byte `vault.nkv` header nonce observed when the indexed snapshot was read
   - `indexed_mutation_counter`: decimal integer string matching `vault_meta.mutation_counter`
   - `indexed_schema_version`: vault `schema_version` at index time
   - `embedder_model`: active embedding model identifier (e.g. `apple:nl-sentence-en-v1`, `ollama:nomic-embed-text`)
   - `embedder_dim`: integer vector dimension
   - `vector_coverage`: `'complete' | 'partial' | 'none'` (explicit coverage state for Invariant #6)
   - `updated_at`: ISO 8601 UTC timestamp
2. **`indexed_docs`**
   - `memory_id TEXT PRIMARY KEY`
   - `scope TEXT NOT NULL`
   - `type TEXT NOT NULL`
   - `entry_hash TEXT NOT NULL`
   - `content_hash TEXT NOT NULL` (unkeyed BLAKE2b-256 of normalized `content`)
   - `is_paperwork INTEGER NOT NULL CHECK (is_paperwork IN (0, 1))` (mirrors `isProjectPaperwork` in `packages/core/src/search-rules.ts`)
   - `confirmed_level INTEGER NOT NULL DEFAULT 0`
   - `created_at TEXT NOT NULL`
3. **`memories_fts`**
   - `CREATE VIRTUAL TABLE memories_fts USING fts5(memory_id UNINDEXED, content, tokenize = 'porter unicode61 remove_diacritics 1')`
   - Supports Porter stemming, literal-quoted term matching, and native SQLite `bm25()`.
   - **Test-driver note:** `packages/platform-mobile/test/byte-exact.test.ts` uses `sql.js` compiled without FTS5. Core `index.nkx` tests for FTS5 run against `better-sqlite3` and device-side `expo-sqlite`; when a test driver lacks FTS5 (`sqlite_compileoption_used('ENABLE_FTS5') = 0`), the capability check degrades loudly to keyword scan without breaking `byte-exact.test.ts`.
4. **`vectors`**
   - `memory_id TEXT NOT NULL`
   - `model TEXT NOT NULL`
   - `dim INTEGER NOT NULL`
   - `content_hash TEXT NOT NULL`
   - `vec BLOB NOT NULL` (little-endian IEEE 754 `Float32Array`, unit-normalized)
   - `updated_at TEXT NOT NULL`
   - `PRIMARY KEY (memory_id, model)`

### 2.5 On-Device Embedders: Platform Reality & Invariant #6

Semantic search must degrade loudly and honestly across platforms without requiring Ollama:

| Platform | Out-of-the-box Baseline | Optional Upgrade | Fallback & Honest Limits (Invariant #6) |
|---|---|---|---|
| **iOS (`apps/mobile`)** | Native Swift bridge to Apple `NaturalLanguage` (`NLEmbedding.sentenceEmbedding(for:)`) or bundled CoreML small embedding model | Future `LlamaRnModel` embeddings (currently stubbed in `packages/platform-mobile/src/local-model/llama-rn.ts` due to CocoaPods header issue) | `NLEmbedding` covers specific OS-supported languages (primarily English and major locales); unsupported locales/devices return `null` and fall back loudly to FTS5 BM25 (`semanticAvailable: false`). Unverified on hardware until device acceptance runs. |
| **macOS Desktop & CLI** | **No Swift/`NaturalLanguage` bridge exists in Node today.** Out-of-the-box zero-Ollama semantic search on Mac requires either a small signed macOS native helper/N-API module wrapping `NaturalLanguage`/`CoreML` OR a bundled offline ONNX/GGUF embedding runtime shipped inside the app bundle. Until that native/bundled embedder ships, Mac baseline is FTS5 Porter + BM25 unless Ollama is running. | Localhost Ollama (`nomic-embed-text` via `@northkeep/librarian`) | Without a local embedder ready, Mac uses FTS5 Porter + BM25 and sets `semanticAvailable: false` with a visible reason (no silent semantic claim). |
| **Linux / Headless** | Bundled CPU small model if packaged; otherwise FTS5 Porter + BM25 | Localhost Ollama (`nomic-embed-text`) | FTS5 Porter + BM25 with `semanticAvailable: false`. |

**Strict coverage rule (Invariant #6):** During lazy/background vector backfill, if any live non-paperwork entry lacks a vector in `vectors` for the active `(model, dim)` (`vector_coverage !== 'complete'`), retrieval **must NOT** report `{ mode: 'semantic', semanticAvailable: true }`. It returns FTS5 keyword results (`mode: 'keyword', semanticAvailable: false, reason: 'semantic index building (X/Y ready)'`) until 100% of live non-paperwork candidates are embedded (or exposes an explicit partial status when requested, never masquerading as full semantic search).

### 2.6 Query Sanitization, Staleness Tracking & Concurrency-Safe Backfill

#### Query Sanitization (FTS5 Injection Prevention)
User and agent search queries MUST NEVER be interpolated or bound directly as raw FTS5 `MATCH ?` syntax (`-`, `:`, `*`, `NEAR`, `AND`/`OR`/`NOT`, unbalanced quotes cause `SQLITE_ERROR` or operator injection). Before querying `memories_fts`:
1. Tokenize the query using the safe alphanumeric/Unicode word rule (paralleling `searchTerms` in `packages/core/src/search-rules.ts`, keeping non-stopword tokens).
2. Quote each token as a literal FTS5 string (`'"' + token.replace(/"/g, '""') + '"'`) and join with `OR` (so BM25 ranks multi-term coverage naturally without failing on punctuation or FTS5 operators). Empty token sets short-circuit to `[]`.

#### Accurate Staleness Detection: `(vault_nonce, mutation_counter)` (Fixes KS-2)
Relying on `chain_head` + `sync_generation` misses mutations that do **not** advance `chain_head` or `sync_generation`: `forget()`, `deleteProject()`, `compactProjectHistory()`, `blankRevisions()`, `markReplaced()`, `clearReplaced()`, `undoAnswer()`, `undoTidy()`, `project_states`, `entity_links`, temporal column updates, `.bak` rollbacks, `importVaultFile`, `installBlob` sync pulls, and crashes between saves.

Therefore:
1. Schema `0.6` adds `vault_meta.mutation_counter` (decimal integer string initialized to `'0'`), incremented inside **every** `Vault` write transaction and bumped on every `Vault.save()`.
2. `nkx_meta` records both `indexed_vault_nonce` (the 24-byte header nonce from `vault.nkv` read when the indexed snapshot was opened/saved) AND `indexed_mutation_counter`.
3. On open/search, `Vault` compares live `(diskNonce, mutation_counter)` against `(indexed_vault_nonce, indexed_mutation_counter)`:
   - **Exact match:** `index.nkx` is current; search runs immediately.
   - **Mismatch:** Reconcile against live `memories` rows (`id`, `entry_hash`, `content_hash`, `superseded_at`, `forgotten_at`): insert new live docs, update changed metadata/paperwork flags, and purge any forgotten/superseded docs using the KS-1 FTS5 purge sequence before sealing.

#### Lock-Serialized Backfill Protocol (Fixes KS-2 Race)
Background/lazy embedding runs **outside** `vault.nkv.lock` (so slow embedding never triggers `FileLockTimeoutError` on vault writers), using a snapshot-verify-commit protocol under `index.nkx.lock`:
1. Acquire `vault.nkv.lock` briefly (milliseconds), read `(snapNonce, snapMutationCounter)` and live candidate texts needing vectors, and release `vault.nkv.lock`.
2. Compute embedding vectors in memory outside any lock. Check `lockEpoch` (abort immediately if vault locked/closed).
3. Acquire `index.nkx.lock`. Read `vault.nkv`'s current header `diskNonce` (and if changed, abort and discard this batch — **never** rename `index.nkx.tmp` over a newer vault state where `forget()` may have run!). If `diskNonce` still equals `snapNonce`, re-verify `indexed_vault_nonce` / current `index.nkx` state, write new vectors, update `nkx_meta`, and atomically rename `index.nkx.tmp` -> `index.nkx`. Release `index.nkx.lock`.

### 2.7 Strict Hygiene: `forget`, `deleteProject`, `blankRevisions`, `lock`, `wipe` (Fixes KS-1)

Empirically on `better-sqlite3`, `DELETE FROM memories_fts WHERE ...` followed by `PRAGMA secure_delete = ON` and `VACUUM` leaves forgotten plaintext tokens inside `memories_fts_data` segment shadow-table blobs until FTS5 merges/rebuilds its segments, and `PRAGMA incremental_vacuum` is a no-op unless `auto_vacuum = INCREMENTAL` was set before creating tables.

Therefore, **every** erasure path affecting `index.nkx` (`forget()`, `deleteProject()`, `compactProjectHistory()` / `blankRevisions()`, or reconciliation removing a forgotten/deleted entry) MUST execute in order:
1. `PRAGMA secure_delete = ON`
2. `DELETE FROM memories_fts WHERE memory_id = ?`
3. `DELETE FROM vectors WHERE memory_id = ?`
4. `DELETE FROM indexed_docs WHERE memory_id = ?`
5. **`INSERT INTO memories_fts(memories_fts) VALUES('optimize')`** (or `'rebuild'` for multi-row batch purges like `deleteProject` / `compactProjectHistory`) so FTS5 merges away deleted segment tombstones inside `memories_fts_data` **before** vacuuming.
6. **`VACUUM`** (always full `VACUUM`, never `incremental_vacuum`) so SQLite rewrites every page cleanly with `secure_delete = ON`.
7. Encrypt with a fresh random 24-byte nonce and atomically replace `index.nkx` (no `.bak` retained).
8. **Fail-safe on unavailable/corrupt sidecar:** If `index.nkx` fails AEAD auth or cannot be opened during `forget()` / `deleteProject()`, **unlink `index.nkx` immediately** so an unpurged sidecar can never survive erasure.
9. **Mandatory leak gate test:** Implementation tests MUST serialize the decrypted SQLite image (`db.serialize()`) and read raw `index.nkx` ciphertext bytes after `forget()` and assert the forgotten memory's unique token string is **completely absent** from `db.serialize()` bytes (and from `index.nkx`).

---

## 3. Pillar 2: Schema `0.6` Additive Extensions

### 3.1 Versioning, Migration & Mobile Compatibility (`0.5 -> 0.6`, Fixes KS-5)

Following `SPEC/memory-schema.md` ("Minor versions only add optional fields") and `CLAUDE.md`:

- `SCHEMA_VERSION` advances from `'0.5'` to `'0.6'` in `packages/core/src/types.ts`.
- `migrate()` (`packages/core/src/vault.ts`) adds a sequential `if (version === '0.5')` step:
  1. `ALTER TABLE memories ADD COLUMN due_at TEXT`
  2. `ALTER TABLE memories ADD COLUMN expires_at TEXT`
  3. `ALTER TABLE memories ADD COLUMN review_after TEXT`
  4. Partial temporal index `idx_memories_temporal`
  5. `CREATE TABLE IF NOT EXISTS project_states ... WITHOUT ROWID`
  6. `CREATE TABLE IF NOT EXISTS entity_links ...` + indexes
  7. Seed `vault_meta.mutation_counter = '0'` if absent; set `schema_version = '0.6'`.
- **Mobile `makeSchemaSteps === false` rule (Fixes KS-5):** In `vault.ts`, `migrate()` currently only short-circuits at `version === '0.4'` when `this.platform.makeSchemaSteps === false`. Without guarding `version === '0.5'`, a phone build with `makeSchemaSteps === false` opening a `0.5` vault would throw `VaultSchemaError`! Two coordinated protections apply:
  1. If mobile ships with `makeSchemaSteps === false` during transition, `migrate()` MUST also short-circuit at `version === '0.5'` (saving only if migrated from `< 0.5`), AND core exposes `hasSchema06Support()` (`sqlite_master` check for `project_states`/`entity_links` + `PRAGMA table_info(memories)` check for `due_at`), paralleling `hasQuestions()` (`vault.ts:979`), so read paths degrade cleanly on `0.5` vaults and write paths to `0.6` features refuse loudly ("Update or open on Mac first"). Existing core methods (`forget()`, `deleteProject()`, `blankRevisions()`, `supersedeEntry()`, `remember()`, `export()`) MUST also guard all `0.6` table/column SQL behind `hasSchema06Support()` when `makeSchemaSteps === false` so operating on a `0.5` vault never raises missing-table or missing-column SQLite errors.
  2. Once the mobile release is updated alongside Mac (like ADR 0092's release sequence), mobile reads/writes `0.6` vaults natively and pre-`0.6` builds refuse `0.6` vaults with `VaultSchemaError`.
- **Hash chain unchanged:** `computeEntryHash` (`SPEC/memory-schema.md` v0.2) remains frozen. None of the Schema `0.6` additions alter entry hashes.

### 3.2 Explicit Project Lifecycle Status (`project_states`)

Schema `0.6` adds:

```sql
CREATE TABLE IF NOT EXISTS project_states (
  scope      TEXT PRIMARY KEY,
  status     TEXT NOT NULL CHECK (status IN ('active', 'waiting', 'paused', 'done', 'archived')),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
) WITHOUT ROWID;
```

- **Backward-compatible fallback:** When `project_states` has no row for `project:<slug>`, `project-board.ts` falls back to `isProjectDone(view.status) ? 'done' : 'active'`.
- **`deleteProject()` cleanup (Fixes KS-5):** `Vault.deleteProject()` (`packages/core/src/vault.ts:2313-2330`) MUST also `DELETE FROM project_states WHERE scope = ?` inside its transaction (and bump `mutation_counter`).

### 3.3 Structured Temporal Fields (`due_at`, `expires_at`, `review_after`)

Nullable ISO 8601 UTC `TEXT` columns on `memories`:

```sql
ALTER TABLE memories ADD COLUMN due_at TEXT;
ALTER TABLE memories ADD COLUMN expires_at TEXT;
ALTER TABLE memories ADD COLUMN review_after TEXT;
CREATE INDEX IF NOT EXISTS idx_memories_temporal
  ON memories(due_at, expires_at, review_after)
  WHERE forgotten_at IS NULL AND superseded_at IS NULL
    AND (due_at IS NOT NULL OR expires_at IS NOT NULL OR review_after IS NOT NULL);
```

- Excluded from `computeEntryHash` (mutable temporal bookkeeping, like `superseded_at` and `forgotten_at`).
- **Erasure hygiene (Fixes KS-5):** Both `forget()` and `blankRevisions()` (`packages/core/src/vault.ts:2423-2430`) MUST set `due_at = NULL, expires_at = NULL, review_after = NULL` on tombstoned/blanked rows.

### 3.4 Lightweight Typed Entity Links (`entity_links`)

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

- **Scope invariant (`entity_links.scope === memories.scope`):** Enforced on insert and on every supersession/rescope. 1-hop graph expansion filters strictly by `scope IN (allowedScopes)` and joins `memories` with `forgotten_at IS NULL AND superseded_at IS NULL`.
- **Erasure hygiene (Fixes KS-5):** Both `forget()` and `blankRevisions()` MUST execute `DELETE FROM entity_links WHERE memory_id = ?` in the same transaction.

### 3.5 `editMemory`, `replaceMemory`, and `rescope` Propagation (Wound Fix)

Because `supersedeEntry()` (`packages/core/src/vault.ts:3110-3185`) creates a new `MemoryEntry` (`next.id`) and marks `old` superseded (`superseded_at`, `superseded_by = next.id`):

- **`editMemory` / `replaceMemory` (same scope):**
  - Temporal fields (`due_at`, `expires_at`, `review_after`): carry over from `old` to `next` unless explicitly overridden or cleared by the caller, and clear them (`NULL`) on the superseded `old` row so `idx_memories_temporal` never surfaces stale superseded reminders.
  - `entity_links`: inside the `supersedeEntry` transaction, re-point live links (`UPDATE entity_links SET memory_id = ? WHERE memory_id = ?`, `next.id`, `old.id`) so 1-hop links stay attached to the current revision when text is refined (or removed if the edit explicitly supplies replacement links).
- **`rescope(id, newScope)`:**
  - Enforces `allowedScopes` for both `old.scope` and `newScope`.
  - Moves temporal fields from `old` to `next` (clearing `old`'s temporal columns).
  - Updates `entity_links` for that `memory_id` in the same transaction (`UPDATE entity_links SET memory_id = ?, scope = ? WHERE memory_id = ?`, `next.id`, `newScope`, `old.id`) so `entity_links.scope === memories.scope` always holds and links never remain behind in `old.scope` as a cross-scope leak. (If `old` was a project working memory or `newScope` forbids links, delete instead.)

### 3.6 Text-Canonical JSON Export (`VaultExport` v0.6) & `SPEC/memory-schema.md` / Sync Diff (Wound Fix)

- **`SPEC/memory-schema.md` v0.6 updates:**
  - `northkeep_export.schema_version`: `"0.6"`.
  - `memories[].validity`: adds optional `due_at`, `expires_at`, `review_after` (`string | null`; pre-0.6 exports omit or treat as `null`). Documented as mutable bookkeeping excluded from the v0.2 hash rule.
  - Top-level `project_states`: `{ scope, status, updated_at, updated_by }[]` (omitted or `[]` before `0.6`).
  - Top-level `entity_links`: `{ id, memory_id, subject, predicate, object, scope, confidence, created_at }[]` (omitted or `[]` before `0.6`).
  - `vault_meta.mutation_counter` documented as local monotonic counter (not required in export; rebuilt/seeded on import).
  - Changelog entry added for `0.6` summarizing additive columns, `project_states`, `entity_links`, and unchanged hash rule.
- **Sync Drop Report (`packages/sync/src/client.ts`):** Update `computeDropReport(local, pulled)` (`client.ts:581-602`) to diff `project_states` (status changes/removals), `entity_links` present only locally, and temporal fields (`due_at`, `expires_at`, `review_after`) that a pull would overwrite or drop, so manual/auto sync guardrails (ADR 0063 D6) never lose `0.6` state silently.

---

## 4. Pillar 3: Active Second-Brain Capture & Gardener Loops

### 4.1 Capture: `inbox` Scope, iOS Native Extraction & Desktop Extraction

#### A. Dedicated `inbox` Scope & Fail-Closed Guardrails (Wound Fix)
- `inbox` is a private-by-default staging scope (`working`/`episodic` captures).
- **Structurally unsharable:** `Vault.setScopeShared('inbox', true)` MUST throw / refuse outright (fail closed — `inbox` can never be pushed to Cloud Connect; Jay must explicitly file/rescope an item into a Shared scope after review).
- **MCP capability default (`inbox` excluded even when `NORTHKEEP_SCOPES` is unset):** `packages/mcp-server/src/connect.ts:157-166` omits `NORTHKEEP_SCOPES` for `"Everything (full access)"`, and `grantedScopes()` (`packages/mcp-server/src/server.ts:128-133`) treats unset as full access to all scopes. Therefore `server.ts`, `memory_retrieve`, and `memory_list` MUST exclude `inbox` by default even when `NORTHKEEP_SCOPES` is unset, unless `NORTHKEEP_ALLOW_INBOX=1` is set OR `'inbox'` is explicitly listed in `NORTHKEEP_SCOPES`—preventing untrusted raw captures from automatically entering external AI contexts.
- Captures carry `source` (`ios:voice-memo`, `ios:action-button`, `ios:share-sheet`, `desktop:file-drop`, `cli:capture`) and `metadata.unreviewed = true` until Jay files or confirms them.

#### B. iOS Voice Memo / Action Button / Share Sheet
- **Voice Memo & Action Button (`apps/mobile`):** Records locally and transcribes **strictly on-device** (`SFSpeechRecognizer` with `requiresOnDeviceRecognition = true`, or local speech pipeline). Fails closed with a clear message if on-device recognition is unavailable — never sends raw audio to cloud transcription. Temporary audio files are deleted immediately after save or cancel.
- **iOS Share Sheet:** Accepts plain text, URLs, or supported files into an app-group staging queue (protected by iOS Data Protection, never plaintext UserDefaults), ingested into `inbox` on next vault unlock.

#### C. Local Document & PDF Drop (`@northkeep/extract` on Desktop, Native `PdfText` on Mobile — Fixes KS-3)
`packages/extract/src/index.ts` imports `node:path` and `unpdf` (`pdf.js`), which **fatally crashed Hermes on iOS in build 13** (`apps/mobile/src/lib/attach-file.ts:10-15`). Therefore extraction is strictly split by platform:
- **Desktop / CLI (Node):** Uses `@northkeep/extract` (`extractText(bytes, filename)` — UTF-8 `.txt`, `.md`, `.csv`, `.json`, `.log` and `.pdf` via `unpdf`, capped at `MAX_OUTPUT_CHARS = 200_000`, zero network, zero disk scratch). `.docx` throws `UnsupportedFileTypeError`.
- **iOS (`apps/mobile`):** Uses the existing native `PdfText` Expo module (`apps/mobile/modules/pdf-text/ios/PdfTextModule.swift` — Apple `PDFKit` text layer + `Vision` `VNRecognizeTextRequest` OCR capped at 30 pages, coded rejections like `ERR_PDF_PROTECTED`) and `expo-file-system` `File#bytes()` + `TextDecoder('utf-8')`. Any capture/inbox flow on mobile MUST retain and wire `PdfText` directly and never import `@northkeep/extract`.

### 4.2 Gardener Loop, `brain_brief`, and MCP Return-Masking (Fixes KS-4)

#### Gardener Checks & Prompt-Injection Hardening
Scheduled locally while unlocked on Mac, or run on demand (`northkeep brief` / `northkeep gardener` / MCP `brain_brief`):
1. **Expiring & due items:** Queries `memories.due_at`, `memories.expires_at`, `memories.review_after` (overdue + lookahead, default 14 days) alongside `project-board.ts` `dated` items.
2. **Stale & state-mismatched projects:** Flags `project_states.status = 'active'` exceeding `stale_days` (default 14) or whose `Current Status` prose says done/paused/waiting.
3. **Abandoned `open_sessions` (>48h):** Reads `openSessions` (`packages/mcp-server/src/open-sessions.ts`) with `now - Date.parse(last_read_at) > 48h` and no subsequent write. Proposes closure/summary — never auto-writes project docs (preserving ADR 0052 Claim 2).
4. **Inbox & contradictions:** Summarizes unfiled `inbox` count/previews and unresolved `questions` (ADR 0092) / pending Cloud Connect approvals (ADR 0095).
5. **Single-line sanitization & untrusted-data framing:** Every text snippet entering `brain_brief` or an optional local-model Gardener prompt MUST pass `tameBoardText` (`tameOneLine` + `BOARD_FENCE_MARKERS` stripping from `packages/core/src/project-board.ts`) and carry an explicit untrusted-data boundary notice (mirroring ADR 0054 D3 & ADR 0072 D4). No private scopes are ever sent to cloud providers.

#### MCP Return-Masking Updates (`packages/mcp-server/src/return-mask.ts` — Fixes KS-4)
`packages/mcp-server/src/server.ts:592-596` masks tool replies using `maskReturnParts` / `maskReturnPayload` (`packages/mcp-server/src/return-mask.ts:144,160`) and `maskProjectFields` (`packages/mcp-server/src/project-mask.ts:18`) — `maskProjectPayload` does not exist.

Returning `entity_links`, temporal fields, or `brain_brief` over MCP would leak unredacted PII unless `return-mask.ts` is updated explicitly:
1. **`isUserText('memory', key)` (`return-mask.ts:96-100`) & `maskMemoryTier1` (`return-mask.ts:133-142`):** Extend memory user-text keys from `content | source` to also include `entity_links` user-text fields: `'subject'` and `'object'` (keeping `'predicate'` unmasked since it is a fixed 6-word enum, and keeping `'scope'` in `HANDLE_KEYS`).
2. **`DATE_KEYS` (`return-mask.ts:42-45`):** Add `'due_at'`, `'expires_at'`, and `'review_after'` so Tier 3 collapses them to `YYYY` alongside `'created_at'` and `'forgotten_at'`.
3. **`brain_brief` masking & `walk()` / `project-mask.ts` ordering (Recheck Wound 1):**
   - **Never add `'status'` to `PROJECT_IDENTIFIER_KEYS`:** `packages/mcp-server/src/project-mask.ts:14` intentionally keeps `'status'` maskable because `BoardStaleRow.status` carries project status prose. `brain_brief` MUST use key **`'project_state'`** (for the `active | waiting | paused | done | archived` enum) in the identifier skip-set instead, leaving `'status'` maskable.
   - **Check `DATE_KEYS` before `isUserText` (or use a dedicated `'brief'` kind):** `walk()` (`packages/mcp-server/src/return-mask.ts:109-115`) currently evaluates `isUserText('project', key)` *before* `DATE_KEYS`, which would send raw `due_at`/`expires_at`/`review_after` ISO timestamps into NER (`onText`) instead of collapsing them to `YYYY` at Tier 3. Either check `DATE_KEYS` before `isUserText` in `walk()`, or introduce a dedicated `'brief'` kind that routes `'due_at'`, `'expires_at'`, and `'review_after'` to `DATE_KEYS` (year-only at Tier 3, untouched at Tiers 1–2) and leaves `'project_state'`, `'predicate'`, `'scope'`, and `PROJECT_IDENTIFIER_KEYS` unmasked while masking every memory preview, `status` prose line, dated line, `inbox` preview, and entity `subject`/`object` across Tiers 1, 2, and 3.

#### Human Approval Boundary
The Gardener is strictly read-and-propose for state changes: transitioning `project_states`, filing/rescoping `inbox` items, retiring contradictory memories, or wrapping >48h open sessions all require Jay's explicit confirmation via UI, CLI, or existing chat-answer (`memory_resolve` / `memory_tidy_apply`) gates.

---

## 5. Security, Invariants, and Adversarial Review Log

### Round 1 Adversarial Review (2026-12-01 — NOT CLEARED -> Resolved in this revision)

| ID | Finding | Resolution in Revision |
|---|---|---|
| **KS-1** | FTS5 `DELETE` + `VACUUM` leaves forgotten plaintext inside `memories_fts_data` blobs; `incremental_vacuum` is a no-op without `auto_vacuum = INCREMENTAL`. | Mandated `INSERT INTO memories_fts(memories_fts) VALUES('optimize')` (or `'rebuild'`) **before** full `VACUUM` with `PRAGMA secure_delete = ON`, plus byte-level leak test over `db.serialize()` and `index.nkx` (§2.7). |
| **KS-2** | `chain_head` + `sync_generation` miss `forget()`, `deleteProject()`, `compactProjectHistory()`, `blankRevisions()`, `markReplaced()`, `clearReplaced()`, `undoAnswer()`, `undoTidy()`, `0.6` table edits, `.bak` rollbacks, and sync pulls; lockless backfill races with `forget()`. | Added `(vault_nonce, mutation_counter)` staleness check bumped on every write/save, plus `index.nkx.lock` snapshot-verify-commit protocol aborting backfill if `vault_nonce` changes (§2.6). |
| **KS-3** | `@northkeep/extract` (`node:path` + `unpdf`) fatally crashes Hermes on iOS (build 13). | Split extraction: desktop uses `@northkeep/extract`; iOS retains and wires native `PdfText` (`PdfTextModule.swift` PDFKit + Vision OCR) (§4.1.C). |
| **KS-4** | Cited nonexistent `maskProjectPayload`; `return-mask.ts` only masks `content`/`source` and omits `entity_links` (`subject`/`object`) and `due_at`/`expires_at`/`review_after` in `DATE_KEYS`. | Fixed symbols (`maskReturnParts`, `maskReturnPayload`, `maskProjectFields`) and specified exact `return-mask.ts` updates (`isUserText`, `maskMemoryTier1`, `DATE_KEYS`, and `brain_brief` masking) (§4.2). |
| **KS-5** | `migrate()` only guards `0.4` under `makeSchemaSteps === false` (would brick `0.5` mobile vaults); `deleteProject()` leaked `project_states`; `blankRevisions()` leaked `entity_links` and temporal columns. | Specified `0.5` mobile guard + `hasSchema06Support()` column/table guards, `deleteProject()` `project_states` delete, and `blankRevisions()` cleanup of `entity_links` + temporal nulls (§3.1–3.4). |
| **Wounds** | `generichashSecure` vs `deriveNotesKey`; `VaultStorage.unlink` & mobile `vaultSidecarPaths` / `UiSession.lock`; `editMemory`/`rescope` propagation; `computeDropReport` & `SPEC/memory-schema.md` `0.6` diff; Invariant #6 partial backfill; Mac `NaturalLanguage` bridge gap; FTS5 query quoting; `sql.js` no-FTS5 test; `inbox` unsharable + prompt injection. | Resolved all 5 wound groups in §§2.2–2.6, §§3.5–3.6, and §§4.1–4.2. |

### Recheck (2026-12-01 — CLEARED WITH WOUNDS -> 2 wounds + 1 scar-tissue note resolved)
- **Wound 1 (`brain_brief` masking & `walk()` / `project-mask.ts`):** Replaced `'status'` in the identifier skip-set with `'project_state'` so `BoardStaleRow.status` stays maskable (`project-mask.ts:14`), and required `DATE_KEYS` before `isUserText` in `walk()` (or a dedicated `'brief'` kind) so `due_at`/`expires_at`/`review_after` collapse to `YYYY` at Tier 3 without entering NER (`return-mask.ts:109-115`).
- **Wound 2 (`inbox` exposure when `NORTHKEEP_SCOPES` is unset):** `connect.ts:157-166` omits `NORTHKEEP_SCOPES` for `"Everything (full access)"` and `grantedScopes()` (`server.ts:128-133`) treats unset as all scopes; specified that `server.ts` / `memory_retrieve` / `memory_list` exclude `inbox` by default even when `NORTHKEEP_SCOPES` is unset unless `NORTHKEEP_ALLOW_INBOX=1` or `'inbox'` is explicitly listed in `NORTHKEEP_SCOPES`.
- **Scar tissue (`§3.1`):** Noted that existing core methods (`forget()`, `deleteProject()`, `blankRevisions()`, `supersedeEntry()`, `remember()`, `export()`) must also guard `0.6` table/column SQL behind `hasSchema06Support()` when `makeSchemaSteps === false`.

### Residual Limits (to document in `KNOWN-LIMITS.md` when implemented)
- macOS Desktop/CLI has no Swift/`NaturalLanguage` bridge yet; out-of-the-box semantic search on Mac awaits a signed helper or bundled local embedding runtime (until then, FTS5 BM25 is the baseline with `semanticAvailable: false` unless Ollama runs).
- iOS `NLEmbedding` and on-device `SFSpeechRecognizer` vary by OS language/locale support and remain device-unverified until tested on physical iPhone hardware.
- `vault.nkv.bak` (and mobile `.auto-pull.bak` / `.pre-import.bak`) retention rules in `SPEC/security-model.md` still apply to the vault itself; `index.nkx` keeps no `.bak`.

---

## 6. Acceptance Test Plan (Pre-Merge Gates)

1. **FTS5 Forget Leak Test (KS-1):** Remember a unique sentinel string, index `index.nkx`, run `forget()`, run `optimize` + `VACUUM` + re-encrypt, then assert the sentinel string is absent from `db.serialize()` bytes and raw `index.nkx` bytes.
2. **Staleness & Race Test (KS-2):** Verify `forget()`, `deleteProject()`, `compactProjectHistory()`, `undoTidy()`, `.bak` restore, and `project_states` edits bump `mutation_counter` / `vault_nonce` and invalidate `index.nkx`; simulate concurrent `forget()` during embedding backfill and verify the stale backfill aborts without resurrecting the forgotten entry.
3. **MCP Masking & Scope Isolation (KS-4, KS-5):** Test `maskReturnParts` at Tiers 1, 2, and 3 on `memory_retrieve` with `entity_links`, `due_at`/`expires_at`/`review_after`, and `brain_brief`; verify `subject`/`object` are masked, temporal keys collapse to `YYYY` at Tier 3, `entity_links.scope === memories.scope`, and `inbox` refuses `setScopeShared('inbox', true)`.
4. **Schema `0.5 -> 0.6` & Mobile Guard (KS-5):** Test sequential migration `0.1 -> ... -> 0.6`, `makeSchemaSteps === false` opening `0.5` and `0.6` vaults cleanly, `deleteProject()`, `blankRevisions()`, `rescope()`, and `computeDropReport()`.
5. **Standard Repo Gates:** `pnpm exec vitest run packages/redact/test/leak.test.ts`, `pnpm test`, `pnpm exec vitest run --config e2e/vitest.config.ts`, and `node scripts/check-drift.mjs .`.
