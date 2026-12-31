# ADR 0114: Plain words on the screens that protect you

Status: Accepted 2026-12-30 · Review: NOT CLEARED, then two rechecks CLEARED WITH WOUNDS, all taken in

## Context
Jay wants every screen usable without instruction. The screens that protect people are long because they carry warnings. Shorter text must not hide a risk.

## Decision
- D1: On screen, "passphrase" becomes "password", "device secret" and "recovery secret" become "recovery key", "scope" becomes "folder", on every screen that uses them, the connect page included. Two folders that would show the same name show their full names.
- D2: These always show, never behind a tap: we can't reset a password; we have no copy of the recovery key; anyone who finds the key can read and change shared folders and delete the online copy, and with the password read everything; the key does not hold the memories, and another Mac also needs `vault.nkv`; what sharing copies to our server, who can read it, and that held app changes come in; that a project a web or phone app starts is shared; where to type the connecting code.
- D3: One tap away: what our server always sees, and how it stores shared folders.
- D4: Turning sharing off still asks first, and says that apps may keep what they already read.
- D5: The Mac can save or print the recovery key, after asking for the password. The saved file is the exact file another Mac uses, and its text works in the iPhone's box. It mentions copies on other devices only when one exists. The person must still tick that a copy is kept elsewhere. The key never enters a page address, a log or the clipboard.
- D6: The iPhone keeps every protection its recovery key screen has today.
- D7: Review shows only the changed words, worked out on the device from the exact texts, title, folder, kind and sources. Every changed part shows. Hidden or look-alike characters are named and marked where they are. A change it cannot show opens both full versions and says so. Cut text still holds Yes until opened. Forget and answers show their full text.
- D8: Every confirmation, hold and undo that exists today stays.

## Consequences
- Easier: a new person can finish setup without help.
- Harder: a test pins each D2 warning.
- Weaker: details in D3 take a tap. A saved key file can be stolen, and alone it does what D2 says.
- Ready when each D2 sentence is seen on both devices, SPEC/security-model.md is corrected, a saved key and memory file open on a second Mac home, the key opens a test copy on an iPhone, and a two-part change shows both parts.

## Rejected
- Sharing warning behind a tap: reading it later undoes nothing.
- Letting people skip the recovery key: losing it is final.

## What leaves the machine
Nothing new. Printing hands the key to the person's own printer when they ask.

## Links
Design: docs/design/adr-0114-plain-words.md · Amends: none
