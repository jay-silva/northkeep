# ADR 0111: Share all scopes from one list

Status: Proposed 2026-12-21 (Jay: "A 'Share All' button for the scopes") · Review: pending

## Context
Cloud Connect shares one scope at a time, each with its own confirmation. A person with many collections repeats the same dialog for each. Jay wants one button. Invariant #1 says a scope is shared only when the person explicitly, individually marks it, loudly confirmed.

## Decision
- D1: A "Share all" button sits above the scope list on the Mac and the iPhone. It shares nothing. It opens one confirmation that names every scope it would share, each with its memory count and its own checkbox, ticked. The confirm button says how many are ticked.
- D2: Core offers `shareableScopes()`: scopes with at least one live memory that are not shared, minus the private inbox, reserved scopes and Shared Brains, which `setScopeShared` already refuses. Both apps list exactly that.
- D3: The app sends the ticked names. The Mac's server refuses the whole request if any name is not in `shareableScopes()` or already shared at that moment, so nothing is shared that the list did not show.
- D4: All ticked scopes are marked in one vault save and go in one push. Cloud Connect takes a push whole or not at all. If it refuses, the marks this request added are removed, and marks that were there before stay.
- D5: If the push times out, the app cannot know whether it landed. The marks stay, and the app says so: the scopes show as Shared, Sync now finishes the job, and unsharing removes them.
- D6: It covers only scopes that exist now. A scope made later starts private, as today. There is no standing setting (that is ADR 0086, not built).
- D7: No AI app, MCP tool or command can start it.

## Consequences
- Easier: one decision instead of many.
- Harder: one tap can send far more, so the list and the counts must be read. A push over Cloud Connect's limits fails whole, and the person shares fewer.
- As with any share, rows a connected app saved to a private project and that were held are released when it is shared.

## Rejected
- A setting that shares every new scope: it sends what the person has not seen.
- One confirmation with only a total: the person could not see what they agreed to.
- Leaving everything unticked: that is the list we have today.

## What leaves the machine
The memories in the ticked scopes, to the same Cloud Connect account, encrypted at rest there as for any shared scope. No new recipient and no new kind of content.

## Links
Extends: 0019, 0038, 0063 · Related: 0086, 0103
