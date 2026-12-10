# ADR 0024: Mobile device linking and secret storage

Status: Implemented 2026-12-08 (desktop QR in `0.34.0` + TestFlight mobile receiver; dated 2026-07-16; amended 2026-12-09) · Invariant #3 Code Review: CLEARED · End-to-end physical-iPhone desktop QR camera scan + vault unlock/pull verified 2026-12-09 (remaining iOS Keychain backup-exclusion and biometric re-enrollment checks stay in `docs/OPEN-RISKS.md`). Code verified: `apps/web/src/qr.ts`, `POST /api/sync/link-device` in `apps/web/src/api.ts`, `#linkDeviceOverlay` in `apps/web/static/index.html`, `apps/mobile/app/device-link.tsx`, `apps/mobile/src/lib/link-url.ts`, and `apps/mobile/src/lib/secure-store.ts`.

## Context
To open the vault, the phone needs the passphrase (typed, never stored) and the 32-byte `device.secret` (desktop `~/.northkeep/device.secret`, mode 0600). Mobile crypto is in ADR 0023.

## Decision
- D1 (Desktop offline QR + mobile receiver): On desktop (`Settings -> Sync -> Link mobile device`), `POST /api/sync/link-device` requires an existing unlocked vault AND fresh passphrase verification (`session.verifyPassphrase`, never mutating unlock state). It encodes `northkeep://link/v1?ds=<base64url>` into a Version 5-M ISO/IEC 18004 module grid via pure TypeScript (`apps/web/src/qr.ts`, zero external deps) and returns `{ size, modules, expires_in_ms: 90000 }` over loopback without ever emitting the raw URL/secret over HTTP, logs, or SSE. The UI warns against screenshots/screen-sharing, renders SVG modules strictly with `createElementNS`, auto-hides after 90 seconds, and wipes DOM/passphrase/in-flight requests on Hide, Escape, `visibilitychange` (tab hidden), navigation, or vault lock. Mobile accepts `northkeep://link/v1?ds=<base64|base64url>` via camera scan (`device-link.tsx`) or manual paste (`parseManualSecret`).
- D2: Every secret item on the phone is written with `WHEN_UNLOCKED_THIS_DEVICE_ONLY` via `expo-secure-store` (`secure-store.ts`), excluding iCloud Keychain and device backups.
- D3: Opt-in cache of the derived master key (never the passphrase) with `requireAuthentication: true` so every read needs Face ID, Touch ID, or device PIN, avoiding repeated 256 MiB Argon2id runs. An unauthenticated flag records only cache presence; "Lock vault" deletes it.
- D4: The vault locks (Vault closed, in-memory key zeroed) on `AppState === 'background'`, not `inactive`.

## What leaves the machine
Nothing to NorthKeep servers. The QR stays strictly offline between screen and phone camera.

## Adversarial Review (Invariant #3, 2026-12-08)
Code-level audit of `qr.ts`, `api.ts`, `server.ts`, `session.ts`, `index.html`, and `link-url.ts`:
1. Verified `POST /api/sync/link-device` fails closed (`423`) when locked even with a valid passphrase, returns `401` on wrong passphrase, and runs behind loopback `Host` + `X-NorthKeep-Token` + `no-store` checks.
2. Found and fixed un-aborted in-flight requests / stale-epoch DOM writes in `index.html` (`AbortController` wired into `api()` and `clearLinkDeviceQr()`).
3. Found and fixed un-zeroed `deviceSecret` buffers inside `session.ts` (`unlock`, `verifyPassphrase`) using `memzero` in `finally`, plus zeroed `payload`/`data` buffers in `qr.ts`.
Cleared on code (2026-12-08); physical-iPhone camera scan of the desktop QR code, unlock, and vault pull verified by Jay on 2026-12-09. Remaining iOS Keychain backup-exclusion and biometric edge-path checks stay tracked in `docs/OPEN-RISKS.md`.

## Links
Related: ADR 0002, ADR 0009, ADR 0023 · Full record: docs/design/adr-0024-mobile-device-linking.md · docs/OPEN-RISKS.md
