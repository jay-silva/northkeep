# ADR 0113: Team messages between chats on one Mac

Status: Accepted by the owner 2026-12-30 ("Yes to all.") · Design review: 3 plus rechecks, CLEARED WITH WOUNDS · Code review: NOT CLEARED twice, redesigned, then CLEARED WITH WOUNDS by a fresh reviewer and again on recheck, then CLEARED on the last · Add-on review: CLEARED on the third recheck

## Context
People who run several agents carry messages between them by hand, for example from Claude to Codex and back. ADR 0079 addresses apps, not chats, caps text at 1,000 characters and cannot wake an idle chat. Its reason, that hosts cannot show a push, no longer holds. The owner wants this without T3 Code.

## Decision
- D1: Each app's own way in over a go-between app: Claude Code's inbox, Codex's message queue, and a sidecar in Antigravity.
- D2: Named chats over app names. A chat asks to join a project's team and the user lets it in from the Mac app. The chat id comes from the host app on each call, never from the agent's words.
- D3: A separate encrypted message file and three tools over more fields on 0079 notes. Messages run to 32,000 characters, with delivery tracked for each member. Older builds never open the file.
- D4: One fixed wake sentence for each chat, over a wake for each message. It carries no message text.
- D5: Handoffs behind a switch, off by default. Off, every message is information (0072). On, a member may start work another member hands over, within that project and its own permissions. Letting a chat in and turning this on take the vault passphrase, and an old record is refused once a change is confirmed. No message ever approves anything. Amended 2026-12-31: the switch and Pause are one pair for every project, on a Messages page in the sidebar (the owner: "If it's on for one, it's on for all.").
- D6: 100 deliveries a day for each project, and a Pause that stops sending, waking and reading. Same Mac first; cloud agents follow in their own ADR.

## Consequences
- Easier: Claude hands Codex a day of work and hears back, with nothing pasted.
- Harder: with handoffs on, a bad instruction one agent picked up can reach another, in any project they are both in.
- Harder: three host features to watch. Antigravity needs one NorthKeep add-on, and Claude Code a second NorthKeep entry, one more small process for each open chat.
- Committed to: an unread message is reported to its sender, never shown as delivered.

## Rejected
- T3 Code as the carrier: the owner does not want it, and its send can answer a question meant for the user.
- Message text in the wake: Codex delivers it as a typed prompt.
- Building this in the control plane: two inboxes. It keeps tests, review and merges.

## What leaves the machine
A message goes to the AI provider of the chat that reads it, as pasting does today. NorthKeep sends nothing itself.

## Links
Design: docs/design/team-messages.md · Extends: 0079 (replaces its "a local daemon or bus" rejection) · Follows: 0072, 0034
