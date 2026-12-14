# Design record: ADR 0093, Tidies itself

Draft of 2026-11-30, against main at 112f7b8. Third version. Replaces the 2026-11-25 draft on PR 95 (branch claude/drafts-m5-m6-m8), which stays there as history. Examples are fictional. Method names are the anchor; line numbers drift.

## 1. Versions

| Version | Idea | Why it went |
|---|---|---|
| 2026-11-25, PR 95 | NorthKeep merges exact repeats and shelves unused memories by itself | Zero pairs on the 130-memory bench vault; skips Shared scopes; needs schema 0.6, which phone build 36 refuses; its merge form lower-cased text, which `saveNormalForm` rightly does not. |
| 2026-11-30, first | An app proposes, the owner applies in the Mac app | Jay: "I want this built so that it just works off answers in chat." Its review was stopped unfinished. |
| 2026-11-30, second | Stored proposals, Mac apps only | Jay: "regardless of who it is (you, Claude, Grok bot, etc.) ... I don't then want to have to approve myself again." Its review was stopped unfinished. |
| This one | Any app, the answer in chat applies it | |

The bench measured the kind of cleanup this builds: an agent reads the memories and writes the tidy version, 95 against 91. One agent, one model, one fictional life. It does not measure this tool.

## 2. Who can do what

| Step | App on the Mac | Cloud app | Owner in the Mac app |
|---|---|---|---|
| Read memories for cleanup | yes, inside its grant | yes, Shared collections only | yes |
| Apply | yes | yes; Cloud apps see it at once, the vault has it after the Mac's next Sync now | no need |
| Undo | yes, inside its grant | its own calls | yes |

What this gives up, stated plainly. NorthKeep cannot check the yes the app reports. An app following a bad instruction found in saved text can call apply by itself. On the Mac an app can already rewrite (`memory_edit`) or forget for good (`memory_forget`) any memory in its grant with no yes, no list and no Undo, so the new route is weaker on damage and stronger on volume. In the cloud it is a new power: until now a Cloud replace or forget waited for the user's yes (ADR 0085 O2, ADR 0095), and a Cloud answer about numbers or money waited (ADR 0092 D3). For cleanup that wait ends, on Jay's words. Bounds: nothing is lost, the daily cap, the confirmed-alone rule, the list with Undo.

Outside cleanup nothing changes: `memory_resolve`, Cloud replaces and Cloud forgets keep their rules. Tidy never adds a confirmed mark and does not touch 0092's daily count.

## 3. Reading: `memory_tidy_scan`

Input: `scope` (optional), `cursor` (optional). Output: up to 50 rows, `next_cursor`, `total`, and on the Mac the newest 20 changes in the grant (id, time, kind, count, app, undone).

- Rows: live memories in the grant (Cloud: Shared and visible), minus project paperwork (which includes rows already set aside), rows with consolidation lineage (Mac), rows waiting in a Cloud tidy record, and Cloud rows the Mac has not taken in yet.
- Each row: id, type, scope, source and created_at where the server holds them, `content` (the first 240 characters, one line), `chars` (full length), and `flags`: `repeat_of` (same scope and equal `saveNormalForm`, naming the newest of the group), `long` (over 2,000 characters), `archive_like` (text starts with "Decisions archive", "Archive" or "Cloud version not kept", with or without a heading mark), `confirmed` (1 chat, 2 user); on the Mac also `old_note` (`isOldAgentNote`), `imported` (source starts `import:`) and `shared`.
- Order: scope, then the first 80 characters with digits removed and lower-cased, then age, then id. Near-identical notes that differ by a number come out side by side. One sort, no row-by-row comparison.
- The cursor is the last row's id. A row retired since still gives the place; if it was forgotten the call says so and the app starts again.
- On the Mac, text keys are `content` and `source`, so return masking (ADR 0060) covers them. The whole text is masked first and cut to 240 characters after: cutting first left half a card or key number the masker no longer knew. Ids and scopes are logged like a list. Full text is one `memory_list` by id (Mac) or `fetch` (Cloud) away, as today.
- The reply ends with fixed words: show the user each group and what you suggest, a few at a time, ask, and call apply only with what the user agreed to.

## 4. Applying: `memory_tidy_apply`

Input: `items` (1 to 20, at most 100 memories in all), `said` (the user's words, 1 to 200 characters, one line, stored tamed, the same checks as `memory_resolve`), `check` (optional; when true nothing changes and the reply says what would happen). Each item:

- `set_aside`: `ids` (1 to 20).
- `keep_one`: `keep`, `retire` (1 to 19 ids).
- `combine`: `ids` (2 to 8), `text` (1 to 4,000 characters).

Every item may carry `reason` (at most 200 characters, flattened).

Why ids are enough on the Mac: a memory's text never changes under its id. An edit, a move, a retype, a confirm or an archive writes a new id and retires the old; a forget leaves the id not live. On the connector it is not enough: a pull whose acknowledgement was lost can put an edited memory's id on the older cloud text until the next push. So a Cloud record seals the hash of each text the app was shown, and the Mac compares.

Refused per item; the others still run:

- An id that is not a full id of a live memory in the grant. A missing id and an ungranted id answer the same.
- Project paperwork, consolidation lineage, an id twice in the call, an id in a waiting Cloud tidy record (Cloud), a row the Mac has not taken in (Cloud), a row under a waiting Cloud replace or forget (Cloud), an item that would leave more than 200 rows waiting (Cloud).
- An item across scopes; `combine` across types; a `retire` that is a restored copy.
- `combine`: a number that is in no source, compared as whole tokens after NFKC with invisible characters removed. Digits stay one token unless a letter, or one of `, ; . : ! ?` followed by a space or a new line, stands between them, and a sign before a number is part of it, so nothing makes 1500 from "1" and "500"; whitespace only; the same text as one source by `saveNormalForm` (use keep one); over the shared entry limit in a Shared scope. On the Mac under return masking at any tier, because the app saw masked text.
- An item that changes a user-confirmed memory (keeping one does not count), unless it is the only item in the call. A Cloud record seals whether it was alone.
- An item that would take the day past 200 memories changed (retired, set aside or combined away). Device day, counted on the Mac for both routes.

Masking tier 2 on the Mac refuses the call, like other writes that carry the user's words.

Each item runs in one transaction on the Mac: checks, writes, one change row. The vault is saved once at the end. The reply lists each item with applied or why not, the ids, the change id, and one line on undo.

## 5. What an apply writes on the Mac

- Set aside: for each row, the existing archive step (a new row with the archive mark, `by: "chat"`, and the old row points to it). Search on the device and the connector skips it, and since 2026-12-14 so does `memory_list` without an id: the new row is dated now, so a first real cleanup put 62 old notes at the top of the list. Reading by id, the Memories page and exports still have it.
- Keep one: `markReplaced(retired, keep)` for each.
- Combine: one new memory (scope and type of the sources, source the app, unconfirmed, confidence 0.9), then `markReplaced(source, new)` for each.

A waiting ADR 0092 question about a row the item changes is closed as changed: the user has just answered in chat, and a Yes on an old card would act on a different memory. Its id is kept in the change row and Undo opens it again.

One change row is appended: id, time, kind, scope, app, `said`, `reason`, the id pairs written, the questions closed, the Cloud record where there is one, and later `undone_at`, `undone_by` (`chat` or `owner`) and `undone_said`. No memory text.

## 6. The Cloud route

Modelled on ADR 0092 D5.

- Connector `memory_tidy_apply` checks what it can (section 4) and stores one record per item in `shared_answers` with origin `tidy`: id, origin and time in the clear; scope, item, text hashes, words, reason, text, app, a random row id for a combined text, and time in the ciphertext. At most 100 tidy records wait per account, counted apart from answers; undos may go to 200, and an undo of a cleanup that waits to 300, so a full queue can still be emptied. A pushed row that will not open is left out of the check on which saves an older device is sent. No new table or column: origin is text.
- Every read on the connector that shows or fetches a memory applies the waiting records: rows retired or combined away are hidden, rows set aside carry the archive flag, and a combined text shows as one row with its random id. That row can be read and fetched; it cannot be forgotten, replaced, resolved or tidied until the Mac has taken it in.
- A record counts in that view only while every row it names is there, unforgotten, with the recorded text. Otherwise the plain rows show: a forgotten source takes the combined text with it, and after the Mac's push the pushed rows speak for themselves.
- `GET /client/pending?v=5` adds `tidies`. Versions 1 to 4 never see one and cannot settle one. A record about an unshared collection, or that no longer reads, is dropped.
- The Mac asks for v5, and after additions, replaces and answers takes in each record in order: maps ids as answers do, follows a row through its own edits, confirmations and marks only, never into a memory that replaced it, and only when the text is the recorded text, re-checks every section 4 rule against its own rows, requires the scope still Shared and shared before the record was made, applies it, and writes a change row, refused ones included (with the reason, listed on the Mac). A record past the daily cap stays on the connector until the next day and Sync now says so. Taken-in records are known by their id in the change list, so a lost acknowledgement cannot apply one twice.
- A Cloud forget waiting on a row a cleanup touched is still asked, also after an Undo. It reaches that memory under every id a cleanup gave it, and every combined text made from it, step after step. A yes undoes those combines, newest first, so the other memories in them come back, then forgets the memory and the combined texts, in history too. The question names a live combined text it removes; that question is asked on the Mac, not the phone. A combined text the user edited or confirmed stays. Each yes is worked out again when it is applied, so two yeses about one memory settle both.
- The pull never folds a saved text into a memory that is set aside, or that a record in the same pull takes away: it is added as a new memory.
- Acknowledged (`tidies` in `POST /client/ack`) only after the connector push that shows the result, not before it as answers are. A failed push leaves the records, and the Cloud view stays as the user left it.
- Outcomes are applied, refused, or deferred by the cap. Nothing lands on any list waiting for the user's yes.
- The phone's pull is additions only and does not ask for v5.
- The Mac pulls only at Sync now (or the command line). There is no background pull, by Jay's choice (ADR 0096). Until then the vault, the phone and Mac apps have the old rows.
- Connector `memory_tidy_undo {records, said}`: each stores an undo record for that record id; the record is never withdrawn, because the Mac may already have applied it. A forget of a memory a waiting record names ends that record, here and at the next pull, and the reply says so. The Cloud view drops both at once. The Mac takes both in order: applied then undone, or neither when the first was deferred. An undo record names its collection when the record is still here; the Mac requires the change's own collection to be Shared, whatever the record says. A record the Mac does not know is settled with nothing done. An Undo the Mac cannot do is listed with its reason, once for each change and reason.

## 7. Undo

`memory_tidy_undo {changes, said}` on the Mac (changes whose scope is in the grant), the Cloud route above, or the Undo button in the Mac app. Any order, each change inside one transaction:

- Set aside: if the set-aside row is unchanged, the original's replaced mark is cleared and the set-aside row points to the original: id and dates come back. If it was edited or confirmed since, the newest version loses the archive mark and keeps its text. If the user moved it to another collection, only the user's own button follows it there; an app's undo, on either route, leaves it.
- Keep one and combine: each retired row's replaced mark is cleared while it still names the survivor. For combine the combined memory, if live and unchanged, is marked replaced by the first of them; if it was edited since, it stays, and the reply says both are there.
- Undoing an ADR 0092 answer is refused while a cleanup still replaces the memory it marked; undo the cleanup first.
- If the survivor was forgotten since, the retired rows still come back; the forgotten one stays forgotten.

A row forgotten since stays forgotten and the rest come back; if none can come back it refuses. A row replaced again since is left alone. A second undo says it was already undone. Clearing replaced marks touches only columns outside the entry hash, so the chain verifies. Undo does not give back the day's count.

## 8. Storage

Two keys in `vault_meta`: `tidy_changes` (newest 1,000) and `tidy_day` (day and count). Older builds ignore unknown keys and vault sync carries them, as with `forgotten_connector_ids`. An unreadable `tidy_changes` reads as empty; a present and unreadable `tidy_day` counts as the cap reached for today and is rewritten, so it recovers the next day. Changes appear in the export as `tidy`.

## 9. The Mac list

Review in the Mac app gains a block, "Cleanup in chat", above the existing two: each change newest first, with the app's name as a safe value, "reported you said" and the words, a plain sentence of what was done, the memories (current text, in labelled boxes) and Undo with a confirm box. API under `/api/tidy/`: `GET list`, `POST undo {change}`; token and unlock gated like the rest. Text is set with `textContent`; buttons at least 44 px, type at least 11 px, dialogs trap focus.

## 10. Shared collections and sync

- The connector push compares entry ids and hashes: a set-aside row is a new id with the archive flag, a retired row leaves, a combined row arrives.
- A cloud replace waiting on a row a Mac app retires is dropped at the next pull as today (KNOWN-LIMITS).
- Two devices applying before they sync: whole-file vault sync keeps one (existing limit).

## 11. Limits stated in KNOWN-LIMITS

The number check does not see two numbers swapped. An item alone in its call may still hold several confirmed memories. A memory set aside by a Mac app while a Cloud forget waits shows to Cloud apps again until Sync now asks. Waiting and deferred Cloud records are not on the Mac list until taken in. A change undone by the owner may be proposed again. The app is the only witness to the yes, and the connector to a Cloud app's. Retired and set-aside text stays in history and exports, also after the survivor is forgotten. The digit check reads digits, not number words or the unit after them, and takes "1, 500" as two numbers; lookalike separators, "1e500" and digits inside symbols get past it. A Mac clock running fast can refuse a cleanup made right after sharing. App names are self-reported. A Cloud app's cleanup reaches the vault at Sync now; private collections can be tidied only from an app on the Mac. The phone does not show the list. The change list keeps 1,000.

## 12. Order and acceptance test

Two pull requests, as ADR 0092 shipped: first the Mac (core, MCP tools, the take-in, the Mac list), then the connector (tools, reads, v5). The connector part deploys on merge; it changes no table.

`e2e/tidies-itself.test.ts`, on a throwaway vault, with real MCP clients and the real local web API, and, for case 5 and the v4 and lost-acknowledgement lines, `apps/connector-server/test/adr0093-tidies-itself.test.ts` with the real connector app over HTTP, on memory storage and on Postgres. A read-only verifier then drives the Mac list on a vault with the same fictional changes in the in-app browser. The cases, shaped on a real vault's mess:

1. Two "Decisions archive" notes in a Shared project collection outrank a fact. Scan flags them; a search is unchanged. Apply set aside; the fact is first and neither archive is returned. Undo in chat; both back with their first ids.
2. A wrong imported year against a newer one. Keep one; search returns only the right year.
3. Nine near-identical build notes. Scan lists them side by side; combine eight into one, set aside one; search returns the combined one. The same combine with an invented number is refused.
4. Two exact repeats. Scan flags `repeat_of`; keep one, then undo from the Mac app.
5. A Cloud client does 1 to 3 on a Shared collection: its next search shows the result at once; the Mac's pull applies it with no question; the push leaves the connector showing the same; undo works before and after the pull; nothing waits on the phone list or the Mac's needs-yes list.

And: apply refuses an edited memory, a scoped app outside its grant (same words as a missing id), a confirmed memory beside another item, the 201st memory; `check` changes nothing; a v4 device never sees a record; a take-in repeated after a lost acknowledgement applies once; nothing is ever forgotten (row and forgotten counts checked); export holds every row and the list; the hash chain verifies; schema version is still 0.5.

## 13. Not verified here

- The hosted connector; only its code on throwaway storage.
- Whether agents suggest good cleanups, and whether hosts wait for the user. The supervised first pass measures that.

## Review log

First review, 2026-11-30, fresh eyes, on commit 1478b1f: NOT CLEARED, one kill shot, twelve wounds. Every attack ran on throwaway vaults; scripts are kept with the evidence.

| Finding | Fix in this version |
|---|---|
| Kill shot: a live id can hold older text on the connector, so a Cloud apply retired the user's correction | Sealed text hash per id, compared on the Mac (sections 4, 6) |
| Cut before mask leaked half numbers | Mask, then cut (3) |
| A Cloud undo withdrew a record the Mac had already applied | Undo is its own record, nothing withdrawn (6) |
| Forgetting the survivor lost Undo | Undo restores the retired rows anyway (7) |
| Set aside was one-way after an edit or confirm | Undo drops the mark from the newest version (7) |
| A waiting Cloud forget was settled unasked | The pull follows tidy changes (6); one window listed (11) |
| A combined text outlived a forgotten source in the cloud | The view needs every source (6) |
| Waiting 0092 answers: Yes threw, or acted on a different memory | Closed as changed, reopened by Undo (5) |
| The number check let recomposed numbers through | Whole tokens; a swap is a stated limit (4, 11) |
| 2,000 rows could vanish from the cloud at once | 200 waiting rows (4) |
| The acknowledgement landed before the push | After it (6) |
| A record survived unshare and re-share | Must be newer than the sharing (6) |
| A Cloud item naming an answered memory was refused | Follow the id when the text is the same (6) |

Notes taken: one record per item, one scope per item, random ids for combined rows, cursor survives a retired row, `tidy_day` recovers, storage maps its own origin. The one recheck runs on the built code.

Recheck, 2026-11-30, on the built code (0155b1b): NOT CLEARED. Eight of the thirteen findings are closed; the kill shot is. Scripts and output are kept with the evidence. Open:

| Finding | Where |
|---|---|
| Kill shot, introduced by a fix: undo of a set aside follows the copy into a collection the app has no grant for, and rewrites that row. No text is shown or lost | Mac and Cloud |
| W1: 20 parallel Cloud applies on slow storage get past the 200-row cap (2,000 rows hidden) | Cloud |
| W2: saving a text again after it was set aside, or while a cleanup of it waits, is folded into the old row; one form loses the save | Mac pull and Cloud |
| W3: a cleanup cancelled by a Cloud forget comes back when the user says no to the forget on the phone | Cloud |
| W4: the pull can follow a retired memory into an identical twin nobody named | Mac pull |
| W5: the reply says "cancelled" when the Mac had already applied it and its push failed | Cloud |
| W6: "1" and "500" still join into 1500 with other separators or invisible characters | Both |
| W7: a record from before an unshare shows again to Cloud apps after a re-share, until Sync now | Cloud |

Scar tissue offered: a Mac clock running fast can refuse a cleanup made right after sharing.

## 14. The revision after the recheck

Jay, 2026-11-30: "Fix both." The open findings shared one gap: what a waiting record means once something around it changes. The rule: **a record acts only on the exact memories named, and any later act on one of them ends it, on the connector and on the Mac alike.** Built:

1. Grant: an app's Undo, on either route, writes a row only while it is in the change's own collection. A question it reopens must have both memories there too. (Kill shot)
2. Identity: the pull, Undo and the forget plan follow a row only through its own edits, confirmations and marks. (W4)
3. Forget: a Cloud forget deletes every waiting record that names the memory, after a lock that waits out any save in flight, and a record cannot be saved while a forget of a memory it names waits. The reply says the cleanup is cancelled if the Mac has not taken it in, and is on the Mac's list if it has. A yes to the forget undoes a combine that held the memory first. (W3, W5)
4. Saves: the pull never folds a save into a set-aside memory or one a record takes away, and the connector never calls a save a repeat of a combined text that has not reached the vault. A device that does not take cleanups in (the phone, an older Mac) is not sent such a save. (W2)
5. Cap: the record id starts with the number of memories it changes, and the insert checks the sum under the account's lock. An undone record keeps its place until the Mac settles it. (W1)
6. Sharing: unsharing hides the collection's waiting records at once, and the next pull, upload or report deletes them, never with a key opened for the unshare (ADR 0099). An upload deletes them before it can share the collection again. No apply record can be saved while it is unshared, and an undo that names no collection carries none of the words said. (W7)
7. Numbers: section 4. (W6)

Also: a refused record stores at most 40 characters of a number and 256 of a collection name; a Cloud undo of a record this connector does not hold is reported as recorded, not undone. Any Cloud app may undo any Cloud record.

Fresh review of both parts, 2026-11-30, on 9020048: CLEARED WITH WOUNDS, no kill shot, unverified against the hosted connector. Scripts and output are kept with the evidence. Open:

| Finding | Where |
|---|---|
| F1: a yes to a Cloud forget leaves the words live when the combine holding them was itself combined or set aside since | Mac pull |
| F2: Undo drops a Cloud forget that names a set-aside copy or a combined text, after the app said it will not come back | Mac pull |
| F3: a yes to forgets of both a memory and its set-aside copy stops that Sync now with an error, and nothing in it is saved | Mac pull |
| F4: undoing an older answer after a keep-one takes the owner's confirmation off the survivor, and a later Undo brings the old mark back | Mac |
| F5: a Cloud Undo the Mac cannot do is dropped with no line on the list | Mac pull |
| F6: a Cloud forget fails, instead of being queued, when another row on the connector cannot be opened | Cloud |

Scar tissue offered: after a yes to a forget, an undone combined text stays in history and exports; the number check passes lookalike separators, "1e500" and circled digits; a Mac clock running fast can refuse a cleanup made right after sharing.

Jay, 2026-11-30: "Fix 6." Built: F1 to F3 with one rule, `forgetReach` (section 6), which also erases the combined text from history; F4 by refusing (section 7); F5 by a listed line (section 6); F6 by queueing the forget before anything else is opened. The recheck is next.

Recheck of that round, 2026-11-30, on f11ff36: CLEARED WITH WOUNDS, no kill shot, unverified against the hosted connector. F1 and F3 to F6 are closed; F2 is closed except for R1. Open:

| Finding | Where |
|---|---|
| R1: a Cloud forget of a set-aside copy the user had confirmed or edited is dropped by Undo without asking | Mac pull |
| R2: a yes to a forget leaves a set-aside copy the user moved to another collection, and counts it as forgotten (this round) | Mac pull |
| R3: a yes can erase a second combined text made from the memory that the question did not name; its other memories come back (this round) | Mac pull |

Noted, as before this round: a memory a removed combined text had replaced stays hidden until that cleanup is undone in Review; the question does not say which memories come back when the combined text was already replaced or confirmed.

Accepted, Jay, 2026-11-30: asked to reply "Accept three", he wrote "Except three.", then "accept". It covers R1 to R3, the cleanup section of KNOWN-LIMITS as it stood on 54223ef, and ADR 0093. It does not cover the Cloud part opening the account key on `DELETE /client/scope`, which ADR 0020 D5 does not list. That waits for its own decision record.
