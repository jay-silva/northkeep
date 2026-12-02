# Design record: ADR 0103, encrypted operation-log sync and E2E encrypted shared brains

Status: Proposed (2026-12-01) — awaiting adversarial review and Jay's acceptance. Short form: [0103-encrypted-oplog-sync.md](../../SPEC/decisions/0103-encrypted-oplog-sync.md).

---

## 1. Context and problem statement

Through v0.32.0, NorthKeep vault sync (`packages/sync/src/client.ts`, `apps/sync-server/src/handler.ts`, `apps/mobile/src/lib/sync.ts`) transfers the entire `.nkv` file (`NKV1` header + XChaCha20-Poly1305 ciphertext over serialized SQLite) on every push or pull, using single-request `PUT`/`GET /api/blob` up to 4 MiB and chunked parts up to 32 MiB (ADR 0009, ADR 0078).

Whole-file sync creates four structural limits:

1. **Bandwidth and latency:** Saving one 200-byte memory re-uploads up to 32 MiB across 13 HTTP requests (ADR 0078).
2. **Offline convergence:** Concurrent offline edits on Mac and iPhone produce whole-file `409` conflicts. On desktop, the user must pull and reconcile manually; on iPhone (ADR 0044), last-writer-wins re-push can displace a newer Mac edit into `.conflict.bak` or undo a deletion/answer (documented in `KNOWN-LIMITS.md`).
3. **Cryptographic erasure lag:** Because `.nkv` contains historical SQLite state and `.bak` backups, deleted content on a stale device or older server upload is only erased once overwritten, and a stale offline device can re-introduce forgotten entries unless guarded by partial lists (`forgotten_connector_ids`).
4. **Multi-user collaboration (Step 3):** Whole-vault encryption binds every entry to one `master_key` (`Argon2id(passphrase, salt)` + `device_secret`). Sharing a single project or scope with a collaborator (e.g. Jay + Ryan) without handing over the owner's full vault and `device.secret` is impossible.

This design replaces whole-vault sync (`v1`) with an **encrypted append-only operation log + periodic encrypted checkpoints (`v2`)**, and layers **per-scope E2E encrypted shared brains** on top of the exact same primitive.

---

## 2. Invariants and cryptographic rules

All invariants in `CLAUDE.md` and `SPEC/security-model.md` remain unchanged:

- **Invariant #1 (default private):** Nothing leaves the machine in plaintext. Shared-brain ops are E2E encrypted under a per-scope `scope_key`; Cloud Connect (`apps/connector-server`) remains separate and strictly opt-in.
- **Invariant #2 (ciphertext-only sync server):** `apps/sync-server` stores ciphertext, opaque identifiers, key epoch integers, sizes, and sequence numbers only. It never receives passphrases, `device.secret`, `master_key`, `scope_key`, human scope names for private scopes, or plaintext memory/project content.
- **Invariant #3 (libsodium only):** All cryptography runs through `CryptoProvider` (`packages/core/src/crypto-provider.ts`) backed by `sodium-native` on Node and `react-native-libsodium` on mobile. No hand-rolled crypto. Implementing Step 3 requires adding asymmetric libsodium wrappers (`crypto_kx`, `crypto_sign`, `crypto_scalarmult`) to `CryptoProvider` and completing an explicit adversarial review before merge.

---

## 3. Key hierarchy and scope isolation

### 3.1 Personal vault sync keys (derived from `master_key`)

From the existing 32-byte `master_key` (`packages/core/src/crypto.ts`), clients derive domain-separated subkeys via keyed BLAKE2b-256 (`generichash` / `generichashSecure`):

```text
master_key        = BLAKE2b-256(Argon2id(passphrase, salt), key = device_secret)   [existing, ADR 0001]

vault_sync_key    = keyed-BLAKE2b-256("nk-oplog-vault-key-v1",  master_key)        [vault metadata & checkpoints]
scope_id_key      = keyed-BLAKE2b-256("nk-oplog-scope-id-v1",   master_key)        [pseudonymous scope_id]
scope_key(s, e)   = keyed-BLAKE2b-256("nk-oplog-scope-key-v1:" || u32be(e) || ":" || utf8(s), vault_sync_key)
```

- **Pseudonymous `scope_id`:** For personal vaults, the wire header's `scope_id` is `keyed-BLAKE2b-256(utf8(scope_name), scope_id_key).slice(0, 16)` (128-bit hex, or full 256-bit hex). Thus private scope names (e.g., `client:smith-divorce`) are **never exposed** to the sync server; the server sees only an opaque 32-byte (or 16-byte) hex `scope_id`.
- **Vault-wide control scope:** Account-level ops that do not belong to a user scope (e.g., scope directory mapping `scope_id -> scope_name`, `forgotten_connector_ids`, or `vault_meta` sync settings) use a dedicated reserved `scope_id = keyed-BLAKE2b-256("__vault_control__", scope_id_key)` encrypted under `scope_key("__vault_control__", epoch)`.
- **Transport auth unchanged:** `accountId` and bearer `token` continue to be derived from `device_secret` via `deriveSyncCreds` (`packages/sync/src/creds.ts`); the server keys personal storage by `tokenHash = sha256(token)`. Presenting `token` authenticates transport only and decrypts nothing.

### 3.2 Shared Brain keys (Step 3 — independent of `master_key`)

A Shared Brain is a distinct collaborative scope (`brain_id`, 32 random bytes hex) whose key material is **independent** of every participant's `master_key`:

- `scope_id`: 16 or 32 random bytes hex generated at brain creation (never derived from the human scope name).
- `scope_key[epoch]`: 32 random bytes from `libsodium randomBytes(32)` for key `epoch >= 1`.
- Each participant stores `{ brain_id, scope_id, local_scope_name, epoch, scope_key, member_id, role, members[] }` inside their own personal encrypted vault (`vault.nkv` / `scope_keys` table) so their own Mac + iPhone automatically receive the shared brain keys via their personal op-log.

---

## 4. Encrypted append-only operation log (`v2`)

### 4.1 Mutations mapped to operations

Every mutating method on `Vault` (`packages/core/src/vault.ts`) produces one or more typed operations inside the same local SQLite commit (under the ADR 0097 file lock on desktop):

| Vault action | Methods (`packages/core/src/vault.ts`) | Op `kind` | Scope target |
|---|---|---|---|
| Save new memory | `remember` | `remember` | entry `scope` |
| Edit / replace / rescope | `editMemory`, `replaceMemory`, `markReplaced`, `clearReplaced`, `rescope` | `supersede` | old/new `scope` |
| Confirm / remove chat mark | `confirmMemory`, `removeMark` | `confirm` | entry `scope` |
| Mark archive | `markArchive` | `archive` | entry `scope` |
| Forget memory / blank revision | `forget`, `compactProjectHistory` | `forget` | entry `scope` |
| Living Page / Project edit | `updateProject`, `replaceProjectContent`, `restoreProjectRevision`, `checkpointProject`, `importProject`, `deleteProject` | `page_edit` | `project:<slug>` |
| Share / unshare scope | `shareScope`, `unshareScope` | `scope_mark` | `__vault_control__` |
| Question resolution (ADR 0092) | `resolveAnswer`, `applyWaitingAnswer`, `declineAnswer`, `undoAnswer`, `takeInCloudAnswers` | `question_resolve` | question `scope` |
| Tidy actions (ADR 0093) | `applyTidy`, `undoTidy`, `takeInCloudTidies` | `tidy` | tidy `scope` |
| Synced vault metadata | `forgotten_connector_ids`, `scope_keys` wrap | `meta_sync` | `__vault_control__` |

### 4.2 Wire envelope and AEAD associated data

Every operation is encrypted with `XChaCha20-Poly1305-IETF` (`aeadEncrypt`, 24-byte random nonce, 16-byte Poly1305 tag):

```json
{
  "v": 2,
  "target_id": "<account_id or brain_id (64 hex)>",
  "op_id": "<UUIDv4 / UUIDv7>",
  "device_id": "<128-bit random device UUID>",
  "device_seq": 42,
  "hlc": "2026-12-01T19:00:00.000Z-0001-<device_id_prefix>",
  "prev_op_hash": "<64 hex BLAKE2b-256 of canonical prior op header+ciphertext on this device chain, or 0*64>",
  "scope_id": "<opaque scope_id hex>",
  "epoch": 1,
  "nonce": "<base64 24B>",
  "payload": "<base64 XChaCha20-Poly1305 ciphertext>",
  "author_sig": "<optional base64 Ed25519 detached sig; required for shared brains>"
}
```

**AEAD Associated Data (AAD):**
Before calling `aeadEncrypt(plaintext_utf8, aad, nonce, scope_key)`, the client builds canonical binary/UTF-8 AAD from all immutable envelope header fields known at encryption time:

```text
aad = canonical_json({
  v: 2,
  target_id,
  scope_id,
  epoch,
  op_id,
  device_id,
  device_seq,
  hlc,
  prev_op_hash
})
```

Why this exact AAD binding matters:
1. **No cross-account or cross-brain replay:** `target_id` is authenticated; a compromised server cannot copy ciphertext from Account A or Brain X into Account B or Brain Y.
2. **No cross-scope transplant:** `scope_id` is authenticated; an attacker cannot move a ciphertext op from a shared scope into a private scope (or vice versa).
3. **No cross-epoch downgrade:** `epoch` is authenticated; an op encrypted under a revoked `epoch = 1` key cannot be replayed as an `epoch = 2` op.
4. **No silent reordering, splicing, or truncation:** `device_id`, `device_seq`, `hlc`, and `prev_op_hash` are bound inside Poly1305. Because `prev_op_hash` is the BLAKE2b-256 digest of the previous op's `(aad || nonce || payload)` on that `(target_id, scope_id, device_id)` chain, any missing, reordered, or forged op in a device's stream breaks verification loudly.
5. **Why `server_seq` is outside AAD:** Postgres assigns `server_seq` monotonically at commit time so multiple devices can push concurrently and pull incrementally (`?since=server_seq`). A client cannot authenticate a server-assigned sequence before sending; instead, `server_seq` is purely a transport cursor, while cryptographic ordering and tamper detection come from `(device_seq, prev_op_hash, hlc)` inside AAD.

**Decrypted `payload` (UTF-8 canonical JSON):**
Contains `{ op_id, kind, scope_name, ts, body }` — e.g., full `MemoryEntry` fields (including `id`, `prev_hash`, `entry_hash`, `content`, `metadata`) for `remember`, `target_id` + `forgotten_at` for `forget`, or `{ project, base_revision, new_revision, content, metadata, archive_entry? }` for `page_edit`. Plaintext `scope_name` lives **only** inside the encrypted `payload`.

### 4.3 Padding note (traffic analysis mitigation)

Because `payload` lengths could otherwise leak approximate memory sizes (`KNOWN-LIMITS` / `SPEC/security-model.md`), op payloads MAY be padded to fixed buckets (e.g., 512 B, 2 KiB, 8 KiB, 64 KiB) using ISO/IEC 7816-4 padding inside the plaintext before encryption. Compression before encryption remains **strictly forbidden** (ADR 0078 rejected compression due to CRIME/BREACH length oracles).

### 4.4 Sync server schema and API (`apps/sync-server`)

Following `apps/sync-server/src/neon-storage.ts`, every SQL DDL statement is single-statement in `SCHEMA_STATEMENTS` (Neon HTTP driver constraint):

- `sync_v2_accounts (token_hash TEXT PRIMARY KEY, migration_epoch INT NOT NULL, migrated_from_v1_version INT, compacted_before_seq BIGINT NOT NULL DEFAULT 0, latest_seq BIGINT NOT NULL DEFAULT 0, latest_snapshot_id TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`
- `sync_v2_ops (target_id TEXT NOT NULL, server_seq BIGINT NOT NULL, op_id TEXT NOT NULL, scope_id TEXT NOT NULL, epoch INT NOT NULL, device_id TEXT NOT NULL, device_seq BIGINT NOT NULL, envelope_json TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (target_id, server_seq), UNIQUE (target_id, op_id))`
- `sync_v2_snapshots (snapshot_id TEXT PRIMARY KEY, target_id TEXT NOT NULL, snapshot_seq BIGINT NOT NULL, epoch INT NOT NULL, sha256 TEXT NOT NULL, size_bytes INT NOT NULL, parts INT NOT NULL DEFAULT 0, blob_b64 TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('open','committed','pruned')), created_at TIMESTAMPTZ NOT NULL DEFAULT now())`
- `sync_v2_snapshot_parts (snapshot_id TEXT NOT NULL REFERENCES sync_v2_snapshots(snapshot_id) ON DELETE CASCADE, n INT NOT NULL, b64 TEXT NOT NULL, PRIMARY KEY (snapshot_id, n))`
- `shared_brains`, `shared_brain_members`, `shared_brain_pairing` (Section 7).

**Routes** (unknown routes 404 before auth/billing; per-IP + per-account rate limits; `redirect:'error'`):
- `GET /api/v2/status`: returns `{ latest_seq, compacted_before_seq, latest_snapshot, migration_epoch, cap_bytes }`.
- `POST /api/v2/ops`: accepts a batch of encrypted op envelopes (`{ expected_latest_seq?, ops: [...] }`). Atomic Postgres CTE inserts idempotently on `(target_id, op_id)` (`ON CONFLICT DO NOTHING` returns existing `server_seq` for retry safety) and assigns sequential `server_seq` values. Rejects with `410 CompactionRequired` if client's cursor `< compacted_before_seq`, or `409 EpochStale` if `epoch < active_epoch` on a shared brain.
- `GET /api/v2/ops?since=<seq>&limit=<n>`: streams ops with `server_seq > since` ordered by `server_seq ASC`. If `since < compacted_before_seq`, returns `410 CompactionRequired` with `latest_snapshot` metadata so the client downloads the checkpoint snapshot first and then tails ops `> snapshot_seq`.
- `POST /api/v2/snapshots/uploads`, `PUT /api/v2/snapshots/uploads/:id/:n`, `POST /api/v2/snapshots/uploads/:id/commit`, `GET /api/v2/snapshots/:id/parts/:n`: reuses the exact `ADR 0078` atomic CTE upload-claim + parts verification pattern for checkpoints > 4 MiB, with atomic `DELETE FROM sync_v2_ops WHERE target_id = $1 AND server_seq <= $snapshot_seq` and `compacted_before_seq = $snapshot_seq` on commit.

---

## 5. Deterministic materialization, causal hash DAG, and snapshots

### 5.1 Atomic local op generation

Under `Vault` (`packages/core/src/vault.ts`), SQLite inside `vault.nkv` gains local sync tables in schema `0.6`:
- `oplog_pending (local_seq INTEGER PRIMARY KEY AUTOINCREMENT, op_id TEXT UNIQUE, scope_id TEXT, epoch INT, envelope_json TEXT, created_at TEXT)`
- `oplog_applied (op_id TEXT PRIMARY KEY, device_id TEXT, device_seq INT, hlc TEXT, op_hash TEXT)` (bounded/pruned below `compacted_before_seq` on snapshot install)
- `oplog_heads (scope_id TEXT, device_id TEXT, last_seq INT, last_op_hash TEXT, PRIMARY KEY (scope_id, device_id))`
- `scope_keys (target_id TEXT, scope_id TEXT, scope_name TEXT, epoch INT, key_b64 TEXT, role TEXT, PRIMARY KEY (target_id, scope_id, epoch))`

Every `Vault` mutation writes its row change AND inserts its encrypted op envelope into `oplog_pending` inside the **same SQLite transaction** before `save()` serializes and encrypts `vault.nkv` (under the ADR 0097 file lock + `VaultChangedError` check). Result:
- MCP stdio servers, CLI, Desktop GUI, and Mobile all go through `Vault`; no mutation can land on disk without its op.
- Network pushes run **outside** the vault lock (preserving ADR 0044 D5), taking a snapshot of `oplog_pending`, uploading via `POST /api/v2/ops`, and clearing acknowledged `op_id`s under a brief vault lock on completion.

### 5.2 Preserving `entry_hash` across offline devices (Causal Hash DAG)

In `SPEC/memory-schema.md` (v0.2–0.5), each memory computes an immutable:
```text
entry_hash = BLAKE2b-256(canonical_json({
  id, type, content, scope, source, source_model, confidence,
  created_at, valid_from, metadata, prev_hash
}))
```
Because `prev_hash` is an input to `entry_hash`, two offline devices (Mac and iPhone) creating memories simultaneously from the same synced head `H0` produce entries `M1` and `P1` that **both** have `prev_hash = H0`. Rewriting `P1.prev_hash` on merge would break `P1.entry_hash` and invalidate consolidation/handoff receipts (`ADR 0062`).

**Solution (Schema 0.6):**
- The `entry_hash` formula remains **100% unchanged** (preserving v0.2 frozen compatibility).
- Each device links new entries to the head of **its own device sub-chain** (or the latest synced tip known to it), creating a **causal hash DAG**.
- `verifyChain()` in Schema 0.6 verifies:
  1. Every entry's `entry_hash` matches `computeEntryHash(entry)` (skipping content check when `forgotten_at !== null`, per `SPEC/memory-schema.md`).
  2. Every entry's `prev_hash` is either `GENESIS_HASH` (`"0".repeat(64)`) or the `entry_hash` of another entry present in the vault, with **zero cycles**.
- Single-device vaults remain a single linear chain; multi-device vaults form a valid tamper-evident DAG with zero broken hashes.

### 5.3 Checkpoints, compaction, and real cryptographic deletion (`forget`)

1. **Snapshot format:** A checkpoint snapshot serializes the canonical materialized vault state at `snapshot_seq` (`memories`, `scopes`, `questions`, `vault_meta`, `oplog_heads`, and `oplog_applied` summary) encrypted with XChaCha20-Poly1305 under `vault_sync_key` (or `scope_key[epoch]` for a shared brain), with AAD binding `(v: 2, target_id, snapshot_seq, epoch)`.
2. **Real deletion (`forget`):**
   - When `forget(id)` runs, `Vault` immediately blanks `content = ""` and `metadata = null`, sets `forgotten_at`, and emits a `forget` op.
   - To purge **historical ciphertext** of that entry from earlier `remember`/`supersede` ops stored on the sync server:
     - Compaction builds a fresh checkpoint snapshot from the **current materialized SQLite state** — where forgotten rows already contain empty `content` and `null` metadata — commits it at `snapshot_seq = latest_seq`, and atomically deletes all `sync_v2_ops` rows with `server_seq <= snapshot_seq` on the server.
     - Clients may trigger compaction automatically when pending/tailed ops exceed a threshold (e.g. 500 ops or 2 MiB) **and** immediately after a `forget` (debounced, e.g. 30 s, or explicit "Erase from sync history now") so forgotten plaintext ciphertext does not linger on the server.
     - For maximum erasure (e.g., forgetting a high-sensitivity secret), the client can also bump the scope/vault key epoch and rotate keys before compacting, making any server-side backup of old ops cryptographically unreadable once the old epoch key is discarded.

---

## 6. True offline convergence (Mac + iPhone peers)

### 6.1 Hybrid Logical Clock (HLC) and deterministic fold order

Every op carries an HLC `{ wall_ms, logical, device_id }`:
- On local event: `wall' = max(local_hlc.wall_ms, now_ms)`; if `wall' === local_hlc.wall_ms`, `logical' = local_hlc.logical + 1`, else `logical' = 0`.
- On receiving remote op `r`: clamp `r.wall_ms` skew guard for display, set `wall' = max(local_hlc.wall_ms, r.wall_ms, now_ms)`, advance `logical'` strictly past both.
- **Total deterministic order across all peers:** sort by `(hlc.wall_ms ASC, hlc.logical ASC, device_id ASC, op_id ASC)`. Because this order is pure and total, Mac and iPhone arrive at the **exact same materialized SQLite state** regardless of network arrival order.

### 6.2 Conflict-free & non-destructive resolution rules (honoring ADR 0063)

| Mutation / Entity | Concurrent Mac + iPhone behavior | Guarantee |
|---|---|---|
| **`remember`** (new memory) | Grow-only set keyed by UUID `id`. Both entries kept; causal DAG `prev_hash` verified. | Zero loss; commutes cleanly. |
| **`forget`** vs any op on same `id` | **Absorbing tombstone lattice** (`live/superseded < forgotten`). Once `forget` exists for `id`, `id` is blanked (`content = ""`, `metadata = null`, `forgotten_at = min_ts`). Older or concurrent `remember`, `confirm`, or `rescope` for `id` cannot revive it. | Fixes ADR 0044/0095 phone-revives-forget bug. |
| **`forget(E0)`** vs concurrent **`supersede(E0 -> E1)`** | `E0` stays forgotten/blanked (privacy wins). The newly created `E1` is **not** silently deleted; it is flagged `review_required: 'parent_forgotten'` in Review so the user decides whether to keep `E1` or forget it too. | Deleted text never returns; offline work isn't silently dropped. |
| **Concurrent `supersede`** (`E0 -> E1` on Mac, `E0 -> E2` on iPhone) | `E0.superseded_by` is set deterministically to the higher-HLC winner, **both `E1` and `E2` remain live**, and a `questions` row (`kind: 'pair'`, `origin: 'device'`) is created so the user resolves the two versions in Review (ADR 0092 / ADR 0095). | Zero silent overwrite. |
| **Living Pages / Project docs (`project:<slug>`)** | Fast-forward if `op.base_revision === current_head.id`. On concurrent divergence (`P1` and `P2` from `base_revision = P0`), **both revisions are preserved**: `(hlc, device_id, op_id)` picks one deterministic `display_head` so all devices agree on `project_get`, a `project_conflict` Review item is recorded (showing both texts), and Cloud Connect auto-push pauses for that project until resolved (ADR 0063 D1 & D5). | Honors ADR 0063: no silent rollback or merge guesswork. |
| **`scope_mark` (`scopes.shared`)** | Causal LWW by HLC; if two concurrent (incomparable) ops set `shared = 1` vs `shared = 0`, **`shared = 0` (private) wins** (fail closed per Invariant #1). | Privacy fails closed. |
| **`confirm` / `archive`** | Deterministic LWW per `(entry_id)` by `(hlc, device_id, op_id)`; ignored if entry is forgotten. | Convergent. |
| **`question_resolve` (ADR 0092)** | State lattice: `waiting < {applied, both, declined, void} < undone`. Concurrent distinct choices on the same `pair_key` reset to `waiting` with both choices shown in Review. | No silent override of user decision. |
| **`tidy` (ADR 0093)** | Append-only bounded log keyed by `change_id`, merged in HLC order (newest 1,000 kept); `undo` ops are idempotent per `change_id`. | Convergent. |

---

## 7. Step 3 — E2E encrypted shared brains (Jay + Ryan)

### 7.1 Ownership, keys, and membership model

Each Shared Brain (`brain_id`, 32 random bytes hex) represents a single collaborative scope (`scope_id`, 16–32 random bytes hex) stored separately from personal vaults:

- **Owner (`admin` role):** Generates `brain_id`, `scope_id`, and `scope_key[1] = randomBytes(32)`. Registers the brain on the sync server, bound to the owner's `tokenHash` (for billing/entitlement — Section 8.3).
- **Member identity keys:** Each user holds a long-term Ed25519 signing keypair (`member_signing_pk`, `member_signing_sk`) and X25519 key-exchange keypair (`member_kx_pk`, `member_kx_sk`) stored inside their personal encrypted vault (`vault.nkv`), plus a per-brain bearer auth token (`brain_token = randomBytes(32)`) whose SHA-256 hash (`member_token_hash`) is registered on `shared_brain_members`.
- **Signed encrypted ops:** Every op pushed to `/api/v2/brains/:brain_id/ops` is encrypted with `scope_key[epoch]` (XChaCha20-Poly1305, AAD as in Section 4.2) **and** signed with the author's Ed25519 `author_sig` over `(aad || nonce || payload)`. Peers verify both the Poly1305 tag and `author_sig` against the active member roster's `member_signing_pk` before folding the op.

### 7.2 Out-of-band key exchange (server never sees `scope_key`)

Two pairing modes are supported, both using libsodium primitives and keeping `scope_key` invisible to `apps/sync-server`:

1. **Direct Out-of-Band (In-Person QR / Local Share):**
   - Jay displays a QR code (or transfers an encrypted invite bundle over AirDrop/Signal) containing `{ server_url, brain_id, scope_id, epoch, scope_key, owner_signing_pk, invite_token }`.
   - Ryan scans it, generates his `(member_signing_pk, member_kx_pk, member_token_hash)`, and posts an `accept` signed with `invite_token` + his `member_signing_pk`. **Zero key material touches NorthKeep's server.**
2. **Remote Pairing with Short Authentication String (SAS):**
   - Creator opens a short-lived pairing session (`POST /api/v2/brains/:brain_id/pair`, TTL 10 min) posting `owner_kx_pk` and `owner_signing_pk`.
   - Collaborator fetches the invite, posts `peer_kx_pk` and `peer_signing_pk`.
   - Both devices derive the shared ECDH key via `crypto_kx` (`server/client session keys`) and compute a 6-word / 6-digit **SAS**:
     ```text
     sas = BLAKE2b-256("nk-brain-sas-v1" || brain_id || owner_signing_pk || peer_signing_pk || owner_kx_pk || peer_kx_pk)
     ```
   - **Jay and Ryan compare the SAS out-of-band** (voice call, FaceTime, or Signal). Only after Jay taps "Codes match" does Jay's device encrypt `scope_key[epoch]` using the `crypto_kx` session key (XChaCha20-Poly1305) and upload the sealed key envelope for Ryan. Even a malicious or compromised sync server cannot MITM the exchange without forging the voice-verified SAS.

### 7.3 Collaborator revocation and forward key rotation

When Jay revokes Ryan (`revoke_member(member_id)`):
1. **Server access cut off:** Jay's device calls `POST /api/v2/brains/:brain_id/revoke` removing Ryan's `member_token_hash` and advancing `min_active_epoch = epoch + 1` on `shared_brains`. Ryan's device immediately receives `403` on pushes and pulls, and the server rejects any late op with `epoch < min_active_epoch`.
2. **Epoch key rotation:** Jay's device generates `scope_key[epoch + 1] = randomBytes(32)` and seals it via X25519 (`crypto_kx` / `crypto_box`) only for remaining active members (plus stores it in Jay's personal vault).
3. **Re-encryption + old op purge:** Jay's device builds a fresh checkpoint snapshot of all **live** (non-forgotten) entries and current project heads encrypted under `scope_key[epoch + 1]`, commits it at `epoch + 1`, and triggers server deletion of all `sync_v2_ops` and snapshots from `<= epoch`.
4. **Cloud Connect policy for Shared Brains:** Shared Brain scopes are **never** automatically marked `Shared` to Cloud Connect (`ADR 0050` / `ADR 0086` auto-share exceptions explicitly do not apply to multi-user brains). Exposing a collaborative scope to a third-party cloud AI app requires explicit policy confirmation so one collaborator cannot silently leak another collaborator's entries to a cloud LLM connector.

### 7.4 Honest limits of Shared Brains (must enter `KNOWN-LIMITS.md` on build)

- **Cannot claw back previously downloaded data:** Any plaintext memories, project documents, and old `scope_key[1..epoch]` that Ryan's device already pulled before revocation remain on Ryan's device. Revocation stops *future* updates and removes server ciphertext of old epochs, nothing more.
- **Metadata visible to sync server:** The server observes `brain_id`, opaque `scope_id`, `epoch`, `member_id` roster size, `author` `device_id`, operation counts, ciphertext byte sizes, and request timestamps.
- **Offline concurrent revocation race:** An op pushed by Ryan seconds before Jay's `revoke` reaches the server may land in `epoch` before rotation; Jay's checkpoint at `epoch + 1` decides which live state carries forward (or prompts Jay if Ryan wrote a new entry during the revocation window).

---

## 8. Migration from `.nkv` whole-blob sync (`v0.32.0`) and ADR 0100 interaction

### 8.1 Zero-data-loss upgrade path (`v1 -> v2`)

1. **Dual-stack server deployment:** `apps/sync-server` deploys `v2` tables and `/api/v2/*` routes alongside `v1` (`/api/status`, `/api/blob`, `/api/blob/uploads/*`). Existing v0.32.0 accounts continue working untouched until opted in.
2. **Pre-cutover convergence:** Before upgrading an account to `v2`, the upgrading device (Mac or updated iPhone) checks `GET /api/status` (`v1`). If `v1` is ahead or diverged, the user completes a normal `v1` sync/reconcile first so local `vault.nkv` holds the agreed head. A local backup `vault.nkv.pre-oplog.bak` is saved.
3. **Atomic cutover:**
   - The client migrates `vault.nkv` to Schema `0.6` (seeding `oplog_heads`, `scope_keys`, and converting existing linear `memories` chain cleanly — already a valid causal DAG!).
   - The client builds the **Epoch-1 Genesis Snapshot (`snapshot_seq = 0`)** from the full vault and uploads it to `/api/v2/snapshots/uploads`, then calls `POST /api/v2/migrate-from-v1` passing `{ snapshot_id, expected_v1_version }`.
   - In one atomic Postgres CTE, the server verifies `sync_blobs.version = expected_v1_version` (returning `409` if another `v1` device pushed mid-upgrade!), installs `sync_v2_accounts (migration_epoch = 1, latest_seq = 0, latest_snapshot_id = snapshot_id)`, and marks `sync_blobs.migrated_to_v2 = true`.

### 8.2 Backward-compatibility lockout (`426`, not `409`)

Look closely at `packages/sync/src/client.ts` (lines 121, 151, 215, 278) and `apps/mobile/src/lib/sync.ts`:
- Existing `v0.32.0` clients interpret HTTP `409` on `PUT /api/blob` as a normal sync conflict (`{ conflict: true }`) and tell the user to pull and re-push.
- Therefore, once `sync_blobs.migrated_to_v2 = true` for an account, **every `v1` endpoint** (`GET /api/status`, `GET/PUT /api/blob`, `POST /api/blob/uploads...`) MUST return **HTTP `426 Upgrade Required`** (`{ error: "This account upgraded to encrypted delta sync. Update NorthKeep on this device to continue syncing.", upgrade_required: true }`), **never `409`**.
- **Lagging device with unpushed offline edits:** An un-updated device stops syncing cleanly with `426` without touching its local `vault.nkv`. Once the user updates that device to the `v2` build, the new client detects that `local.sync_generation` / local entries differ from the `v2` Genesis Snapshot, extracts the local diff as new `v2` ops (preserving offline memories, `forget` tombstones, and creating `project_conflict` Review items for any divergent project edits), and merges cleanly into `v2`. Zero offline data is lost.

### 8.3 Billing and ADR 0100 interaction

- **Personal sync (`v2`):** Uses the exact same `subscriptionActive(tokenHash)` gate as `v1`. An expired subscription returns `402 SubscriptionRequiredError` on `/api/v2/*` writes/reads without deleting any encrypted ops or snapshots.
- **Shared Brains billing:** A Shared Brain's storage and op pushes are anchored to the **owner's** subscription (or allowlisted account). Active collaborators with valid `member_token_hash` can sync that brain while the owner's subscription is active (or on a self-hosted server with billing off).
- **ADR 0100 (15-day post-payment Cloud Connect wipe):** ADR 0100 D1 explicitly wipes only the **connector** (`apps/connector-server`) and leaves hosted sync's encrypted vault untouched. That guarantee carries forward unchanged: `v2` op-logs and shared-brain ciphertext on `apps/sync-server` are **never** wiped by ADR 0100. Unshare marks (`scopes`) and `forgotten_connector_ids` preserved locally per ADR 0100 D8 sync across devices cleanly via `v2` ops.

---

## 9. Adversarial review gate & acceptance test plan

Per `CLAUDE.md` ("Review gate"), **no implementation merges** without:
1. **Crypto & key-handling review** covering:
   - `CryptoProvider` additions (`crypto_kx`, `crypto_sign`, `crypto_scalarmult`) on both `@northkeep/platform-node` and the React Native mobile crypto adapter.
   - AAD canonical serialization & domain separation tags (`nk-oplog-*`, `nk-brain-sas-v1`).
   - Nonce uniqueness (`randomBytes(24)` per op, never reused), `memzero` on `scope_key` and `vault_sync_key` close/rotation.
   - SAS MITM resistance and key-rotation completeness (verifying old ops are deleted and `epoch` downgrades are rejected).
2. **Code-level concurrency & security tests (against real Postgres / PGlite):**
   - Atomic `POST /api/v2/ops` idempotency (`op_id` retry returns same `server_seq`), `410` after compaction, `409` on `v1 -> v2` cutover race, `426` on all `v1` routes post-migration.
   - Cross-account/cross-scope/cross-epoch AAD tampering tests (replaying valid ciphertext across `target_id`, `scope_id`, or `epoch` fails AEAD decryption).
   - Mac + iPhone offline convergence E2E test: concurrent `remember`, `forget` vs `edit`, concurrent `supersede`, concurrent `project:<slug>` edits, and `forget` + compaction verifying zero recovery of forgotten plaintext from server storage.
   - Step 3 Shared Brain E2E test: Jay + Ryan SAS pairing, concurrent offline writes, Ryan revocation + `epoch + 1` rotation, verifying Ryan's `403` and inability to decrypt `epoch + 1` ops.
   - `KNOWN-LIMITS.md` updated in the same PR as each shipped milestone.
