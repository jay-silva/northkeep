# ADR 0110: People subscribe inside the iPhone app

Status: Accepted 2026-12-14 (Jay: "One, yes."), not built into a release · Review: CLEARED WITH WOUNDS 2026-12-14, no open defect; a real Apple test purchase is still to be made

## Context
Hosted sync and Cloud Connect cost $10 a month, sold on the web through Stripe (ADR 0010). Apple guideline 3.1.3(b) lets an iPhone app honor a subscription bought elsewhere only if the app sells it too. Jay, 2026-12-14: "Yes, design in-app subscriptions the way that we charge on the iPhone". The seller is Jay's personal Apple account for launch. All his apps move to the company shortly after.

## Decision
- D1: One monthly subscription in the iPhone app, the same service as the web one. Either one unlocks sync and Cloud Connect on every device that shares the vault.
- D2: The sync server decides who is paid, from transactions Apple has signed, never from what the phone says. It checks the signature against Apple's root certificate with Apple's own library, and makes no calls to Apple.
- D3: The purchase carries a random id our server made for that account. Apple never receives an account id or token hash.
- D4: One subscription pays for one vault at a time. Restore Purchases can move it to another vault once every 7 days. The vault that bought the current month can always take it back. Cloud Connect goes on for up to a week on a vault that lost the subscription, so passing one around can keep it on for several.
- D5: Neither seller offers a subscription while the other is paid or may still collect a payment.
- D6: Test purchases work on the live server, because Apple's reviewers need them, for 7 days per vault.
- D7: No link or mention of the web price in the app.

## Consequences
- Easier: a person can subscribe where they are, and the App Store rule is met.
- Harder: two sellers to support. Only Apple can refund or cancel an Apple subscription.
- Cost: Apple keeps 15% in its small business program, otherwise 30% in a subscriber's first year.
- Kept after a deletion: the Apple number of a refunded purchase, with no account, until the month it paid for ends. Without it a refund could be used again.
- Committed to: ADR 0100's wipe stays off until it counts Apple subscribers as paying.

## Rejected
- Keep paying on the web only: the rule above, and nobody could subscribe in the app.
- A link to the web checkout: allowed in the US today, but that rests on a court case still open.
- RevenueCat: easier, but a third company would see who subscribes.
- Asking Apple's server for status: needs another secret key, and signed messages already carry it.

## What leaves the machine
Phone to Apple: the purchase, with the random id. Phone to our sync server: Apple's signed transaction. Apple to our sync server: signed renewal, refund and expiry messages. No vault content.

## Links
Design: docs/design/adr-0110-in-app-subscription.md · Related: 0010, 0081, 0100, 0107
