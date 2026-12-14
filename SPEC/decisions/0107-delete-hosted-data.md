# ADR 0107: People delete their hosted data from the app

Status: Parked 2026-12-13, not cleared after two reviews · Review: see the design record

## Context
Turning on sync stores an encrypted vault on our server, and Cloud Connect stores shared content. Today the only way to remove the synced vault is to email support. Apple guideline 5.1.1(v) requires deletion inside an app that creates accounts. Other linked devices hold full copies and would upload again.

## Decision
- D1: One "Delete my hosted data" action, on the phone and the Mac, removes the account's data from hosted sync and Cloud Connect. The vault on each device is not touched.
- D2: The device's own bearer token is the only gate. A lapsed or never-paid account can delete. AI apps and the MCP server get no such tool.
- D3: The account is marked closed before anything is deleted. A closed account refuses every read and write, so no linked device can refill it.
- D4: Closed is final. That vault can never use hosted sync, Cloud Connect or a new subscription again. Syncing later needs a new vault. The app says so before the person confirms.
- D5: Shared brains the account owns are deleted for every member. Brains it only joined stay, without it. The app says how many first.
- D6: Deleting does not cancel a subscription. The app says so, and the billing link to Stripe stays until the subscription ends.

## Consequences
- Easier: deletion without support, for paying and lapsed accounts.
- Harder: an action we cannot undo, across two services that can fail separately. Someone who changes their mind must start a new vault.
- Committed to: new privacy wording before release, and a kept row per closed account.

## Rejected
- Email support only: Apple asks for it in the app.
- Delete without a closed mark: the next device to sync puts it all back.
- Reopening the account: review showed entries silently lost on other devices, on both sync versions. It needs a real merge, which is its own decision.
- Cancel the subscription too: deleting data and ending payment are different choices.

## What leaves the machine
Two delete requests, each carrying only the existing bearer token. No content.

## Links
Design: docs/design/adr-0107-delete-hosted-data.md · Related: 0009, 0020, 0061, 0063, 0099, 0100, 0103
