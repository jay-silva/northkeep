# ADR 0083: Privacy policy and terms state only what the code does today

Status: Accepted 2026-12-01 by the owner (proposed 2026-10-28). Posted December 1, effective December 16, 2026 · Review: CLEARED WITH WOUNDS 2026-11-30; the 2026-12-01 text was reviewed the same day, its must-fix items fixed. The December 2026 text (iPhone subscriptions, deletion) was reviewed 2026-12-21: NOT CLEARED, nine wording faults; recheck found four more; all reworded as the reviewer wrote them

## Context
A 2026-10-28 audit read PRIVACY.md and TERMS.md against the code. Several published claims promised more than the system enforces: a stored record of auto-renewal consent, contributor terms that do not exist, "Self-hosting is fully anonymous" while the iPhone app defaults to hosted servers, a visible-fields list missing connector metadata, an update check that did not name GitHub, and "the Privacy Policy lists all of it". Under the review gate, a false claim is a defect.

## Decision
- D1: A published claim the code contradicts is narrowed to what the code does now. A promise the code does not contradict keeps its published wording. No feature is built here to meet a claim.
- D2: No new commitments: no new deadlines, notice periods, retention periods or absolutes. Lists of recipients and stored fields read "such as", never "all".
- D3: Checkout states the renewal terms. `checkout.sessions.create` adds `custom_text.submit.message`: the subscription renews monthly at the shown price until cancelled, and can be cancelled in the billing portal. `consent_collection` is not set, because it fails when the Stripe dashboard has no terms URL.
- D4: The contributor-terms sentence becomes "you confirm you have the right to do so; we may ask you to agree to separate terms". No outside contribution is merged before a contributor agreement exists.
- D5: The site pages and the sync server deploy together, because the new renewal wording is true only once checkout shows the notice.
- Founder direction, 2026-10-28: the documents describe what the service does now.

## Consequences
- Easier: every changed claim has its source in the design record.
- Harder: payment-provider settings are checked in the provider's dashboard before publication; code cannot check them. The narrowed promises are listed in the design record.
- Committed to: a test pinning the checkout notice; the doc-versus-code pass before each release.

## Rejected
- Building a consent store: adds a schema and a stored record, which is more than a wording change.
- `consent_collection.terms_of_service`: breaks checkout if the dashboard lacks a terms URL.
- Replacing vendor names with categories only: the stack is public in this repo; accuracy is the exposure, not naming.

## What leaves the machine
No new recipient and no new data. Stripe receives a fixed two-sentence checkout notice. The policy now discloses the existing GitHub update check (click only), existing connector metadata, and that checkout also puts the hashed account identifier on the subscription (PR 116).

## Links
Design and review findings: docs/design/adr-0083-policy-accuracy.md · Extends: ADR 0060 · Follows: ADRs 0093, 0099
