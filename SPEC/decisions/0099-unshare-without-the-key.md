# ADR 0099: Unshare hides what apps reported at once, and the next sync deletes it

Status: Proposed 2026-11-30 · Replaces ADR 0098 (PR 114, never accepted) · Review: see the design record

## Context
Unshare leaves the answers apps reported about a collection, though the privacy policy says it deletes. An answer's collection is sealed inside it. ADR 0098 opened the account key at unshare to find them. Jay, 2026-11-30: "I don't think this is as big a hurdle as you're making", then "Go simple."

## Decision
- D1: `DELETE /client/scope` never opens the account key, and never decides anything by who pays. ADRs 0020 D5 and 0061 D1 stand as written.
- D2: Sealed reports about a collection with a tombstone are shown to nobody, paid or not.
- D3: They are deleted by the next request that opens the key for its own work: a Mac pull (`?v=4` up), a push from any device, before it can clear a tombstone, or an app filing a report.
- D4: An unshare that leaves no memory stored on the account, outside unshared collections, deletes every report, in the same statement as the memories. A report about a collection that is shared but has no memory stored has nothing left to apply to.
- D5: The answered-pairs record stays, as today. It holds no words, and the next Mac push rewrites it.
- D6: Records and tombstones are read in one statement, and deletes name the id and the exact sealed bytes. One record that will not open no longer fails a pull; under a key that opens, it is deleted. Kinds this build does not know are left.
- D7: Cleanups in chat (ADR 0093, PR 113) follow this: the unshare handler there goes, and an undo that cannot name its collection carries no words.

## Consequences
- Easier: no new use of the key at unshare, no new lock, no call to another server.
- Harder: a report outlives its unshare, hidden, until the next sync. On an account that stopped paying, until it unshares everything or is wiped (ADR 0100, proposed). A project an app made that no device has taken in counts as something shared. The policy must say so.
- Committed to: new policy wording in the code's pull request, with no wipe promised before ADR 0100 is live.

## Rejected
- ADR 0098: a key opened on a route lapsed accounts may call.
- Deleting every report when the account looks unpaid (this record's first draft): the payment check fails closed, so a fault deletes a paying user's reports.
- Sending payment proof with an unshare: restores service to apps, and tells the sync server about each unshare.
- The collection's name or a tag beside each record: shows more in a stolen database, or new cryptography.

## What leaves the machine
Nothing new.

## Links
Design: docs/design/adr-0099-unshare-without-the-key.md · Amends: 0092 · Governs: 0093
