# Design record: ADR 0098, unshare deletes what apps reported

Status: Proposed 2026-11-30. No adversarial review yet. Nothing is built.

Full record behind [ADR 0098](../../SPEC/decisions/0098-unshare-deletes-answers.md). Code references are to main at d486a77 and, where marked "PR 113", to draft pull request 113 at 204d35d. Connector paths are under `apps/connector-server/src`. Line numbers drift; the names are the anchor. Examples are fictional. "Executed" means it was run on PGlite or on a throwaway Postgres 16.15 for this record; section 16 lists every run and what was not run.

Jay accepted this work on 2026-11-30: "Fix the code, then keep the promise." Option A of the options note (unlock, match, delete) was the starting point. Where this record departs from it, it says so.

## 1. In one screen

- Unshare joins the short list of requests that may open the account key, paid or lapsed, only when there is something sealed to look at.
- It opens the key with a function that holds no database handle, so it cannot create, rotate or re-lock a key. The helper used everywhere else can do all of that, and was shown doing it on this path.
- Memories go first, in one transaction that also takes the account's lock, drops the answered-pairs record and writes the tombstone. Only then does it look at sealed records. A key that will not open never fails the unshare.
- A record nobody can open is deleted. If a key is stored but this server cannot open it, the records are kept, hidden, counted in the reply, and deleted by the next request that opens the key.
- One guard closes the race: whatever an app files is stored only after taking the same lock and finding no tombstone.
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

It tries the current then the previous pepper (`unwrapDekRotating`), returns null on `ConnectorCryptoError`, and lets any other error through. It does not import the functions that generate or wrap a key. The sweep's storage parameter is typed with three methods only: list the sealed records, read the wrap, delete records by id. Inside the sweep, calling a method that writes a key is then a type error. The type does not stop a caller passing the whole storage object (TypeScript checks shape), so it is not the proof: the import check (test 3) and the trigger test below are.

The wrap is authenticated, so a wrong key cannot come back as a success: a key that opens is the account's key.

**The test that fails if it could write.** A database trigger raises on any change of `connector_accounts.dek_wrap`; the test unshares with the wrap under the previous pepper, missing, unopenable and malformed, and compares every wrap column before and after. Executed on a throwaway prototype: green. Executed again with one line changed to call `resolveAccountDek`: red twice (500 "key written" for the previous pepper and for the missing wrap).

## 5. Order

1. Bearer, name checks, entitlement stamp and the unknown-account answer, unchanged.
2. One transaction: take `shared_answers:<account>`; then one statement that deletes the collection's rows and queued replacements, deletes the answered-pairs record, bumps the counter and writes the tombstone.
3. The audit row, on today's condition.
4. List the sealed records. None: done, and the key is never touched.
5. Read the wrap. Open it.
6. Delete what section 6 says. On the lapsed path, if step 3 wrote no audit row and something was deleted here, write one.
7. Reply `{ ok, scope, deleted, answers_deleted, answers_left }`.

Why in this order:

- **The lock comes before the delete.** Executed on Postgres: with delete first and lock after, which is PR 113's order, a fact row written with its answer outlives the unshare (R4). With the lock first it does not (R2).
- **List, then open.** If the key were opened first and the account's key were then reset and replaced (ADR 0074, draft), a good answer sealed under the new key would look unopenable and be deleted. Listing first means every listed record is no newer than the key read after it. `/client/pending` opens first today (`create-server.ts:1114`) and must be turned round when it starts deleting what will not open.
- **A database error in 4 to 6** answers 5xx. The rows are already gone and the tombstone stands; the device keeps its mark and retries, and the retry finishes (executed, P9).

The answered-pairs record is one ciphertext for the whole account and holds no words, so it is dropped unread. The next push sends the pairs of collections still shared (`packages/core/src/vault.ts`, `answerStatesForPush`); the unshare changes the push fingerprint (`connector-push.ts:87-104`), so an automatic push follows where it is on. Until then an app may ask again about an answered pair; the device voids a second answer as already answered (`vault.ts:1330`).

## 6. What happens to each record

| Account key | Records about this or any tombstoned collection | Records that will not open, or are malformed | Other records |
|---|---|---|---|
| Opens (current or previous pepper) | deleted | deleted | kept |
| None stored | deleted | deleted | deleted: nothing can ever open them |
| Stored, will not open | kept, hidden, counted | kept, hidden, counted | kept |

"Malformed" means failing that kind of record's own check. For an answer or a cleanup an empty collection name fails it. An undo with no collection and no words passes it and is kept (section 12); an undo with words and no collection fails it. `/client/pending` already drops malformed and tombstoned records (`create-server.ts:1119-1122`); what is new there is dropping the ones that will not open instead of answering 409. A record of an origin this build does not know is left and counted, so rolling back a later build cannot delete what that build stored. That depends on the list keeping each record's real origin: today `listAnswers` reports every origin but `vault` as `connector` (`neon-storage.ts:932`), and only the `origin = 'connector'` filter in `dropAnswers` protects the rest.

**While records are kept** they must not be served. The pull drops tombstoned ones. `memory_resolve` must skip a record that will not open instead of refusing. Anything that shows waiting records to an app (PR 113's cleanups) must leave out tombstoned collections.

**What deletes them later.** The tombstone is the durable marker; no new column is needed. Any later request that opens the key runs the same sweep: a `?v=4` pull, another unshare, and a push that would clear a tombstone, which sweeps before it clears. A push cannot get past a key that will not open (409 today), so a re-share can never bring a kept record back. Executed: P4, P5.

A record is kept for good only if the key never opens again and the person never asks for it to be deleted. A lapsed account cannot pull or push, so there only another unshare, or asking, is left. Section 11 asks Jay about that.

## 7. Lapsed accounts; wrong and rotated credentials

- **Lapsed, known account:** the same path. Without this an answer stays for good (E1).
- **Unknown token:** answers `deleted: 0`, writes nothing, never reads a wrap (P10).
- **Wrong token:** the account is the hash of the token, so a wrong token is another account. It cannot see, open or delete this one's records (E9, P10). On a paid or open server it creates an empty account row, as today, and no key.
- **Pepper rotation (ADR 0073):** the previous pepper still opens the wrap; the wrap is left exactly as it was (P2). An account whose only request during the rotation is an unshare stays under the old pepper, as today.
- **A wrong pepper on the server:** the third row of section 6. Nothing is deleted blind.
- **A new device secret** gives a new token and so a new account. Reaching the old one needs the old secret or a deletion request. Unchanged.
- **Key reset (ADR 0074, draft PR 41):** it nulls the wrap and deletes rows and tokens but predates `shared_answers`. The "none stored" row covers what it leaves; that draft should delete them itself.
- **Cost of an unshare:** one wrap open and at most 20 small decryptions (with PR 113, up to 200 cleanups and undos more), behind today's per-token limit.

## 8. The race

Today `putCloudAnswer` takes the account lock and checks only the cap (`neon-storage.ts:908-921`), and unshare takes no lock.

**One guard.** Anything an app files is stored in a transaction that takes `shared_answers:<account>` first and then inserts only if the collection has no tombstone. The name is a parameter of the check and is not stored. Under READ COMMITTED the second statement gets a fresh snapshot after the lock is granted, so it sees a tombstone that committed while it waited. It covers:

- an answer together with its fact row, as one statement, so neither can exist alone;
- a cleanup and an undo (PR 113's `putCloudTidy` already has this shape);
- a save, a project write and a queued replacement. The options note asked only about answers. E3b shows the published promise is broken by a save in the same way, and the tools already refuse a write to an unshared collection (`mcp.ts:584, 1264, 1409`), so this closes a gap in an existing rule. The project tools read the tombstones before the counter (`mcp.ts:1264-1266, 1409-1412`), so the counter check alone does not catch an unshare between the two;
- a push's answered-pairs record: stored only if none of the pushed collections has a tombstone.

A queued forget is exempt: it holds an id and is kept on purpose (section 10).

A refused write must tell the app so. Executed: with the guard in storage only, `memory_remember` still answered "Saved to shared scope" because it ignores the result (`mcp.ts:711`), and `memory_resolve` gave the queue-full message. Both are part of the change.

**Executed on Postgres 16.15 with two sessions** (R1 to R13): on main an answer, a save and the answered-pairs record each survive an unshare they race (R1, R6, R11). With the guard, in both orders, none does (R2, R3, R5, R12, R13). 60 rounds of concurrent filing and unsharing left nothing behind; the same rounds with main's statements and the same sweep left records in 26 or 27. No deadlock in those rounds or in 20 rounds of four writers. Every transaction that takes this lock takes it first, and a push takes it only in its own separate step, so it can form no cycle with the row locks.

**Accepted:** an app call that passes its checks, is overtaken by an unshare and then by a deliberate re-share, and only then stores, lands in the newly shared collection.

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

1. **A stored key this server cannot open (the hardest).** Recommended: keep, hide, count, delete when it opens, and say so in one sentence. It happens when the server's pepper is wrong, which would affect every account at once and be put right, or when a wrap is damaged. Deleting blind would erase waiting answers about collections the person still shares, after the app said "recorded". The alternative is an unconditional promise: delete every sealed record on the account. ADR 0074's reasoning was not to wipe on a misconfiguration.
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

> Unshare a scope and, whether or not your subscription is active, we delete from the connector right away its memories, any replacement waiting for your yes, every answer an app reported about it, and the record of which pairs you have answered (your device sends again the part about scopes you still share). If our server cannot open your account's key at that moment, what apps reported about the scope stays there, encrypted and hidden from your apps, until the next time it can: when your Mac syncs, or you unshare or share a scope again, or until you ask us at support@northkeep.ai to delete it. After your subscription ends your Mac cannot sync, so only unsharing again or asking us remains. The newest NorthKeep apps tell you when this happens. A request to forget a memory stays as an identifier, with no words, until your device settles it.

**If Jay chooses to delete blind**, the middle sentence becomes: "If our server cannot open your account's key at that moment, we delete everything apps have reported for any of your scopes that your Mac has not yet taken in, because we cannot tell which scope each is about."

Neither may say "everything", "no trace" or "all data": section 10 remains. "Right away" is true of the live database; the backups sentence already in the policy still applies. Nothing can be published until the code is live.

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
| Delete kept records after N days | Needs a stored mark, and a deadline nobody has set |

## 15. Acceptance tests

In-memory and PGlite in one loop unless marked. "Prototype" means the assertion ran green on a throwaway prototype for this record; it is evidence for the design, not the test.

1. Unshare with two collections: one's answers and the answered-pairs record go, the other's answers stay. (P1, P11)
2. The trigger test of section 4, four key states, paid and lapsed; every wrap column byte-identical. It must be shown red against `resolveAccountDek`. (P1 to P4, and the red run)
3. The key module imports nothing that can generate, wrap or store a key (a source check beside the type).
4. Key will not open: 200, memories gone, records kept, `answers_left` right; not served by pull or `/mcp`; gone after the next `?v=4` pull, unshare, or re-share push. (P4, P5)
5. No key: no key appears and every sealed record goes. (P3)
6. Will not open under a good key; malformed, including an answer or cleanup with no collection; unknown origin left and counted. (P6; unknown origin not run)
7. Lapsed, known: as 1, plus an audit row when only sealed records were deleted.
8. Unknown token: nothing written, no wrap read. Wrong token: the other account byte-identical. (E9, P10)
9. Storage error in the sweep: 5xx, memories gone, retry finishes. (P9)
10. An account with no sealed records never reads its wrap.
11. Race in `memory_resolve`, `memory_remember`, `project_create`, `project_update`, replace and push: nothing lands, and the app is told it was not saved. (P7, P8, P12 for storage; messages and project tools not run)
12. The pull with one bad record answers 200, and `memory_resolve` works. (P6 for the pull)
13. A key reset between the list and the open deletes nothing readable.
14. Real Postgres: section 8's two-session races as a script beside `scripts/adr0063-real-pg.mjs`, both orders, with a round count and a deadlock check. (R1 to R13)
15. `c3-property.test.ts` gains resolve and unshare as steps: no record about a collection that is not shared survives its unshare. Today's forget invariant stays.
16. Queued forgets survive an unshare (ADR 0095 step 32, unchanged).
17. Clients: `answers_left` above zero shows the plain sentence; zero or missing shows today's.
18. With PR 113: 1, 2, 4, 6, 11 and 14 again for cleanups and undos; an undo with no words and no collection survives; one with words and no collection is deleted, and none can be stored.

## 16. What was executed, and what was not

Executed, all local and throwaway: E1 to E3b, E7, E9, E11 on main; E4 to E6b, E8 on PR 113; P1 to P13 on a prototype that was never committed; the red run; R1 to R13 on Postgres 16.15. With the prototype in place the connector suite gave the same result as main test by test: 305 passed, and the same 80 failed on both because the native SQLite module was not built in that checkout.

Not executed: those 80 (they include `c2`, `c3`, `c3-property`, ADR 0085, 0092 and 0095), so nothing here says the change is safe against them; the guard on project writes and queued replacements; an account reset racing a sweep; the Neon HTTP driver itself; any client. The prototype's fact row was a second statement keyed on the answer's id; the race script showed that repeats on a retried id, so the build must use one statement.

## 17. Review history

None yet. ADR 0020's and ADR 0061's rules both say this needs an adversarial review before code.
