# Design record: ADR 0098, unshare deletes what apps reported

Status: Superseded 2026-11-30 before acceptance; a design that opens no key at unshare was chosen instead, in its own record. Proposed 2026-11-30. Adversarial review rounds 1 to 3: CLEARED WITH WOUNDS; revised after 1 and 2 (section 17). Round 3 left no open design defect and stays below CLEARED because no real Neon server has been used (test 19). Nothing is built.

Full record behind [ADR 0098](../../SPEC/decisions/0098-unshare-deletes-answers.md). Code references are to main at d486a77 and, where marked "PR 113", to draft pull request 113 at 204d35d. Connector paths are under `apps/connector-server/src`. Line numbers drift; the names are the anchor. Examples are fictional. "Executed" means it was run on the in-memory store, PGlite or a throwaway Postgres 16.15 for this record; section 16 lists every run and what was not run.

Jay accepted this work on 2026-11-30: "Fix the code, then keep the promise." Option A of the options note (unlock, match, delete) was the starting point. Where this record departs from it, it says so.

## 1. In one screen

- Unshare joins the short list of requests that may open the account key, paid or lapsed, only when there is something sealed to look at.
- It opens the key with a function that holds no database handle, so it cannot create, rotate or re-lock a key. The helper used everywhere else can do all of that, and was shown doing it on this path.
- Memories go first, in one transaction that also takes the account's lock, writes the tombstone, and drops the answered-pairs record if something was really unshared. Its last step reads the sealed records and the tombstones together. What goes afterwards is what that read returned, named by its exact bytes, so nothing an app files later can be taken. A key that will not open never fails the unshare.
- A record nobody can open is deleted. If a key is stored but this server cannot open it, the records are kept, hidden, counted in the reply, and deleted by the next request that opens the key. A record of a kind this build does not know is left and counted.
- One guard closes the race: whatever an app files is stored only after taking the same lock and finding no tombstone. A push takes the same lock and stores its answered pairs inside its own transaction, so they land exactly when its memories do.
- Answers that unshares left before this code are cleared by the same sweep and covered by the same sentence. There is no clean-up pass.
- Draft ADR 0093's cleanups use the same four pieces. One rule, not two.
- The one place the promise is not absolute is a stored key this server cannot open. That is the hardest open question (section 11).

## 2. What unshare leaves today

`DELETE /client/scope/:scope` (`create-server.ts:945-985`) calls `unshareScope` (`neon-storage.ts:660-695`), one statement that deletes the collection's rows and queued replacements, bumps its counter and writes a tombstone. It does not touch `shared_answers` (`neon-storage.ts:171-180`).

Executed on main:

| Run | Result |
|---|---|
| E1 | A lapsed unshare answers 200 `deleted: 2`. The reported answer and the answered-pairs record both stay. The only route that could clear the answer (`/client/pending?v=4`, gated at `create-server.ts:1011-1016`) answers 402, so they stay for good. |
| E2 | One answer that will not open makes every `?v=4` pull answer 409, and `memory_resolve` refuses too (`mcp.ts:919`). The record is never removed. |
| E3 | An unshare between `memory_resolve`'s checks and its writes: the answer is recorded, and its "neither" fact lands as a memory, after the unshare. The fact is written first (`mcp.ts:936`), the answer second (`mcp.ts:957`). |
| E3b | An ordinary `memory_remember` in the same gap also lands. ADR 0050 D3 hides it and the next pull drops it. |
| E11 | An unshare during a push: the push then stores the answered-pairs record again (`create-server.ts:931` runs after the push transaction). |

If the unshared collection was the last one, the device stops pushing (`packages/sync/src/connector-push.ts:181`), so the answered-pairs record is never replaced.

The promises this breaks: `legal/PRIVACY.md` ("unshare a scope and we delete its rows from the connector immediately, whether or not your subscription is active"), `legal/TERMS.md` ("deletes its content from the connector server"), `SPEC/security-model.md:187`.

## 3. Which requests may open the key, and why unshare joins

ADR 0020 D5 lists them. What the code does on main:

| Request | Where | Opens with | Can write the key |
|---|---|---|---|
| `/pair/start` | `create-server.ts:513` | connector token | creates, re-locks |
| `/consent` | `create-server.ts:632` | pairing code | wraps it for the code's token chain |
| `/token` | `provider.ts:262, 297` | auth code, refresh token | wraps it for the new tokens |
| `/mcp` | `create-server.ts:703` | access token | no |
| `PUT /client/entries` | `create-server.ts:871` | connector token | creates, re-locks |
| `GET /client/pending` | `create-server.ts:1049, 1114` | connector token | creates, re-locks |
| reviewer sample seed (operator only) | `reviewer-seed.ts:111-121` | connector token | creates, re-locks; **missing from D5's list** |
| `DELETE /client/scope` | not today | connector token | **must not** |

The design record for ADR 0020 says this route is "metadata-only" and never needs a key (`docs/design/adr-0020-connector-encryption-at-rest.md:118-121`). That was true until ADR 0092 put sealed records about a collection in a table that does not name it.

Why it joins: the credential already arrives with the request (`bearerAccount`), it is the same credential that opens these records at the owner's next pull, and nothing is served from them. The bound is that the key is opened only when the account holds at least one sealed record that is not the answered-pairs record.

**Text to add to ADR 0020 D5:** "`DELETE /client/scope` may open the DEK to find sealed records about the collection being unshared, only when such records may exist, and never creates, re-locks or re-wraps it (ADR 0098). The operator-only reviewer seed also opens it."

**Text to add to ADR 0061 D1:** "Such a route may open the caller's own key to find what to delete. It never serves, stores, creates or re-locks anything with it, and returns only counts (ADR 0098)."

ADR 0061's rule otherwise still holds: the effect is limited to deleting the caller's data, the reply is counts, and nothing new can be stored or served. "Needs only bearer ownership" stays true of who may call it; it stops being true that the route needs no key, which is why the text must change.

## 4. Open-only access

`resolveAccountDek` (`create-server.ts:276-291`) re-locks under the current pepper when the wrap opened under the previous one (line 284) and generates and stores a key when there is none (lines 287-290). A caller cannot ask it not to.

New, in its own module, taking no storage:

`openAccountKey(wrap, connectorToken, currentPepper, previousPepper): key or null`

It tries the current then the previous pepper (`unwrapDekRotating`), returns null on `ConnectorCryptoError`, and lets any other error through. It does not import the functions that generate or wrap a key. The sweep is handed the records (section 5), and its storage parameter is typed with two methods only: read the wrap, and delete records named by id and exact sealed bytes. Inside the sweep, calling a method that writes a key is then a type error. The type does not stop a caller passing the whole storage object (TypeScript checks shape), so it is not the proof: the import check (test 3) and the trigger test below are.

The wrap is authenticated, so a wrong key cannot come back as a success: a key that opens is the account's key.

**The test that fails if it could write.** A database trigger raises on any change of `connector_accounts.dek_wrap`; the test unshares with the wrap under the previous pepper, missing, unopenable and malformed, and compares every wrap column before and after. Executed on a throwaway prototype: green. Executed again with one line changed to call `resolveAccountDek`: red twice (500 "key written" for the previous pepper and for the missing wrap).

## 5. Order

1. Bearer, name checks, entitlement stamp and the unknown-account answer, unchanged.
2. One transaction of four statements: take `shared_answers:<account>`; bump the collection's counter (section 8 says why on its own and here); delete the collection's rows and queued replacements, write the tombstone, and delete the answered-pairs record **only if a row was deleted, or a new tombstone was written for a collection that has a counter** (one that was once pushed); then **read the sealed records and the tombstones in one statement**. It rolls back whole, so the route runs it again once if Postgres reports a deadlock (40P01); a second one is a 500, as today.
3. The audit row, on today's condition.
4. No known sealed record in that read: done, and the key is never touched.
5. Read the wrap. Open it.
6. Delete what section 6 says out of that read, each record named by its id and its exact sealed bytes. The collection being unshared counts as unshared whether or not a tombstone could be written for it. On the lapsed path, if step 3 wrote no audit row and something was deleted here, write one.
7. Reply `{ ok, scope, deleted, answers_deleted, answers_left }`. These are the names to build; the prototype used other ones.

Why in this order:

- **The lock comes before the delete.** Executed on Postgres: with delete first and lock after, which is PR 113's order, a fact row written with its answer outlives the unshare (R4). With the lock first it does not (R2).
- **One read, one moment, under the lock.** Below.
- **Read, then open.** If the key were opened first and the account's key were then reset and replaced (ADR 0074, draft), a good answer sealed under the new key would look unopenable and be deleted. Reading first means every record read is no newer than the key opened after it. Executed with a stand-in for that reset in each gap of an unshare: the readable answer stays, 0 wrong of 10. `/client/pending` opens first today (`create-server.ts:1114`) and must be turned round when it starts deleting what will not open.
- **A database error in 5 or 6** answers 5xx. The rows are already gone and the tombstone stands; the device keeps its mark and retries, and the retry finishes (executed, P9).

**One read, one moment** (round 2, K1). The first two drafts read the tombstones and then listed the records. Round 2 broke that: harbor is re-shared and an app answers a harbor pair between the two reads of an unshare of boats, and the new answer is deleted after the app was told "Recorded". The same order is in the pull on main today (tombstones at `create-server.ts:1023`, answers at 1115). Swapping the two reads, the fix round 2 suggested, was run and is not enough.

Every order was run the same way: the route as a whole, with the re-share and the new answer forced into each gap before and after each storage call it makes, on the in-memory store, on PGlite, and on throwaway Postgres 16.15 through the real Neon client. Counts are wrong outcomes out of gaps, the same on PGlite and Postgres.

| Order | Unshare of another collection | Unshare of the same one | Push | Pull |
|---|---|---|---|---|
| Tombstones, then records (round 2's draft) | 2 of 14 lose the new answer | 4 of 14 | 2 of 18 | 10 of 20 |
| Records, key, then tombstones; the route's own collection still counted | 0 | 2 of 14 | 0 | 4 of 22 **serve the device an old answer** about a collection that was unshared |
| The same, own collection not counted | 0 | 0 | 0 | 4 of 22 as above |
| One statement reads both; inside the transaction for an unshare (chosen) | 0 of 10 | 0 of 10 | 0 of 16 | 0 of 20 |

Two reads are never one moment, so each order only picks which side loses. Tombstones last lets a re-share clear a tombstone between the two, and an answer from before the unshare then looks shared. Not counting the route's own collection also breaks the 1,000-tombstone cap: no tombstone can be written, so an empty collection's waiting answers stay for good (executed; with the chosen order they go). Counting it is safe only because the read is inside the transaction, under the lock: every record in it was stored before this unshare. The push and the pull use the same single statement, on its own.

**The gap that is left, between the read and the delete.** A re-share and a new answer there change nothing the delete names, so the new answer stays and the old one goes. Run in every gap above, and with two server instances at once on Postgres (200 rounds of unshares, re-shares, pulls, answers, saves, forgets, discards and acknowledgements, each delete judged afterwards from a log kept by triggers): 774 deletes, none without an unshare of that collection before it, and nothing from before an unshare left. The same run on round 2's draft made 29 wrong deletes and on the swapped order 4.

**The mirror.** Another device unshares harbor inside an unshare of boats, a pull, a push shared earlier and a push from a clock ahead, in every gap; and a re-share, a new answer and a second unshare all inside an unshare of boats. No answer about harbor from before its last unshare was left on any store (10, 18, 12, 12 and 6 gaps).

**Can a record's id come back?** Not in this code: an answer's id is 16 random bytes made for that call (`mcp.ts:942`), PR 113's `newTidyRecordId` adds 15 random bytes to a row count (`tidy.ts:215`), both are stored with "do nothing on conflict", and no code changes an app's record in place (only the answered-pairs record is, and the delete skips it by origin). The design does not lean on that. The delete names the sealed bytes too, and each seal has a fresh nonce, so a record stored again under an old id is not the one that was read. With reuse forced, a delete by id took the new record in 8 of 14 gaps; by id and bytes, 0 of 10.

**An unshare that unshares nothing leaves the answered-pairs record alone** (round 1, W1). The device's push fingerprint does not change then, so no push would put the record back, and apps would ask again about settled pairs in collections still shared. Executed: a repeat, and a name never shared, paid and lapsed, leave it (W1a, W1b, both stores); a collection that was shared but holds no memory still drops it (W1c). The smaller condition, "a row deleted or a new tombstone", was run and is not enough: a name never shared writes a new tombstone (paid, or lapsed with a stamp), and on PGlite the record went. The counter row is what tells the two apart. Also dropping the record whenever nothing is shared any more was considered and left out: a request that unshares nothing should change nothing.

The answered-pairs record is one ciphertext for the whole account and holds no words, so it is dropped unread. The next push sends the pairs of collections still shared (`packages/core/src/vault.ts`, `answerStatesForPush`); the unshare changes the push fingerprint (`connector-push.ts:87-104`), so an automatic push follows where it is on. Until then an app may ask again about an answered pair; the device voids a second answer as already answered (`vault.ts:1330`).

## 6. What happens to each record

| Account key | Records about this or any tombstoned collection | Known records that will not open, or are malformed | Other known records | Records this build does not know |
|---|---|---|---|---|
| Opens (current or previous pepper) | deleted | deleted | kept | left, counted |
| None stored | deleted | deleted | deleted: nothing can ever open them | left, counted |
| Stored, will not open | kept, hidden, counted | kept, hidden, counted | kept, counted | left, counted |

"Malformed" means failing that kind of record's own check. For an answer or a cleanup an empty collection name fails it. An undo with no collection and no words passes it and is kept (section 12); an undo with words and no collection fails it. `/client/pending` already drops malformed and tombstoned records (`create-server.ts:1119-1122`); what is new there is dropping the ones that will not open instead of answering 409. "Known" means an origin this build handles and this build's ciphertext prefix (`nka1:`, `crypto.ts:45`). Any other record is left and counted in every row of the table, and left by the pull, so rolling back a later build cannot delete what that build stored. **A later build that changes what is inside must change the prefix or the origin.** A new shape under `nka1:` and `connector` fails this build's check and is deleted as malformed (round 2, K6; main's pull does the same today). Round 1 showed the first draft deleting a record with another prefix (N2). Executed on PGlite: an `nka2:` record and one of a new origin survive an unshare with the key open, missing and shut, and a pull; a known record that will not open goes. It depends on the read keeping each record's real origin: today `listAnswers` reports every origin but `vault` as `connector` (`neon-storage.ts:932`), and only the `origin = 'connector'` filter in `dropAnswers` protects the rest.

**While records are kept** they must not be served. The pull drops tombstoned ones. `memory_resolve` must skip a record that will not open instead of refusing. Anything that shows waiting records to an app (PR 113's cleanups) must leave out tombstoned collections.

**What deletes them later.** The tombstone is the durable marker; no new column is needed. Any later request that opens the key runs the same sweep: a `?v=4` pull, another unshare (of any name), and a push naming a tombstoned collection, which reads and sweeps before it can clear the tombstone. A push cannot get past a key that will not open (409 today), so a re-share can never bring a kept record back. Executed: P4, P5.

A record is kept for good only if the key never opens again and the person never asks for it to be deleted. A lapsed account cannot pull or push, so there only another unshare, or asking, is left. Section 11 asks Jay about that.

**What unshares left before this code** (round 1, W2). The tombstones are already there, so the same sweep covers it. Executed on both stores with an answer left as main leaves it (the rows removed and the tombstone written by hand): a pull does not serve it, and a pull, a re-share push, an unshare and a lapsed unshare each delete it and keep the waiting answer about the collection still shared. Two things follow for the wording, and section 13 says both:

- Until one of those requests comes, the answer is still there. On a lapsed account that means another unshare, or asking.
- An answered-pairs record left by an earlier unshare is not a thing the sweep can judge (section 5). It goes with the next push, the next unshare that removes something, or on request. A lapsed account with nothing left to unshare keeps it until it asks (the reviewer's V11, rerun on the second prototype, shows it staying). It holds no words.

**A clean-up pass at deploy was considered and not chosen.** It could not open any key (no credential arrives with it), so it would have to delete every waiting answer, and the answered-pairs record, on each lapsed account holding a tombstone. That erases waiting answers about collections still shared, after the app said "recorded", on accounts that may be renewed and whose data cannot be backed up from where the pass would be written. What it would gain is at most two days of unshares: ADR 0092's connector part merged on 2026-11-28.

## 7. Lapsed accounts; wrong and rotated credentials

- **Lapsed, known account:** the same path. Without this an answer stays for good (E1).
- **Unknown token:** answers `deleted: 0`, writes nothing, never reads a wrap (P10).
- **Wrong token:** the account is the hash of the token, so a wrong token is another account. It cannot see, open or delete this one's records (E9, P10). On a paid or open server it creates an empty account row, as today, and no key.
- **Pepper rotation (ADR 0073):** the previous pepper still opens the wrap; the wrap is left exactly as it was (P2). An account whose only request during the rotation is an unshare stays under the old pepper, as today.
- **A wrong pepper on the server:** the third row of section 6. Nothing is deleted blind.
- **A new device secret** gives a new token and so a new account. Reaching the old one needs the old secret or a deletion request. Unchanged.
- **Key reset (ADR 0074, draft PR 41):** it nulls the wrap and deletes rows and tokens but predates `shared_answers`. The "none stored" row covers what it leaves; that draft should delete them itself.
- **What earlier unshares left:** section 6. The next unshare of any name clears it.
- **Cost of an unshare:** one wrap open and at most 20 small decryptions (with PR 113, up to 200 cleanups and undos more), behind today's per-token limit.

## 8. The race

Today `putCloudAnswer` takes the account lock and checks only the cap (`neon-storage.ts:908-921`), and unshare takes no lock.

**One guard.** Anything an app files is stored in a transaction that takes `shared_answers:<account>` first and then inserts only if the collection has no tombstone. The name is a parameter of the check and is not stored. Under READ COMMITTED the second statement gets a fresh snapshot after the lock is granted, so it sees a tombstone that committed while it waited. It covers:

- an answer together with its fact row, as one statement, so neither can exist alone;
- a cleanup and an undo (PR 113's `putCloudTidy` already has this shape);
- a save, a project write and a queued replacement. The options note asked only about answers. E3b shows the published promise is broken by a save in the same way, and the tools already refuse a write to an unshared collection (`mcp.ts:584, 1264, 1409`), so this closes a gap in an existing rule. The project tools read the tombstones before the counter (`mcp.ts:1264-1266, 1409-1412`), so the counter check alone does not catch an unshare between the two;
- a push, as a whole. It takes the lock as its first statement and stores its answered-pairs record as its last, under the same vault-order guard as its memories. The separate write after the push (`create-server.ts:931`) goes.

**Why the pairs join the push** (round 1, W3). The first draft refused the pairs while any pushed collection had a tombstone. With enforcement off a stale push is let in and the tombstone stands, so every push answered 200 and its pairs were dropped for good and in silence. Now the pairs land exactly when the memories land. Executed on both stores: enforcement off, three stale pushes answer 200 and the record is stored each time, as today; enforcement on, the push is 412 and stores neither, and an accepted re-share stores both; a push older than the vault (428) stores neither; a push without the field changes nothing. Round 1's other fix (a flag in the reply, and a guard that compares each tombstone with the push's accepted time) needs a second guard and a new reply field and leaves the gap between the two writes.

A queued forget is exempt: it holds an id and is kept on purpose (section 10).

A refused write must tell the app so. Executed: with the guard in storage only, `memory_remember` still answered "Saved to shared scope" because it ignores the result (`mcp.ts:711`), and `memory_resolve` gave the queue-full message. Both are part of the change, and the prototype now has both. Executed on both stores, with an unshare forced between the checks and the write: a save, an answer with its fact, a queued replacement, `project_create` and `project_update` store nothing and tell the app so; so does an unshare forced before the project tools read the counter.

**Executed on Postgres 16.15 with two sessions** (R1 to R15): on main an answer, a save, a replacement and the answered-pairs record each survive an unshare they race (R1, R7, R10, R13). With the guard, in both orders, none does, and a push overtaken by an unshare rolls back whole, pairs included (R2, R3, R5, R6, R8, R9, R11, R12).

**Deadlocks.** The first draft said this "can form no cycle with the row locks". That was wrong: its runs never included the push's own row transaction. Round 1 ran it and found a push and an unshare deadlocking 1 to 3 times in 100 rounds, on main as well as on the prototype, in row locks and not in the new lock. Now that the push takes the account lock first, rerun with the real push transaction, 300 rounds each:

| Run | Main | This design |
|---|---|---|
| S1: accepted push, unshare, answer with fact, save, project write, replacement | 0 (1 in round 2's run) | 0 |
| S2: push that is refused or falls back, unshare, answer with fact, save | 4 (10 in round 2's run) | 0 |
| S3: mixed deploy, main's push with the new unshare, answer and save | | 0 (10 with round 2's order) |
| S4: unshare, acknowledgement, discard, save | | 0 |

No S1 or S2 round left a fact without its answer or an app's row beside a tombstone.

**The rest of N1: forget, discard and acknowledgement.** They take no account lock, and with them among the writers round 2 still lost 11 of 200. The cause is the order of the rows: those three bump the collection's counter and then touch its rows, and round 2's unshare deleted the rows and then bumped the counter, in one statement. Two ways to close it were run beside doing nothing, 300 rounds each, deadlocks counted:

| Writers | Main | Round 2's draft | Lock first in forget, discard, ack | Counter first in unshare (chosen) | Both |
|---|---|---|---|---|---|
| D1: push, unshare, forget, discard, answer, save | 26 | 19 | 0 | 0 | 0 |
| D2: the same and an acknowledgement | 117 | 25 | 0 | 0 | 0 |
| D3: unshare, forget, discard, ack, replacement, dropped replacements | 78 | 31 | 0 | 0 | 0 |
| D4: deploy under way, main's push, forget, discard and ack with the new unshare, answer and save | | 132 | 135 | 0 | 0 |

Main loses more than round 2's draft, so this is not new with this change. Locking first in the three routes fixes a settled deploy but not one under way, where old code still takes no lock: D4 lost 135 (the unshare itself in 65), against 132 (82) for round 2's draft. Taking the counter first lost none in any of the four, and doing both added nothing. Zero in 1,200 rounds is not a proof, so the one retry stays as the backstop.

**The choice: unshare takes the counter row first**, as its own statement straight after the lock, and the one retry stays. Reasons: only the route this record already changes is touched; the statement joins the same batch, so there is no extra request; it also works against old code during a deploy; and an app row that an old save committed while the counter was waited for is seen and deleted by the next statement's fresh snapshot. Locking first in forget, discard and acknowledgement would make three more routes wait on a push in progress, for no gain in these runs. A second retry would hide the same collision rather than remove it.

**What a person sees when the retry loses too.** The route answers 500. Every client says what it says for any failed unshare (`UNSHARE_FAILED_MESSAGE`): "Could not delete this scope from the connector server, so it is still marked Shared. Try again. If it keeps failing, contact support and we will delete it." Deleting a shared project in the web app says nothing was deleted. Nothing is half done: the transaction rolls back whole, so no row is gone, no tombstone or audit row exists, the sweep never starts, and the device still shows the collection as shared because it marks it unshared only after the server agrees. Trying again is safe. If storage fails after the transaction instead, as it can today in the audit write, the memories are already gone, so "could not delete" understates it and the web app's "nothing was deleted" is wrong about the connector; trying again finishes. The build should check whether those two messages need a word about it. A storage failure injected before each call of an unshare behaved as described: 500, or a full result, and one more unshare finished it, on all three stores. A forget, discard, acknowledgement or push that loses answers 5xx as today, with nothing stored, and the device sends it again.

**During a deploy**, old instances still run. An old push, forget, discard and acknowledgement against the new unshare lost nothing in 300 rounds (S3, D4). An answer an old instance stores after the new unshare's read stays until the next pull, push or unshare sweeps the tombstone, which is how any answer left before this code is handled.

**Cost.** App writes on an account wait while a push of that account is being stored. A 2,000-memory push took 152 ms on the local Postgres and a save that met it took 92 ms.

### The database driver

The runs above used Postgres directly. Production reaches Neon over HTTP.

- **Already in shipped code.** `putCloudAnswer` takes this same advisory lock in a driver batch (`neon-storage.ts:908-921`, the lock at 912) through `orderedTransaction` (`517-519`), merged in 112f7b8 (#108), and ADR 0063's writers send the same ReadCommitted batch. It shows the client accepts and sends this shape in merged code. It does not show that two such requests block each other on Neon's server, that Neon runs a batch in one session at that level, or that production has ever run it.
- **Executed through the real client.** `@neondatabase/serverless` 0.10.4, the locked version, driving this design's storage against a small local endpoint that runs each batch on throwaway Postgres 16.15 in one transaction at the level named in the request. One request per batch, statements in order, lock first, `ReadCommitted` sent (H1); results read from the right place (H2, H3); an answer in flight makes the unshare wait, and its delete then sees the answer's fact; an unshare in flight refuses the answer; and an overtaken push rolls back whole and is named as a conflict (H4 to H6, each waiting about 800 ms on the lock); a failing last statement rolls back the memories before it (H7); 40P01 reaches the route (H8); 100 concurrent rounds left nothing (H9).
- **And with a far side that does not do what the client asks** (C1 to C6): with no transaction, a fact outlives its unshare. At repeatable read most races fail out loud (40001), but an answer that has no fact is stored after the unshare in silence. The design depends on Neon honouring the request.
- **Only a real Neon server can prove** that it runs one batch in one session and one transaction at the level asked for; that the lock held by one request blocks another; that an error rolls the batch back and comes back with its code; and how long a batch may wait on the lock before something cuts it off. That is acceptance test 19, before merge.

**Accepted.** An app call that passes its checks, is overtaken by an unshare and then by a deliberate re-share, and only then stores, lands in the newly shared collection. And a push from a device whose clock is ahead can clear a tombstone while the unshare that wrote it dies before its sweep: the old answer then stays beside the collection shared again. That unshare answered an error, and trying it again removes the answer (executed in every gap on the in-memory store and PGlite; about half of them leave it until the retry).

## 9. What the server sees in memory that it did not

- The account key, during an unshare. For a lapsed account no route opens it today, so this is new exposure there. The options note's reply to the strongest argument ("a Mac's sync already opens these answers the same way") is not true for a lapsed account.
- The plain text of every waiting answer on the account, whichever collection it is about, and with PR 113 every waiting cleanup. Reading all of them is the price of not storing the name.
- Not the memories, and not the answered-pairs record.

Nothing is logged or returned beyond counts; the database and its backups see nothing new. The running server was already outside what encryption at rest protects against (`SPEC/security-model.md`).

## 10. Kept on purpose

- Queued forgets: an id and a time, no words, no collection. Clearing them at unshare was tried for ADR 0095, broke `c3-property.test.ts:257` and was withdrawn; step 32 there pins it.
- The unshared name and time, the counter, the request log (ids and counts), connected apps.
- The database provider's backups until they expire; copies an app already read.

## 11. Open questions for Jay

1. **A stored key this server cannot open (the hardest).** Recommended: keep, hide, count, delete when it opens, and say so in one sentence. It happens when the server's pepper is wrong, which would affect every account at once and be put right, or when a wrap is damaged. Deleting blind would erase waiting answers about collections the person still shares, after the app said "recorded". The alternative is an unconditional promise: delete every sealed record on the account. ADR 0074's reasoning was not to wipe on a misconfiguration. Round 1 attacked this rule (a wrong server setting, a lapsed account, a rollback) and found no path that destroys anything by misconfiguration.
2. **Saves in the same race** (section 8). Recommended: include them, as written. Leaving them out is smaller and needs one more sentence in the policy.

## 12. Draft ADR 0093 (PR 113): one rule

Checked against its handler (PR 113 `create-server.ts:974-989`), after `unshareScope` and on the lapsed path:

| What was said | What the code does |
|---|---|
| It only reads and drops the collection's records | It calls `resolveAccountDek`. Executed: it re-locked the wrap on a paid and on a lapsed unshare (E4), and created a key on a lapsed account that had none (E5). The pull request's own text says "read-only". |
| A crypto error leaves them for the next v5 pull to drop | Only partly. With a wrap that will not open, v5 answers 409 and drops nothing (E6). A record that will not open under a good key is dropped at v5 unless a bad answer is also waiting, which makes v5 409 (E6b). A lapsed account never reaches v5 (402). |
| The race is closed by `listAnswersSettled` | For the record, yes. The lock is taken after the delete, so a row stored with a record could outlive it (R4). |
| Undos | An undo whose cleanup is no longer waiting is stored with an empty collection, which passes the tombstone check and is never matched by an unshare (PR 113 `mcp.ts:1331-1333`; E8). |

What changes there: the handler drops its own block and uses the sweep; `putCloudTidy` uses the shared guard with the real collection; `listAnswersSettled` goes, since the unshare transaction holds the lock; its draft cites ADR 0098 and adds 0020 and 0061 to what it depends on.

An undo that cannot name its collection carries no words (no `said`) and only the id it undoes. It is then like a queued forget: well formed, kept, and settled by the device. Deleting such undos at any unshare would lose a request the app confirmed about a collection still shared; keeping them with words would leave the person's words about an unshared one.

Build order: this record's code first, on main; PR 113 then takes main in.

## 13. What the privacy text can then say

To ship with the code, replacing the placeholders in the draft policy (PR 75), and the same in the terms and KNOWN-LIMITS.

**With question 1 as recommended:**

> Unshare a scope and, whether or not your subscription is active, we delete from the connector right away its memories, any replacement waiting for your yes, every answer an app reported about it, and the record of which pairs you have answered (your device sends again the part about scopes you still share). An answer our server has not been able to read, or that an unshare before [the day this code goes live] left, stays there instead, encrypted and hidden from your apps, until the next time our server can open your account's key: when a Mac with a current version of NorthKeep syncs, or you unshare any scope, or share that scope again, or until you ask us at support@northkeep.ai to delete it. After your subscription ends your Mac cannot sync, so only unsharing or asking us remains. A record of answered pairs left by an unshare before that day goes when your Mac next uploads your shared scopes, when you next unshare a scope you are sharing, or when you ask; it holds none of your words. The newest NorthKeep apps tell you when an unshare leaves an answer behind. A request to forget a memory stays as an identifier, with no words, until your device settles it.

Checked against section 6: "until the next time our server can open" must stay, because on a lapsed account with a shut key unsharing again answers 200 and deletes nothing until the key opens (round 1, N3). "Any scope" and "share that scope again" are exact: an unshare of any name sweeps every tombstone, and a push sweeps when it names a tombstoned collection.

**If Jay chooses to delete blind**, the middle sentence becomes: "If our server cannot open your account's key when you unshare, we delete everything apps have reported for any of your scopes that your Mac has not yet taken in, because we cannot tell which scope each is about."

Neither holds if enforcement is off on the hosted connector, where a stale device can upload an unshared scope again (ADR 0050); confirm the setting before publishing. Neither may say "everything", "no trace" or "all data": section 10 remains. "Right away" is true of the live database; the backups sentence already in the policy still applies. Nothing can be published until the code is live.

The clients must not say "deleted everything" when `answers_left` is above zero. Older apps ignore the field.

## 14. Strongest argument against, and what was rejected

**The argument.** This is the first ungated route that opens an account key, on accounts that pay nothing and whose data no route opens today, and deletion now depends on that key's health. Storing the collection's name beside the record would do it in one statement with no key and no exception.

It is stronger than the options note allowed. Executed (E7): while the memories are still there, a join of `connector_audit.result_ids` with `shared_entries` already tells a database thief which collection a waiting answer is about, so ADR 0092's "in the clear: the record id, timestamps, the pending flag" hides less than it says.

It does not win, narrowly. The name in the clear would add a lasting column (which collection each record is about, and with ADR 0093 how many cleanups each has), amend ADR 0092 and the policy's list of what stays visible, and still need the key for records already stored. Opening the key adds nothing to what a stolen database shows and lasts one request, with a credential that arrives anyway. If Jay or the review weighs the key higher, the name in the clear is the fallback.

| Rejected | Why |
|---|---|
| Delete every waiting answer at any unshare | Loses answers about collections still shared, after the app said "recorded" |
| Keyed tag of the name | New cryptography and a new stored field; records already stored have none |
| Name in the clear | Above |
| Keep the honest wording | Jay chose the promise |
| Reuse `resolveAccountDek`, with a flag | A flag is one wrong call from a write; executed failures above |
| Work out pair keys from the collection's memories before deleting them | Decrypts every memory, and makes memories wait for the key |
| The device names the ids to delete | A lapsed device cannot pull to learn them |
| Split the answered-pairs record per collection | Stores how many pairs each has; dropping it costs only a repeat question |
| Read the tombstones after the records, as two reads | Section 5: still deletes a new answer about the collection being unshared, and serves an old one on a pull |
| Delete by id alone | Section 5: takes a new record whenever an id comes back (8 of 14 gaps with reuse forced) |
| Hold the account lock across the whole sweep | One request to Neon is one transaction; the key is opened outside the database, so it would mean a lock held between requests |
| Account lock first in forget, discard and acknowledgement, or a second retry | Section 8: three more routes wait on a push in progress; a second retry hides the collision |
| A clean-up pass at deploy for what earlier unshares left | Section 6: it cannot open a key, so it erases waiting answers about collections still shared, with no backup |
| A push reply that says whether its pairs were stored | Section 8: a second guard and a new field, and the gap stays |
| Delete kept records after N days | Needs a stored mark, and a deadline nobody has set |

## 15. Acceptance tests

In-memory and PGlite in one loop unless marked. "Prototype" means the assertion ran green on a throwaway prototype for this record; it is evidence for the design, not the test.

1. Unshare with two collections: one's answers and the answered-pairs record go, the other's answers stay. **An unshare that unshares nothing** (a repeat; a name never shared, paid and lapsed) leaves the answered-pairs record byte-identical, and the app's note still says the pair is answered; a collection once pushed and now empty drops it. (P1, P11, W1a to W1c)
2. The trigger test of section 4, four key states, paid and lapsed; every wrap column byte-identical. It must be shown red against `resolveAccountDek`. (P1 to P4, and the red run)
3. The key module imports nothing that can generate, wrap or store a key (a source check beside the type).
4. Key will not open: 200, memories gone, records kept, `answers_left` right; not served by pull or `/mcp`; gone after the next `?v=4` pull, unshare, or re-share push. The same for an answer left the way main's unshare leaves it, with the waiting answer about the collection still shared kept. (P4, P5, W2)
5. No key: no key appears and every known sealed record goes. (P3)
6. Will not open under a good key: deleted. Malformed, including an answer or cleanup with no collection: deleted. Unknown origin or unknown prefix: left and counted, with the key open, missing and shut, and left by the pull. (P6, N2)
7. Lapsed, known: as 1, plus an audit row when only sealed records were deleted.
8. Unknown token: nothing written, no wrap read. Wrong token: the other account byte-identical. (E9, P10)
9. Storage error in the sweep: 5xx, memories gone, retry finishes. (P9) One 40P01 in step 2: 200 after one retry; two: 500. (N1)
10. An account with no sealed records never reads its wrap.
11. Race in `memory_resolve`, `memory_remember`, `project_create`, `project_update`, replace and push: nothing lands, and the app is told it was not saved. A retried answer stores no second fact. (P7, P8, P12, round 2 D5)
12. The pull with one bad record answers 200, and `memory_resolve` works. (P6, round 2 D6)
13. A key reset between the read and the open deletes nothing readable. (round 3)
14. Real Postgres: section 8's two-session races as a script beside `scripts/adr0063-real-pg.mjs`, both orders, **with the real push transaction** (accepted, refused and fallback) and a forget, a discard and an acknowledgement among the writers, the rounds and deadlocks printed. It asserts that no round leaves a broken invariant and that the route answers 200 after one lost deadlock, not that deadlocks are zero. The script warms each connection first. (R1 to R15, S1 to S4)
15. `c3-property.test.ts` gains resolve and unshare as steps: no record about a collection that is not shared survives its unshare. Today's forget invariant stays.
16. Queued forgets survive an unshare (ADR 0095 step 32, unchanged).
17. Clients: `answers_left` above zero shows the plain sentence; zero or missing shows today's.
18. With PR 113: 1, 2, 4, 6, 11 and 14 again for cleanups and undos; an undo with no words and no collection survives; one with words and no collection is deleted, and none can be stored.
19. **The Neon check, before merge.** On a new, empty Neon database that is deleted afterwards (never production, and never a branch of it, which carries its data), with the app's own storage and client: the level inside a batch is read committed; the section 8 client runs come out the same (an answer with a fact, an answer without one, and a push, each against an unshare held open; a failing last statement; 100 concurrent rounds); and a batch that waits ten seconds on the lock either finishes or fails with nothing stored. The database needs Jay's yes. Until it has run, the driver stays unverified and the pull request stays a draft.
20. A push: enforcement off, on, and with a re-share; 412 and 428; with and without the field. The pairs are stored exactly when the memories are. (W3)
21. **Every gap** (round 3), in-memory, PGlite and real Postgres through the client: for an unshare of another collection, of the same one, a push and a pull, the re-share and a new answer forced before and after each storage call. The new answer stays, the old one goes, and a pull never serves an old one. Also the mirror cases, a forced id reuse, the tombstone cap, and the key reset. It must be red with the records and tombstones read separately. (K1)

## 16. What was executed, and what was not

All local and throwaway; no production system, no real vault, no `.env`. The prototypes were never committed.

**Round 1.** E1 to E3b, E7, E9, E11 on main; E4 to E6b, E8 on PR 113; P1 to P13 and the red run on the first prototype; R1 to R13 (first script) on Postgres 16.15. The reviewer reran all but the red run in an independent clone with the repo's `vitest.setup.ts` loaded, and with native SQLite built ran the whole connector suite: 408 pass on main and on main with the prototype. That closed this record's first "not executed" line.

**Round 2** (second prototype, `vitest.setup.ts` loaded):

| Run | Result |
|---|---|
| Whole connector suite, main plus prototype | 408 passed, 43 files |
| W1a to W1c, W2, W3, N1, N2, D5, D6, both stores (N2 on PGlite), with P1 to P13 and the reviewer's V6 to V12 | all pass; the reviewer's V5, which asserted the W1 defect, now fails as it should |
| The reviewer's smaller W1 condition put into the prototype's Postgres store (the in-memory one was left alone) | W1a and W1b red on PGlite |
| R0 to R15 and S1 to S4 on Postgres 16.15, real push transaction | as in section 8 |
| H1 to H10 and C1 to C6 through the real Neon client | as in section 8 |

The first run of the Neon harness was wrong in a way worth keeping: each storage object runs its schema statements on first use, and those waited on the other side's table locks, so the races "waited" without testing the account lock. The controls exposed it, because they would not go red. Connections are now warmed first and the controls differ.

**Round 3** (third prototype: counter first, one read of records and tombstones, deletes by id and exact bytes; `vitest.setup.ts` loaded):

| Run | Result |
|---|---|
| Every gap, K1 in four routes, mirrors, forced reuse, cap, storage failures, key reset | this design: 39 tests pass on memory, PGlite and Postgres 16.15 through the real client. Round 2's draft: 15 of 39 fail. The swapped order, with or without its own collection counted: 9 of 39 fail |
| Two server instances, 200 rounds | this design 0 wrong deletes; round 2's draft 29; swapped 4 |
| D1 to D4, five variants, 300 rounds each | section 8 |
| R0 to R15, S1 to S4, rerun on this prototype | all as expected; S3 (10 with round 2's order) is 0, S2 on main 4, S1 and S4 0 |
| H1 to H10, C1 to C6, rerun on this prototype | all as expected; H1 shows the lock first and the counter second |
| Whole connector suite, main plus prototype | 408 passed, 43 files. Four assertions in `adr0061-lapsed-unshare.test.ts` compare the whole object `unshareScope` returns; the prototype returns one more field, so they were loosened to check the fields they name. The build must change those four the same way |
| The reviewer's round 2 attacks on this prototype | K2, K3, K5 and K6 as on round 2's draft; K4 too, with its failed delete moved to the new method. Its K1 hooks a call the route no longer makes, so it shows nothing here; the every-gap runs replace it |
| Rounds 1 and 2 tests (46 of 47) | pass; the remaining one is V5, which asserts the W1 defect |

Two harness mistakes worth keeping. The two-instance run first hung because its endpoint opened a connection for each request and ignored socket errors, and then failed with 429 because the connector's own per-address limit counted the run's requests; both were fixed in the harness and no number above comes from those runs. Deadlocks in that run vary with timing (11 for round 2's draft, 0 for the swapped one, whose storage code is the same), so only the race script counts on deadlocks.

**Found on main and left alone.** The pull reads the tombstones before the queued replacements, so a replacement an app queues right after a re-share can be dropped while its collection is shared (4 of 18 gaps). It is the same shape as K1 in code this record does not otherwise change.

**Not executed.** A real Neon server (test 19). Any client. ADR 0074's own code (it is not on main; a stand-in for its reset ran in each gap). The production value of the enforcement flag. The whole of test 15 and test 18. A round of the deadlock run that includes maintenance. A gap inside the unshare's transaction cannot be forced between statements; there the lock is the argument, and the two-instance run is the evidence.

## 17. Review history

**Round 1, 2026-11-30: CLEARED WITH WOUNDS.** No kill shot; the key custody, the open-only function, the guard and D4 held. Every finding was accepted.

| Finding | What changed |
|---|---|
| W1: an unshare that unshares nothing dropped the answered-pairs record, and nothing put it back | Section 5, step 2. The suggested condition alone was run and still failed; the counter condition was added. Test 1. |
| W2: nothing said about what earlier unshares left | Sections 6 and 13: same sweep, same sentence. No clean-up pass, with the reason. Test 4. |
| W3: pairs refused in silence, for good, beside a standing tombstone | Section 8: the pairs join the push transaction, which takes the lock first. Tests 14 and 20. |
| N1: the deadlock claim was narrower than it read | Section 8 corrected, with the real push transaction; one retry on 40P01. Tests 9 and 14. |
| N2: a record with another prefix was deleted | Section 6: left and counted. Test 6. |
| N3: keep "until the next time it can" | Section 13 keeps it and says why. |
| N4: the first runs did not load `vitest.setup.ts` | Every round 2 run loads it. |
| N5: ADR length | Cut from 494 words. |
| The Neon driver capped the verdict | Section 8: what shipped code shows, runs through the real client, and one named check only a real server can answer (test 19). |

D4 (keep, hide, count) was not reopened.

**Round 2, 2026-11-30: CLEARED WITH WOUNDS.** W1, W2, W3 and N2 closed; key custody held again.

| Finding | What changed |
|---|---|
| K1: the sweep read tombstones before records, so a new answer about a re-shared collection was deleted | Section 5: one read of both under the lock, and the delete named by exact bytes. The suggested swap was run and is not enough. Tests 13 and 21. |
| N1's remainder: forget and discard deadlocks | Section 8: the cause is the counter order, and the unshare now takes the counter first. |
| N-b: a new shape under this build's prefix is deleted as malformed | Section 6: the rule for later builds. |
| N-c: test 14 asked for zero deadlocks | Test 14 asserts the retry and the invariants. |
| N-a (the cap on an empty collection), N-d (prototype field names), N-e (ADR length) | No change. For N-a the answers now go, even when the tombstone cannot be written; the answered-pairs record still stays. |

**Round 3, 2026-11-30: CLEARED WITH WOUNDS, no open design defect.** K1 closed in all three callers by a new every-gap harness that goes red on round 2's code and on a plain swap of the reads. What keeps it below CLEARED is the Neon check (test 19). ADR 0020's and ADR 0061's rules both ask for this review before code.
