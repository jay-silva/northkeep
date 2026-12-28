# ADR 0112: The asking AI sends guesses and likely words, and a search returns more

Status: Proposed 2026-12-28 · Jay, 2026-12-28, on showing apps more memories per search: "Yes, make that happen." · Review 1: cleared with wounds, answered; recheck pending

## Context
Reworded questions miss their memory. Word search found 0 to 9 of 40 test questions; search by meaning, which needs Ollama, 18 to 23 (300 memories, eight results). The asking app is itself a strong language model, yet sends one short query.

## Decision
- D1: `memory_retrieve`, on the Mac and in Cloud Connect, takes two optional fields: `guesses` (short guesses at the saved note) and `words` (likely words in it). A badly formed field never refuses a search.
- D2: Two rankings take turns: today's order for the query alone, then ADR 0090 word search over query, guesses and words. Embedding the guesses did worse.
- D3: On the Mac, an app's search by meaning lists rows under the 0.52 cutoff after today's results, closest first.
- D4: Results go from 8 (Mac) and 20 (Cloud Connect, `search` included) to 25. With guesses, an explicit `limit` returns up to twice as many, never over 25. Long memories are cut to about 400 characters around the words searched for, except on the Mac those today's search shows whole.
- D5: Without a `limit`, when every searchable memory the connection may read fits in 18,000 characters, the reply adds the rest, one line each, and cuts nothing. Scope grants, inbox rule and filters apply; project documents and pages are left out. The log lists every memory shown.
- D6: The reply says how many memories were searched and shown, and to try other guesses before saying nothing is saved.
- D7: With name masking on (tier 2 or 3), the default stays 8 and D5 is off. Masking always runs before cutting.
- D8: Old AI notes are still listed last. `relevance` is dropped.

## Consequences
- Easier: reworded questions work without Ollama.
- Harder: replies grow by up to about 5,500 tokens; questions with no answer return unrelated memories.
- Weaker: with guesses, only the first 13 of today's order are sure of a place. Cloud Connect returned 20.
- Committed to: KNOWN-LIMITS states these, that larger vaults still miss, and that an app may ignore the fields.
- Ready when, on new questions through the real server, no answer today's search shows is lost, and the full suite passes.

## Rejected
- A model inside the app: larger download, and it still missed.
- Always sending the whole vault: too long past a few hundred.
- Search words added when saving: an app could stuff them; old memories have none.
- Promising zero misses: false.

## What leaves the machine
To each connected AI app: more memories per search, only from scopes it may already read. To Cloud Connect: the app's guesses and words, used in memory for one request, never stored; the log keeps counts.

## Links
Design: docs/design/adr-0112-search-guesses-and-words.md · Amends: ADRs 0084 D8, 0090 D4 and D6
