# Design record: ADR 0117, choosing a version on the phone

Status: Proposed. Code references are names, not line numbers.

## Which versions the phone offers

`planDownSync` (full plan, not `additiveOnly`) already runs on the phone inside `listNeedsYes`. From `plan.conflicts` the phone offers a row only when all hold:

- it is a project row (`kind !== 'page'`);
- `shares_scope` is false, so using it never turns sharing on;
- `reason` is `moved`, `stale`, `legacy` or `milestones_changed`;
- the project has exactly one current document here (`local_revision` is set).

Everything else keeps counting in `waiting_on_mac`. That covers ordinary fast-forwards, `several_heads`, `deleted_here`, pages, and project replaces and forgets. The separate `conflict` flag in the phone's project list means two current documents in the vault; it is not this case and keeps its text.

## The fingerprint

`versionsHash` covers the project slug, the local revision id and text, and for each offered row its id, base, text, app and `pass_changes`, in order. It is made when the list is shown and made again, from a fresh fetch, inside the vault gate at the press. A row's text can change under the same id, so ids alone are not enough. *Keep mine* sends the hash of the whole list. *Use this one* sends the same hash plus one row id.

## Settling

`resolveConflict` is split into two parts that the Mac and the phone both call:

- `settleVersionsInVault({ vault, pending, ... })`: the vault half. No network. Returns what to clear: `{ acked, discards }`.
- the clearing half: `ackPending` for a version taken, `discardPending` for versions not kept.

Phone order, following `yesReview` (ADR 0095):

1. `syncCheck`. `behind` refuses and changes nothing. A failed check also refuses.
2. Fetch the waiting rows, outside the vault gate.
3. Inside the gate: rebuild the list, compare the hash, apply, save. `changed` or `gone` writes nothing and restores the dirty flag.
4. `pushVault`. Only a `clean` push goes on. With no sync server, go on after the save.
5. Clear the rows, then `pushCloud` with the new stamp.

*Keep mine* saves each version not kept as a memory in the project (as ADR 0063 and the Mac do) before anything is cleared. *Use this one* writes over the shown revision; the person's own version stays in history.

## Saved, but not cleared

If step 4 or 5 fails, the choice is saved on the phone and the rows still wait on the server. A row counts as settled here when the vault holds

- a live memory with `metadata.connector.discarded` equal to the row id, or
- a document revision in that project with `metadata.connector.server_id` equal to the row id.

Settled rows are not offered again. On the next refresh, and only when `syncCheck` says in sync (or there is no sync server), the phone discards them by id and pushes the project. The message after the press is "Saved on this phone. Your AI apps will see it after your devices next sync."

If the person forgets that memory before the row is cleared, the version waits again. That is the safe direction.

## What is shown

App-written text appears in three places: the first status sentence, up to three lines the person's version lacks, and the full record. All of it is drawn as plain text through the phone's existing `namedText`, which names hidden and direction-changing characters. The app name goes through the same known-app lookup as Review. Every finished step a version would add, change or remove is listed before *Use this one* (ADR 0065). *Use this one* asks once more.

*Keep mine* is the leading button unless a waiting version was written on top of the current one, as on the Mac.

## Not in this change

No server route, schema, key or sync protocol change. No automatic settling. The Mac page looks and behaves as before.

## Tests

Vault half on a real vault: both choices; a row that changed text under the same id; a head that moved; a new row arriving; rows the phone must not offer. Flow with fake ports: behind, failed check, push not clean, clear fails, already settled elsewhere, no sync server, sample vault. One end-to-end run against the local connector: a phone session settles, and the Mac then finds nothing waiting and holds the kept text.
