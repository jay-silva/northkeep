# ADR 0116: Connecting an app needs the password as well as the recovery key

Status: Accepted 2026-12-31 (Jay: "Okay, let's build it. It's worth the trouble."), built but switched off until the apps that understand it are released · Review: three drafts NOT CLEARED, then CLEARED WITH WOUNDS, each since answered in the design

## Context
The credential for our sharing server comes from the recovery key alone (`packages/sync/src/creds.ts`, `deriveConnectorToken`). Whoever finds the key can connect their own app, read shared folders, change them and delete the online copy. ADR 0114 made the screens say so. Jay chose on 2026-12-30 to say it plainly now and fix it in its own design.

## Decision
- Derive the sharing credential from the vault's master key, which takes the password and the key together, over sending a random key between devices. Every copy of the vault makes the same credential, so nothing new is stored or synced.
- One lookup before every route turns a credential into an account id and a role, over checking each route by hash. The old, key-only credential gets the closing role: see the account's state and close it, nothing else.
- Keep an existing account's id when swapping: stored rows are sealed to it. New accounts get random ids, so closing one never blocks the next. The swap signs every connected app out.
- If the online copy was moved or closed without this vault, the person can start a new one from it. The vault holds the originals, so a thief can cost time and waiting saves. One exception: they can hold out someone who has never shared, for as long as they keep at it.
- Swap only after the person confirms their other devices are updated, over swapping silently.

## Consequences
- Easier: the key page can drop its harshest line about shared folders.
- Harder: every connected app is signed in again once. One paid subscription is easier to share between people.
- Committed to: a password change, if we ever add one, must swap the credential.

## Rejected
- A random connect key in the vault: first review showed it can strand devices.
- A password prompt in the app only: does not bind the server.
- Keeping apps signed in and listing them for review: a thief's app looks like any other.

## What leaves the machine
A different credential to the same server. No new recipient.

## Links
Design: `docs/design/connecting-needs-the-password.md` · Plan: northkeep · Supersedes: the connecting part of ADR 0114's warning, once shipped
