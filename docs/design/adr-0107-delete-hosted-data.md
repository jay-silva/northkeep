# Design record: ADR 0107, delete my hosted data

Status: Accepted, third design. Built on a branch, not shipped.

It relies on ADR 0109: personal sync rows are reachable only through the token that made them.

## 1. What the person sees

Settings on the phone, and the Sync page on the Mac, get "Delete my hosted data". The confirmation says:

- what goes: the synced copy of the vault, everything shared through Cloud Connect, and the sign-ins of connected AI apps;
- what stays: the vault on this device and on every other linked device;
- that syncing stops everywhere now, and our copy is erased in about an hour;
- which services will be closed, by name: NorthKeep's, and the person's own server if they use one;
- that this cannot be undone, and that this vault and the devices linked to it can never use hosted sync or Cloud Connect again. On the Mac a new vault keeps the same identity, so there it adds "even with a new vault". On the phone a new vault starts fresh;
- how many shared brains they own, counted by the server, and that those end for every member;
- that it does not cancel a subscription. One bought through Apple opens Apple's page. One bought on the web says to use the Mac app or the web, with no link (ADR 0110);
- that if this is their only device, it will hold the only copy.

Before asking, the app takes in what it can of anything AI apps saved that has not reached the device. It takes in new memories only. Anything that would change or remove something already on the device still needs the person's review in Sync now, so it is counted as waiting instead. A lapsed account cannot fetch at all. The phone cannot take in page edits. So the screen then says how many saves are still waiting on the server and that they will be erased, and how to keep them if there is a way: "Open NorthKeep on your Mac first to keep 1 page edit." The screen also says when the synced copy has changes this device lacks, or that this could not be checked. The person can go ahead anyway. If the count cannot be read, the screen says that instead. The confirm button is destructive, is never the default, and needs the vault unlocked.

Afterwards the same screen shows "Deleting. Started 2:10 PM, usually done within about an hour", then "Deleted on 14 December". It asks the server each time it opens. It lists each service and says "deleted" for one only when that service has confirmed the erase.

## 2. Closing (both services)

Each service gets a table `closed_accounts`: `token_hash` primary key, `closed_at`, `purged_at`, `held_data`, `failures`. Times come from the database. A row is never removed.

`DELETE /api/account` (sync) and `DELETE /client/account` (Cloud Connect) insert the row and change nothing else. Gate: the bearer token, hashed as today, and the existing rate limits, with no subscription or allowlist check. A repeat returns the first times. Cloud Connect creates the row even for an account it has never seen, so a device can always close both.

The Cloud Connect close carries the number of waiting saves the person was shown. If the server counts more, it answers 409 once with the new number, and the screen asks again. The second request says to erase whatever is waiting, and is never refused. So the rule can ask one more question, and can never block a deletion.

Waiting saves means new entries, page edits, answers and queued replacements. Answers include cleanups an AI app asked for.

The row also records `held_data`: whether the account had a row in any table of that service at that moment. An Apple purchase id alone does not count, because anyone can ask for one. There is no extra limit on closes, because one could be used up by someone else on the same network. Made-up closes cost a small row each and wait behind real ones.

The health check's token is public, in our repository. From this release the check makes a random token for each run, which the servers answer in the same way, so nobody can close the one it uses. The old written token is refused by both close routes, so checks from older copies keep working too.

`GET /api/account` and `GET /client/account` return open, closing or deleted, the times, for sync the number of brains owned, and for Cloud Connect the number of waiting saves by kind. It needs no subscription. Same gate.

## 3. Refusing

One check runs at the start of every request, right after the account is known and before any other read or write. That includes the one operator route that names an account in its body instead of a token.

- Closed token: 403 with `deleted: true` on every route except the two above, subscription status and the billing portal. Not 410: shipped apps read 410 as "rebuild and push again", and they stop on 403.
- Sync routes that name a shared brain: if its owner is closed, 404, as for any brain that is gone.
- Adding a member, or approving a pairing, for a closed token: 409.
- Cloud Connect: an AI app's token leads to its account. If that is closed, 401, as for a token that no longer works. The consent page refuses its pairing codes.
- A check that cannot read the table refuses the request.

A request that passed the check just before the close may still write. That is expected. The erase comes after it.

## 4. Erasing

An account is due when `closed_at` is more than one hour old and `purged_at` is empty. The hosting limits a request to minutes, so nothing that passed the check before the close is still running.

Each service looks for due accounts at the start of any request, signed in or not, at most once a minute per server process, and when a status request names a due one. Our health check calls both services every 15 minutes, so no timer, secret or route is added.

A look takes accounts that held data first, then the oldest, up to 50, and stops after 10 seconds. An account whose erase failed goes behind the other accounts that held data, and ahead of those that did not, so one that keeps failing cannot hold up the line. The row counts a try before it starts, so a process that dies counts too. A stranger closing made-up tokens can only fill the back of that line.

One transaction per account: lock the closed row and skip it if another process holds it, delete, set `purged_at`. If it fails, nothing is deleted and the next look tries again.

Sync, for token T:

1. The personal account is the `sync_v2_accounts` row with token T. Delete `sync_v2_ops` and `sync_v2_snapshots` stored under its id, then the row.
2. Owned brains are `shared_brains` rows with owner T. Delete ops and snapshots stored under their ids, except where a personal account has that same id, then the brains. Members, control and pairing rows go with them.
3. Delete snapshots uploaded by T that are not in a brain someone else owns. This catches an upgrade cut short.
4. Where a snapshot T uploaded stays in someone else's brain, blank T's hash on it.
5. Delete T's `sync_blobs` and `sync_uploads`, and T's member and pairing rows in other brains.

Nothing uses an id the caller sent.

Cloud Connect, for the account: delete its rows in every table that names an account, the wrapped key and the audit log included, and the account row. `oauth_clients` names no account.

## 5. Billing

- Checkout refuses a closed account.
- Checkout pages are created to expire after 31 minutes, just over the shortest Stripe allows. Pages made before this ships last 24 hours. A page opened just before the close can still be paid in that time. The subscription is then recorded, the app shows it on the deletion screen, and the portal lets the person cancel. We do not refund automatically.
- Billing rows stay while a subscription can still bill, so the app can show it and the person can cancel. A sweep beside the erase removes the Stripe row once Stripe says `canceled` or `incomplete_expired`, and the Apple rows once Apple can no longer bill. A late message may write a row again, and the next sweep removes it.
- The account's Apple purchase id is kept beside its hash. It is a random id with no other meaning. A purchase approved later, or a renewal restarted in Apple's settings, carries it, so the app can still show that subscription.
- A refunded Apple month that has not ended is kept until it would have, with no account and no purchase id, so an old copy of it cannot count as paid.

## 6. Order and failure

The app closes Cloud Connect first, because it holds content our running server can read, then hosted sync. It always closes NorthKeep's own two services, whatever address is saved now, because the person may have used them before and changed the address. If the saved address is another server, it closes that too. From this release the app also remembers every address it is moved away from.

NorthKeep's own two come first. After both have confirmed, the app lists any other server it remembers, by name, each with "Delete there too" and "Remove from this list". It sends nothing to one until the person taps it. By then the token opens no vault and no shared content at NorthKeep. It does still open the subscription page (section 3), so someone who had taken over an old server's address could reach that page while a subscription is live. The screen says to tap only a server the person still trusts. Both apps carry NorthKeep's two addresses in the code that does the closing.

Before the person confirms, the app asks only the servers in use. If it does not use one of NorthKeep's two now, the screen says that nothing was asked there and that it will be closed too. A phone that paired or shared without saving an address uses NorthKeep's Cloud Connect, so it counts as in use for the question and the close. That guess never turns anything off later. The count of waiting saves the person saw belongs to the Cloud Connect in use. Any other server that counts more than none stops the run once and is asked about.

The record of closed servers carries a one-way mark of the vault's identity. Under another identity it counts as empty, so one vault is never shown as deleted because another was.

Each result is shown by name. If one fails, the app says which, and offers to try again.

NorthKeep's services answer at more than one address. The app treats those as one server, so none is listed as another place to delete.

After NorthKeep's two are closed, the device turns off sync and sharing: the addresses move from the settings to the record of closed servers, so nothing syncs but the app can still ask about progress. Shared collections are unmarked in the vault. A server of the person's own that did not confirm goes on the list above. Other devices stop at their next sync and say the data was deleted. If the turning off is cut short, or the vault is locked, the next look finishes it. Later on, a saved address of a closed server is turned off again, by itself. A server of the person's own set after the deletion is left alone.

## 7. Limits

- The database provider's restore history outlives the erase. The app and the policy say so.
- A server of the person's own that they left before this release is not remembered. The screen says which services it is closing, so a missing one can be seen.
- A device that only ever used its own server still sends its token to NorthKeep's two services when the person confirms. NorthKeep keeps only its hash.
- App versions from before this release stop syncing but describe the refusal as a private server, not as deleted data.
- Erasing an account whose id equals another person's old brain id would remove that brain's rows too. ADR 0109 stops new overlaps, and its count of old ones must be zero before this ships.
- If the turning off is cut short at its very last step, and the person sets the same own server again before the next look, that look removes the address and the share marks once more.
- If the Mac locks during the run, the page says syncing is off while the addresses are still saved. The next look after unlocking finishes it.
- An old Apple "subscribed" notice delivered again after the erase shows an ended subscription as renewing, until Apple's next notice or 60 days.
- An AI save that lands in the same moment as the close is erased with the rest.
- Copies on other devices, and anything an AI app already read, are outside our reach.
- The kept row holds a hash, two dates, whether there was data, and a count of failed tries. A vault that ever asked to buy in the iPhone app also keeps its random purchase id.
- A vault whose first upload lands just after its own close counts as one without data, and waits longer if there is a flood. Opening the app erases it at once when it is due.
- A member of an ended brain keeps what is on their device. What the account wrote in a brain it only joined stays there.
- Entries one device sent and another never received stay on the device that wrote them.
- After this ships, the servers must not go back to code that does not check for closed accounts.

## 8. Tests

Real Postgres for every storage method. Fill every table for two accounts, close and erase one, and compare every row of the other. A request paused between its check and its write, across the close, then the erase. Two erases at once. An erase that fails halfway. Close twice. Close while lapsed, with a save waiting. Close from the phone with a page edit waiting. An AI app saving without pause during the close. Close after moving to another server. A flood of made-up closes ahead of a real one, from the same network. An erase that always fails, with another account behind it. A remembered server that is gone. Close the health check's old token. A late Stripe message after the erase. Close after an upgrade cut short. A legacy overlap of a brain id and an account id. Every route with a closed token, listed from the code so a new route fails the test until it is covered. The shipped 0.34.0 clients against a closed account: they keep every entry. Pay a checkout page after the close. Then the acceptance run on the iPhone simulator and the Mac.

## 9. Earlier reviews

First: NOT CLEARED, because reopening lost entries. Second: NOT CLEARED, because an id the caller sent counted as ownership, and because a write during the erase could leave a copy. This design drops both ideas. Third design, first review: NOT CLEARED. The close and the later erase held. The app closed only the address saved now, the waiting-saves rule could refuse forever, made-up closes could delay real ones, and the health check's token could be closed. The code: CLEARED WITH WOUNDS, five defects and four smaller ones. Made-up closes with a purchase id went ahead of real ones, a late Apple purchase was dropped, a later look could remove the person's own server, the device's record was not tied to a vault, and NorthKeep was asked before the person confirmed. All are fixed above. Three rechecks followed. They found that a phone on NorthKeep's default Cloud Connect was not asked about saves that were waiting, and that the first fix for it could stop sharing set up after a deletion. Both are fixed. Last verdict, 2026-12-14: CLEARED WITH WOUNDS, no open defect.
