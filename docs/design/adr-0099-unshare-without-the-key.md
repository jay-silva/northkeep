# Design record: ADR 0099, unshare without the key

Status: Proposed 2026-11-30. Nothing is built. Code references are to main at ad259b5, under `apps/connector-server/src` unless named. Facts marked (0098) were measured for ADR 0098 (`claude/unshare-deletes-answers-adr`, PR 114) and are not re-run here.

## 1. What happens to each thing on an unshare

| Thing | Paid | Not paying |
|---|---|---|
| The collection's memories, queued replacements | deleted at once, as today | deleted at once, as today |
| Answered-pairs record | deleted if something was really unshared | the same |
| Sealed reports about it (answers; cleanups with PR 113) | hidden at once; deleted at the next pull or push | all the account's reports deleted if something was really unshared |
| Sealed reports about other collections | kept | deleted |
| Queued forgets, the unshared name and time, the request log | kept, as today | kept, as today |

"Really unshared" (0098, W1): a row was deleted, or a new tombstone was written for a collection that has a counter row in `scope_seq`. A repeat, or a name never shared, deletes nothing.

"Not paying" is `isEntitled` false after `stampEntitlement` (`create-server.ts`): no allowlist entry and no proof in the last seven days (`ENTITLEMENT_GRACE_MS`). With the gate off nobody is lapsed.

## 2. The unshare statement

`unshareScope` (`neon-storage.ts`) is one statement of CTEs. Two are added: a delete of the `vault` origin row of `shared_answers`, and, when `paid` is false, a delete of every other origin this build knows (`connector`, and `tidy` with PR 113). Both are conditioned on "really unshared". No lock is added. The in-memory store matches.

## 3. Hiding

Whatever shows a waiting report, or counts one, leaves out collections with a tombstone: the pull (today), `answerStates` and `memory_resolve` (`mcp.ts`), and PR 113's view. They open with a key their own request already holds.

## 4. The sweep

After a pull or push has opened its key, and before a push can clear a tombstone, it reads the sealed records and the tombstones in one statement, opens each known record and deletes by id and exact sealed bytes: a record about a tombstoned collection, a malformed one, and one that will not open under a key that opens. Unknown origins and prefixes are left. The key is opened after the records are read (0098, section 5: opening first can delete a good record sealed under a newer key).

A push naming a tombstoned collection sweeps first, so a re-share cannot bring an old report back. A push that fails after its sweep has only deleted what the unshare already promised. Any pull version sweeps, so a phone does it too.

## 5. Races, accepted

- An app's answer or save that passed its check before the unshare and lands after it: hidden by the tombstone, and swept or dropped at the next sync (ADR 0050 D3). ADR 0098 blocked it at the write; here the promise is the next sync, so it is not needed.
- The same, overtaken by a deliberate re-share: lands in the newly shared collection. ADR 0098 accepted this too.
- A push racing an unshare stores the answered-pairs record after it. The device's next push replaces it; where nothing is shared any more the device does not push, and the record stays until the account is wiped or deletion is asked for. It holds no words.
- On a not-paying account an app call that passed the payment gate just before it lapsed can store a report after the unshare. It goes at the next unshare or the wipe.

## 6. Who is called lapsed

Today no client sends proof with an unshare (`packages/sync/src/connector-client.ts` `unshareScope`). A paying Mac quiet for eight days whose first action is an unshare would be taken for lapsed, and D4 would delete its waiting reports about other collections. D5 sends the proof the other requests send. An older Mac, or a device that cannot reach the sync server, can still meet it: what is lost is reports not yet pulled, never a memory in the vault.

## 7. What is different from ADR 0098

Gone: the key at unshare, the opener, the account lock in unshare, push and saves, the retry, the Neon check of that lock (its test 19). Kept: one read of records and tombstones, delete by exact bytes, dropping one bad record, the answered-pairs rule. Given up: deletion at the moment of unshare on a paid account, and waiting reports about other collections on a lapsed one.

## 8. Draft privacy wording (not adopted; Jay approves it with the code)

"Unshare a scope and we delete its memories from the connector immediately, whether or not your subscription is active. Answers and cleanups that apps reported about it are hidden immediately and deleted the next time your Mac or iPhone syncs with the connector. After your subscription ends, unsharing a scope deletes every report apps filed on your account at once."

## 9. Acceptance tests

Run on the in-memory store and PGlite, through the HTTP routes.

1. Paid: an answer about harbor and one about boats wait. Unshare harbor: the key helper is never called (a spy fails the test), harbor's memories are gone, the pairs record is gone, the harbor answer is not served by any tool or pull, the boats answer is.
2. The next pull at v1, v2, v3 and v4 deletes the harbor record from storage and keeps boats.
3. Instead of a pull: a push, and a re-share of harbor. The harbor record is gone and never served.
4. Not paying: unshare harbor deletes both answers and the pairs record. A repeat, and a name never shared, delete nothing.
5. A paid account past its grace whose unshare carries valid proof is treated as paid; each client's unshare sends it.
6. A re-share and a new answer forced into every gap of a pull and a push: no new answer lost, no old one served.
7. One record that will not open: the pull answers 200, serves the rest and deletes it. A key that will not open: 409, nothing deleted.
8. An unknown origin and an unknown prefix survive all of the above.
9. With PR 113: the same for a cleanup and an undo.
