# ADR 0107: People delete their hosted data from the app

Status: Accepted 2026-12-14 (Jay: "Two, good."), third design · Review: CLEARED WITH WOUNDS 2026-12-14, code review found five defects, fixed, recheck pending

## Context
Turning on sync stores an encrypted vault on our server, and Cloud Connect stores shared content. Today the only way to remove the synced vault is to email support. Apple guideline 5.1.1(v) requires deletion inside an app that creates accounts, and allows it to finish later if the app says how long it takes and confirms it. Other linked devices hold full copies and would upload again. Two designs that erased at once failed review: a request already running could write after the erase.

## Decision
- D1: One "Delete my hosted data" action, on the phone and the Mac, covers hosted sync and Cloud Connect. It always closes NorthKeep's own services, even when the app now points at another server. The vault on each device is not touched.
- D2: The action only closes the account. From then on every request for it is refused. The erase runs an hour later, when no request that began before the close can still be running.
- D3: The erase removes only rows tied to the account by its own token. An id someone sent is never proof of ownership.
- D4: The device's own token is the only gate. A lapsed or never-paid account can delete. AI apps and the MCP server get no such tool.
- D5: Closed is final, for this vault and for every device linked to it. The app says so before the person confirms. Saves still waiting on the server are counted on that screen, and never block the deletion.
- D6: Shared brains the account owns end for every member. Brains it only joined stay, without it.
- D7: Deleting does not cancel a subscription. The app says so, and where to do it.

## Consequences
- Easier: deletion without support, and one simple reason it is complete.
- Harder: the app must explain a wait of about an hour and report the end of it.
- Committed to: new privacy wording before release, a kept row per closed account (and its random Apple purchase id, if it has one), and never going back to server code that does not know about closed accounts.

## Rejected
- Erase at once, with checks around each write: two designs left copies behind or erased another account's data.
- A scheduled job with its own secret: ordinary traffic and our 15-minute health check already reach both services.
- Reopening the account, or an undo within the hour: other devices would silently lose entries.

## What leaves the machine
A close request and a status request to each service, carrying the existing token. The Cloud Connect close also carries a count. No content. A person who only used their own server sends that token to NorthKeep's services for the first time.

## Links
Design: docs/design/adr-0107-delete-hosted-data.md · Related: 0009, 0020, 0061, 0063, 0099, 0100, 0103, 0109
