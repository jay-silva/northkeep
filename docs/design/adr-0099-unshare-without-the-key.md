# Design record: ADR 0099, unshare without the key

Status: Proposed 2026-11-30, third draft. Nothing is built. Code references are to main at ad259b5, under `apps/connector-server/src` unless named. Facts marked (0098) were measured for ADR 0098 (`claude/unshare-deletes-answers-adr`, PR 114) and are not re-run here.

## 1. What happens to each thing on an unshare

| Thing | Something is still shared | Nothing is left shared |
|---|---|---|
| The collection's memories, queued replacements | deleted at once, as today | deleted at once, as today |
| Sealed reports about it (answers; cleanups with PR 113) | hidden at once; deleted by the next request in section 4 | deleted at once |
| Sealed reports about other collections | kept | there are none to keep |
| Answered-pairs record | kept; the next Mac push rewrites it | kept; the next Mac push rewrites it |
| Queued forgets, the unshared name and time, the request log | kept, as today | kept, as today |

Who pays changes nothing here. The payment check is built to fail closed for access; used to decide a deletion it fails open (review of the first draft, section 7).

## 2. "Nothing left shared"

Decided inside the unshare statement, after its own delete and tombstone: no `shared_entries` row is left for the account in any collection other than the one being unshared and those with a tombstone. Counters (`scope_seq`) are not read: a refused project call makes one, and nothing on a device can remove it. A stray row in an unshared collection does not count either.

A collection shared but with no row stored does not count as shared. An answer or cleanup about it names memories that are gone, so nothing is lost. A row waiting for a device does count, so an app's first saves into an empty collection keep its reports.

The limit of this: a row no device takes in (a project an app made, held for review) counts as shared. While it waits, unsharing the rest hides the reports but does not delete them. Discarding that project, or the wipe, ends it.

The statement deletes the report origins this build knows (`connector`, and `tidy` with PR 113), never the pairs record (`vault`). The check runs on every unshare, so a repeat of one clears what an earlier one could not. The in-memory store matches. CTEs in one statement see the snapshot from before it, so the check excludes the collection being unshared by name rather than reading its own writes.

## 3. Hiding

Whatever shows a waiting report leaves out collections with a tombstone: the pull (today), `answerStates` and `memory_resolve` (`mcp.ts`), and PR 113's view. They open with a key their own request already holds. The limit on waiting reports counts stored records, hidden ones too, so a request that files a report runs the sweep first and then counts.

## 4. The sweep

Three requests run it, after opening the key for their own work:

- a pull at `?v=4` or above (the Mac);
- a push from any device, before it can clear a tombstone, so a re-share cannot bring an old report back;
- `memory_resolve`, and PR 113's apply and undo, before filing.

Each reads the sealed records and the tombstones in one statement, then opens each known record and deletes by id and exact sealed bytes: one about a tombstoned collection, a malformed one, and one that will not open under a key that opens. `listAnswers` reports every unknown origin as `connector` today (`neon-storage.ts`), so it must keep the real origin first. The key is opened after the records are read (0098, section 5: opening first can delete a good record sealed under a newer key). A pull at v1 to v3 (the phone) runs no sweep and opens no key it does not open today, so an account whose key will not open keeps its forgets flowing.

## 5. Races, accepted

- An app's answer or save that passed its check before the unshare and lands after it: hidden by the tombstone, and deleted at the next sync (ADR 0050 D3). ADR 0098 blocked it at the write; here the promise is the next sync.
- The same, overtaken by a deliberate re-share: lands in the newly shared collection. ADR 0098 accepted this too.
- A push from a device whose clock is ahead can clear a tombstone written after its sweep (ADR 0038's skew limit). The old report then shows again.
- A report that lands after "nothing left shared" deleted the rest: hidden until a Mac pull. Automatic sync stops when nothing is shared, so it can wait for the next share, or the wipe.
- A collection with no memories gets no tombstone past 1,000 of them, when its name is over 1,024 bytes, or on an account that has never paid and does not pay now (the guard from ADR 0050). Reports about it are not hidden. They are deleted once nothing is left shared.
- Two devices that unshare the last two collections at the same instant each see the other's as shared. The reports are hidden and stay until any later unshare or sync. PGlite has one connection and cannot show this; it was measured on Postgres 17.

## 6. What stays until something else happens

| State | Hidden reports go when |
|---|---|
| Paying, something still shared | the Mac syncs, any device pushes, or an app files a report |
| Paying, nothing shared | already gone (section 2), unless an app's own project is waiting for review |
| Not paying, something still shared | it unshares the rest, pays again and syncs, is wiped, or asks |
| Not paying, nothing shared | already gone, with the same exception |

ADR 0100 (proposed) is what puts an end date on the third row. Until it is live the policy says "or ask us".

## 7. Review log

First draft, fresh adversarial review, 2026-11-30, at 82bc19e: NOT CLEARED. Kill shot: deleting every report when `isEntitled` is false deleted a paying account's reports about shared collections when the payment store failed, the proof was held by another account, the gate's secret was missing, or the proof was simply not sent (as every client does today). Six wounds: reports left after a lapse with no way to remove them; none of the syncs the text relied on after the last unshare; the payment proof was a new call to the sync server; it re-opened service to apps for seven days; hidden reports used up the waiting limit; the dropped answered-pairs record was never restored by a phone push. Closed here: no payment decision and no proof (D1), the "nothing left shared" rule (D4), keeping the pairs record (D5), the sweep before filing (D3). The third row of section 6 is what remains of the first wound.

Second draft, fresh adversarial review, 2026-11-30, at 45fd809: CLEARED WITH WOUNDS. W1: a counter from a refused project call, a held project, or a stray row made "unshare everything" delete nothing, though the text promised it. W2: deleting the pairs record on the last unshare was not undone by the next sync after a phone re-share. Closed here: rows decide, counters do not, unshared collections' rows do not count, and the held project is stated (section 2, 6, 9); the pairs record is never deleted (D5). Its two scars are in section 5. From its notes: a push whose sweep fails on storage fails before it clears a tombstone; a pull at v1 to v3 runs no sweep even when it opens the key; a record of a known kind whose shape is not understood counts as malformed.

## 8. What is different from ADR 0098

Gone: the key at unshare, the opener, the account lock in unshare, push and saves, the retry, the Neon check of that lock (its test 19). Kept: one read of records and tombstones, delete by exact bytes, dropping one bad record. Given up: deletion at the moment of unshare when something else is still shared.

## 9. Draft privacy wording (not adopted; Jay approves it with the code)

"Unshare a scope and we delete its memories from the connector immediately, whether or not your subscription is active. Answers and cleanups that apps reported about it are hidden immediately, and deleted the next time your Mac syncs, any of your devices uploads, or an app reports something new. Unshare everything and they are all deleted immediately, unless a project an app created is still waiting for your review. After your subscription ends your devices cannot sync, so hidden reports stay until you unshare everything or ask us. A list of which pairs of memories you have answered, with none of their words, stays until your Mac next uploads or you ask us."

## 10. Acceptance tests

Run on the in-memory store and PGlite, through the HTTP routes.

1. An answer about harbor and one about boats wait, both shared, paid and lapsed. Unshare harbor: the key helper is never called (a spy fails the test), harbor's memories are gone, no tool or pull serves the harbor answer, the boats answer is served to a paid account, and nothing about boats is deleted.
2. The same with the payment secret missing, the payment store failing, and the stamp failing: nothing about boats is deleted.
3. The next v4 pull, a push, a re-share push, and a memory_resolve about boats each delete the harbor record and keep boats. v1 to v3 pulls open no key and delete nothing.
4. Unshare the last shared collection: every report goes and the pairs record stays, paid and lapsed. The same after a refused project call, after a row lands late in an unshared collection, and with an empty collection still shared. A waiting row in a shared collection, or a held project, keeps the reports, hidden.
5. A phone push after an unshare leaves the pairs record as it was. A phone unsharing and re-sharing everything does too.
6. Hidden reports at the limit do not stop a new report about a shared collection.
7. A re-share and a new answer forced into every gap of a pull, a push and a memory_resolve: no new answer lost. An unshare forced into the same gaps: no answer about it served after, except section 5's clock case.
8. One record that will not open: the pull answers 200, serves the rest and deletes it. A key that will not open: 409, nothing deleted.
9. An unknown origin and an unknown prefix survive all of the above.
10. With PR 113: the same for a cleanup and an undo.
