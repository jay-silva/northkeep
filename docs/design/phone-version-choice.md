# Design record: ADR 0117, choosing a version on the phone

Status: Proposed. Code references are names, not line numbers.

## Which versions the phone offers

`planDownSync` (full plan, not `additiveOnly`) already runs on the phone inside `listNeedsYes`. From `plan.conflicts` the phone offers a row only when all hold:

- it is a project row (`kind !== 'page'`);
- `shares_scope` is false, so using it never turns sharing on;
- `reason` is `moved`, `stale`, `legacy` or `milestones_changed`;
- the project has exactly one current document here (`local_revision` is set);
- no newer version of that project waits as an ordinary update (`plan.replacements`). The phone does not take those in (ADR 0063), so it would be asking about an old version without saying a newer one exists.

Everything else keeps counting in `waiting_on_mac`. That covers ordinary fast-forwards, `several_heads`, `deleted_here`, pages, and project replaces and forgets. The separate `conflict` flag in the phone's project list means two current documents in the vault; it is not this case and keeps its text.

## The fingerprint

`versionsHash` covers the project slug, the local revision id and text, and for each offered row its id, base, text, app and `pass_changes`, with the rows sorted by id (the server promises no order). It is made when the list is shown and made again, from a fresh fetch, inside the vault gate at the press. Text can't change under one id today, but nothing should depend on that. *Keep mine* sends the hash of the whole list. *Use this one* sends the same hash plus one row id. If an ordinary update has arrived since, the project is no longer offered, so the press changes nothing.

## Settling

`resolveConflict` is split. `settleVersionsInVault({ vault, pending, ... })` is the vault half, used by the Mac and the phone. It touches no network. The Mac then clears as it does today: it opens its vault from the file for each request.

On the phone a press does this:

1. `syncCheck`. `behind`, or a failed check, refuses and changes nothing.
2. Fetch the waiting rows, outside the vault gate.
3. Inside the gate: if the last save failed, save first. Then rebuild the list, compare the hash, apply, save. `changed` or `gone` writes nothing and restores the dirty flag. If a save fails, the phone opens the vault again from its file, so the choice is not left in memory, and says it could not save.
4. Push the vault. The result is not trusted; step 5 finds out for itself.
5. `clearSettled()`.

## `clearSettled()`: the only code that clears a row

The press and every refresh call the same function. It is told nothing about what was just chosen. It does something only when a waiting row looks settled.

A row is settled when the vault holds a live memory with `metadata.connector.discarded` equal to the row id (*kept*), or a revision of that project with `metadata.connector.server_id` equal to it (*taken*).

**The proof comes from the file the sync server holds, never from the open vault**, which can hold changes that were never saved:

- Ordinary sync: ask the server for its hash. Then, in one gate section, hash the file, stop unless the two match, open that file and read the settled rows from it.
- Merging sync ("Faster updates") has no whole-file hash: read the settled rows from the file, sync, read them again, and go on with the rows present both times.
- No sync server: read them from the file.

Then, in this order:

1. Acknowledge the taken rows, with the revision id found in the file. After this the apps read the chosen text.
2. Push the shared projects.
3. Discard the kept rows. They go last, so a failed push leaves the row waiting, and that is what makes the next refresh try again.

If any step fails, the message is "Saved on this phone. Your AI apps will see it after your devices next sync." and settled rows are not offered on this phone. If the person forgets a kept memory first, or the vault drops the taken revision (it keeps the newest five), the version is offered again. It asks twice, and loses nothing.

## What is shown

App-written text appears in three places: the first status sentence, up to three lines the person's version lacks, and the full record. All of it is drawn as plain text through the phone's existing `namedText`, which names hidden and direction-changing characters. The app name goes through the same known-app lookup as Review. Every finished step a version would add, change or remove is listed before *Use this one* (ADR 0065). *Use this one* asks once more.

*Keep mine* is the leading button unless a waiting version was written on top of the current one, as on the Mac.

## Limits

- A Mac still offers a version the phone settled but has not cleared. Whichever is chosen there, both texts are kept.
- With ordinary sync, another device holding an unsynced change can replace the synced vault after the rows are cleared. The kept text is then only in that device's `.conflict.bak`. This is the known fork limit; clearing removes the connector's copy too, so here it matters more.
- *Use this one* keeps the person's version among the newest five revisions. The phone has no button to bring one back.

## Not in this change

No server route, schema, key or sync protocol change. No automatic settling. The Mac page looks and behaves as before.

## Tests

Vault half on a real vault: both choices; a row that changed text under the same id; a head that moved; a new row arriving; rows the phone must not offer. Flow with fake ports: behind, failed check, push not clean, clear fails, already settled elsewhere, no sync server, sample vault. One end-to-end run against the local connector: a phone session settles, and the Mac then finds nothing waiting and holds the kept text.

The attacks from the first review run as tests too: a real failed save for both choices, a press landing inside a refresh, a failed clear followed by a failed push, a newer update waiting beside an older version, and merging sync.

## Reviews

First, 2026-12-31, NOT CLEARED, on a prototype of the first draft driving the real vault, planner and connector:

- A failed save left the choice in the open vault. The file's hash still matched the server's, so the refresh discarded the only copy. Now the proof is read from the file that was checked, and a failed save is dropped from memory.
- A press landing inside a refresh could be cleared before it was synced. Same cause, same answer.
- Recovering *Use this one* discarded the row instead of acknowledging it, so apps went back to the replaced text with nothing left to retry. Now one function does both.
- An older version was offered while a newer one waited unseen. Such a project now stays with the Mac.
- The sync check never worked with merging sync, which broke the shipped Review too. Fixed on its own, in PR 194.

The same review found that the shipped down-sync could acknowledge a memory whose save had failed. Fixed on its own, in PR 193.
