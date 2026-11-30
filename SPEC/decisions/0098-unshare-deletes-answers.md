# ADR 0098: Unshare deletes what apps reported, opening the account key only to find it

Status: Superseded 2026-11-30 before acceptance; a design that opens no key at unshare was chosen instead, in its own record. Proposed 2026-11-30 · Review: rounds 1 to 3 CLEARED WITH WOUNDS; round 3 left no open design defect, with test 19 on a real Neon server still to run

## Context
Unshare leaves answers apps reported about a collection, and the record of answered pairs, though the privacy policy promises deletion. An answer's collection is sealed inside it; finding it needs the account key, which ADRs 0020 D5 and 0061 D1 keep from unshare. Jay (2026-11-30): "Fix the code, then keep the promise."

## Decision
- D1: `DELETE /client/scope` joins ADR 0020 D5's list, paid or lapsed, only when sealed records exist. ADR 0061 D1 gains: an ungated route may open the caller's key to find what to delete, never to serve, store, create or re-lock.
- D2: The opener holds no storage; never `resolveAccountDek`.
- D3: One transaction: account lock, counter, memories, replacements, tombstone, answered-pairs record (only if something was really unshared), one read of sealed records and tombstones. Then audit, open the key, delete matches by exact bytes. One deadlock retry.
- D4: Key opens: delete records about unshared collections, and known ones unopenable or malformed. No key stored: delete all known. Key will not open: unshare succeeds; records stay, hidden and counted, until a pull, re-share or unshare opens it. Unknown kinds: left, counted.
- D5: What an app files is stored only after that lock and a tombstone check; an answer and its fact are one step. A push locks first and stores its pairs with its memories. Refused writes say so.
- D6: Pull and push use that read; one bad record no longer fails a pull.
- D7: ADR 0093 follows this. An undo that cannot name its collection carries no words and is kept.
- D8: Kept: queued forgets, the unshared name and time, the request log.
- D9: Answers earlier unshares left go the same way; an old answered-pairs record, at the next push, real unshare or request. No clean-up pass.

## Consequences
- Easier: the promise holds, with D4's and D9's exceptions.
- Harder: the server briefly holds a lapsed account's key and waiting answers in plain text.
- Harder: apps may re-ask answered pairs until the next push, and wait during one.
- Committed to: new privacy wording with the code; a real Neon check before merge.

## Rejected
- Delete every waiting answer: loses answers about collections still shared.
- The name in the clear: strongest alternative; widens what a stolen database shows.

## What leaves the machine
Nothing new; the reply gains two counts.

## Links
Design: docs/design/adr-0098-unshare-deletes-answers.md · Amends: 0020 D5, 0061 D1, 0092 · Depends on: 0050, 0063, 0073, 0095 · Governs: 0093
