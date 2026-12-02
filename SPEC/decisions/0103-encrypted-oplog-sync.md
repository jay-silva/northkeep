# ADR 0103: Encrypted operation-log sync and shared brains

Status: Proposed (2026-12-01) — awaiting adversarial review and Jay's acceptance

## Context
Vault sync currently transfers the entire `.nkv` file on every change (ADR 0009, ADR 0078). That wastes bandwidth as vaults approach 32 MB, blocks Mac and iPhone from merging offline edits cleanly (ADR 0044), and cannot share one encrypted scope between two people (Jay and Ryan) without sharing the owner's full vault key.

## Decision
- **D1 — Encrypted operation log:** Each mutation (remember, supersede, confirm, forget, scope mark, page/project edit, question resolution, tidy) emits an XChaCha20-Poly1305 envelope (`op_id`, `device_id`, Hybrid Logical Clock, `prev_op_hash`, opaque `scope_id`, encrypted `payload`). Associated data binds account/brain, `scope_id`, epoch, device, and `prev_op_hash` against replay or reordering. The sync server stores ciphertext only (invariant #2).
- **D2 — Snapshots and real deletion:** Devices fold ops deterministically into local SQLite. Periodic encrypted checkpoints speed up new-device setup. `forget` blanks content locally via tombstones; compaction purges pre-forget ops from the server so deleted facts are truly erased.
- **D3 — Offline convergence:** Additive memories merge across Mac and iPhone using per-device hash chains (causal DAG) so `entry_hash` stays valid. `forget` beats stale edits. Concurrent edits to the same memory or project keep both versions and surface in Review (ADR 0063). Concurrent share vs unshare fails closed to private.
- **D4 — E2E shared brains:** A shared scope uses a 32-byte random `scope_key` (libsodium) exchanged out of band via QR code or voice-verified short code so NorthKeep never sees keys. Collaborator ops are signed. Revoking someone blocks server access and rotates `scope_key` to a new epoch for live entries.
- **D5 — Zero-loss migration:** Upgrading devices upload an encrypted seed snapshot and mark the account migrated atomically. Older builds receive `426 Upgrade Required` instead of overwriting v2 data, keeping offline edits to merge after updating.
- **D6 — Gates:** Adversarial review of key handling, new libsodium primitives (`crypto_kx`, `crypto_sign`), and server endpoints, plus `KNOWN-LIMITS.md` updates, are required before merge.

## Consequences
- **Easier:** Small delta syncs, safe offline convergence, real deletion after compaction, and E2E shared scopes.
- **Harder:** Conflicting edits still ask the user in Review; revocation re-encrypts live entries; Mac and iPhone must upgrade together.
- **Committed to:** `/api/v2/` op-log routes, causal DAG verification, `CryptoProvider` asymmetric primitives, and Postgres concurrency tests.

## Rejected
- **Binary diffing `.nkv`:** Fresh nonces change every byte.
- **Silent last-writer-wins on projects:** Drops offline edits (ADR 0063).
- **Server-escrowed shared keys:** Breaks invariant #2.

## What leaves the machine
Ciphertext ops and checkpoints, opaque account/brain and hashed `scope_id` identifiers, epochs, device/key IDs, sizes, and timestamps. Passphrases, `device.secret`, human scope names, and `scope_key` never leave. Pairing sends public keys only. Revocation stops future sync; previously pulled plaintext cannot be clawed back. ADR 0100's connector wipe leaves hosted sync untouched.

## Links
Design: docs/design/adr-0103-encrypted-oplog-sync.md · Extends: ADRs 0009, 0044, 0063, 0078 · Related: ADR 0100
