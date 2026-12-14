# Design record: ADR 0107, delete my hosted data

Status: Proposed. Nothing is built.

## 1. What the person sees

Settings on the phone, and the Sync page on the Mac, get "Delete my hosted data". It opens a confirmation that says:

- what goes: the synced copy of the vault, everything shared through Cloud Connect, and the sign-ins of connected AI apps;
- what stays: the vault on this device and on every other device;
- that other devices stop syncing;
- how many shared brains they own, and that those end for every member;
- that a subscription is not cancelled by this;
- if this phone or Mac is the only device, that no copy will exist anywhere else.

Before confirming, the app takes in anything AI apps saved that has not reached the device. If that fails, it says how many saves would be lost, or that it could not check. The confirm button is destructive, is never the default, and needs the vault to be unlocked.

## 2. Sync server

`DELETE /api/account`. Gate: the bearer token, hashed as today, and the existing rate limits. No subscription or allowlist check, because it only removes the caller's rows. Repeating it is safe.

New table `sync_closed`: `token_hash` primary key, `closed_at`, `reopened_at`, `last_version`, `last_seq`.

Two steps, each its own transaction:

1. Write the closed row, with the account's highest v1 version and v2 sequence. Commit.
2. Delete `sync_blobs`, `sync_uploads` (parts cascade), `sync_v2_ops` and `sync_v2_snapshots` for the account id, `sync_v2_accounts`, every `shared_brains` row the account owns with its ops and snapshots (members, control and pairing cascade), and the account's own member and pairing rows in other brains.

**Writes in flight.** Each route that stores something checks the closed row before it writes, and again after its write commits. If the second check finds the account closed, it runs step 2 again and answers as closed. Because the closed row commits before step 2 starts, a write that commits before the mark is seen by step 2, and a write that commits after it is seen by its own second check. For a brain, both checks use the brain owner's account.

A closed account gets 403 with `deleted: true` on every other sync route. Not 410: shipped apps read 410 as "rebuild and push again". Shipped apps already stop on 403.

The `subscriptions` row stays while Stripe may still send events for it (the privacy policy already says this). The subscription and portal routes keep working, so a person can still cancel.

`POST /api/account/reopen`. Gate: the same subscription or allowlist check as syncing. It sets `reopened_at`. The first v1 write then starts at `last_version + 1`. The first v2 genesis starts with `latest_seq` and `compacted_before_seq` at `last_seq + 1`, so a device that was away gets the existing "compacted" answer and rebuilds from the new snapshot.

## 3. Cloud Connect

`DELETE /client/account`. Gate: the connector token, never the entitlement (as unshare, ADR 0061). One transaction that locks the account row, sets `closed_at`, raises `generation`, and deletes the account's rows in `shared_entries`, `shared_answers`, `pending_replaces`, `pending_forgets`, `scope_tombstones`, `pairing_codes`, `oauth_codes`, `oauth_tokens`, `scope_seq`, `doc_seq`, `connector_audit`, and the wrapped key.

Kept: the account row with `closed_at`, `generation` and `vault_version`. `entitlement_nonces` expires by itself. `oauth_clients` holds no account.

Every route that stores a row or a key locks the account row and refuses when it is closed or its generation differs from the one read when the request was authenticated.

Pairing again reopens it, with the usual entitlement check. Devices send the generation they know. A request with an old or missing generation after a close is refused, and an up-to-date app then clears its Shared marks, so nothing is shared again without the person choosing it. Apps too old to send one are refused until updated; accounts never closed are unaffected.

## 4. Order and failure

Cloud Connect first, then hosted sync, because Cloud Connect holds content our running server can read. Each result is shown by name. If one fails, the app says which data is gone and which is not, and offers to try again. It never says "deleted" unless both services confirmed. A device with only one of the two services deletes that one.

After success the device removes its saved server address, sync versions and queued operations, and keeps the vault.

## 5. Limits

- The database provider's restore history outlives the deletion. The app and the policy say so.
- If the server process dies between a write and its second check, one encrypted write can remain. Repeating the deletion removes it.
- Copies on other devices, and anything an AI app already read, are outside our reach.
- The kept rows hold a hash, dates and counters.
- A member of a deleted brain keeps what is on their device.

## 6. Tests

Real Postgres for every storage method. Delete each table's rows for one account and prove a second account's counts do not change. Race a write against the delete at each step. Delete while lapsed. Delete twice. Sync a second device after the delete, and after a reopen, with both the new client and the shipped 0.34.0 client. Make each service fail in turn. Then the acceptance run on the iPhone simulator.
