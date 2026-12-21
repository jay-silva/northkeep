# ADR 0111: Share all scopes from one list

Status: Proposed 2026-12-21 (Jay: "A 'Share All' button for the scopes") · Review: CLEARED WITH WOUNDS, wounds fixed

## Context
Cloud Connect shares one scope at a time, each with its own dialog. Invariant #1 wants each scope marked individually.

## Decision
- D1: "Share all" opens one list of the private scopes, each with its memory count and its own checkbox, **unticked**. "Select all" ticks them in view. It skips scopes whose sharing was turned off before, where the vault recorded that (older vaults did not). The Share button says how many are ticked. Invariant #1 is unchanged.
- D2: Core's `shareableScopes()` makes the list for both apps. It leaves out the inbox, reserved scopes and Shared Brains. A name Cloud Connect cannot unshare, a memory over its size limit, or a total over 5,000 memories or 4 MB cannot be sent.
- D3: The app sends the ticked names with the counts shown. Core checks and marks them under the vault lock. If a scope is gone, blocked, or holds more than was shown, nothing is marked.
- D4: One save and one push. When the push is refused, only the marks this call added are taken back, restoring what was there. A scope Cloud Connect says it already holds keeps its mark.
- D5: When no answer proves what happened (a timeout, a dropped connection, a server error) or another device pushed meanwhile, the marks stay and the app says so. Sync now on the Mac, or "Send again" on the iPhone, finishes it.
- D6: D4 and D5 also replace the rollback for sharing one scope, on the Mac, the iPhone and the command line. Before, a failed push could leave server copies with no badge.
- D7: It covers only the scopes listed then. No AI tool, no standing setting.

## Consequences
- Harder: one press can send far more. One refused scope stops the whole push.
- Sharing a private project still lets in what a connected app saved there.

## Rejected
- Starting ticked: the person's act becomes unticking.
- Skipping scopes an AI app created: a local app can already write into a shared scope, so this protects little and skips most scopes.
- A setting that shares new scopes: it sends unseen content.

## What leaves the machine
The ticked scopes' memories, to the same Cloud Connect account. No new recipient or kind of content.

## Review
2026-12-21, first pass, against code: NOT CLEARED. It found D6's badge problem, an undetectable timeout, no iPhone retry, an unchecked iPhone path, and a pre-ticked list that broke invariant #1. Recheck of the code: CLEARED WITH WOUNDS. An iPhone share after hosted deletion kept a false badge, kept marks went unsaid when another device pushed first, "Send again" could vanish, and a failed share read as turned off. All fixed, with tests.

## Links
Extends: 0019, 0038, 0063 · Related: 0050, 0086, 0103
