# ADR 0099: Unshare hides what apps reported at once, and the next sync deletes it

Status: Proposed 2026-11-30 · Replaces ADR 0098 (PR 114, never accepted) · Review: see the design record

## Context
Unshare leaves the answers apps reported about a collection, and the record of answered pairs, though the privacy policy says it deletes. An answer's collection is sealed inside it. ADR 0098 opened the account key at unshare to find them. Jay, 2026-11-30: "I don't think this is as big a hurdle as you're making", then "Go simple."

## Decision
- D1: `DELETE /client/scope` never opens the account key. ADR 0020 D5 and ADR 0061 D1 stand as written.
- D2: An unshare that really unshares something also deletes the answered-pairs record, in the same statement as the memories. It holds no words and the next push restores the rest.
- D3: On a paid account, sealed reports about a collection with a tombstone are shown to nobody. The next pull at any version, or the next accepted push, deletes them; a push does so before it can clear a tombstone. Both already open the key.
- D4: On an account the connector counts as not paying, a real unshare deletes every report apps filed on the account, in the same statement. Such an account cannot pull them.
- D5: Clients send proof of payment with an unshare, so a paying device quiet for over seven days is not taken for a lapsed one.
- D6: A pull or push reads sealed records and tombstones in one statement, and deletes by id and exact sealed bytes. One record that will not open no longer fails a pull; under a key that opens, it is deleted.
- D7: Cleanups in chat (ADR 0093, PR 113) follow this: the unshare handler there goes, and an undo that cannot name its collection carries no words.

## Consequences
- Easier: no new use of the key, no new lock, no second transaction.
- Harder: a report outlives its unshare, hidden, until the next sync. The privacy policy must say so, and that a subscription's end widens what an unshare deletes.
- Harder: a lapsed account that returns has lost waiting reports about collections still shared.
- Committed to: new policy wording in the code's pull request; a paid account that never syncs again keeps hidden reports until the wipe (ADR 0100, proposed).

## Rejected
- ADR 0098: a key opened on a route lapsed accounts may call.
- The collection's name or a tag beside each record: shows more in a stolen database, or new cryptography.
- The device names the ids: a lapsed device cannot read them.
- Delete every report at any unshare: loses a paying user's reports about other collections.

## What leaves the machine
To the connector, on an unshare: the payment proof other requests already carry. Nothing else.

## Links
Design: docs/design/adr-0099-unshare-without-the-key.md · Amends: 0092 · Governs: 0093
