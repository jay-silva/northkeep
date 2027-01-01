# Design record: ADR 0117, choosing a version on the phone

Status: Accepted 2027-01-01. Code references are names, not line numbers.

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
3. Inside the gate: if the last save failed, save first; if that fails too, refuse and touch nothing. Then rebuild the list, compare the hash, apply, save. `changed`, `gone` or `newer` (an ordinary update arrived) writes nothing and restores the dirty flag. If the save fails, the phone opens the vault again from its file, so the choice is not left in memory, and says it could not save. If the file will not open either, the app locks, as it does when a pull can't be opened.
4. Push the vault. If the push had to replace another device's newer copy, a hold is saved first; if it cannot be saved, nothing is replaced. That device's work must not leave the apps before the person's devices sync again. It ends with this phone's next clean push, with any merging sync, or when another device's copy arrives here.
5. `clearSettled()`. It does not take the push's word for anything; it checks the file itself.

## `clearSettled()`: the only code that clears a row

The press and every refresh call the same function. It is told nothing about what was just chosen. It does something only when a waiting row looks settled.

A row is settled when the vault holds a live memory with `metadata.connector.discarded` equal to the row id (*kept*), or a revision of that project with `metadata.connector.server_id` equal to it (*taken*).

**The proof comes from the file the sync server holds, never from the open vault**, which can hold changes that were never saved:

- Ordinary sync: ask the server for its hash. Then, in one gate section, hash the file, stop unless the two match, open that file and read the settled rows from it.
- Merging sync ("Faster updates") has no whole-file hash: read the settled rows from the file, sync, read them again, and go on with the rows present both times.
- No sync server: read them from the file.

**While the hold is on**, nothing is sent and no taken version is confirmed. Kept rows are still discarded, because the checked file holds them and the apps only go back to the last shared text.

Otherwise, in this order:

1. **Taken, and still the current text:** acknowledge the row with the current revision's id. The apps read the chosen text from then on. Later revisions copy the `server_id` marker, so the marker alone does not say which revision was the choice. It is still current only when the current revision carries the marker and the one before it does not.
2. **Push** the shared projects.
3. **Taken, but edited since:** discard the row, only if the push worked. Acknowledging it would put the old text under the new revision's id, and an app's next save would then replace the edit without a warning.
4. **Kept:** discard the row, whether or not the push worked. The apps go back to the person's last shared text, never the version they turned down.

A shared memory that is too long stops every push. The message then names it, as the Mac does: "Saved on this phone. Your AI apps can't see it yet, because a shared memory is too long", with that memory to open. For any other failure it is "Saved on this phone. Your AI apps will see it after your devices next sync." Settled rows are not offered again on this phone. If the person forgets a kept memory first, the version is offered again: it asks twice, and loses nothing.

## What is shown

App-written text appears in three places: the first status sentence, up to three lines the person's version lacks, and the full record. Saved versions shows the first status sentence of each. All of it is drawn as plain text through the phone's existing `namedText`, which names hidden and direction-changing characters. The app name goes through the same known-app lookup as Review. Every finished step a version would add, change or remove is listed before *Use this one* (ADR 0065). *Use this one* asks once more.

*Keep mine* is the leading button unless a waiting version was written on top of the current one, as on the Mac.

## Limits

- A Mac still offers a version the phone settled but has not cleared. Whichever is chosen there, both texts are kept.
- With ordinary sync, another device holding an unsynced change can replace the synced vault after the rows are cleared. The kept text is then only in that device's `.conflict.bak`. This is the known fork limit; clearing removes the connector's copy too, so here it matters more.
- A project with a newer ordinary update waiting can only be settled on the Mac.
- If a kept version was cleared but the push failed, the apps read the person's last shared text until the next push from any device.
- After a push that replaced another device's copy, a taken version reaches the apps only when the hold ends. Until then they read what they read before.
- The hold delays that device's work leaving the apps; it cannot bring it back. The work stays on that device and in this phone's `.conflict.bak`.
- A row turned down while the hold is on is dropped from the connector too. The fork limit above is likelier then.
- The short summary shortens long lines, link addresses and leading dates, and marks each with "…". It does not say which lines of yours the other version lacks.
- *Use this one* keeps the person's version among the newest five revisions. The phone has no button to bring one back.

## Not in this change

No server route, schema, key or sync protocol change. No automatic settling. The Mac page's summary now counts text an app put in a heading and marks a shortened line; otherwise it is as before.

## Tests

Vault half on a real vault: both choices; a row that changed text under the same id; a head that moved; a new row arriving; rows the phone must not offer. Flow with fake ports: behind, failed check, push not clean, clear fails, already settled elsewhere, no sync server, sample vault. One end-to-end run against the local connector: a phone session settles, and the Mac then finds nothing waiting and holds the kept text.

The attacks from the first review run as tests too: a real failed save for both choices, a press landing inside a refresh, a failed clear followed by a failed push, an edit made before the row is cleared, a shared memory that is too long, a push that replaced another device's copy, a newer update waiting beside an older version, and merging sync.

## Reviews

First, 2026-12-31, NOT CLEARED, on a prototype of the first draft driving the real vault, planner and connector:

- A failed save left the choice in the open vault. The file's hash still matched the server's, so the refresh discarded the only copy. Now the proof is read from the file that was checked, and a failed save is dropped from memory.
- A press landing inside a refresh could be cleared before it was synced. Same cause, same answer.
- Recovering *Use this one* discarded the row instead of acknowledging it, so apps went back to the replaced text with nothing left to retry. Now one function does both.
- An older version was offered while a newer one waited unseen. Such a project now stays with the Mac.
- The sync check never worked with merging sync, which broke the shipped Review too. Fixed on its own, in PR 194.

The same review found that the shipped down-sync could acknowledge a memory whose save had failed. Fixed on its own, in PR 193.

Recheck, the same day, CLEARED WITH WOUNDS: every finding above closed, nothing lost, and three wounds from the fixes, answered above before building:

- Acknowledging a taken version after a later edit put the old text back in front of apps, under the new revision's id.
- A kept version stayed in front of apps for as long as any push was blocked, and the message did not say why.
- A push that replaced another device's copy went on to the apps too.

It also saw two devices on merging sync disagree for good about a project's current version when both changed it at once. Both texts survive. That is in the shipped sync, not here, and needs its own look.

Third, the same day, on the finished code, CLEARED WITH WOUNDS: no text lost. Each wound was fixed:

- The hold was never lifted by merging sync, and on ordinary sync it kept a turned-down version in front of apps until the next clean push. It now ends as described above, and never delays a kept row.
- Leaving the app dropped the question, and coming back within 15 minutes did not ask again. The next unlock now asks at once.
- The Saved versions list drew app text without naming hidden characters.
- The summary skipped headings, so text an app put in one went uncounted, and it shortened lines without saying so. Only the document's own section names are skipped now. Fixed on the Mac too.
- The confirm sheet sent the newest fingerprint, not the one read. It now sends the version that was on screen when it opened.

Tests now also run the phone's real session code: lock and unlock, the hold being set and lifted, and a refresh finishing a clear.

Fourth and last recheck, the same day, CLEARED WITH WOUNDS: all five closed, no text lost, one older wound found. The hold was saved after the upload it guards, so a failed save lost it and the other device's work left the apps without a word. It is now saved before, and a failure stops the upload. A test fails that save. No reviewer rechecked that last fix; their own scripts for it now pass. The owner was told this, and the backup-file limit above, before approving the merge.
