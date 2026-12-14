# ADR 0107: People delete their hosted data from the app

Status: Proposed · Review: see the design record

## Context
Turning on sync stores an encrypted vault on our server, and Cloud Connect stores shared content. Today the only way to remove the synced vault is to email support. Apple guideline 5.1.1(v) requires deletion inside an app that creates accounts. Other linked devices hold full copies and would upload again.

## Decision
- D1: One "Delete my hosted data" action, on the phone and the Mac, removes the account's data from hosted sync and Cloud Connect. The vault on each device is not touched.
- D2: The device's own bearer token is the only gate. A lapsed or never-paid account can delete. AI apps and the MCP server get no such tool.
- D3: The account is marked closed before anything is deleted. A closed account refuses every read and write, so no linked device can refill it.
- D4: Turning sync on again is a separate, deliberate step. Version numbers continue from where they stopped, so a device that was away is treated as behind and never as current.
- D5: Shared brains the account owns are deleted for every member. Brains it only joined stay, without it. The app says how many first.
- D6: Deleting does not cancel a subscription. The app says so, and the billing link to Stripe stays until the subscription ends.

## Consequences
- Easier: deletion without support, for paying and lapsed accounts.
- Harder: an action we cannot undo, across two services that can fail separately.
- Committed to: new privacy wording before release, and a kept row per closed account.

## Rejected
- Email support only: Apple asks for it in the app.
- Delete without a closed mark: the next device to sync puts it all back.
- Cancel the subscription too: deleting data and ending payment are different choices.

## What leaves the machine
Two delete requests and two reopen requests, each carrying only the existing bearer token. No content.

## Links
Design: docs/design/adr-0107-delete-hosted-data.md · Related: 0009, 0020, 0061, 0063, 0099, 0100, 0103
