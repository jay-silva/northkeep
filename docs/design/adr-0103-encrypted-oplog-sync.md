# Design record: ADR 0103, encrypted operation-log sync and E2E encrypted shared brains

Status: Proposed (2026-12-01) · Review: Round 1 & Recheck NOT CLEARED (all findings resolved below); Round 2 pending. Short form: [0103-encrypted-oplog-sync.md](../../SPEC/decisions/0103-encrypted-oplog-sync.md).

---

## 1. Context and problem statement

Through v0.32.0, NorthKeep vault sync (`packages/sync/src/client.ts`, `apps/sync-server/src/handler.ts`, `apps/mobile/src/lib/sync.ts`) transfers the entire `.nkv` file (`NKV1` header + XChaCha20-Poly1305 ciphertext over serialized SQLite) on every push or pull, using single-request `PUT`/`GET /api/blob` up to 4 MiB and chunked parts up to 32 MiB (ADR 0009, ADR 0078).

Whole-file sync creates four structural limits:

1. **Bandwidth and latency:** Saving one 200-byte memory re-uploads up to 32 MiB across 13 HTTP requests (ADR 0078).
2. **Offline convergence:** Concurrent offline edits on Mac and iPhone produce whole-file `409` conflicts. On desktop, the user reconciles manually; on iPhone (ADR 0044), last-writer-wins re-push can displace a newer Mac edit into `.conflict.bak` or undo a deletion/answer (`KNOWN-LIMITS.md`).
3. **Cryptographic erasure lag:** `.nkv` holds historical SQLite rows and `.bak` files until overwritten, and a stale offline device can re-introduce forgotten entries unless guarded by bounded lists (`forgotten_connector_ids`).
4. **Multi-user collaboration (Step 3):** Whole-vault encryption binds every entry to one `master_key` (`Argon2id(passphrase, salt)` + `device_secret`). Sharing one scope with a collaborator (e.g., Jay + Ryan) without sharing the owner's full vault and `device.secret` is impossible.

This design replaces whole-vault sync (`v1`) with an **encrypted append-only operation log + periodic encrypted checkpoints (`v2`)**, and layers **per-scope E2E encrypted shared brains** on top of the same primitive.

---

## 2. Invariants and cryptographic rules

All invariants in `CLAUDE.md` and `SPEC/security-model.md` remain unchanged:

- **Invariant #1 (default private):** Nothing leaves the machine in plaintext. Shared-brain ops are E2E encrypted under a per-scope `scope_key`; Cloud Connect (`apps/connector-server`) remains separate and strictly opt-in.
- **Invariant #2 (ciphertext-only sync server):** `apps/sync-server` stores ciphertext, opaque identifiers, key epoch integers, sizes, and sequence numbers only. It never receives passphrases, `device.secret`, `master_key`, `scope_key`, human scope names for private scopes, or plaintext memory/project content.
- **Invariant #3 & #7 (libsodium / audited primitives & mobile crypto, W-3):** All core cryptography goes through `CryptoProvider` (`packages/core/src/crypto-provider.ts`). On desktop/CLI (`@northkeep/platform-node`), primitives use `sodium-native`. On mobile (`packages/platform-mobile/src/sodium-api.ts`), `SodiumApi` currently exposes only `crypto_generichash` and `randombytes_buf` (`react-native-libsodium`), while XChaCha20-Poly1305 runs through `@noble/ciphers` (in `apps/mobile/package.json` dependencies and `packages/platform-mobile` `devDependencies`) because `react-native-libsodium` lacked binary AAD support, and Argon2id runs via `argon2.ts`. For Step 3 asymmetric primitives, `CryptoProvider` standardizes on **X25519 key agreement (`crypto_scalarmult` / `crypto_kx`) + Ed25519 signatures (`crypto_sign`)**, and key wrapping uses **ephemeral X25519 ECDH + BLAKE2b-256 + XChaCha20-Poly1305-IETF** (reusing the proven XChaCha20-Poly1305 AEAD rather than introducing XSalsa20 `crypto_box_seal`). On mobile, we will either add `@noble/curves` (`x25519` + `ed25519`, pure-JS audited companion to `@noble/ciphers` and `@noble/hashes` already in `apps/mobile`, requiring Jay's dependency approval per Invariant #7) or verify native JSI bindings in `react-native-libsodium` >= 1.7.0, gated by byte-exact tests against `sodium-native` and `libsodium-wrappers-sumo` plus an explicit adversarial review per Invariant #3.

---

## 3. Key hierarchy and scope isolation

### 3.1 Personal vault sync keys (derived from `master_key`)

From the existing 32-byte `master_key` (`packages/core/src/crypto.ts`), clients derive domain-separated subkeys via keyed BLAKE2b-256 (`generichash` / `generichashSecure`):

```text
master_key          = BLAKE2b-256(Argon2id(passphrase, salt), key = device_secret)  [ADR 0001]

vault_sync_key      = keyed-BLAKE2b-256("nk-oplog-vault-key-v1", master_key)        [checkpoints & vault_control ops]
scope_id_key        = keyed-BLAKE2b-256("nk-oplog-scope-id-v1",  master_key)        [pseudonymous scope_id]
vault_ctrl_scope_id = keyed-BLAKE2b-256("nk-vault-control-scope-id-v1", scope_id_key) [64 hex]
scope_key(s, e)     = keyed-BLAKE2b-256("nk-oplog-scope-key-v1:" || u32be(e) || ":" || utf8(s), vault_sync_key)
```

- **Exact `scope_id` format (W-3):** Every `scope_id` across both personal sync and Shared Brains is an **exact 32-byte (256-bit) lowercase hex string (64 hex chars)** — `keyed-BLAKE2b-256(utf8(scope_name), scope_id_key)` for personal scopes, `vault_ctrl_scope_id` for `vault_control` ops, and `randomBytes(32).toString('hex')` for Shared Brains. Private scope names (e.g., `client:smith-divorce`) never appear outside the encrypted payload.
- **No magic user-facing control scope (W-3):** Vault-wide control metadata (`scope_mark`, `meta_sync`) uses explicit `envelope_kind: "vault_control"` (never a special user scope string). In addition, `Vault.remember()` (`packages/core/src/vault.ts:726`), `Vault.rescope()`, and `Vault.editMemory()` reject reserved internal scopes (such as `__vault_control__`).
- **Personal epoch honesty (W-6):** Because `scope_key(s, e)` derives deterministically from `master_key`, bumping `epoch` on a *personal* scope does **not** provide post-compromise forward secrecy against someone who holds `master_key` (or against cold DB backups captured prior to compaction). Real server erasure on personal vaults comes from **compaction deleting pre-forget rows from `sync_v2_ops`** (Section 5.3). True key-erasure forward secrecy against future `master_key` theft would require random per-epoch personal keys wrapped in `scope_keys` and discarded after compaction; that is deferred unless required.
- **Transport auth & account binding (W-1):** `accountId` and bearer `token` derive from `device_secret` (`deriveSyncCreds`, `packages/sync/src/creds.ts`). On first migration or `v2` registration, `sync_v2_accounts` binds `token_hash` (PK) to a `UNIQUE account_id`. Every `/api/v2/*` request verifies that `target_id` matches either the caller's bound `account_id` or an active `shared_brain_members` row for `token_hash` (else `403`).

### 3.2 Shared Brain keys (Step 3 — independent of `master_key`)

A Shared Brain is a collaborative scope (`brain_id`, 32 random bytes hex) whose keys are **independent** of every participant's `master_key`:

- `scope_id`: 32 random bytes hex (64 hex chars), unrelated to the local human scope name.
- `scope_key[epoch]`: 32 random bytes (`randomBytes(32)`) for key `epoch >= 1`.
- Each user stores `{ brain_id, scope_id, local_scope_name, epoch, scope_key, member_id, owner_signing_pk, member_signing_pk, member_signing_sk, member_kx_pk, member_kx_sk, brain_device_id, brain_token }` inside their own personal encrypted vault (`scope_keys` / `brain_identities` tables), synced across their own Mac + iPhone via personal `vault_control` ops and personal checkpoints (W-4).

---

## 4. Encrypted append-only operation log (`v2`)

### 4.1 Mutations mapped to operations (W-4)

Every mutating method on `Vault` (`packages/core/src/vault.ts`) emits typed ops inside the **same local SQLite transaction** (under the ADR 0097 file lock on desktop):

| Vault action | Methods (`packages/core/src/vault.ts`) | `envelope_kind` | Op `kind` | Scope target |
|---|---|---|---|---|
| Save new memory | `remember` | `scope_op` | `remember` | entry `scope` |
| Edit / replace / rescope | `editMemory`, `replaceMemory`, `markReplaced`, `clearReplaced`, `rescope` | `scope_op` | `supersede` | entry `scope` (forbids crossing personal/brain boundary) |
| Confirm / remove chat mark | `confirmMemory`, `removeMark` | `scope_op` | `confirm` | entry `scope` |
| Mark archive | `markArchive` | `scope_op` | `archive` | entry `scope` |
| Consolidate / restore | `consolidateMemories` (`vault.ts:2618`), `restoreConsolidation` (`vault.ts:2681`) | `scope_op` | `consolidate` / `restore_consolidation` | consolidation `scope` |
| Forget / project history compaction | `forget`, `compactProjectHistory`, `autoCompactScope` (`vault.ts:2437`) | `scope_op` | `forget` | entry `scope` |
| Living Page / Project edit | `updateProject`, `replaceProjectContent`, `restoreProjectRevision`, `checkpointProject`, `importProject`, `deleteProject` | `scope_op` | `page_edit` | `project:<slug>` |
| Question resolution (ADR 0092) | `resolveAnswer`, `applyWaitingAnswer`, `declineAnswer`, `undoAnswer`, `takeInCloudAnswers` | `scope_op` | `question_resolve` | question `scope` |
| Tidy actions (ADR 0093) | `applyTidy`, `undoTidy`, `takeInCloudTidies` | `scope_op` | `tidy` | tidy `scope` |
| Share / unshare scope | `setScopeShared` (`vault.ts:3433`) | `vault_control` | `scope_mark` | `vault_ctrl_scope_id` |
| Synced vault metadata & brain keys | `forgotten_connector_ids`, `scope_keys`, `brain_identities` | `vault_control` | `meta_sync` | `vault_ctrl_scope_id` |

### 4.2 Wire envelope, AEAD AAD, and unified `op_hash` framing (W-3, W-6, ST-1)

Every operation is encrypted with `XChaCha20-Poly1305-IETF` (`aeadEncrypt`, fresh 24-byte random nonce, 16-byte Poly1305 tag):

```json
{
  "v": 2,
  "envelope_kind": "scope_op | vault_control | brain_control",
  "target_id": "<account_id or brain_id (64 hex)>",
  "op_id": "<UUIDv4>",
  "device_id": "<personal device UUID, or per-brain pseudonym (64 hex) for shared brains>",
  "device_seq": 42,
  "hlc": "2026-12-01T19:00:00.000Z-0001-<device_id_prefix>",
  "prev_op_hash": "<64 hex BLAKE2b-256 of prior op, or 0*64>",
  "scope_id": "<64 hex>",
  "epoch": 1,
  "nonce": "<base64 24B>",
  "payload": "<base64 XChaCha20-Poly1305 ciphertext>",
  "author_sig": "<base64 Ed25519 detached sig; required for brain ops>"
}
```

- **Per-brain pseudonymous `device_id` (ST-1):** For Shared Brains, `device_id` is `keyed-BLAKE2b-256("nk-brain-device-v1:" || brain_id || ":" || personal_device_id, member_signing_sk).slice(0, 32)` (or a random per-brain per-device UUID stored in `brain_identities`). Thus the server cannot correlate Ryan's personal vault `device_id` with his Shared Brain activity.
- **Canonical AEAD Associated Data (AAD):**
  ```text
  aad_bytes = utf8(canonical_json({
    v: 2,
    envelope_kind,
    target_id,
    scope_id,
    epoch,
    op_id,
    device_id,
    device_seq,
    hlc,
    prev_op_hash
  }))
  ```
- **Unified `op_hash` (`prev_op_hash`) raw-byte framing (W-6, KS-5):** Every device chain computes the next `prev_op_hash` identically over raw bytes (no base64/JSON ambiguity):
  - For encrypted ops (`scope_op`, `vault_control`):
    ```text
    op_hash = BLAKE2b-256( aad_bytes || 0x00 || raw_nonce_24B || raw_ciphertext_bytes )
    ```
    and for Shared Brain `scope_op`, `author_sig = Ed25519.sign(member_signing_sk, aad_bytes || 0x00 || raw_nonce_24B || raw_ciphertext_bytes)`.
  - For unencrypted `brain_control` ops (`KS-5`): `nonce` is omitted (`""`) and `payload` is canonical UTF-8 JSON (Section 7.1), so:
    ```text
    op_hash    = BLAKE2b-256( aad_bytes || 0x00 || utf8(canonical_control_payload) )
    author_sig = Ed25519.sign(owner_signing_sk, aad_bytes || 0x00 || utf8(canonical_control_payload))
    ```
- **Why this binding holds:** `target_id`, `envelope_kind`, `scope_id`, `epoch`, `op_id`, `device_id`, `device_seq`, `hlc`, and `prev_op_hash` are all Poly1305-authenticated (or Ed25519-signed for `brain_control`) before Postgres sees the op, blocking cross-account replay, cross-scope transplants, epoch downgrades, and silent reordering/truncation. `server_seq` is assigned by Postgres outside AAD purely as an incremental pull cursor.

### 4.3 Padding note

Payloads MAY be padded to fixed buckets (e.g., 512 B, 2 KiB, 8 KiB, 64 KiB) via ISO/IEC 7816-4 inside plaintext before encryption to mask exact content length. Compression before encryption remains **strictly forbidden** (ADR 0078).

### 4.4 Sync server schema and concurrency-safe API (`apps/sync-server`, W-1, W-2)

All DDL statements in `apps/sync-server/src/neon-storage.ts` are single-statement entries in `SCHEMA_STATEMENTS` (Neon serverless HTTP driver limit):

- `sync_v2_accounts (token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL UNIQUE, migration_epoch INT NOT NULL, migrated_from_v1_version INT, genesis_snapshot_id TEXT NOT NULL, compacted_before_seq BIGINT NOT NULL DEFAULT 0, latest_seq BIGINT NOT NULL DEFAULT 0, latest_snapshot_id TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`
- `sync_v2_ops (target_id TEXT NOT NULL, server_seq BIGINT NOT NULL, op_id TEXT NOT NULL, scope_id TEXT NOT NULL, epoch INT NOT NULL, device_id TEXT NOT NULL, device_seq BIGINT NOT NULL, envelope_json TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (target_id, server_seq), UNIQUE (target_id, op_id))`
- `sync_v2_snapshots (snapshot_id TEXT PRIMARY KEY, target_id TEXT NOT NULL, snapshot_seq BIGINT NOT NULL, epoch INT NOT NULL, is_genesis BOOLEAN NOT NULL DEFAULT false, sha256 TEXT NOT NULL, size_bytes INT NOT NULL, parts INT NOT NULL DEFAULT 0, blob_b64 TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('open','committed','pruned')), created_at TIMESTAMPTZ NOT NULL DEFAULT now())`
- `sync_v2_snapshot_parts (snapshot_id TEXT NOT NULL REFERENCES sync_v2_snapshots(snapshot_id) ON DELETE CASCADE, n INT NOT NULL, b64 TEXT NOT NULL, PRIMARY KEY (snapshot_id, n))`
- `shared_brains`, `shared_brain_control`, `shared_brain_members`, `shared_brain_pairing` (Section 7).

**Concurrency & cursor guarantees (Neon HTTP driver compatible, W-1, W-2):**
`apps/sync-server/src/neon-storage.ts` (`:1,22-25,236`) uses the `neon()` serverless HTTP driver, which runs single SQL statements or non-interactive `sql.transaction([...])` batches — **not** interactive `SELECT ... FOR UPDATE` across client round-trips. Therefore, every mutating server route uses a **single-statement data-modifying CTE** (the exact pattern proven in `commitUpload` at `neon-storage.ts:240-270`) or a non-interactive `sql.transaction([...])` batch with SQL `WHERE` predicate guards (unless `apps/sync-server` explicitly adopts Neon WebSocket `Pool`):

- `GET /api/v2/status`: returns `{ latest_seq, compacted_before_seq, latest_snapshot, genesis_snapshot, migration_epoch, cap_bytes }`.
- `POST /api/v2/ops`: accepts `{ target_id, client_cursor, ops: [...] }`. Executes in **one atomic CTE statement** (with `target_id` ownership verified against `token_hash` — personal `account_id` or active `shared_brain_members` row, else `403`):
  1. Claims the parent row (`sync_v2_accounts` or `shared_brains`) by conditionally bumping `latest_seq = latest_seq + new_op_count WHERE target_id = $1 AND compacted_before_seq <= $client_cursor AND ($is_brain = false OR min_active_epoch <= $min_op_epoch) RETURNING ...` (PostgreSQL row-locks the parent row for the duration of that single statement, serializing concurrent writers!).
  2. Deduplicates on `(target_id, op_id)` (`ON CONFLICT (target_id, op_id) DO NOTHING` returning existing `server_seq` for retry idempotency; duplicate retries do not inflate `latest_seq`).
  3. If the parent update matched 0 rows, a read-only check distinguishes `410 CompactionRequired` (`client_cursor < compacted_before_seq`, returning `{ snapshot_id, snapshot_seq }`) from `409 EpochStale` (`min_active_epoch > min_op_epoch`, returning `{ min_active_epoch }`) or `403` (unauthorized/revoked).
- `GET /api/v2/ops?target_id=...&since=<seq>&limit=<n>`: if `since < compacted_before_seq`, returns `410 CompactionRequired` with `latest_snapshot`; otherwise streams ops `server_seq > since` ordered by `server_seq ASC`.
- **Snapshot commit (`POST /api/v2/snapshots/uploads/:id/commit`):** Reuses ADR 0078's atomic CTE upload-claim + SHA-256 parts check, and enforces **`WHERE target_id = $1 AND compacted_before_seq < $snapshot_seq AND $snapshot_seq <= latest_seq`** before setting `compacted_before_seq = $snapshot_seq`, updating `latest_snapshot_id`, and deleting `sync_v2_ops WHERE target_id = $1 AND server_seq <= $snapshot_seq`. `is_genesis = true` snapshots are **never** deleted by compaction.

---

## 5. Deterministic materialization, Schema `1.0` causal DAG, and `410` rebase

### 5.1 Atomic local op generation & Schema `1.0` tables

Inside `vault.nkv` (Schema `1.0` — major bump per `SPEC/memory-schema.md:216-218` for DAG `verifyChain()` semantics):
- `oplog_pending (local_seq INTEGER PRIMARY KEY AUTOINCREMENT, target_id TEXT, op_id TEXT UNIQUE, scope_id TEXT, epoch INT, envelope_json TEXT, created_at TEXT)`
- `oplog_applied (target_id TEXT, op_id TEXT, device_id TEXT, device_seq INT, hlc TEXT, op_hash TEXT, PRIMARY KEY (target_id, op_id))`
- `oplog_heads (target_id TEXT, scope_id TEXT, device_id TEXT, last_seq INT, last_op_hash TEXT, PRIMARY KEY (target_id, scope_id, device_id))`
- `sync_lww_registers (entity_kind TEXT NOT NULL, entity_key TEXT NOT NULL, hlc_wall_ms INTEGER NOT NULL, hlc_logical INTEGER NOT NULL, hlc_device_id TEXT NOT NULL, hlc_op_id TEXT NOT NULL, value_state TEXT, PRIMARY KEY (entity_kind, entity_key))` (**KS-1**)
- `scope_keys` & `brain_identities` (**W-4**)
- `scopes` keeps `shared INTEGER NOT NULL DEFAULT 0` + `shared_at TEXT` + `unshared_at TEXT` (**KS-2**).

Every `Vault` mutation updates rows, updates `sync_lww_registers`, and inserts into `oplog_pending` inside the **same SQLite transaction** before `save()` (under the ADR 0097 file lock + `VaultChangedError` check). Network pushes run outside the vault lock (ADR 0044 D5).

### 5.2 Per-register HLC persistence in snapshots & `410` rebase protocol (KS-1, W-2)

**The compaction/HLC problem:** `memories`, `scopes`, `vault_meta`, and `questions` (`packages/core/src/schema.ts:5-76`) do not carry per-slot HLC metadata. Deleting compacted ops from `sync_v2_ops` and pruning `oplog_applied` would erase the winning HLC of compacted LWW slots, causing an offline iPhone (`hlc=100`) to disagree with compacted Mac state (`hlc=200`).

**Fix:**
1. **`sync_lww_registers` inside checkpoints:** Every checkpoint snapshot serializes the full `sync_lww_registers` table (plus `oplog_heads` and `scope_keys`). `sync_lww_registers` covers every mutable slot:
   - `('memory_confirm', entry_id)`
   - `('memory_archive', entry_id)`
   - `('memory_forget', entry_id)` (keeps tombstone HLC even after content is blanked)
   - `('memory_supersede_winner', base_id)`
   - `('scope_share', scope_name)` (`value_state: '0' | '1'`)
   - `('project_head', project_slug)`
   - `('question_state', question_id)`
   - `('meta', key)`
   It contains **zero forgotten plaintext** — only IDs, HLC tuples `(hlc_wall_ms, hlc_logical, hlc_device_id, hlc_op_id)`, and `0`/`1` state flags.
2. **Exact `410 CompactionRequired` rebase protocol:**
   When a client receives `410 CompactionRequired { snapshot_id, snapshot_seq }` on `GET` or `POST /api/v2/ops`:
   1. Under the vault lock, snapshot `oplog_pending` (decrypting locally authored payloads with local keys) and record the local vault's current SHA.
   2. **For Shared Brains (W-2): pull `/api/v2/brains/:brain_id/control` FIRST**, verify `owner_signing_sig` against pinned `owner_signing_pk`, check active membership, and unwrap `scope_key[epoch]` so the client holds the snapshot's epoch key *before* downloading/decrypting the snapshot.
   3. Download and verify `snapshot_id` (plus any tail ops `server_seq > snapshot_seq`) outside the vault lock.
   4. In a clean staging vault initialized from `snapshot_id` (which already includes `sync_lww_registers`, `oplog_heads`, and `scope_keys`), fold tail ops `> snapshot_seq` and then replay each local `oplog_pending` op through the exact deterministic fold rules (comparing against `sync_lww_registers`!).
   5. For each local pending op whose mutation still has effect (including creating a `project_conflict` or `pair` Review row when conflicting with compacted state), re-link its `device_seq` and `prev_op_hash` onto the post-snapshot head in `oplog_heads`, keep its original `hlc`, re-encrypt under the current `epoch` (`scope_key`), and re-sign if a Shared Brain op.
   6. Atomically swap the staged vault in under the vault lock (keeping `.nkv.pre-rebase.bak`; checking `LocalChangedError` if another local process wrote during download — if so, restart from step 1) and push the rebased `oplog_pending` with `client_cursor = latest_seq`.

### 5.3 Immutable creation hashes, Schema `1.0` causal hash DAG, and `ConsolidationMetadata` (KS-3)

**Why post-hoc re-chaining is mathematically broken (`packages/core/src/vault.ts:2835-2848, 3000-3022`):**
1. `snapshotHash(entry)` and `consolidationRequestHash('consolidate', ...)` hash the **full `MemoryEntry` including `prev_hash` and `entry_hash`**, and `validatePersistedConsolidation()` checks all three (`source_hashes`, `source_snapshot_hashes`, AND `request_hash`), while `RestoreMetadata.request_hash` (`vault.ts:2683`) hashes full `expected_result`.
2. When an entry `F` is created and forgotten on Mac (`content = ""`, `metadata = null`, retaining its creation-time `entry_hash`) before pulling an earlier-HLC op `A` from iPhone, iPhone pulled `A` before creating/forgetting `F`. Shifting `F` behind `A` on Mac would force Mac to re-hash the blanked `F` while iPhone still holds `F`'s original-plaintext `entry_hash`, permanently diverging `entry_hash`, `chain_head`, and `validatePersistedConsolidation()`.

**Chosen design — Creation-Immutable Hashes + Formal Schema `1.0` Causal Hash DAG:**
- **`prev_hash` and `entry_hash` are immutable at creation:** Every `remember` / `supersede` / `page_edit` / `consolidateMemories` / `restoreConsolidation` sets `prev_hash` to the creating device's current tip (`device_chain_head`, or `GENESIS_HASH` on an empty vault) and computes `entry_hash` once with the frozen `computeEntryHash()` rule. Neither `prev_hash` nor `entry_hash` **ever** changes during sync or replay, so `ConsolidationMetadata`, `RestoreMetadata`, and forgotten-row hashes never mutate or diverge across devices.
- **Schema `1.0` bump (`SPEC/memory-schema.md:216-218`):** Because `verifyChain()` moves from a single insertion-order sequence to a causal DAG, `SCHEMA_VERSION` bumps cleanly to `1.0` (older `0.5` builds refuse `1.0` via `VaultSchemaError`):
  1. `Vault.verifyChain()` (`vault.ts:3516-3547`) verifies that: (a) every entry's `prev_hash` is either `GENESIS_HASH` (`"0".repeat(64)`) or the `entry_hash` of another entry in `memories` with **zero cycles** (no orphan links), (b) non-forgotten entries match `computeEntryHash(entry)`, and (c) `chain_heads` matches all tips with out-degree 0 (`chain_head` in `vault_meta` stores the canonical HLC-maximum tip hash for single-value callers).
  2. `Vault.validateRestoredSet()` (`vault.ts:3024-3073`) retains `entries[i].prev_hash === entries[i - 1].entry_hash` for `i > 0` (sequentially inserted by one device during `restoreConsolidation`), and replaces the `rowid <` check (`vault.ts:3067-3070`) for `entries[0].prev_hash` with a causal ancestor check (`entries[0].prev_hash === GENESIS_HASH` or an entry present in `memories` with causal/HLC precedence, not a future `rowid`).
  3. `Vault.export()` (`vault.ts:3550-3593`) emits `schema_version: "1.0"`, orders `memories` deterministically by `(hlc_wall_ms, hlc_logical, device_id, op_id, sub_index)` (falling back to `rowid` for pre-`1.0` rows), and exports `chain_heads: string[]` alongside deterministic `chain_head` so Mac and iPhone produce **byte-identical exports**.
  4. **Pre-`1.0` migration (`0.5 -> 1.0`):** Every existing `0.5` linear chain is already a valid single-branch causal DAG (`chain_heads = [chain_head]`); migration preserves all existing `prev_hash` and `entry_hash` values untouched.

### 5.4 Checkpoints, compaction, and real cryptographic deletion (`forget`)

- Checkpoint snapshots serialize the materialized SQLite state (`memories`, `scopes`, `questions`, `vault_meta`, `sync_lww_registers`, `oplog_heads`, `scope_keys`, `brain_identities`) encrypted under `vault_sync_key` (or `scope_key[epoch]` for a Shared Brain).
- When `forget(id)` runs, `content` is blanked (`""`) and `metadata` becomes `null` (keeping `id`, `prev_hash`, `entry_hash`, `forgotten_at` per `SPEC/memory-schema.md`). Compaction builds a snapshot from this blanked state and atomically deletes all `sync_v2_ops` rows `<= snapshot_seq` (excluding `is_genesis` snapshots kept for un-migrated `v1` devices), purging pre-forget ciphertext from the sync server.

---

## 6. True offline convergence (Mac + iPhone peers)

### 6.1 Hybrid Logical Clock (HLC)

Every op carries `{ wall_ms, logical, device_id }`, monotonic per causal chain with bounded clock-skew guard on display. Total deterministic sort order across all peers: `(hlc.wall_ms ASC, hlc.logical ASC, device_id ASC, op_id ASC)`.

### 6.2 Conflict-free & non-destructive resolution rules (honoring ADR 0063)

| Mutation / Entity | Concurrent Mac + iPhone behavior | Guarantee |
|---|---|---|
| **`remember`** | Grow-only set keyed by UUID `id`; creation `prev_hash` / `entry_hash` preserved in Schema `1.0` causal DAG. | Zero loss; commutes cleanly. |
| **`forget`** vs any op on same `id` | **Absorbing tombstone lattice** (`live/superseded < forgotten`), tracked in `sync_lww_registers['memory_forget', id]`. Once forgotten, `id` stays blanked forever. | Fixes ADR 0044/0095 phone-revives-forget bug. |
| **`forget(E0)`** vs concurrent **`supersede(E0 -> E1)`** | `E0` stays blanked (privacy wins). New entry `E1` is preserved and flagged `review_required: 'parent_forgotten'` in Review so the user decides whether to keep or forget `E1`. | Deleted text never returns; offline work isn't silently dropped. |
| **Concurrent `supersede`** (`E0 -> E1`, `E0 -> E2`) | `sync_lww_registers['memory_supersede_winner', E0]` picks deterministic `E0.superseded_by`; **both `E1` and `E2` stay live** and a `questions` row (`kind: 'pair'`) surfaces in Review (ADR 0092 / ADR 0095). | Zero silent overwrite. |
| **Living Pages / Project docs (`project:<slug>`)** | Fast-forward if `op.base_revision === current_head.id`. On concurrent divergence (`P1`, `P2` from `P0`), **both revisions are preserved**; `(hlc, device_id, op_id)` picks one deterministic `display_head`, records a `project_conflict` Review item, and pauses Cloud Connect auto-push for that project until resolved (ADR 0063 D1 & D5). | Zero silent rollback or merge guesswork. |
| **`setScopeShared` (`scopes.shared`)** | `setScopeShared(s, false)` sets `shared = 0, unshared_at = ts` (tombstone, **KS-2**). Causal LWW by `sync_lww_registers['scope_share', s]`; concurrent incomparable `shared=1` vs `shared=0` **fails closed to `shared = 0`** (private). | Privacy fails closed. |
| **`rescope` across trust boundaries (ST-4)** | `Vault.rescope()` **refuses** moving an entry directly between a personal scope and a Shared Brain scope (must copy via explicit `remember` + optional `forget` with user confirmation). | Prevents accidental silent leak into or out of a Shared Brain. |
| **`confirm` / `archive` / `question_resolve` / `tidy`** | Deterministic LWW / state-lattice (`waiting < {applied, both, declined, void} < undone`) via `sync_lww_registers`; concurrent distinct choices reset to `waiting` in Review; `tidy_changes` merges append-only by `(hlc, change_id)` (newest 1,000). | Convergent; no silent user-decision override. |

---

## 7. Step 3 — E2E encrypted shared brains (Jay + Ryan)

### 7.1 Owner-signed membership, `brain_control` encoding, and epoch transitions (KS-4, KS-5, W-3)

- **Pinned root of trust:** Every Shared Brain has an immutable root `owner_signing_pk` pinned out-of-band by each collaborator at pairing time.
- **`brain_control` unencrypted payload & signature (`KS-5`):** Because new invitees and `409`/`410` lagging peers must verify roster updates and unwrap `scope_key[epoch]` *before* they hold `scope_key[epoch]`, `brain_control` ops use `envelope_kind: "brain_control"` with `nonce: ""` and an **unencrypted canonical UTF-8 JSON `payload`** containing **ONLY**:
  ```json
  {
    "kind": "brain_member_add | brain_member_revoke | brain_epoch_rotate",
    "brain_id": "<64 hex>",
    "scope_id": "<64 hex>",
    "epoch": 2,
    "prev_control_hash": "<64 hex>",
    "owner_signing_pk": "<base64 Ed25519 pk>",
    "roster": [
      { "member_id": "<hex>", "member_signing_pk": "<base64>", "member_kx_pk": "<base64>", "role": "owner | member" }
    ],
    "wrapped_scope_keys": {
      "<member_id>": "<base64(eph_x25519_pk_32B || nonce_24B || xchacha20_poly1305_ct)>"
    }
  }
  ```
  It contains **zero** memory content, **zero** human scope names, and **zero** plaintext secrets. Each `brain_control` op is signed with `author_sig = Ed25519.sign(owner_signing_sk, aad_bytes || 0x00 || utf8(canonical_control_payload))`.
- **Key wrapping (`W-3`):** Each `wrapped_scope_keys[member_id]` uses **ephemeral X25519 ECDH + BLAKE2b-256 + XChaCha20-Poly1305-IETF**:
  ```text
  wrap_key = BLAKE2b-256("nk-brain-wrap-v1:" || brain_id || ":" || u32be(epoch) || ":" || member_id,
                         X25519(eph_sk, member_kx_pk))
  wrapped  = eph_pk || nonce_24B || XChaCha20-Poly1305(scope_key[epoch], aad = brain_id || epoch || member_id || eph_pk, nonce_24B, wrap_key)
  ```
- **Client verification:** Before applying any `scope_op` or accepting `min_active_epoch`, every peer verifies the `brain_control` chain from `epoch = 1` using its pinned `owner_signing_pk`, and verifies `author_sig` on every `scope_op` against the active member's `member_signing_pk` at that op's `epoch`. A compromised server **cannot** add a rogue member, feed post-revocation ops from Ryan, or spoof `min_active_epoch` to DoS active devices.

### 7.2 Out-of-band key exchange (server never sees `scope_key`)

1. **Direct Out-of-Band (QR / Local Share):** Jay's QR/invite contains `{ server_url, brain_id, scope_id, epoch, scope_key, owner_signing_pk, invite_token }`. Ryan scans it and registers `{ member_id, member_signing_pk, member_kx_pk, member_token_hash }`. Zero key material crosses the server.
2. **Remote Pairing with Short Authentication String (SAS):** Creator posts ephemeral `owner_kx_pk` + `owner_signing_pk`; peer posts `peer_kx_pk` + `peer_signing_pk`. Both compute an X25519 ECDH key (`crypto_scalarmult` / `crypto_kx`) and a 6-word/6-digit **SAS**:
   ```text
   sas = BLAKE2b-256("nk-brain-sas-v1" || brain_id || owner_signing_pk || peer_signing_pk || owner_kx_pk || peer_kx_pk)
   ```
   Jay and Ryan verify the SAS over voice/Signal before Jay sends `wrapped_scope_keys[ryan]` (X25519 + BLAKE2b-256 + XChaCha20-Poly1305) to Ryan's verified `peer_kx_pk`.

### 7.3 Revocation, owner auth + `expected_epoch` CAS, and `410`/`409` rebase (KS-4, W-2, W-3)

1. **Server owner enforcement & atomic rotation (`expected_epoch` CAS, W-3):** `POST /api/v2/brains/:brain_id/rotate` and `/revoke` require **`caller_token_hash === shared_brains.owner_token_hash`** (else `403`, enforced in addition to verifying the `owner_signing_pk` signature on the `brain_control` op), take `expected_epoch`, and execute in one SQL statement/CTE:
   ```sql
   UPDATE shared_brains SET min_active_epoch = $expected + 1
   WHERE brain_id = $brain_id AND owner_token_hash = $caller_token_hash AND min_active_epoch = $expected
   RETURNING min_active_epoch
   ```
   returning `409` on concurrent race so two rotations cannot split `epoch + 1`. Revoked `member_token_hash` rows are deleted in the same atomic transaction/batch (`403` immediately for Ryan), and the owner-signed `brain_epoch_rotate` `brain_control` op wrapping `scope_key[epoch + 1]` only for remaining active members is appended alongside a live-only checkpoint snapshot at `epoch + 1` (pruning `<= epoch` ops).
2. **`410 CompactionRequired` & `409 EpochStale` client rebase protocol (W-2):**
   When an active peer receives **`410 CompactionRequired`** or **`409 EpochStale { min_active_epoch }`** on a Shared Brain:
   1. Peer **first** fetches unencrypted `brain_control` ops from `/api/v2/brains/:brain_id/control` (always fetched before decrypting any `410` snapshot so the peer holds the snapshot's `epoch` key).
   2. Peer verifies `owner_signing_sig` against pinned `owner_signing_pk` and `prev_control_hash` continuity. If its own `member_id` is absent from `active_members`, it halts syncing that brain and surfaces "Removed from Shared Brain" (preserving local read-only copy).
   3. Otherwise it unwraps `scope_key[epoch]` using `member_kx_sk` (via X25519 + BLAKE2b-256 + XChaCha20-Poly1305), downloads/decrypts any `410` snapshot + tail ops into a staging vault, re-chains remaining `oplog_pending` ops onto its current `oplog_heads` (`device_seq`, `prev_op_hash`), **re-encrypts** their `payload` under `scope_key[epoch]` with current `epoch` in AAD + fresh 24B nonce, and **re-signs** `author_sig` with `member_signing_sk`.
   4. Peer commits the updated `scope_keys` + `oplog_pending` locally and retries the push cleanly.

### 7.4 Cloud Connect policy & honest limits (must enter `KNOWN-LIMITS.md` on build)

- **No auto-share to Cloud Connect:** `ADR 0050` and `ADR 0086` auto-share exceptions explicitly do **not** apply to Shared Brains.
- **Cannot claw back prior plaintext:** Plaintext memories, project docs, and old `scope_key[1..epoch]` already pulled by Ryan before revocation stay on Ryan's device.
- **Server metadata & billing link (ST-1, ST-2):** The sync server observes `brain_id`, opaque `scope_id`, `epoch`, `member_id` count, pseudonymous per-brain `device_id`s, op sizes/timestamps, and **the link between `brain_id` and its owner's billing `token_hash`**.

---

## 8. Migration from `.nkv` whole-blob sync (`v0.32.0`) and ADR 0100 interaction

### 8.1 Zero-data-loss `v1 -> v2` cutover (KS-2, W-5)

1. **Dual-stack deployment:** `apps/sync-server` serves `v1` and `v2` side by side until an account opts in.
2. **Pre-cutover convergence:** Upgrading device pulls/reconciles any ahead `v1` state and saves `vault.nkv.pre-oplog.bak`.
3. **Immutable Genesis Snapshot + `expected_v1_version = 0` support:**
   - Upgrading device migrates `vault.nkv` to Schema `1.0` (preserving `prev_hash`/`entry_hash` as a valid single-branch causal DAG, and keeping `scopes` rows as `shared = 0` tombstones on future unshares), builds the **Epoch-1 Genesis Snapshot** (`is_genesis = true`, `snapshot_seq = 0`), uploads its parts, and calls `POST /api/v2/migrate-from-v1` with `{ snapshot_id, expected_v1_version }`.
   - **If `expected_v1_version === 0` (account never pushed a `v1` blob, W-5):** The atomic Postgres transaction verifies no `sync_blobs` row exists (or inserts a sentinel `sync_blobs` row with `version = 0, migrated_to_v2 = true ON CONFLICT DO NOTHING`), creates `sync_v2_accounts (genesis_snapshot_id = snapshot_id, latest_snapshot_id = snapshot_id)`, and rejects concurrent `v1` pushes.
   - **If `expected_v1_version > 0`:** The transaction atomically checks `sync_blobs.version = expected_v1_version AND migrated_to_v2 = false` (returning `409` on race) and sets `migrated_to_v2 = true`.
   - `genesis_snapshot_id` is **exempt from compaction pruning** so lagging devices always have the exact cutover baseline.

### 8.2 All-route `426` lockout & conservative lagging-device diff (KS-2, W-5)

- **All 7 `v1` routes locked:** Once `sync_blobs.migrated_to_v2 = true`, every `v1` route in `apps/sync-server/src/handler.ts` (`status`, `blob-get`, `blob-put`, `upload-create`, `part-put`, `commit`, `part-get`) returns **HTTP `426 Upgrade Required`** (`{ error: "This account upgraded to encrypted delta sync. Update NorthKeep on this device to continue syncing.", upgrade_required: true }`), **never `409`** (because `packages/sync/src/client.ts:215,278` treats `409` as a normal conflict).
- **Honest `v0.32.0` `AutoSync` limit (W-5):** In `v0.32.0`, `AutoSync.fail()` (`packages/sync/src/auto.ts:632-647`) only pauses on `SubscriptionRequiredError` (`402`) and `/HTTP 403/`. An un-updated `v0.32.0` desktop client hitting `426` will therefore retry with exponential backoff up to hourly and display generic `HTTP 426` error text until updated; it will not corrupt or overwrite `v2`.
- **Conservative lagging-device diff (ignores pre-bumped `sync_generation`, KS-2):** Because `pushVault` (`packages/sync/src/client.ts:475,481`) and `preparePushMobile` (`apps/mobile/src/lib/sync.ts:573`) bump `sync_generation` in `.nkv` *before* `PUT /api/blob` receives `426`, an updated `v2` client upgrading a lagging local `.nkv` **must ignore `sync_generation`**. Instead, it compares actual content/state against `genesis_snapshot`:
  - Memories present locally but absent in `genesis_snapshot` -> emit `remember` ops.
  - Memories forgotten locally (`forgotten_at !== null`) where `genesis_snapshot` had them live -> emit `forget` ops.
  - Project heads where local `head.id !== genesis_head.id` -> emit `page_edit` with `base_revision = genesis_head.id` (producing a Review `project_conflict` if `v2` moved on).
  - **`scopes` ambiguity fail-closed:** Because pre-`1.0` `Vault.setScopeShared(s, false)` (`vault.ts:3458`) deleted the `scopes` row without a tombstone, if local `.nkv` lacks a `scopes` row while `genesis_snapshot` or `v2` shows `shared = 1`, the client **never auto-shares** — it keeps `shared = 0` or asks the user ("Scope X is shared on other devices, private here — keep private or share?").

### 8.3 Billing and ADR 0100 interaction (ST-3)

- **Owner billing on Shared Brains:** `/api/v2/brains/:brain_id/*` checks the **brain owner's** subscription/allowlist (`subscriptionActive(owner_token_hash)`). If lapsed, both pushes and pulls return `402 SubscriptionRequiredError` until renewed, without deleting ciphertext.
- **ADR 0100 D1 & D5:** ADR 0100's 15-day post-payment wipe deletes only Cloud Connect (`apps/connector-server`) and leaves hosted sync's `v2` op-logs and Shared Brains untouched. Under ADR 0100 D5 (lapsed Cloud Connect take-in-only mode), a Mac/iPhone can still take in pending Cloud Connect app saves locally and queue them in `oplog_pending` until sync billing resumes.

---

## 9. Adversarial Review Log (Round 1 & Recheck — NOT CLEARED -> Fixed)

| ID | Finding | Resolution in this revision |
|---|---|---|
| **KS-1** | Compaction erased HLCs; late offline ops (`410`) could not resolve deterministically | Added `sync_lww_registers` persisted in SQLite & checkpoint snapshots (`Section 5.2`) + `410 CompactionRequired` local `oplog_pending` rebase protocol. |
| **KS-2** | `v1->v2` diff failed after compaction, on `DELETE FROM scopes`, and on pre-bumped `sync_generation` | Added permanent `is_genesis` snapshot (`Section 4.4`, `8.1`), `shared = 0` tombstone in `setScopeShared` (`Section 5.1`, `6.2`), and content-only conservative diff ignoring `sync_generation` + failing closed on missing `scopes` (`Section 8.2`). |
| **KS-3 (reopened)** | Post-hoc re-chaining broke `ConsolidationMetadata` (`snapshotHash`/`request_hash`, `vault.ts:2835-2848,3000-3022`) and diverged on forgotten rows (`vault.ts:561-571`) | Dropped post-hoc re-chaining; kept `memories.prev_hash` and `entry_hash` **immutable at creation**, bumped `SCHEMA_VERSION` to `1.0` (`SPEC/memory-schema.md:216-218`), updated `verifyChain()` & `validateRestoredSet()` for an acyclic causal hash DAG, and defined deterministic HLC-ordered `export()` with `chain_heads` (`Section 5.3`). |
| **KS-4** | Unsigned brain roster/`min_active_epoch`, rotation race, `409 EpochStale` stranding | Added owner-signed `brain_control` chain pinned to `owner_signing_pk`, `expected_epoch` CAS on rotation, and `409 EpochStale` key-unwrap + op re-encryption/re-sign rebase (`Section 7.1`, `7.3`). |
| **KS-5** | `brain_control` AEAD encryption key unspecified | Specified `brain_control` as unencrypted canonical UTF-8 JSON (`nonce: ""`) containing only public keys and X25519-wrapped `scope_key` ciphertexts, signed by `owner_signing_sk` (`Section 4.2`, `7.1`). |
| **W-1 (R1)** | No `account_id <-> token_hash` binding | Bound `token_hash` (PK) to `UNIQUE account_id` in `sync_v2_accounts` and enforced caller ownership on every `/api/v2/*` route (`Section 3.1`, `4.4`). |
| **W-2 (R1) + W-1 (Recheck)** | Missing concurrency safety + Neon HTTP driver has no interactive `SELECT ... FOR UPDATE` (`neon-storage.ts:1,22-25,236`) | Used **single-statement data-modifying CTEs** (or `sql.transaction([...])` batches) with SQL `WHERE compacted_before_seq <= $client_cursor` guards, `410` on `POST`, and `compacted_before_seq < $snapshot_seq <= latest_seq` on commit (`Section 4.4`). |
| **W-2 (Recheck)** | Shared Brain `410` snapshot could not be decrypted before unwrapping new epoch key | Specified in `Section 5.2` and `7.3` that `410` fetches `/api/v2/brains/:brain_id/control` **first**, verifies owner signatures, and unwraps `scope_key[epoch]` before decrypting the snapshot. |
| **W-3 (R1)** | Magic `"__vault_control__"` scope & ambiguous `scope_id` length | Replaced with `envelope_kind: 'vault_control'`, rejected internal scope names in `Vault.remember`/`rescope`/`editMemory`, and fixed all `scope_id`s to 64 hex chars (`Section 3.1`, `4.2`). |
| **W-3 (Recheck)** | Mixed `crypto_box_seal` vs `XChaCha20-Poly1305` naming & `/rotate`/`/revoke` caller auth | Standardized on ephemeral **X25519 ECDH + BLAKE2b-256 + XChaCha20-Poly1305** (`Section 2`, `7.1`), and required `caller_token_hash === shared_brains.owner_token_hash` on `/rotate` and `/revoke` (`Section 7.3`). |
| **W-4 (R1)** | Wrong method names (`shareScope`), missing consolidation/autoCompact ops, missing `scope_keys` in snapshots | Fixed Table `4.1` (`setScopeShared`, `consolidateMemories`, `restoreConsolidation`, `autoCompactScope`) and included `scope_keys` + `brain_identities` in personal snapshots (`Section 3.2`, `4.1`, `5.4`). |
| **W-5 (R1)** | `expected_v1_version = 0`, 7 `v1` routes, `v0.32.0` `AutoSync.fail()` retry behavior | Handled `expected_v1_version = 0` in `migrate-from-v1`, gated all 7 `v1` routes with `426`, and documented `v0.32.0` hourly retry limit (`Section 8.1`, `8.2`). |
| **W-6 (R1)** | Personal epoch forward-secrecy claim, `prev_op_hash` framing, mobile crypto deps | Removed false personal forward-secrecy claim, unified raw-byte `op_hash` framing (`aad_bytes || 0x00 || raw_nonce_24B || raw_ciphertext_bytes`), and specified exact `platform-mobile` / `@noble/ciphers` / `@noble/curves` path (`Section 2`, `3.1`, `4.2`). |
| **ST-1..4** | Cross-brain `device_id` correlation, owner billing link, brain billing/ADR 0100 D5, cross-boundary `rescope` | Added per-brain pseudonymous `device_id`s (`4.2`), disclosed owner-to-`brain_id` billing link (`7.4`), specified owner billing check + ADR 0100 D5 local queuing (`8.3`), and forbade cross-boundary `rescope` (`6.2`). |

---

## 10. Acceptance test plan (required before merge)

1. **Crypto & mobile parity tests:** Byte-exact `XChaCha20-Poly1305`, `BLAKE2b-256`, `Ed25519`, and `X25519` vectors across `sodium-native`, `libsodium-wrappers-sumo`, and `@noble/*` mobile adapters; tamper tests for every AAD field (`target_id`, `envelope_kind`, `scope_id`, `epoch`, `op_id`, `device_id`, `device_seq`, `hlc`, `prev_op_hash`).
2. **Real Postgres / PGlite concurrency tests:** Single-statement CTE concurrent `POST /api/v2/ops`, `op_id` retry idempotency, `410` on stale `client_cursor`, `expected_v1_version = 0` migration, `409` on `v1` race, `426` on all 7 `v1` routes, `owner_token_hash` enforcement on `/rotate` & `/revoke`, and `expected_epoch` CAS on rotation.
3. **Offline convergence, Schema `1.0` DAG & `forget` compaction E2E:** Mac + iPhone offline concurrent `remember`, `forget` vs `edit` (specifically testing Mac create+forget of `F` before pulling earlier `A` from iPhone), `consolidateMemories` + `restoreConsolidation` + Schema `1.0` `verifyChain()` / `validateRestoredSet()`, `project:<slug>` conflict Review, `410` rebase of pending ops, and post-compaction verification that forgotten plaintext is absent from server DB.
4. **Shared Brain E2E:** Jay + Ryan SAS pairing, signed ops, unencrypted `brain_control` verification, revocation + `epoch + 1` rotation, verifying Ryan's `403`, rejection of server-forged unsigned roster changes, and Jay's offline iPhone pulling `/control` on `410` before snapshot decryption and `409 EpochStale` pending-op re-encryption rebase.
