# ADR 0102: Encrypted local search sidecar, Schema 0.6 lifecycle fields, and capture/gardener loops

Status: Proposed (2026-12-01) — awaiting adversarial review and Jay's acceptance

## Context
Keeping embeddings out of `vault.nkv` (ADR 0067) protects the 4 MB sync limit, but every cold start re-embeds memories over Ollama (~20 s), and users without Ollama only get exact word matching. Project completion still relies on reading `"Done"` from line 1 of `Current Status`, due dates sit inside prose, relationships across entities cannot be traversed reliably, and iOS voice/file captures lack an inbox and cleanup brief.

## Decision
- D1: Keep an encrypted, local-only search file (`index.nkx`) beside `vault.nkv`. It is never synced, shared, or exported, keeps no `.bak` copy, and rebuilds from `vault.nkv`. It uses libsodium XChaCha20-Poly1305 with a `crypto_generichash` key derived from the master key (`NKX1_SEARCH_KEY`).
- D2: `index.nkx` stores an FTS5 stemming index and on-device embeddings using Apple built-in frameworks on Mac and iPhone out of the box (Ollama optional). Without an embedder, search falls back loudly to FTS5 ranking. Staleness tracks chain head and sync generation; indexing runs outside the vault lock.
- D3: `forget` immediately purges `index.nkx` rows (`secure_delete` + vacuum) and deletes linked edges and dates in `vault.nkv`. Locking zeroes the key; wiping or key rotation deletes `index.nkx`.
- D4: Schema `0.6` adds backward-compatible extensions while keeping the hash rule and JSON export (`SPEC/memory-schema.md`) intact:
  - Explicit project status (`active`, `waiting`, `paused`, `done`, `archived`), falling back to the `"Done"` line rule when unset.
  - Structured `due_at`, `expires_at`, and `review_after` dates on memories.
  - Typed entity links (`owns`, `manages`, `partner_in`, `vendor_for`, `insured_by`, `about`) for 1-hop lookups inside allowed scopes.
- D5: iPhone Voice Memos, Action Button, and Share Sheet transcribe strictly on-device into a private `inbox` scope; local text and PDF drops extract in memory without network calls.
- D6: A scheduled or on-demand Gardener pass builds a bounded `brain_brief` flagging stale or mismatched projects, open sessions idle over 48 hours, approaching dates, unfiled `inbox` items, and contradictions. It never archives projects or retires memories without Jay's approval.

## Consequences
- Easier: fast semantic search with zero Ollama setup, reliable deadlines, and one morning brief.
- Harder: Schema `0.6` refuses older apps until updated; `index.nkx` adds key-handling surface requiring adversarial review.

## Rejected
- Putting FTS or vectors back inside `vault.nkv`: breaks the 4 MB sync limit.
- Cloud transcription for voice memos or unredacted cloud indexing: violates Invariant 1.
- Auto-archiving stale projects without asking: risks silent data loss.

## What leaves the machine
Nothing new. `index.nkx`, `inbox` captures, on-device transcription, file extraction, and `brain_brief` stay on the device. Existing sync and Cloud Connect rules (`SPEC/security-model.md`) are unchanged unless Jay files an item into a Shared scope.

## Links
Design: docs/design/adr-0102-local-search-and-lifecycle.md · Extends: ADRs 0054, 0067, 0092, 0093 · Related: `SPEC/memory-schema.md`, `SPEC/security-model.md`
