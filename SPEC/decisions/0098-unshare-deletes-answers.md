# ADR 0098: Unshare deletes what apps reported, opening the account key only to find it

Status: Proposed 2026-11-30 · Review: not yet run

## Context
Unshare deletes a collection's memories and waiting replacements. Answers apps reported about it, and the record of answered pairs, stay, though the privacy policy and terms promise deletion. Each answer's collection is sealed inside it, so finding the right ones needs the account key, and ADR 0020 D5 and ADR 0061 D1 leave unshare out. Draft ADR 0093 opens the key there with a helper shown creating and re-locking keys on lapsed accounts. Jay (2026-11-30): "Fix the code, then keep the promise."

## Decision
- D1: `DELETE /client/scope` joins ADR 0020 D5's list, paid or lapsed, only when sealed records exist. ADR 0061 D1 gains: an ungated route may open the caller's key to find what to delete, never to serve, store, create or re-lock.
- D2: It opens the key with a function of the stored wrap, token and peppers that holds no storage, never `resolveAccountDek`.
- D3: Order: one transaction (account lock; memories, replacements and the answered-pairs record deleted; tombstone), audit, list sealed records, open the key, delete.
- D4: Key opens: delete records about any unshared collection, and those that will not open or are malformed. No key stored: delete all. Stored key will not open: unshare succeeds, the records stay and are counted in the reply; no app sees them, and the next pull, re-share or unshare that opens the key deletes them.
- D5: Everything an app files, and a push's answered pairs, is stored only after taking that lock and finding no tombstone. An answer and its fact are one step. A refused write says so.
- D6: The pull uses the same sweep; one bad record no longer fails it.
- D7: ADR 0093's cleanups and undos follow D1 to D6. An undo that cannot name its collection carries no words and is kept like a queued forget.
- D8: Kept: queued forgets (ids, ADR 0095), the unshared name and time, the request log.

## Consequences
- Easier: the promise holds, with one stated exception (D4).
- Harder: a running server briefly holds a lapsed account's key and its waiting answers in plain text, the first ungated route to do so.
- Harder: apps may re-ask an answered pair until the next push.
- Committed to: new privacy wording ships with the code.

## Rejected
- Delete every waiting answer: loses answers about collections still shared.
- The name in the clear: key-free, the strongest alternative; widens what a stolen database shows.
- Keyed tags, or re-sealing per pair: new stored data.
- Deleting all when the key will not open: one wrong server setting would erase answers about shared collections. Jay may choose it.

## What leaves the machine
Nothing new: unshare already sends the credential. The reply gains two counts.

## Links
Design: docs/design/adr-0098-unshare-deletes-answers.md · Amends: 0020 D5, 0061 D1, 0092 · Depends on: 0050, 0063, 0073, 0095 · Governs: 0093
