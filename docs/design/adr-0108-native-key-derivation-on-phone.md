# Design record: ADR 0108, native key derivation on the phone

Status: Proposed. Built on this branch, not released.

## What changed

`createSodiumArgon2id` in `packages/platform-mobile/src/argon2.ts` maps the existing generic Argon2id call onto `crypto_pwhash` from react-native-libsodium. `native.ts` uses it in place of the JavaScript version. `mobileCryptoReady`, which already runs before any crypto, calls `assertArgon2idMatches` first. The known answer came from sodium-native, the Mac's library, at 2 passes and 64 KiB.

The native binding reads the memory limit as a C `int`. The largest value a vault header may carry is 1 GiB (`kdfParamsInBounds`), which fits.

## What was measured (iPhone 18 Pro Max simulator, release build)

| Vault, made by the Mac's library | Before | After |
|---|---|---|
| Light cost (64 MiB, 2 passes) | about 25 s | not timed |
| Real cost (256 MiB, 3 passes) | not timed | under 2 s |

Not measured: a real iPhone. The simulator runs on the Mac's processor. The app needs 256 MiB of memory for a moment either way.

## Tests

`packages/platform-mobile/test/byte-exact.test.ts` compares the new mapping, the JavaScript version and sodium-native at both costs and at an uneven memory limit, and checks that a wrong key stops startup. Node cannot load the phone binding, so those tests run the same libsodium compiled to WebAssembly. The simulator run above is what exercises the binding itself.
