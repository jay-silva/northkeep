# ADR 0100: Cloud Connect wipes an account 15 days after payment stops

Status: Proposed 2026-11-30, second draft. First draft NOT CLEARED · Review: see the design record

## Context
Shared content stays on the connector after a subscription ends, until the person unshares it or asks. Jay, 2026-11-30: "I do want a full wipe, but probably 15 days after no payment or something with a couple of clear notices." The connector does not know who pays, and the sync server's stored status can say ended for someone Stripe still charges.

## Decision
- D1: A daily job deletes an account's content from the connector, no sooner than 15 days after its subscription ended in Stripe. Hosted sync's encrypted vault is not touched.
- D2: Stripe decides, live, in the same run. The sync server lists every subscription that is not canceled and works out each owner. An owner it cannot work out, an error, the wrong Stripe account or an empty list stops the whole run.
- D3: The connector asks about an account by its recent attestation nonces. If any of them, or the same email in Stripe, has a subscription that is not canceled, the account is paying. No match is unknown. Only "ended" moves forward.
- D4: Allowlisted, ever-allowlisted and self-hosted accounts are never wiped. A missing allowlist stops the run.
- D5: Until the wipe a device may pull and acknowledge what apps saved. Pushing and app reads stay refused.
- D6: Notices: in the Mac and phone apps with the date, and two emails, on days 1 and 12, to the address Stripe holds.
- D7: The email spacing wins over the date. The second goes 11 days or more after the first; the wipe 14 days or more after the first and 3 or more after the second. On time that is day 15; late, later.
- D8: Deleted: memories, reports, queues, keys, sign-ins, request log. Kept, so an old device cannot bring content back: the account row with its version numbers, and the names and times of unshared collections.
- D9: The wipe re-asks Stripe, then locks the account row and checks nothing changed. Report-only mode sends no email and deletes nothing. Runs are capped. Jay turns on each step.

## Consequences
- Easier: one clear rule, and a limit on what any other gap leaves behind.
- Harder: unattended deletion that cannot be undone.
- Accepted: some ended accounts are never wiped.
- Committed to: new privacy and terms wording, and notice to current subscribers.

## Rejected
- The sync server's stored status: it missed a paying customer in test.
- Wipe when proofs stop: erases people whose devices were off.

## What leaves the machine
Connector to sync server: opaque nonces and their days. Back: paying, ended with a date, or unknown. Sync server to Stripe: reads. Sync server to the email provider: the subscriber's email and the notice.

## Links
Design: docs/design/adr-0100-wipe-after-payment-stops.md · Depends on: 0010, 0038, 0061, 0063, 0081 · Related: 0099
