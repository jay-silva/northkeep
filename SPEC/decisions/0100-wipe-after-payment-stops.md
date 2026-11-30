# ADR 0100: Cloud Connect wipes an account 15 days after payment stops

Status: Proposed 2026-11-30, not reviewed · Review: see the design record

## Context
Shared content stays on the connector after a subscription ends, until the person unshares it or asks. Jay, 2026-11-30: "I do want a full wipe, but probably 15 days after no payment or something with a couple of clear notices." His answers on the details are in the design record. The connector does not know who pays. It sees payment proofs from devices, and a quiet device looks the same as a cancelled one.

## Decision
- D1: A daily job deletes everything the connector holds for an account 15 days after its subscription ended. Hosted sync's encrypted vault is not touched.
- D2: The end date comes from the sync server, never from a missing proof. The connector keeps the latest attestation nonce per account and asks the sync server about it. The answer is active, ended on a date, or unknown. Unknown, an error or no answer never wipes.
- D3: The sync server finds the subscriber by recomputing nonces under its own key. It is not told the connector account; the connector is not told the subscriber.
- D4: Allowlisted and self-hosted accounts are never wiped.
- D5: During the 15 days a device may still pull and acknowledge what apps saved. Pushing and app reads stay refused.
- D6: Notices: a message in the Mac and phone apps from the day payment stops, with the date; and email 1 and 12 days after, to the address held by Stripe.
- D7: No wipe unless both emails were accepted for delivery. A renewal at any point cancels it.
- D8: What is deleted: memories, reports, queues, keys, sign-ins, request log. Kept: the names and times of unshared collections, which stop an old device sharing them again.
- D9: The job starts in report-only mode, capped per run, and is turned on by Jay after a look at its counts.

## Consequences
- Easier: one clear rule, and a limit on what any other deletion gap can leave behind.
- Harder: deletion that cannot be undone, run unattended on production.
- Harder: after a renewal a person pairs apps again and their devices push again.
- Committed to: new privacy and terms wording, and a notice to current subscribers before it starts.

## Rejected
- Wipe when proofs stop: erases paying people whose devices were off.
- Wipe at cancellation: no last sync, and a failed card looks like a cancellation.
- App notices only: nobody sees them if the app stays closed.
- Wiping hosted sync too: it can be a person's only copy.

## What leaves the machine
Connector to sync server: opaque nonces. Sync server to connector: active, or an end date. Sync server to the email provider: the subscriber's email and the notice.

## Links
Design: docs/design/adr-0100-wipe-after-payment-stops.md · Depends on: 0010, 0038, 0061, 0081 · Related: 0099
