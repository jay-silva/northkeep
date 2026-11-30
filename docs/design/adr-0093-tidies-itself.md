# Design record: ADR 0093, Tidies itself

Draft of 2026-11-30, against main at 112f7b8. Replaces the 2026-11-25 draft on PR 95 (branch claude/drafts-m5-m6-m8), which stays there as history. Examples are fictional. Method names are the anchor; line numbers drift.

## 1. Why the November draft was replaced

| November draft | Now |
|---|---|
| NorthKeep merges exact repeats on its own | Zero pairs on the 130-memory bench vault. The save check (ADR 0085) already stops new ones. Dropped. |
| Unused memories go cold after 90 days | Needs a use table, a log fold and 90 days of history, skips Shared scopes, and does nothing for a mess that exists today. Dropped. |
| Three new tables, schema 0.6 | Phone build 36 opens 0.4 and 0.5 only. Dropped. |
| `memory_tidy` shelves what the person named | Kept in spirit: this is the whole milestone now. |
| Its merge form lower-cased and collapsed spaces | `saveNormalForm` on main keeps case and layout because they carry facts. Nothing here merges by a text rule. |

The bench measured the kind of cleanup this builds: an agent reads the memories and writes the tidy version. It scored 95 against 91. That was one agent, one model, one fictional life. It does not measure this tool.

## 2. Who can do what

| Step | Device AI app | Cloud AI app | Owner in the Mac app |
|---|---|---|---|
| Read memories for cleanup | yes, inside its grant | no | yes |
| Propose | yes, inside its grant | no | no need |
| Apply, skip, undo | no | no | yes |

A device app can already rewrite a memory (`memory_edit`) and forget one (`memory_forget`) with no approval. Proposing is weaker than both. The gate exists because a cleanup is bulk: an app following a bad instruction found in saved text could change forty memories in one call.

There is no terminal command for apply or undo, on purpose: an app that can run commands would hold it. An app with a shell can still drive the Mac app's local page, or open the vault file with a stored key. Milestones and owner confirmation already have that limit.

## 3. Reading: `memory_tidy_scan`

Input: `scope` (optional), `cursor` (optional). Output: up to 50 rows, a `next_cursor`, `total`, and this app's view of waiting proposals (counts by state).

- Rows: live memories in the grant, minus project paperwork (which includes rows already set aside) and rows with consolidation lineage.
- Each row: id, type, scope, source, created_at, `content` (the first 240 characters, one line), `chars` (full length), and `flags`: `repeat_of` (same scope and equal `saveNormalForm`, pointing to the newest of the group), `old_note` (`isOldAgentNote`), `long` (over 2,000 characters), `imported` (source starts `import:`), `archive_like` (text starts with "Decisions archive" or "Archive"), `confirmed` (1 chat, 2 user), `shared`.
- Order: scope, then the first 80 characters with digits removed and lower-cased, then age, then id. Near-identical notes that differ by a number come out side by side. The whole pass is one sort, no row-by-row comparison.
- The cursor is the last row's id. If that memory is gone the call says so and the app starts again.
- Text key is `content`, so return masking (ADR 0060) covers it. Ids and scopes are logged like a list. The full text is one `memory_list` or search away, as today.

What this adds: an app could already read every memory by listing and searching; now it can page through all of them, in excerpts, in order. Scoped connections see only their scopes.

## 4. Proposing: `memory_tidy_propose`

Input: `items`, 1 to 40, each one of:

- `set_aside`: `ids` (1 to 20), `reason`.
- `keep_one`: `keep`, `retire` (1 to 19 ids), `reason`.
- `combine`: `ids` (2 to 8), `text` (1 to 4,000 characters), `reason`.

`reason` is at most 200 characters, flattened to one line.

Checked per item, and one bad item does not sink the rest. The reply lists each refused item with its position and why:

- Every id is a full id of a live memory in the grant. A missing id and an ungranted id answer the same.
- No project paperwork, no consolidation lineage.
- `keep_one` and `combine`: one scope. `combine`: one type. No id twice in an item.
- No id already in a waiting item of any proposal.
- `combine` in a Shared scope: text within the shared entry limit. Under masking tier 1 and up, `combine` is refused, like a rewrite (the app saw masked text). The other kinds carry ids only.
- `combine` text that is only whitespace is refused.

Accepted items are stored with each row's id and entry hash. At most 3 proposals may hold waiting items; a fourth is refused whole. A proposal older than 30 days is dropped at the next write of the store. Total stored JSON is capped at 256 KB; a proposal that would pass it is refused whole. Nothing in the memories changes.

A proposal whose every item was refused stores nothing.

## 5. The owner's screen

Review in the Mac app gains a first block, "Cleanup", above the existing two. It holds:

1. Waiting proposals, oldest first: app name as a safe value, date, number of items. Each item is a card: a kind label ("Set aside", "Keep one", "Combine"), a plain sentence of what Apply does, each memory's whole text in a labelled box with its collection, type, date, source, and badges (Shared, You confirmed this, Confirmed in chat), the result text for a combine, and "<app> says: <reason>" as a value in its own box. Buttons: Apply, Skip.
2. "Apply all (N)" per proposal, with a confirm box that counts what happens. It leaves out items holding a confirmed, identity or procedural memory, and says how many it left.
3. "Changes made", newest first, with Undo and the reason when Undo cannot run.

Texts are set with `textContent`. Long texts scroll inside their box; nothing is cut. Buttons are at least 44 px, type at least 11 px, dialogs trap focus.

API, token-gated and unlock-gated like the rest, under `/api/tidy/`: `GET list`, `POST apply` `{plan, items:[{n, hash}]}`, `POST skip` `{plan, items:[n]}`, `POST undo` `{change}`. Apply with several items applies each in its own transaction, saves once, and reports each result, so one stale item does not stop the others.

The hash covers plan id, item number, kind, scope, every row's id, entry hash, current confirmation, the keep id, the proposed text and the reason. The server recomputes it from the vault, under the vault lock, and refuses on a difference.

## 6. What Apply writes

- Set aside: for each row, the existing `markArchive` step (a new row with the archive mark; the old row points to it). Search on the device and the connector skips it; `memory_list`, reading by id, the Memories page and exports still have it.
- Keep one: `markReplaced(retired, keep)` for each.
- Combine: one new memory (scope and type of the originals, source the proposing app, unconfirmed, confidence 0.9), then `markReplaced(original, new)` for each. If an original was confirmed the card says the new one will not be.

Each re-checks, inside its transaction, that every row is live with the recorded id and hash and that the section 4 rules still hold. One change row is appended: id, time, plan, item, kind, scope, app, the id pairs written, and later `undone_at`. No text.

## 7. Undo

Newest or oldest, any order, each inside one transaction:

- Set aside: the marked row must still be live and the original must still point to it. The original's replaced mark is cleared and the marked row points to the original. Id and dates come back.
- Keep one: `clearReplaced(retired, keep)` for each, with its refusals.
- Combine: the combined memory must still be live and unchanged. Each original is cleared, then the combined memory is marked replaced by the first of them.

A row forgotten since stays forgotten and the rest come back; if none can come back it refuses. A second undo says it was already undone. Clearing replaced marks touches only columns outside the entry hash, so the chain verifies. `clearReplaced` refuses when the survivor is project paperwork or was consolidated; the message says what to undo first when that is another change in the list.

## 8. Storage

Two keys in `vault_meta`: `tidy_plans` and `tidy_changes` (newest 1,000). Older builds ignore unknown keys and vault sync carries them, as with `forgotten_connector_ids`. Unreadable JSON reads as empty. Both appear in the export as `tidy: {plans, changes}`, with the proposed texts, so export stays complete.

A plan's decided items drop their text and reason, so waiting text does not linger in the synced vault. Plans with no waiting item are removed.

## 9. Shared collections and sync

- The connector push compares entry ids and hashes, so each kind is pushed by the next push: a set-aside row is a new id with the archive flag, a retired row leaves, a combined row arrives.
- A cloud replace waiting on a retired row is dropped at the next pull as today (KNOWN-LIMITS), and a cloud forget of a row that got a new id is no longer matched to it. The screen does not know about cloud queues. Documented.
- Two devices applying before they sync: whole-file vault sync keeps one (existing limit).

## 10. Limits stated in KNOWN-LIMITS

Retired and set-aside text stays in history and exports, also after the survivor is forgotten. The app's reason and combined text are its own words. An app with a shell on the Mac is outside the gate. Cloud apps cannot propose. The phone does not show the list. The change list keeps 1,000.

## 11. Acceptance test

`e2e/tidies-itself.test.ts`, on a throwaway vault, with real MCP clients and the real local web API. A read-only verifier then drives a vault with the same fictional memories and waiting proposals in the in-app browser. The cases, shaped on a real vault's mess:

1. Two "Decisions archive" notes in a Shared project collection outrank a fact. Before: a search returns an archive first. Propose set aside; search unchanged. Apply; the fact is first and neither archive is returned. Undo; both back with their first ids.
2. A wrong imported year against a newer one. Keep one; search returns only the right year.
3. Nine near-identical build notes. Scan lists them side by side; combine eight into one, set aside one; search returns the combined one.
4. Two exact repeats. Scan flags `repeat_of`; keep one.

And: a proposing app cannot apply (no such tool; the connection's tool list is checked); a memory edited after the proposal makes its item refuse; a confirmed memory is left out of Apply all; a scoped app cannot see or propose outside its scope and gets the same words for a missing id; a fourth waiting proposal is refused; export holds every row and the list; the hash chain verifies; schema version is still 0.5.

## 12. Not verified here

- The Mac app's screen on a real device beyond the in-app browser.
- The connector with a real push of set-aside rows (its copy of the rule is read by test only).
- Whether agents propose good cleanups. The supervised first pass measures that.

## Review log

(to be added)
