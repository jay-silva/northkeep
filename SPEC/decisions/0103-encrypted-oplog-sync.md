# ADR 0103: Encrypted operation-log sync and shared brains

Status: Accepted 2026-12-01 (Jay: "ADRs approved") · Review: Round 1 & recheck NOT CLEARED (fixed); final recheck CLEARED

## Context
Vault sync uploads the whole `.nkv` file per change (ADR 0009, ADR 0078). That wastes bandwidth toward 32 MB, blocks clean Mac/iPhone offline merging (ADR 0044), and cannot share one scope with a collaborator (Jay and Ryan) without sharing the full vault key.

## Decision
- **D1 — Encrypted operation log:** Every mutation (remember, supersede, confirm, archive, forget, consolidation/restore, `setScopeShared`, project edit, question, tidy) emits an XChaCha20-Poly1305 envelope (`op_id`, `device_id`, HLC, `prev_op_hash`, 32-byte hashed `scope_id`, `envelope_kind`, `payload`). AAD binds `target_id` (`token_hash`-bound), `scope_id`, `epoch`, `op_id`, `device_id`, `device_seq`, `hlc`, `prev_op_hash`. Single-statement Postgres CTEs allocate `server_seq`; the server stores ciphertext only (invariant #2).
- **D2 — Snapshots, Schema 1.0 DAG, deletion:** `memories.prev_hash` and `entry_hash` stay immutable at creation; Schema `1.0` updates `verifyChain()` and `validateRestoredSet()` for an acyclic causal hash DAG so consolidations and forgotten rows never diverge, with HLC-ordered exports. Snapshots store HLC registers and `scope_keys` (`410 CompactionRequired` rebases pending ops). `forget` writes tombstones; compaction deletes pre-forget server ops.
- **D3 — Offline convergence:** Memories merge by UUID; `forget` beats stale edits. Concurrent edits or projects keep both versions in Review (ADR 0063). `setScopeShared(..., false)` writes a `shared = 0` tombstone; concurrent share vs unshare fails closed to private. Cross-boundary `rescope` into a shared brain is refused.
- **D4 — E2E shared brains:** Shared scopes use a 32-byte random `scope_key` exchanged out of band (QR or voice-verified code) and pseudonymous `device_id`s. Unencrypted owner-signed `brain_control` ops (pinned `owner_signing_pk`) carry public keys and X25519+XChaCha20-wrapped `scope_key`s, with `expected_epoch` CAS and `owner_token_hash` checks on `/rotate` and `/revoke`. `410` pulls `/control` first; `409 EpochStale` unwraps and re-encrypts pending ops.
- **D5 — Migration:** Cutover keeps an immutable `v1` genesis snapshot, ignores pre-bumped `sync_generation`, and returns `426 Upgrade Required` on all seven `v1` routes.
- **D6 — Gates:** Adversarial review of `CryptoProvider` additions (`X25519`, `Ed25519`) and `KNOWN-LIMITS.md` updates before merge.

## Consequences
- **Easier:** Small delta syncs, offline convergence preserving consolidations, real deletion after compaction, E2E shared scopes.
- **Harder:** Schema `1.0` locks out pre-`1.0` builds; revocation re-encrypts live entries; `v0.32.0` retries `426`.
- **Committed to:** `/api/v2/` CTEs, HLC registers, Schema `1.0` DAG, `brain_control`, Postgres concurrency tests.

## Rejected
- **Binary diffing `.nkv`:** Nonces change every byte.
- **Post-hoc `memories.prev_hash` re-chaining:** Breaks `ConsolidationMetadata` hashes and diverges on forgotten rows.
- **Server-escrowed keys:** Breaks invariant #2.

## What leaves the machine
Ciphertext ops/snapshots, unencrypted `brain_control` (public + wrapped keys only), opaque `account_id`/`brain_id` (owner billing linked), hashed `scope_id`, epochs, pseudonymous `device_id`s, sizes, timestamps. Passphrases, `device.secret`, scope names, `scope_key` never leave. Revoked peers keep prior plaintext. ADR 0100 leaves hosted sync untouched.

## Review
Round 1 + recheck: HLC registers + `410` rebase; genesis snapshot, `shared=0` tombstones, conservative diff; immutable causal DAG (`1.0`); `brain_control` + `owner_token_hash` CAS + `410`-before-`409`; Neon CTEs; X25519+XChaCha20 wrapping; all-route `426`.

## Links
Design: docs/design/adr-0103-encrypted-oplog-sync.md · Extends: ADRs 0009, 0044, 0063, 0078 · Related: ADR 0100
