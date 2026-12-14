# Design record: ADR 0108, native key derivation on the phone

Status: Accepted 2026-12-14. In TestFlight build 43, not released to the App Store.

## What changed

`createSodiumArgon2id` in `packages/platform-mobile/src/argon2.ts` maps the existing generic Argon2id call onto `crypto_pwhash` from react-native-libsodium. `native.ts` uses it in place of the JavaScript version. `mobileCryptoReady`, which already runs before any crypto, calls `assertArgon2idMatches` first. The known answer came from sodium-native, the Mac's library, at 2 passes and 64 KiB.

The native binding reads the memory limit as a C `int`. The largest value a vault header may carry is 1 GiB (`kdfParamsInBounds`), which fits.

## What was measured (iPhone 18 Pro Max simulator, release build)

| Vault, made by the Mac's library | Before | After |
|---|---|---|
| Light cost (64 MiB, 2 passes) | about 25 s | not timed |
| Real cost (256 MiB, 3 passes) | not timed | about 0.3 s for the key, under 2 s for the whole unlock |

Opening a made-up 4.6 MB vault with 3,000 memories, same simulator, 2026-12-14: JavaScript key 103.7 s, native key 0.3 s, decrypt and open 0.8 s, list 0.04 s, a sync with nothing new 0.9 s plus the network. The key was the only slow step, and Face ID unlock skips it. So if iOS drops the saved Face ID key, the app falls back to the slow path. It used to do that with no message; it now says so and sets Face ID up again at the next passphrase unlock.

On a real iPhone, TestFlight build 43 opened Jay's vault. He reported on 2026-12-14: "Build 43 opens quickly." It was not timed, and no other iPhone model has been tried. The app needs 256 MiB of memory for a moment either way.

## Tests

`packages/platform-mobile/test/byte-exact.test.ts` compares the new mapping, the JavaScript version and sodium-native at both costs and at an uneven memory limit, and checks that startup itself rejects a wrong key. Node cannot load the phone binding, so those tests run the same libsodium compiled to WebAssembly. The simulator run above is what exercises the binding itself.

## If the startup check fails

The app shows one full screen and opens nothing: the vault is still there, do not delete the app, reopen or update it, or write to support. Deleting the app deletes the vault, so the message must never suggest reinstalling.

## Review

First review: CLEARED WITH WOUNDS. 102 keys from the real binding matched the Mac's library, vaults opened in both directions, and the real iPhone library slice agreed at five settings. It found that the startup error told people to reinstall, which deletes the vault; that one copy of the passphrase was not cleared; and that no test noticed if the startup check was removed. All three are fixed here. Speed and memory on a real iPhone are still unverified.

Recheck: CLEARED WITH WOUNDS. All three closed. The new error screen cut off its instructions at the largest text sizes; it now scrolls.

Second recheck: no open findings. The verdict stays CLEARED WITH WOUNDS only because speed and memory were unverified on a real iPhone at the time. Build 43 has since opened a vault quickly on one.
