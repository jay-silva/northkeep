# ADR 0109: Sync rows are stored under a per-token name

Status: Proposed · Review: pending

## Context
Delta sync (ADR 0103) stores an account's changes and backups under the account id the client sends. The server cannot check that an id belongs to the token that sent it, because both are separate one-way hashes of the same device secret. Ids should never decide who can reach a row; only the token should.

## Decision
- D1: New accounts are stored under `sha256(label, token hash, account id)` over the plain id. Two tokens that send the same id get separate rows.
- D2: The server translates ids on the way in and back on the way out, over changing the apps. Apps already installed keep working.
- D3: Accounts upgraded before this keep their plain id, over moving their rows. A shared brain can no longer be created with an id that an account uses, and where both exist the account wins.
- D4: A snapshot id can be reused only by the token that uploaded it, for the same target.
- D5: The upgrade locks the old account only once the first snapshot is confirmed present.

## Consequences
- No schema change and no change to what leaves the device.
- One more small database read on each delta sync request.
- Going back to the earlier server code would strand accounts upgraded in between. A fix must go forward.

## Rejected
- Deriving the account id from the token, which the server could check. It needs new apps on every device first.
- Moving rows of accounts already upgraded. It risks real data for no gain, since D3 protects them.

## What leaves the machine
Nothing new.

## Links
ADR 0103 (delta sync), `apps/sync-server/src/storage-name.ts`
