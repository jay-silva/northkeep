# ADR 0024: Mobile device linking and secret storage

Status: Accepted for mobile receiver + manual paste (TestFlight; dated 2026-07-16; amended 2026-12-01). Code verified: `apps/mobile/app/device-link.tsx`, `apps/mobile/src/lib/link-url.ts` (`link-url.test.ts`), and `apps/mobile/src/lib/secure-store.ts` implement mobile receiving; **no desktop QR renderer exists in `apps/web` or `packages/cli`**. **Pending (`docs/OPEN-RISKS.md`):** invariant #3 sign-off in `docs/evidence/` and physical-iPhone checks of `WHEN_UNLOCKED_THIS_DEVICE_ONLY`, biometric `requireAuthentication` paths, and camera QR scan before public release.

## Context
To open the vault, the phone needs the passphrase (typed, never stored) and the 32-byte `device.secret` (desktop `~/.northkeep/device.secret`, mode 0600). Mobile crypto is in ADR 0023.

## Decision
- D1 (narrowed 2026-12-01): Mobile accepts `northkeep://link/v1?ds=<base64>` via camera scan (`device-link.tsx`) or manual paste (`parseManualSecret` accepting the URL, bare base64, or 64-hex from `device.secret`). Desktop QR rendering is deferred and requires its own invariant #3 review before any code ships.
- D2: Every secret item on the phone is written with `WHEN_UNLOCKED_THIS_DEVICE_ONLY` via `expo-secure-store` (`secure-store.ts`), excluding iCloud Keychain and device backups.
- D3: Opt-in cache of the derived master key (never the passphrase) with `requireAuthentication: true` so every read needs Face ID, Touch ID, or device PIN, avoiding repeated 256 MiB Argon2id runs. An unauthenticated flag records only cache presence; "Lock vault" deletes it.
- D4: The vault locks (Vault closed, in-memory key zeroed) on `AppState === 'background'`, not `inactive`.

## Consequences
- Harder: linking today uses manual paste of `device.secret` until a reviewed desktop QR renderer is built; re-linking a new phone requires re-entering the secret.
- Threats accepted: any future on-screen QR is shoulder-surfable (needs display timeout/warning in review). `device.secret` alone grants sync-transport access (ciphertext pull, token derivation) but not plaintext without the passphrase. The biometric-gated master-key cache is the residual at-rest exposure.
- Pending physical-iPhone checks: `WHEN_UNLOCKED_THIS_DEVICE_ONLY` backup exclusion, `requireAuthentication` prompt/denial/re-enrollment behavior, camera scan cadence, and app-switcher snapshot state.

## Rejected
- Cloud secret transport (puts key material on NorthKeep infrastructure); per-phone wrapped secret (diverges from shared `.nkv` key derivation).

## What leaves the machine
Nothing to NorthKeep servers. Mobile link receiving never transmits `device.secret`. Desktop QR display remains unbuilt and unshipped pending invariant #3 review.

## Links
Related: ADR 0002, ADR 0009, ADR 0023 · Full record: docs/design/adr-0024-mobile-device-linking.md · docs/OPEN-RISKS.md
