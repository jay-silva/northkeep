# ADR 0093: Tidies itself: an AI app proposes a cleanup, the owner applies it, every change can be undone

Status: Proposed 2026-11-30 (milestone 6) · Replaces the draft on PR 95 (never accepted) · Review: see the design record

## Context
Vaults fill with repeats, stale facts and old notes. The November draft merged exact repeats and shelved unused memories with no one asking. It merged nothing on the bench vault, skipped Shared scopes and needed a schema step that locks out phone build 36. The bench's +4 came from an agent's cleanup.

## Decision
- D1: A device app may read the vault for cleanup (`memory_tidy_scan`) and hand in proposals (`memory_tidy_propose`). It cannot apply, skip or undo one. No connector tools, no terminal command.
- D2: Three kinds: set aside (the existing archive mark), keep one and retire the rest, combine into one text. None forgets anything.
- D3: Only the owner applies, in Review in the Mac app. Each item shows every memory's whole text and the result. Apply carries a hash of what was shown; NorthKeep recomputes it and refuses if any memory changed.
- D4: Apply all covers shown items, after a confirm box, and never one holding a confirmed, identity or procedural memory; those are applied one by one.
- D5: Every change is listed with Undo, which brings back the original rows with ids, dates and marks, or refuses when a later change stands in the way.
- D6: Project paperwork, consolidation rows, a memory already in a waiting item, and a mix of scopes are refused. Limits: 40 items a proposal, 3 proposals waiting, 4,000 characters a text.
- D7: Proposals and the change list live in vault settings as bounded JSON, and in exports. No schema step.
- D8: Nothing runs on its own. Automatic merging and shelving leave this milestone.

## Consequences
- Easier: one sitting clears many memories, Shared ones included; older phones keep working.
- Harder: cleanup waits for the owner at a Mac.
- Committed to: KNOWN-LIMITS lines; retired text stays in history; an app with a shell on the Mac is outside this gate, as it is for confirming a memory.

## Rejected
- Yes in chat: the app would be the only witness, for many memories at once, around ADR 0092's rules on which facts wait.
- Automatic merging: zero pairs on the bench.
- A new table: locks out build 36.
- A cold tier: the archive mark already reaches device and cloud search.

## What leaves the machine
To the connected device app: a paged list of the memories its grant covers (excerpts, masked like a search) and its proposals' states. The connector sees a set-aside, retired or combined Shared memory as today's pushes carry them. Nothing else.

## Links
Design and review log: docs/design/adr-0093-tidies-itself.md · Depends on: ADRs 0084, 0085, 0095 · Narrows: plan rule 19
