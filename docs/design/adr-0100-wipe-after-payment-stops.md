# Design record: ADR 0100, wipe after payment stops

Status: Proposed 2026-11-30. A first draft for Jay: not reviewed, nothing built, nothing run.

## Why the connector cannot decide alone

`ENTITLEMENT_GRACE_MS` is seven days from the last proof a device sent (`apps/connector-server/src/entitlement.ts`). A paying person whose devices are off for a month has no proof for a month. Wiping on that erases a paying customer, including app saves no device has pulled. Each proof carries the period's end, but not whether the next period was paid.

ADR 0019 and ADR 0081 keep the two services from linking accounts: the proof carries no account id, and its nonce is an HMAC under a key only the sync server holds. The question in D2 keeps that. The sync server recomputes the nonce of each subscriber for that day's window and answers with a date. It learns that a subscriber uses the connector, which it already learns when it mints a proof. The connector learns an end date; today it is sent the period's end.

New route: one on the sync server, server to server, behind a secret that fails closed when unset, rate limited, with no account id in or out.

## Timeline

| Day | What happens |
|---|---|
| 0 | The subscription ends in Stripe (cancelled at period end, or unpaid after Stripe's own retries). |
| 0 to 15 | Apps and pushes are refused. The Mac and phone show the date and offer a last sync. |
| 1 and 12 | Emails. |
| 15 | The job asks the sync server again. Still ended: everything goes, in one transaction. |

"Ended" is Stripe's status canceled or unpaid. A card being retried (past_due) is not ended.

Subscriptions that ended before this ships start at day 0 on the day it is turned on.

## Open for Jay

1. Email: it means sending a subscriber's address, which only Stripe holds today, to an email provider. Without it, only the app notices are left.
2. Hosted sync is left alone here. Say if "full wipe" meant that as well.
3. What to do with the request log: deleted here.

## Before any of this is built

An adversarial review; test emails only to addresses Jay names; the wording in the privacy policy, the terms and both emails approved by Jay; a production row count and backup path for the connector database, which does not exist from this Mac today.
