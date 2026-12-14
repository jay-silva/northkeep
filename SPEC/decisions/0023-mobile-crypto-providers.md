# ADR 0023: Mobile crypto providers (platform-mobile adapters + Node byte-exact proof)

Status: Accepted for TestFlight (Node-proven; dated 2026-07-16; amended 2026-12-01 to resolve contradiction) · Verified in Node: `packages/platform-mobile/test/byte-exact.test.ts` passes **34/34** on Node v24.22.1. **Pending before public App Store release (`docs/OPEN-RISKS.md`):** invariant #3 adversarial review sign-off in `docs/evidence/` and physical-iPhone run verifying RN bindings (`react-native-libsodium`, `react-native-quick-crypto`, `expo-sqlite`), memory footprint, and `.tmp`/`.bak` recovery.

## Context
ADR 0018 put crypto, SQLite and storage behind interfaces in `@northkeep/core`, with `@northkeep/platform-node` as reference. This ADR is `@northkeep/platform-mobile` (React Native / Expo). Every byte format is fixed by desktop `.nkv`; React Native cannot execute in Node, so correctness is verified by matching `platform-node` and proving byte parity in Node with stand-ins.

## Decision
- D1: Device libraries: `react-native-libsodium` (BLAKE2b, random), `@noble/ciphers` XChaCha20-Poly1305 in `src/crypto.ts` (accepts binary AAD), `react-native-quick-crypto` `argon2Sync` (Argon2id; replaced by ADR 0108), `expo-sqlite`, `expo-file-system`, `expo-secure-store` (`WHEN_UNLOCKED_THIS_DEVICE_ONLY`). Declared under `northkeepDevicePeers`, not `peerDependencies`.
- D2: `argon2ParamsFromSodium` (`src/argon2.ts`) maps sodium `crypto_pwhash` to Argon2id: `t_cost = opslimit`, `m_cost = floor(memlimit / 1024)` KiB, parallelism 1, version 0x13, 32-byte tag, 16-byte salt.
- D3: `apps/mobile` registers a global `Buffer` polyfill in the Metro entry; Hermes has none.
- D4: `packages/platform-mobile/test/byte-exact.test.ts` proves byte parity against `sodium-native` + `better-sqlite3` using `libsodium-wrappers-sumo`, `node:crypto` `argon2Sync`, `@noble/ciphers`, `@noble/hashes`, and `sql.js` (34/34 tests pass on Node v24.22.1; on Node 20 CI, quick-crypto mapping tests skip with a warning while wasm fallback still proves KDF parity).

## Consequences
- Easier: Argon2id, master key, BLAKE2b, sync credentials, XChaCha20-Poly1305 with 52-byte header AAD, and the full `.nkv` round-trip are proven byte-identical in Node.
- Limits, not proven in Node: RN native bindings never ran in CI; `src/sqlite.ts` and device unlock latency / 256 MiB peak memory await physical-iPhone testing.
- Limits, hardening/durability: no `sodium_malloc` guarded memory; `secureZero` is `fill(0)`. `expo-file-system` has no fsync/atomic overwrite-rename, so `apps/mobile` must recover `.tmp` / `.bak` on open.

## Rejected
- `crypto_pwhash` from RN libsodium (wrongly thought not exposed; ADR 0108 uses it); real `peerDependencies` (pulls RN tree into desktop install).

## What leaves the machine
Nothing; local crypto and storage adapters only.

## Links
Extends: ADR 0018 · Full record: docs/design/adr-0023-mobile-crypto-providers.md · Related: ADR 0024, docs/OPEN-RISKS.md
