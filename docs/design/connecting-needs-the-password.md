# Design record: connecting an app needs the password (ADR 0116)

Server part: `apps/connector-server/src/accounts.ts`, behind `SWAPS_ON` in `src/index.ts`, on since the release that carries this line.

## Names
Old credential: `deriveConnectorToken(deviceSecret)`. New credential: `nk2_` and the base64url of `generichash('nk-connector-token-v2', masterKey)`, made like `deriveVaultSyncKey`. The server takes only that shape as the new one and never as the old one, so the recovery key's credential cannot be passed off as one that needs the password. Phone and Mac both hold the master key only while the vault is open, and every send already needs that.

## Server
- New table `account_credentials`: `cred_hash` (primary key), `account_hash`, `role` (`full` or `close`). Existing accounts keep their id, the old credential's hash. New accounts get a random id. Rows hold hashes only and are kept after an erase, so a closed account cannot be reopened by its old credential.
- `connector_accounts` gains `origin` (the old credential's hash, same for every account made from one recovery key) and `swap_count`.
- One function, `resolveAccount(bearer)`, runs before every device route, including the closed-account check, the subscription check and rate limits. It returns the id and role, or nothing. Today's direct hashing in each route (`bearerAccount`) is removed, and a test fails if any route hashes a bearer itself.
- No row for a credential: if `connector_accounts` has that hash as its id, it is an account that has not swapped, with role `full`. A credential with no row and no account keeps today's behaviour, an account opened on first use, until app versions without this change are retired. That account's id is the credential's hash, as now. Apps with this change never rely on it: they call create.
- A new credential with no account gets 404 `known: false` everywhere but account state, create and swap. For devices, only those two make its account (the operator's reviewer seed also can), so its origin is always the old credential it was sent with.
- Role `close` may call only account state, close, and swap (which answers for a repeat). All else is 403 `moved`. Any credential, known or not, may always read its state and close. State includes `known`: whether the server has an account for this credential.
- Rate limits count per credential, not per account, so the old credential cannot use up the owner's.
- Create: sends new and old credentials together, and proves both. If the old one has an open account that has not swapped, the answer is 409 `swap_instead`. If the new one already has an open account, that account is the answer. Create and the older apps' opening on first use both first insert the old credential's row; its primary key decides who opens. Create still checks for older accounts that have no row. (A lock taken inside one statement was tried and stranded accounts.) Otherwise a new account opens, the new credential's row points at it with `full`, and the old one gets `close` only if it has no row. If the old one's own account is already closed, its row points at that closed account, never at the new one.
- Start again: the same call after a close. The new credential's row moves to the new account only when the request says the person confirmed it, in one conditional statement: only if the row still points at the closed account. If two devices do this at once, the second is given the first one's account and opens none. The old credential stays tied to the closed one, so a found key cannot close the new one.
- Subscription passes and the self-host allowlist bind to `origin`, not to one account. Accounts from one recovery key share one subscription, so a second account never needs a second pass.
- An origin that has ever held a pass is never refused because another origin used this window's pass first. That history is kept after an erase, as a hash and a date. The release fills it from every account that already has `entitled_until`. The sync server still decides whether the subscription is paid. Two costs: this gives weaker protection against one subscription being shared between people, and an owner whose first ever pass is taken by a thief can still be held out until the thief stops.
- Swap: sends old (as the bearer) and new. In one transaction, only if the old one is still `full` and the new one has no row: write both rows, re-lock the data key, raise `swap_count`, and only then delete unused pairing codes, sign-in codes and every app token.
- Every insert of a pairing code, sign-in code or token carries a `swap_count` and compares it with the account's in the same statement, holding the account row. No match, no insert, and the request fails. This covers pairing, consent, code exchange and refresh. The count comes from the bearer lookup when pairing, and otherwise from the same statement that uses up the pairing code, sign-in code or refresh token, so each code row stores the count it was made under. Reading the count later is not allowed.
- A second swap with the same new credential answers success. With a different one it answers 409 `moved_elsewhere`.
- An old credential's close, when another account of the same origin is open, closes its own account and answers 409 `other_account_open` with `own_closed: true` instead of success. Older apps then show that deletion did not finish. A new app treats `own_closed` as done.
- A closed account stays closed. Closing is not cancellable: the vault holds the originals, and a cancel would let a thief block the owner's delete.

## App
- An app that understands `moved` and `moved_elsewhere` ships first. The server accepts swaps only once that is out.
- Four pages, one question each, approved by the owner 2026-12-31: "Make your key safer", "Your key is safer", "Your online copy was moved or closed", "Close the old online copy?".
- The first comes up after unlocking, when shared folders exist and the server accepts swaps, until "Later" is pressed. "Later", "Not now" and "Leave it" leave a row on Web and phone apps, so every page can be reached again.
- A new copy whose folders did not arrive says so and offers "Send my folders".
- Before anything else, the app asks for the old credential's state. A reply without `known` is an older server, so the old credential is used and nothing new is ever sent there. An open account it still holds in full means the old credential too. Otherwise the app asks with the new one: known means use it, unknown means create. So a second device with the same vault simply carries on after a swap or a recovery elsewhere.
- `moved_elsewhere`, or a close this vault did not ask for: "Your online copy was moved or closed from somewhere else. That may have been another copy of your vault, or someone with your recovery key. Start a new one from this device?" Then start again, send, and offer to close the old one, warning that another vault may be using it.
- That close is recorded against the old account only, so this device does not then refuse to share.
- "Delete my online copy" closes with the new credential, then the old one, and reports each. It says done when this vault's own accounts are closed. If the server says another is open, it adds: "Another online copy made with your key is still open." If this vault did not open the old account, it first warns that another vault may be using it.
- Nothing about a swap is stored on the device: the server is asked each time, and any refusal other than "no such route" is an error, never read as an older server.
- Looking, unsharing or fetching never opens an account. Only a push or a connecting code does.
- Automatic updates that stopped on "moved" or "deleted" ask again after ten minutes and when the app next looks, because another device may have started a new copy.
- A reply to this vault's new credential also says `left_open` when the old credential still reaches a different open account. That is how the question about the old copy survives a lost answer. The recovery key's credential is never told.
- Closing the old copy asks where things stand first, so it can never close this vault's own.
- Readable export then import makes a new vault with a new salt, so a new credential. It meets `moved_elsewhere` and is asked the same question.

## Still possible with only the key (say it plainly)
- Download the locked vault and guess the password offline. About 0.73 s a guess was measured on this Mac; a short password is at risk. The key page keeps a warning.
- Close the online copy that existed when the key was in use (before or after its swap). Saves from AI apps that no device has taken in are lost with it. The owner can start again, unless the sync copy was deleted too, and the found key cannot touch the new one. Without the password, neither can the owner.
- Open accounts of their own under the owner's subscription. They hold only what the thief puts there. The owner cannot close them, and is told they exist when deleting.
- Take the first ever subscription pass, if the owner has never shared, and keep the owner from starting until the thief stops.
- Get in the way before the swap by swapping first. The owner starts again.
- Before the swap, everything ADR 0114 says today.

## Wording that changed with it
The deletion page and the privacy page say that a scrambled id of the key and a date are kept after deletion, and why. The recovery key page drops its line about shared folders only when NorthKeep's own server was asked and says the account needs the password, no other copy made with the key is open, and this device knows of no copy on another server. In every other case, including a vault that never shared and a server that can't be asked, the ADR 0114 words stay, because they may still be true. One gap: a copy another device left on a self-hosted server is not known here.

## Switching on
- Look once afterwards for open accounts whose own id has a credential row pointing at a different account. An older app's first share in the same few milliseconds as a create, answered by a server not yet switched on, can leave one: nobody can open or delete it. Never act on "accounts no credential points at": every healthy account from before the switch is on that list.
- Do not go back to a server from before this change once anyone has swapped. There, the old credential can list and unshare a swapped account, though not read it. Turning the switch off is safe.
- A request the old credential opened before a swap can finish after it: an acknowledgement or a discard, never entries or a connecting code. It gains nothing, since that credential can close the copy anyway.

## Out of scope
The sync server's credential also comes from the key. A new device must download the vault before it can open it, so that one cannot use the password. It returns locked data only, but can delete it.

## Tests that must exist
Every scenario from the four reviews, rerun against the build; a sweep of all device routes with each role; the swap racing pairing, code exchange and refresh on real Postgres with several connections; two devices swapping at once with the same vault; a lost connection between the server's swap and the app hearing about it.

## Reviews
Adversarial reviews of the design, 2026-12-30, on a model of the real routes. What each changed:
- First, NOT CLEARED: a thief could swap first for good, their app outlived the swap, and a random connect key could strand devices. So the credential comes from the master key, a swap signs every app out, and the owner can start again.
- Second, NOT CLEARED: one close ended sharing for good, one pass bound to one account, and a sign-in in flight survived. So new accounts get random ids, passes bind to the origin, and every sign-in carries the swap count.
- Third, NOT CLEARED: a thief could use up the pass first. So an origin that has held a pass is never refused.
- Fourth and fifth, CLEARED WITH WOUNDS: a lock inside one statement stranded accounts in 80 of 80 tries on real Postgres. Inserting the old credential's row first stranded none, and that is what was built.

The built server, 2026-12-31, CLEARED WITH WOUNDS by a fresh reviewer: 96 answers matched the released server with the switch off; a live upgrade with 20,000 accounts, 38 crash points and 2,400 random three-way rounds stranded nobody. Two wounds, one cause: the recovery key's credential could be sent as the new one, which let a thief tie the owner's account to another origin, or reopen a deleted one. The `nk2_` shape closes both. The three smaller limits are under Switching on. The recheck the same day found both closed and nothing new: 2,404 more three-way rounds, 2,732 switch-on rounds and 115 switched-off answers. Neon's own driver and Vercel's handover between versions could not be tested there. Left for later: a push that overlaps a swap can answer 500 instead of 503, and a password change will need the server to accept a swap from one `nk2_` credential to another, which it now refuses.

The built apps, 2026-12-31, CLEARED WITH WOUNDS by a second fresh reviewer: with the switch off, 15 scenarios matched the released apps and the new credential was never sent. Five wounds, all in getting going again: automatic updates stayed paused for good, the page was missing once a closed copy was erased, the old copy could not be closed after deleting, a lost answer hid it, and a failed first upload looked finished. The recheck the same day closed all five in 19 scenarios with no regression, and found one more way into the last: the new copy stayed empty when the answer to creating it was lost. The record of what was sent is now cleared before the request, with a test. A last recheck of that fix found it closed and nothing else open. The reviewer could not reach the live server or a real phone.

The wording, 2026-12-31, checked against the code by a fresh reviewer: NOT CLEARED, because the known limits, privacy policy and security notes left out harms and kept data, and the key page used the shorter words where they could be false. Fixed: the key page asks the server first, and the owner approved the fuller wording the same day ("The wording is okay."). The recheck the same day was CLEARED WITH WOUNDS.

`apps/connector-server/test/accounts-race.test.ts` repeats the races on a real Postgres. CI has none, so it is run by hand.
