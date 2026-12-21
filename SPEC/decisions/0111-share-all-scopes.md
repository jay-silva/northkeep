# ADR 0111: Share all scopes from one list

Status: Proposed 2026-12-21 (Jay: "A 'Share All' button for the scopes") · Review: pending recheck

## Context
Cloud Connect shares one scope at a time, each with its own dialog. Jay wants one button. Invariant #1 says a scope is shared only when the person explicitly, individually marks it, loudly confirmed.

## Decision
- D1: "Share all" opens one list of the private scopes, each with its memory count and its own checkbox, **unticked**. "Select all" ticks them in view. It skips scopes whose sharing was turned off before. The Share button says how many are ticked. Invariant #1 is unchanged.
- D2: Core's `shareableScopes()` makes the list for both apps. It leaves out the inbox, reserved scopes and Shared Brains. A name Cloud Connect cannot unshare, or a memory over its size limit, shows a reason and cannot be ticked. A total over 5,000 memories or 4 MB cannot be sent.
- D3: The app sends the ticked names with the counts shown. Core checks and marks them in one step under the vault lock. If a scope is gone, blocked, or holds more than was shown, nothing is marked.
- D4: One save and one push. When the push is refused, only the marks this call added are taken back, never one Cloud Connect already holds memories for.
- D5: When no answer proves what happened (a timeout, a dropped connection, a server error) or another device pushed meanwhile, the marks stay and the app says so. The Mac finishes with Sync now. The iPhone offers "Send again".
- D6: D4 and D5 also replace the rollback for sharing one scope, on the Mac, the iPhone and the command line. Before, a failed push could leave memories on the server with no Shared badge.
- D7: It covers only scopes listed at that moment. It adds no tool for AI apps and no standing setting.

## Consequences
- Easier: one decision instead of many.
- Harder: one press can send far more, so the counts must be read. One refused scope stops the whole push.
- Sharing a private project lets in what a connected app saved there, as today.

## Rejected
- Starting ticked: the person's act would be unticking.
- Skipping scopes an AI app created: a local app that can write memories can already write into a shared scope, so this protects little and would skip most scopes.
- A setting that shares new scopes: it sends what the person has not seen.

## What leaves the machine
The memories in the ticked scopes, to the same Cloud Connect account, encrypted at rest there. No new recipient and no new kind of content.

## Review
2026-12-21, first pass, against code: NOT CLEARED. It found the badge problem in D6, an undetectable timeout, no retry on the iPhone, an unchecked iPhone path, and a pre-ticked list that broke invariant #1. All five are answered above.

## Links
Extends: 0019, 0038, 0063 · Related: 0050, 0086, 0103
