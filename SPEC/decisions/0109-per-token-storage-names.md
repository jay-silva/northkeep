# ADR 0109: Sync rows are stored under a per-token name

Status: Accepted 2026-12-14 (Jay: "3. Yes.") · Review: NOT CLEARED, fixed; rechecks CLEARED WITH WOUNDS, no open defect; the live count is still to be made

## Context
Delta sync (ADR 0103) stores an account's changes and backups under the account id the client sends. The server cannot check that an id belongs to the token that sent it, because both are separate one-way hashes of the same device secret. Ids should never decide who can reach a row; only the token should.

## Decision
- D1: New accounts are stored under a name made from the token hash and the account id, over the plain id. Two tokens that send the same id get separate rows. The name has a prefix no client id can have, so nobody can send it or claim it.
- D2: The server translates ids on the way in and back on the way out, over changing the apps. Apps already installed keep working.
- D3: Accounts upgraded before this keep their plain id, over moving their rows. A shared brain can no longer be created with an id an account uses, and where both exist the account wins.
- D4: A snapshot id belongs to the token and target that first used it. The database enforces this inside the write, so two requests at the same moment cannot both pass.
- D5: The upgrade locks the old account only once the first snapshot is present. The server calls an account upgraded only when the new account exists, so one locked halfway still works and can try again.
- D6: Who pays comes from the rows a request acts on, never from an unrelated id in its address.

## Consequences
- No schema change and no change to what leaves the device.
- One more small database read on each delta sync request.
- Going back to the earlier server code would strand accounts upgraded in between. A fix must go forward.
- Before release, and again once the old server has stopped, count ids used by both an account and a shared brain. Any found need a person to look at them first, since D3 would shut out the brain.

## Rejected
- Deriving the account id from the token, which the server could check. It needs new apps on every device first.
- Moving rows of accounts already upgraded. It risks real data for no gain, since D3 protects them.

## What leaves the machine
Nothing new.

## Links
ADR 0103 (delta sync), `apps/sync-server/src/storage-name.ts`
