# ADR 0102: Encrypted local search sidecar, Schema 0.6 lifecycle fields, and capture/gardener loops

Status: Proposed (2026-12-01) — awaiting Jay's acceptance · Review: Round 1 NOT CLEARED, recheck CLEARED WITH WOUNDS (wounds resolved)

## Context
ADR 0067 kept embeddings out of `vault.nkv` to protect the 4 MB sync limit, leaving cold starts slow (~20 s on Ollama) and non-Ollama users on exact word matching. Project status still parses `"Done"` from prose, due dates lack fields, entity links are untyped, and iPhone captures lack an inbox and brief.

## Decision
- D1: Store a local-only search file (`index.nkx`) beside `vault.nkv`—never synced, shared, or exported, with no `.bak`. Encrypt it with libsodium XChaCha20-Poly1305 using `NKX1_SEARCH_KEY` (`crypto_generichash` from the master key). Delete sidecars on wipe.
- D2: Index FTS5 (sanitized quoted queries) plus on-device vectors (iOS Apple `NaturalLanguage`/CoreML; Mac uses FTS5 until a native/bundled embedder ships, Ollama optional). Never claim semantic mode while backfill is incomplete. Track `(vault_nonce, mutation_counter)` bumped on every save, and serialize `index.nkx` under `index.nkx.lock`, aborting backfill if `vault.nkv` changed.
- D3: `forget`, `deleteProject`, and `blankRevisions` purge `index.nkx` via FTS5 `optimize` before `VACUUM` (with `secure_delete = ON`), clear `project_states`/`entity_links`/dates, and require a byte-level leak test. Locking zeroes keys in session memory and stops backfill.
- D4: Schema `0.6` adds `project_states` (`active`, `waiting`, `paused`, `done`, `archived`), memory `due_at`/`expires_at`/`review_after`, `entity_links` (same-scope invariant), `editMemory`/`rescope` propagation, mobile `0.5` guards (including core SQL paths), `computeDropReport` diffs, and JSON export (`SPEC/memory-schema.md`). MCP `return-mask` masks `subject`/`object` and `brain_brief` (`project_state` unmasked, `status` prose masked, new dates year-only at Tier 3).
- D5: iPhone Voice Memos, Action Button, and Share Sheet transcribe strictly on-device into a private, unsharable `inbox` scope excluded from MCP by default even when `NORTHKEEP_SCOPES` is unset (unless `NORTHKEEP_ALLOW_INBOX=1` or explicitly granted). PDF drops use `@northkeep/extract` on Mac and native `PdfText` on iPhone.
- D6: Gardener builds a sanitized, bounded `brain_brief` (due dates, stale projects, >48 h sessions, `inbox`, contradictions) and waits for Jay's yes before changing state.

## Consequences
- Easier: fast local search, structured deadlines, safe iPhone capture, one brief.
- Harder: Schema `0.6` requires updated apps; Mac zero-Ollama vectors need a native/bundled bridge; crypto and masking changes require adversarial clearance.

## Rejected
- Vectors inside `vault.nkv` (breaks 4 MB sync cap), `unpdf` on iOS (crashes Hermes), cloud transcription, or auto-archiving without approval.

## What leaves the machine
Nothing new. `index.nkx`, `inbox`, on-device speech, PDF extraction, and `brain_brief` stay local unless Jay files an item into a Shared scope (`SPEC/security-model.md`).

## Review
Round 1 NOT CLEARED (5 kill shots + wounds): fixed FTS5 segment cleanup (`optimize` before `VACUUM` + leak test), `(vault_nonce, mutation_counter)` + `index.nkx.lock` backfill, mobile `PdfText`, `return-mask`, and `0.5` mobile/`deleteProject`/`blankRevisions` guards. Recheck CLEARED WITH WOUNDS (0 kill shots): kept `status` maskable via `project_state`, routed brief dates to `DATE_KEYS` before `isUserText`, excluded `inbox` when `NORTHKEEP_SCOPES` is unset, and guarded `0.6` SQL in core methods.

## Links
Design: docs/design/adr-0102-local-search-and-lifecycle.md · Extends: ADRs 0054, 0067, 0092, 0093 · Related: `SPEC/memory-schema.md`, `SPEC/security-model.md`
