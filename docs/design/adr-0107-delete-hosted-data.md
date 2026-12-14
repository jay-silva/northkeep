# Design record: ADR 0107, delete my hosted data

Status: Proposed. Nothing is built.

## 1. What the person sees

Settings on the phone, and the Sync page on the Mac, get "Delete my hosted data". It opens a confirmation that says:

- what goes: the synced copy of the vault, everything shared through Cloud Connect, and the sign-ins of connected AI apps;
- what stays: the vault on this device and on every other device;
- that other devices stop syncing, and that this vault can never sync or use Cloud Connect again (a new vault can);
- how many shared brains they own, and that those end for every member;
- that a subscription is not cancelled by this;
- if this phone or Mac is the only device, that no copy will exist anywhere else.

Before confirming, the app takes in anything AI apps saved that has not reached the device. If that fails, it says how many saves would be lost, or that it could not check. The confirm button is destructive, is never the default, and needs the vault to be unlocked.

## 2. Sync server

`DELETE /api/account`. Gate: the bearer token, hashed as today, and the existing rate limits. No subscription or allowlist check, because it only removes the caller's rows. Repeating it is safe.

Two new tables, both only added to:

- `sync_closed`: `token_hash` primary key, `closed_at`. A row is never removed.
- `sync_closed_targets`: `target_id` primary key, `token_hash`. One row for each v2 account id and each owned brain id. A row is never removed.

Two steps, each its own transaction:

1. **Mark.** Insert the closed row. Record as targets: the `account_id` in `sync_v2_accounts`, every owned `brain_id`, and the `target_id` of every snapshot this token uploaded that is not a brain (an upgrade cut short leaves one with no account row). Commit.
2. **Delete.** `sync_blobs`, `sync_uploads` (parts cascade) and `sync_v2_accounts` by token; `sync_v2_ops` and `sync_v2_snapshots` (parts cascade) by every recorded target; owned `shared_brains` (members, control and pairing cascade); the account's member and pairing rows in other brains.

Step 2 reads targets from `sync_closed_targets`, not from the rows it deletes, so running it again still finds everything.

**Writes in flight.** Each route that stores something checks before it writes, and again after its write commits. Both checks ask two questions: is the caller's token closed, and is the target closed. If the second check finds the caller closed, it runs steps 1 and 2 again for the caller. If it finds the target closed, it runs step 2 for the token that closed it. Then it answers as closed. The mark commits before step 2 starts, so a write that commits before the mark is seen by step 2, and a later one is seen by its own second check. Nothing reopens, so a late cleanup can never remove a new account's data.

A closed token gets 403 with `deleted: true` on every other sync route. Not 410: shipped apps read 410 as "rebuild and push again". Shipped apps stop on 403 with their private-beta message; updated apps say the data was deleted. A member of a closed brain gets 404, as for any brain that is gone.

The `subscriptions` row stays while Stripe may still send events for it (the privacy policy already says this). The portal and subscription-status routes keep working, so a person can cancel. Checkout refuses a closed account, so nobody can pay for a vault that cannot sync.

## 3. Cloud Connect

`DELETE /client/account`. Gate: the connector token, never the entitlement (as unshare, ADR 0061). One transaction that creates the account row if absent, locks it, sets `closed_at`, and deletes the account's rows in `shared_entries`, `shared_answers`, `pending_replaces`, `pending_forgets`, `scope_tombstones`, `pairing_codes`, `oauth_codes`, `oauth_tokens`, `entitlement_nonces`, `scope_seq`, `doc_seq`, `connector_audit`, and the wrapped key.

Kept: the account row with the hash and `closed_at`. `oauth_clients` holds no account.

Every statement that stores a row or a key for an account, the audit log included, locks the account row and stores nothing when `closed_at` is set. Every `/client` route answers a closed account 403 with `deleted: true`. Connected AI apps have no tokens left, so they get the usual 401. Updated apps clear their Shared marks on `deleted: true`.

## 4. Order and failure

Cloud Connect first, then hosted sync, because Cloud Connect holds content our running server can read. Each result is shown by name. If one fails, the app says which data is gone and which is not, and offers to try again. It never says "deleted" unless both services confirmed. A device with only one of the two services deletes that one.

After success the device removes its saved server address, sync versions and queued operations, and keeps the vault.

## 5. Limits

- The database provider's restore history outlives the deletion. The app and the policy say so.
- If the server process dies between a write and its second check, one encrypted write can remain. Repeating the deletion removes it.
- Copies on other devices, and anything an AI app already read, are outside our reach.
- The kept rows hold a hash, dates and counters.
- A member of a deleted brain keeps what is on their device. What the account wrote in a brain it only joined stays with that brain.
- Entries one device sent and another never received stay on the device that wrote them. No server copy exists to pass them on.

## 6. Tests

Real Postgres for every storage method. Delete each table's rows for one account and prove a second account's counts do not change. Race a write against the delete at each step. Delete while lapsed. Delete twice. Delete after an upgrade cut short before its last call. Sync a second device after the delete, one that holds entries the first never received, with the new client and the shipped 0.34.0 client, and prove it keeps every entry and the server stays empty. Try to subscribe, pair and migrate after the delete. Make each service fail in turn. Then the acceptance run on the iPhone simulator.

## 7. Review

First review: NOT CLEARED. The design then let an account reopen. On real Postgres, reopening left v2 devices stuck or removed entries another device had already sent, and did the same on v1 phones. It also found that an upgrade cut short left a snapshot behind, and that the second check could not find v2 and brain rows once step 2 had removed their links. This version removes reopening and records targets before deleting.
