# ADR 0093: Tidies itself: an AI app proposes a cleanup, the user's answer in chat applies it, every change can be undone

Status: Proposed 2026-11-30 (milestone 6) · Replaces the draft on PR 95 (never accepted) · Review: see the design record

## Context
Vaults fill with repeats, stale facts and old notes. The November draft merged exact repeats and shelved unused memories with no one asking: zero pairs on the bench vault, Shared scopes skipped, and a schema step that locks out phone build 36. The bench's +4 came from an agent's cleanup. Jay, 2026-11-30: "I want this built so that it just works off answers in chat."

## Decision
- D1: A device app reads the vault for cleanup (`memory_tidy_scan`), files numbered proposals and shows them (`memory_tidy_propose`), and after the user answers applies the items the user named (`memory_tidy_apply`, with the user's words). No connector tools.
- D2: Three kinds: set aside (the existing archive mark), keep one and retire the rest, combine into one text. None forgets or confirms anything.
- D3: Apply takes only a stored proposal, by the app and grant that filed it, once per item, and only if every row is unchanged since.
- D4: A combined text may hold no number its sources lack. An item holding a user-confirmed memory is applied alone, one per call. Tidy changes at most 200 memories a day.
- D5: Every change keeps the user's reported words and can be undone in chat (`memory_tidy_undo`) or in the Mac app's Review, which lists them. Undo restores the original rows or refuses when a later change stands in the way. A memory the owner undid in the app is not proposable again.
- D6: Project paperwork, consolidation rows, a memory in another waiting item, and mixed scopes are refused. 40 items a proposal, 3 waiting, 7 days.
- D7: Proposals and the change list are bounded JSON in vault settings, and in exports. No schema step.
- D8: Nothing runs on its own.

## Consequences
- Easier: one conversation clears many memories, Shared ones included, with no screen.
- Harder: the app is the only witness to the yes; ADR 0092 D3's digit, money and cap rules do not bind it. Jay chose this; those rules would hold nearly every item. `memory_edit` and `memory_forget` already change memories with no yes at all and no undo list.
- Committed to: KNOWN-LIMITS lines; a Mac list with Undo.

## Rejected
- Approval in the Mac app: Jay's choice above.
- ADR 0092 D3 in full: addresses, years and business names hold nearly everything.
- Automatic merging: zero pairs.
- A new table: locks out build 36.

## What leaves the machine
To the device app: pages of excerpts and whole proposal texts, inside its grant, masked like a search. The connector gets Shared changes as today's pushes carry them. Nothing else.

## Links
Design and review log: docs/design/adr-0093-tidies-itself.md · Depends on: ADRs 0084, 0085, 0095 · Narrows: plan rule 19
