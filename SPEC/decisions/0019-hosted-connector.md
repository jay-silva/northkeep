# ADR 0019: Hosted shareable-scope connector

Status: Accepted 2026-07-15, shipped as Cloud Connect (status corrected 2026-07-25) · Review coverage: no single C5-tagged report exists in `docs/evidence/`, but the connector surface has verified design/crypto/code reviews and suites across ADR 0020 (`crypto.test.ts`, `crypto-review.test.ts`, `c3-property.test.ts`), ADR 0061 (`docs/design/adr-0061-connector-pre-release-fixes.md`, `code-r2-recheck.md` CLEARED), and `apps/connector-server/test/security-review-2026-10.test.ts` (entitlement binding, rate-limiting, consent framing, CIMD SSRF). Amended by ADR 0020; corrected by ADR 0061.

## Context
Cloud apps (ChatGPT, Claude mobile, Grok) cannot reach local Connect (ADR 0013); they need remote MCP with OAuth, proven by the C0 spike. Such a server must return readable memory, colliding with ciphertext-only sync (ADR 0009, invariant #2). Resolution: sharing is per-scope and opt-in; private scopes stay local and ciphertext-only.

## Decision
- D1: Separate service (`apps/connector-server`) with its own Neon database; sync server stays ciphertext-only.
- D2: Default private. A scope reaches the store only when marked Shared: loudly confirmed, badge-visible, reversible with server-side deletion.
- D3: One row per shared entry, keyed by account and entry id. No server-side embeddings; keyword/recency retrieval in-process.
- D4: Anonymous accounts keyed on SHA-256 of a device-derived connector token (`nk-connector-token-v1`): no email, password or PII. `POST /pair/start` returns a single-use pairing code for OAuth consent. Token, code and secret values are stored SHA-256 only.
- D5: Self-hosted OAuth 2.1 on the MCP SDK's authorization server, persisted in the connector DB: DCR, PKCE S256, RFC 9728, RFC 8707 audience binding. No third-party IdP.
- D6: Billed inside the $10/mo sync subscription; an allowlist gates the beta.
- D7: Content-free audit per tool call.
- D8 (C4): ChatGPT `search` / `fetch` adapters over the same data path; CORS on `/register`, `/token`, `/revoke` reflects ChatGPT web origins.

## Consequences
- Threat model (ADR 0020): a connector DB breach alone does not reveal content or type; rows are ciphertext under per-account keys the server does not store (seen transiently per request). Scope labels, ids, counts, timestamps, entry hashes and credential hashes stay visible. Wording is "we don't store", never "we can't read".
- Deletion (ADR 0061): unshare and forget delete rows immediately, and unshare works without a live entitlement. There is no account-delete endpoint; account deletion is manual.

## Rejected
- Browser injection; server-side vault image; third-party IdP (Auth0/WorkOS).

## What leaves the machine
Adds invariant #1 clause (b): content of scopes explicitly marked Shared is copied to the connector store and served to connected AI apps, whose providers see what they retrieve. Private scopes never reach this store.

## Links
Full record: docs/design/adr-0019-hosted-connector.md · Related: ADRs 0009, 0013, 0020, 0061
