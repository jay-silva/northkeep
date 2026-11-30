# ADR 0093: Tidies itself: any AI app walks the user through a cleanup in chat, and the answer applies it

Status: Proposed 2026-11-30 (milestone 6) · Replaces the draft on PR 95 (never accepted) · Review: see the design record

## Context
Vaults fill with repeats, stale facts and old notes. The November draft merged exact repeats and shelved unused memories unasked: zero pairs on the bench, Shared scopes skipped, a schema step phone build 36 refuses. The bench's +4 came from an agent's cleanup. Jay, 2026-11-30: "I want this built so that it just works off answers in chat." "I want to be able to open an agent, regardless of who it is (you, Claude, Grok bot, etc.), and be able to run through the questions, answer them, and have it changed. I don't then want to have to approve myself again."

## Decision
- D1: The Mac's server and Cloud Connect both get `memory_tidy_scan`, `memory_tidy_apply` (with the user's words) and `memory_tidy_undo`. No step waits for a tap.
- D2: Three kinds: set aside (the archive mark), keep one and retire the rest, combine into one text. None forgets or confirms.
- D3: Apply names live ids. An edit makes a new id, so a changed memory refuses.
- D4: A combined text holds no number its sources lack. An item with a user-confirmed memory goes alone in its call. At most 200 memories change a day.
- D5: A Cloud call is recorded on the connector, sealed, and shows to Cloud apps at once. The Mac applies it at its next Sync now, re-checking every rule, with no question.
- D6: Every change keeps the reported words, is listed on the Mac, and can be undone there or in chat. Undo restores the original rows or says why it cannot.
- D7: Paperwork, consolidation rows, mixed scopes and memories not yet on the Mac are refused.
- D8: The change list is bounded JSON in vault settings, and exported. No schema step, no new table.

## Consequences
- Easier: one conversation, in any app, tidies many memories.
- Harder: the app is the only witness to the yes, and the connector must relay it honestly. For cleanup, ADR 0092 D3's wait for numbers, money and accounts does not bind.
- Committed to: KNOWN-LIMITS lines; the Mac list.

## Rejected
- Approval in the Mac app or phone: Jay's words.
- Stored proposals: the same app files and applies them; ids already bind the text.
- ADR 0092 D3 here: holds nearly everything in a real vault.
- A background pull: Jay dropped it (ADR 0096).

## What leaves the machine
To the app: pages of excerpts inside its grant, masked like a search on the Mac. To the connector, Shared scopes only, in ciphertext: ids, kind, reason, user's words, combined text, app and time, until the Mac's vault push lands. In the clear: record id, origin, time.

## Links
Design and review log: docs/design/adr-0093-tidies-itself.md · Depends on: ADRs 0084, 0085, 0092, 0095 · Narrows: plan rule 19, ADR 0085 O2
