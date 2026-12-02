# ADR 0103: Encrypted operation-log sync and shared brains

Status: Proposed (2026-12-01) · Review: round 1 NOT CLEARED (4 kill shots, 6 wounds fixed below); recheck pending

## Context
Vault sync uploads the whole `.nkv` file per change (ADR 0009, ADR 0078). That wastes bandwidth toward 32 MB, prevents clean Mac/iPhone offline merging (ADR 0044), and cannot share one scope with a collaborator (Jay and Ryan) without sharing the full vault key.

## Decision
- **D1 — Encrypted operation log:** Every mutation (remember, supersede, confirm, archive, forget, consolidation/restore, `setScopeShared`, project edit, question, tidy) emits an XChaCha20-Poly1305 envelope (`op_id`, `device_id`, HLC, `prev_op_hash`, 32-byte hashed `scope_id`, `envelope_kind`, `payload`). AAD binds `target_id` (`token_hash`-bound), `scope_id`, `epoch`, `op_id`, `device_id`, `device_seq`, `hlc`, `prev_op_hash`. The server locks the account/brain row before assigning `server_seq` and stores ciphertext only (invariant #2).
- **D2 — Snapshots, linear chain, deletion:** Devices fold ops into SQLite, re-chaining `memories.prev_hash`/`entry_hash` in HLC order so `verifyChain()` and `validateRestoredSet()` hold without a major schema break. Snapshots persist per-slot HLC registers and `scope_keys` so compacted peers resolve late ops (`410 CompactionRequired` rebases pending ops). `forget` writes tombstones; compaction deletes pre-forget server ops.
- **D3 — Offline convergence:** Memories merge by UUID; `forget` beats stale edits. Concurrent edits or project updates keep both versions in Review (ADR 0063). `setScopeShared(..., false)` writes a `shared = 0` tombstone; concurrent share vs unshare fails closed to private. Cross-boundary `rescope` into a shared brain is refused.
- **D4 — E2E shared brains:** Shared scopes use a 32-byte random `scope_key` exchanged out of band (QR or voice-verified short code) and per-brain pseudonymous `device_id`s. Owner-signed control ops (`owner_signing_pk` pinned at pairing) govern rosters and epochs with `expected_epoch` CAS. Revocation returns `403` and rotates `scope_key`; peers hitting `409 EpochStale` unwrap the new key and re-encrypt pending ops.
- **D5 — Migration:** Cutover keeps an immutable `v1` genesis snapshot, ignores pre-bumped `sync_generation` when diffing lagging devices, and returns `426 Upgrade Required` on all seven `v1` routes.
- **D6 — Gates:** Adversarial review of `CryptoProvider` additions (`crypto_kx`, `crypto_sign`) and `KNOWN-LIMITS.md` updates before merge.

## Consequences
- **Easier:** Small delta syncs, safe offline convergence, real deletion after compaction, E2E shared scopes.
- **Harder:** Conflicting edits ask in Review; revocation re-encrypts live entries; `v0.32.0` retries `426` until updated.
- **Committed to:** `/api/v2/` routes, HLC registers, owner-signed rosters, Postgres concurrency tests.

## Rejected
- **Binary diffing `.nkv`:** Fresh nonces change every byte.
- **Silent LWW on projects:** Drops offline edits (ADR 0063).
- **Server-escrowed keys:** Breaks invariant #2.

## What leaves the machine
Ciphertext ops/snapshots, opaque `account_id`/`brain_id` (owner billing linked), hashed `scope_id`, epochs, pseudonymous `device_id`s, sizes, timestamps. Passphrases, `device.secret`, scope names, `scope_key` never leave. Revoked peers keep prior plaintext. ADR 0100's wipe leaves hosted sync untouched.

## Review
Round 1 fixes: HLC registers + `410` rebase; immutable genesis, conservative diff, `shared=0` tombstones; HLC-ordered linear re-chaining; owner-signed rosters/`expected_epoch`/`409` rebase; `token_hash` binding, `FOR UPDATE` locking, all-route `426`, personal-epoch/mobile-crypto corrections.

## Links
Design: docs/design/adr-0103-encrypted-oplog-sync.md · Extends: ADRs 0009, 0044, 0063, 0078 · Related: ADR 0100
