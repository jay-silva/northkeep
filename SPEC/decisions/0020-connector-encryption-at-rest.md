# ADR 0020: Connector store encryption at rest

Status: Accepted 2026-07-16, shipped (corrected 2026-07-25) · Review: design review (4 fixes) and crypto review (pepper, pairing-code fixes) completed. Code-level verification confirmed against `apps/connector-server/src/crypto.ts` and `neon-storage.ts`, `crypto.test.ts` (11/11 pass in sandbox), `crypto-review.test.ts`, `encryption.test.ts`, `c3-property.test.ts` canary, and ADR 0061 code recheck (`code-r2-recheck.md`: CLEARED).

## Context
Under ADR 0019 a leaked connector database held shared memories in plaintext. Here AI apps still receive plaintext, but the database holds only ciphertext and no key that can decrypt it.

## Decision
- D1: Each account has one random 32-byte DEK (`randombytes_buf`), never stored raw. Each row's `{type, content}` is encrypted with XChaCha20-Poly1305 under the DEK, per-row nonce, stored as `nkc1:<b64 nonce>:<b64 ct>`. AAD is `"nk-conn-row-v1" || account_hash`, blocking cross-account transplant while letting `/client/ack` stay key-free.
- D2: The DEK is stored only wrapped (`crypto_secretbox_easy`, `nkw1:`) in `dek_wrap` on each credential row, so wraps die with their credential. `KEK = generichash(key = pepper, msg = generichash(key = label, msg = ...))` via `crypto.ts` (`deriveKek`), domain-separated (`nk-conn-kek-conn-v1`, `-pair-v1`, `-code-v1`, `-token-v1`).
- D3: `CONNECTOR_KEK_PEPPER` (32–64 bytes, outside the database) enters every KEK. On Neon storage `createConnectorServer` throws at startup without it; `InMemoryConnectorStorage` uses `DEV_KEK_PEPPER`. Rotating it requires wipe and re-pair (or `CONNECTOR_KEK_PEPPER_NEXT`).
- D4: Pairing codes (~40 bits) are deleted on consume and refused/GC'd on expiry; the pepper covers outstanding codes.
- D5: Custody: DEK is unwrapped only while a request presents a credential (`/pair/start`, `/consent`, `/token`, `/mcp`, `/client/entries`, `/client/pending`). Refresh uses atomic `consumeToken`, fixing concurrent-refresh races.
- D6: An unopenable wrap returns 409 `reencrypt_required` (on `/mcp`, 401).
- D7: Non-`nkc1:` rows are skipped unless `NORTHKEEP_CONNECTOR_ALLOW_LEGACY_PLAINTEXT=1` (self-host only; hosted leaves it off).
- D8: Dependency `libsodium-wrappers` (wasm, no network) in `apps/connector-server` only, with Jay's OK.

## Consequences
- Protected: a database-only breach yields ciphertext, wraps, sha256 credential hashes and metadata; no stored value decrypts content.
- NOT protected: a compromised runtime can capture credentials and DEKs as requests arrive; memory dumps can hold transient DEKs/plaintext; AI providers see retrieved content.
- Still visible: scope labels, entry ids, counts, ciphertext lengths, timestamps, `entry_hash`, account hashes, content-free audit ledger.
- Claim wording: "we don't store," never "we can't read."

## Rejected
- Wrapping under pairing code alone (groundable offline); `entry_id` in AAD (forces ack path to hold a key).

## What leaves the machine
AI apps still receive plaintext; the server encrypts pushed rows before storage and decrypts transiently per request.

## Links
Full record: docs/design/adr-0020-connector-encryption-at-rest.md · Narrows: ADR 0019 · Suites: `apps/connector-server/test/crypto.test.ts`, `crypto-review.test.ts`, `c3-property.test.ts`
