# ADR 0117: The phone can settle waiting project versions, one shown choice at a time

Status: Accepted by the owner 2027-01-01 ("Merge") · Design review: NOT CLEARED, then CLEARED WITH WOUNDS · Code review: CLEARED WITH WOUNDS twice; the last wound was fixed but not rechecked by a reviewer

## Context
When a connected app saves a project on top of an older version, that version waits for the person (ADR 0063). Only the Mac could settle it; the phone said "Review on your Mac", because the founder kept the phone to additions "until it has a preview screen". Jay approved that screen, shown for Mac and iPhone, on 2026-12-31 ("Yeah, much better."). The Mac page shipped in PR 190.

## Decision
- The phone settles waiting project versions itself, over sending the person to the Mac. Bulk sync on the phone still only adds.
- It offers only versions of a shared project with one current document here. Versions that would share a project, bring back a deleted one, meet two current documents, or sit beside a newer ordinary update, and all summary pages, stay with the Mac.
- A choice is bound to a fingerprint of everything shown. Anything different at the press changes nothing and shows the new state.
- Order: check the phone holds the synced copy, save here, sync that save, and only then clear the waiting versions. Over clearing first, which could lose the only copy.
- One function clears versions, after a press and on every refresh. It reads what was settled from the saved file the sync server holds, over trusting the open vault, which can hold a change that was never saved.
- A version settled here but not yet cleared is hidden on this phone and cleared later.

## Consequences
- Easier: a person with only a phone can finish the job.
- Harder: two devices can settle. A Mac may ask again about a version the phone has not cleared yet; both texts are kept.
- Committed to: one shared settle function for Mac and phone, so they cannot drift.

## Rejected
- Settling old versions automatically: guesswork where data was once lost (ADR 0063).
- Calling the Mac's one-step resolve from the phone: it clears before the vault is synced.

## What leaves the machine
Nothing new: the same vault sync, the same acknowledge and discard ids, the same push of shared projects.

## Links
Design: docs/design/phone-version-choice.md · Extends: ADRs 0063, 0095
