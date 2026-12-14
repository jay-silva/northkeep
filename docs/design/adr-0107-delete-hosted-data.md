# Design record: ADR 0107, delete my hosted data

Status: Proposed, third design. Nothing is built.

It relies on ADR 0109: personal sync rows are reachable only through the token that made them.

## 1. What the person sees

Settings on the phone, and the Sync page on the Mac, get "Delete my hosted data". The confirmation says:

- what goes: the synced copy of the vault, everything shared through Cloud Connect, and the sign-ins of connected AI apps;
- what stays: the vault on this device and on every other linked device;
- that syncing stops everywhere now, and our copy is erased in about an hour;
- that this cannot be undone, and that this device and the devices linked to it can never use hosted sync or Cloud Connect again, even with a new vault;
- how many shared brains they own, counted by the server, and that those end for every member;
- that it does not cancel a subscription, with the way to manage or cancel it;
- that if this is their only device, it will hold the only copy.

Before confirming, the app takes in anything AI apps saved that has not reached the device. If it cannot check, it says so. The confirm button is destructive, is never the default, and needs the vault unlocked.

Afterwards the same screen shows "Deleting. Started 2:10 PM, usually done within about an hour", then "Deleted on 14 December". It asks the server each time it opens. It says "deleted" only when every service it closed has confirmed the erase.

## 2. Closing (both services)

Each service gets a table `closed_accounts`: `token_hash` primary key, `closed_at`, `purged_at`. Times come from the database. A row is never removed.

`DELETE /api/account` (sync) and `DELETE /client/account` (Cloud Connect) insert the row and change nothing else. Gate: the bearer token, hashed as today, and the existing rate limits, with no subscription or allowlist check. A repeat returns the first times. Cloud Connect creates the row even for an account it has never seen, so a device can always close both.

The Cloud Connect close carries how many AI saves the device saw waiting. If the server counts more, it answers 409, closes nothing, and the app fetches and asks again.

`GET /api/account` and `GET /client/account` return open, closing or deleted, the times, and for sync the number of brains owned. Same gate.

## 3. Refusing

One check runs at the start of every request, right after the token is known and before any other read or write.

- Closed token: 403 with `deleted: true` on every route except the two above, subscription status and the billing portal. Not 410: shipped apps read 410 as "rebuild and push again", and they stop on 403.
- Sync routes that name a shared brain: if its owner is closed, 404, as for any brain that is gone.
- Adding a member, or approving a pairing, for a closed token: 409.
- Cloud Connect: an AI app's token leads to its account. If that is closed, 401, as for a token that no longer works. The consent page refuses its pairing codes.
- A check that cannot read the table refuses the request.

A request that passed the check just before the close may still write. That is expected. The erase comes after it.

## 4. Erasing

An account is due when `closed_at` is more than one hour old and `purged_at` is empty. The hosting limits a request to minutes, so nothing that passed the check before the close is still running.

Each service looks for one due account at the start of any request, signed in or not, at most once a minute per server process, and when a status request names a due one. Our health check calls both services every 15 minutes, so no timer, secret or route is added.

One transaction per account: lock the closed row and skip it if another process holds it, delete, set `purged_at`. If it fails, nothing is deleted and the next look tries again.

Sync, for token T:

1. The personal account is the `sync_v2_accounts` row with token T. Delete `sync_v2_ops` and `sync_v2_snapshots` stored under its id, then the row.
2. Owned brains are `shared_brains` rows with owner T. Delete ops and snapshots stored under their ids, except where a personal account has that same id, then the brains. Members, control and pairing rows go with them.
3. Delete snapshots uploaded by T that are not in a brain someone else owns. This catches an upgrade cut short.
4. Delete T's `sync_blobs` and `sync_uploads`, and T's member and pairing rows in other brains.

Nothing uses an id the caller sent.

Cloud Connect, for the account: delete its rows in every table that names an account, the wrapped key and the audit log included, and the account row. `oauth_clients` names no account.

## 5. Billing

- Checkout refuses a closed account.
- Checkout pages are created to expire after 30 minutes, the shortest Stripe allows. A page opened just before the close can still be paid in that time. The subscription is then recorded, the app shows it on the deletion screen, and the portal lets the person cancel. We do not refund automatically.
- The `subscriptions` row stays while the subscription can still bill. When Stripe says it has ended, the row is removed. With no live subscription, the erase removes it.

## 6. Order and failure

The app closes Cloud Connect first, because it holds content our running server can read, then hosted sync. It uses the saved address of each, and NorthKeep's own address where none is saved, so a device that was never told about one service still closes it. Each result is shown by name. If one fails, the app says which, and offers to try again.

After both are closed, the device turns off sync and sharing but keeps the addresses, so it can ask about progress. Other devices stop at their next sync and say the data was deleted.

## 7. Limits

- The database provider's restore history outlives the erase. The app and the policy say so.
- An AI save that lands in the same moment as the close is erased with the rest.
- Copies on other devices, and anything an AI app already read, are outside our reach.
- The kept row holds a hash and two dates.
- A member of an ended brain keeps what is on their device. What the account wrote in a brain it only joined stays there.
- Entries one device sent and another never received stay on the device that wrote them.
- After this ships, the servers must not go back to code that does not check for closed accounts.

## 8. Tests

Real Postgres for every storage method. Fill every table for two accounts, close and erase one, and compare every row of the other. A request paused between its check and its write, across the close, then the erase. Two erases at once. An erase that fails halfway. Close twice. Close while lapsed. Close after an upgrade cut short. A legacy overlap of a brain id and an account id. Every route with a closed token, listed from the code so a new route fails the test until it is covered. The shipped 0.34.0 clients against a closed account: they keep every entry. Pay a checkout page after the close. Then the acceptance run on the iPhone simulator and the Mac.

## 9. Earlier reviews

First: NOT CLEARED, because reopening lost entries. Second: NOT CLEARED, because an id the caller sent counted as ownership, and because a write during the erase could leave a copy. This design drops both ideas.
