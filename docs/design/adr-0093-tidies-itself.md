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
| Apply | yes, its own proposal, the items the user named | no | no need |
| Undo | yes, inside its grant | no | yes |

Jay, 2026-11-30: "I want this built so that it just works off answers in chat." The first version of this draft had only the owner apply, on a Mac screen. That version and its unfinished review are dropped.

What that gives up, stated plainly: the app reports the user's yes and NorthKeep cannot check it. An app following a bad instruction found in saved text can propose and apply by itself. A device app can already rewrite (`memory_edit`) or forget for good (`memory_forget`) any memory in its grant with no yes, no list and no Undo, so this adds a route that is weaker on damage (nothing is lost, all listed, all undoable) and stronger on volume (many rows in one call). The daily cap, the per-item binding and the Mac list bound the volume.

ADR 0092 D3 holds answers about digits, money, work and accounts for the user's tap, three a day. Tidy does not import it: those words are in nearly every memory of a real vault, and the user said answers in chat are enough. Two differences keep it from being the same thing by another door: tidy never adds a confirmed mark, and nothing it does is final. Tidy does not count against, or reset, 0092's daily count.

## 3. Reading: `memory_tidy_scan`

Input: `scope` (optional), `cursor` (optional). Output: up to 50 rows, `next_cursor`, `total`, this app's waiting proposals (id, age, item numbers), and the newest 20 changes in the grant (id, time, kind, count, app, undone).

- Rows: live memories in the grant, minus project paperwork (which includes rows already set aside) and rows with consolidation lineage.
- Each row: id, type, scope, source, created_at, `content` (the first 240 characters, one line), `chars` (full length), and `flags`: `repeat_of` (same scope and equal `saveNormalForm`, naming the newest of the group), `old_note` (`isOldAgentNote`), `long` (over 2,000 characters), `imported` (source starts `import:`), `archive_like` (text starts with "Decisions archive", "Archive" or "Cloud version not kept", with or without a heading mark), `confirmed` (1 chat, 2 user), `shared`.
- Order: scope, then the first 80 characters with digits removed and lower-cased, then age, then id. Near-identical notes that differ by a number come out side by side. One sort, no row-by-row comparison.
- The cursor is the last row's id. If that memory is gone the call says so and the app starts again.
- Text keys are `content` and `source`, so return masking (ADR 0060) covers them. Ids and scopes are logged like a list. Full text is one `memory_list` by id away, as today.

## 4. Proposing: `memory_tidy_propose`

Input: `items`, 1 to 40, at most 100 memories in all, each item one of:

- `set_aside`: `ids` (1 to 20), `reason`.
- `keep_one`: `keep`, `retire` (1 to 19 ids), `reason`.
- `combine`: `ids` (2 to 8), `text` (1 to 4,000 characters), `reason`.

`reason` is at most 200 characters, flattened to one line.

Checked per item; one bad item does not sink the rest. Each refused item comes back with its position and why:

- Every id is a full id of a live memory in the grant. A missing id and an ungranted id answer the same.
- No project paperwork, no consolidation lineage (any row with that metadata).
- `keep_one` and `combine`: one scope. `combine`: one type. No id twice in an item.
- No id in another waiting item of any app's proposal. No id the owner put back with Undo in the Mac app.
- `combine`: every run of digits in the text (NFKC, so full-width counts) is a whole run of digits in some source, and the text is not only whitespace. In a Shared scope it fits the shared entry limit. Under return masking at any tier it is refused, because the app saw masked text.
- `combine` writes no memory that is word for word one of its sources; that is `keep_one`.

Stored: each accepted item with its rows' ids and entry hashes, the app name, the time. At most 3 proposals may hold waiting items (a fourth is refused whole). Waiting items lapse after 7 days. Total stored JSON is capped at 256 KB (over it, refused whole). Nothing in the memories changes. A proposal whose every item was refused stores nothing.

The reply returns, per accepted item: its number, a fixed sentence of what applying does, each memory (id, type, scope, date, source, `content` up to 1,000 characters, `chars`), the text of a combine, and `ask_alone` when it holds a user-confirmed memory. The note tells the app to show the items in its own words, ask, and wait for the user's reply before calling apply.

## 5. Applying: `memory_tidy_apply`

Input: `plan`, `items` (numbers the user agreed to, 1 to 40), `said` (the user's words, 1 to 200 characters, one line, stored tamed). `skip` (numbers the user declined) is optional and only removes items.

- The plan must exist, be under 7 days old, belong to the app filing the call (the same source name), and every memory must still be in the grant. Otherwise nothing happens.
- A number not waiting is refused alone ("already applied or not waiting").
- An item holding a user-confirmed memory is refused unless it is the only number in the call.
- At most 200 memories are changed (retired, set aside or replaced) a device day; an item that would pass it is refused and stays waiting.
- Per item, inside one transaction: every row live with its stored id and entry hash, every section 4 rule still true; then section 6, then one change row. Any miss is "changed since you proposed this" and that item does nothing; the others still run. The vault is saved once at the end.
- Refused while masking tier 2 hides names, like the other writes that carry the user's words (ADR 0060).

The reply lists each number with applied or why not, the new or kept ids, and how to undo.

## 6. What Apply writes

- Set aside: for each row, the existing archive step (a new row with the archive mark, `by: "chat"`, and the old row points to it). Search on the device and the connector skips it; `memory_list`, reading by id, the Memories page and exports still have it.
- Keep one: `markReplaced(retired, keep)` for each.
- Combine: one new memory (scope and type of the sources, source the proposing app, unconfirmed, confidence 0.9), then `markReplaced(source, new)` for each.

One change row is appended: id, time, kind, scope, app, `said`, plan, item, the id pairs written, and later `undone_at` and `undone_by` (`chat` or `owner`). No memory text.

## 7. Undo

`memory_tidy_undo {changes, said}` in chat (changes whose scope is in the grant), or the Undo button in the Mac app. Any order, each change inside one transaction:

- Set aside: the marked row must still be live and the original must still point to it. The original's replaced mark is cleared and the marked row points to the original. Id and dates come back.
- Keep one: `clearReplaced(retired, keep)` for each, with its refusals.
- Combine: the combined memory must still be live and unchanged. Each source is cleared, then the combined memory is marked replaced by the first of them.

A row forgotten since stays forgotten and the rest come back; if none can come back it refuses. A second undo says it was already undone. Clearing replaced marks touches only columns outside the entry hash, so the chain verifies. Where a refusal is another change in the list, the message says to undo that one first. Undo in chat by an app that follows bad text only puts rows back.

## 8. Storage

Three keys in `vault_meta`: `tidy_plans`, `tidy_changes` (newest 1,000) and `tidy_day` (day and count). Older builds ignore unknown keys and vault sync carries them, as with `forgotten_connector_ids`. Unreadable JSON reads as empty, except a present and unreadable `tidy_day`, which counts as the cap reached for today. Plans and changes appear in the export as `tidy`.

Decided items leave the plan and take their text and reason with them. Plans with no waiting item are removed.

## 9. The Mac list

Review in the Mac app gains a block, "Cleanup in chat", above the existing two: each change newest first, with the app's name as a safe value, "reported you said", the words, a plain sentence of what was done, the memories (current text, in labelled boxes) and Undo with a confirm box. Waiting proposals are not shown there: they are answered in chat. API under `/api/tidy/`: `GET list`, `POST undo {change}`; token and unlock gated like the rest. Text is set with `textContent`; buttons at least 44 px, type at least 11 px, dialogs trap focus.

## 10. Shared collections and sync

- The connector push compares entry ids and hashes: a set-aside row is a new id with the archive flag, a retired row leaves, a combined row arrives.
- A cloud replace waiting on a retired row is dropped at the next pull as today (KNOWN-LIMITS), and a cloud forget of a row that got a new id is no longer matched to it.
- Two devices applying before they sync: whole-file vault sync keeps one (existing limit).

## 11. Limits stated in KNOWN-LIMITS

The app is the only witness to the yes. Retired and set-aside text stays in history and exports, also after the survivor is forgotten. The digit check reads digits, not number words. The app name is self-reported. The user sees the first 1,000 characters of a long memory in the proposal. Cloud apps cannot propose; the phone does not show the list. The change list keeps 1,000.

## 12. Acceptance test

`e2e/tidies-itself.test.ts`, on a throwaway vault, with real MCP clients and the real local web API. A read-only verifier then drives the Mac list on a vault with the same fictional changes in the in-app browser. The cases, shaped on a real vault's mess:

1. Two "Decisions archive" notes in a Shared project collection outrank a fact. Propose set aside; search unchanged. Apply; the fact is first and neither archive is returned. Undo in chat; both back with their first ids.
2. A wrong imported year against a newer one. Keep one; search returns only the right year.
3. Nine near-identical build notes. Scan lists them side by side; combine eight into one, set aside one; search returns the combined one. The same combine with an invented number is refused.
4. Two exact repeats. Scan flags `repeat_of`; keep one, then undo from the Mac app; proposing them again is refused.

And: apply refuses another app's plan, an unknown plan, an unnamed number, an edited memory, a scoped app outside its grant (same words as a missing id), a confirmed memory named with others, the 201st memory, a fourth waiting proposal; a call without an apply changes nothing; nothing is ever forgotten (row count and forgotten count checked); export holds every row and the list; the hash chain verifies; schema version is still 0.5.

## 13. Not verified here

- The connector with a real push of set-aside rows (its copy of the rule is read by test only).
- Whether agents propose good cleanups, and whether hosts wait for the user. The supervised first pass measures that.

## Review log

(to be added)
