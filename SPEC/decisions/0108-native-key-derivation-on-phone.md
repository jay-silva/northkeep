# ADR 0108: The phone derives vault keys with native code

Status: Accepted 2026-12-14 (Jay: "Fast unlock accepted.") · Review: see the design record

## Context
Unlocking or creating a vault runs Argon2id at 256 MiB. The phone runs it in JavaScript, which our notes put at 1 to 2 minutes on a real iPhone. A new user, or an App Store reviewer, waits that long on the first screen. The library the phone already ships, react-native-libsodium, includes a native `crypto_pwhash`; a comment in our code wrongly said it did not.

## Decision
- D1: The phone calls libsodium's native `crypto_pwhash` over the JavaScript version. Same algorithm, same cost, same key, so existing vaults open unchanged.
- D2: The algorithm number is written in our code over taking the library's default, because it is part of the vault format.
- D3: At startup the app derives one key with a known answer and refuses to run on a mismatch, over trusting the library. A wrong key would create vaults no other device can open.
- D4: No fallback to JavaScript. Two paths could disagree.
- D5: The JavaScript version stays in the tests as an independent check.

## Consequences
- Easier: first use, unlocking, App Store review.
- Harder: a fault in the native library now stops unlocking.
- Committed to: a check on a real iPhone before release.

## Rejected
- A lower cost on phones: weakens every vault, on every device.
- react-native-quick-crypto's version: it fails to load in our build.

## What leaves the machine
Nothing new.

## Links
Design: docs/design/adr-0108-native-key-derivation-on-phone.md · Related: 0001, 0023, 0024
