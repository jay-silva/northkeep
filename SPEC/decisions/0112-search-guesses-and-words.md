# ADR 0112: The asking AI sends guesses and likely words, and a search returns more

Status: Proposed 2026-12-28 · Jay, 2026-12-28, on showing apps more memories per search: "Yes, make that happen." · Review: pending

## Context
Reworded questions miss their memory. Word search found 0 to 9 of 40 test questions; search by meaning, which needs Ollama, 18 to 23 (300 memories, eight results). The asking app is itself a strong language model, yet sends one short query.

## Decision
- D1: `memory_retrieve`, on the Mac and in Cloud Connect, takes two optional fields: `guesses` (short guesses at the saved note) and `words` (likely words in it). Missing, null or oversized fields never refuse a search.
- D2: Two rankings take turns filling the results: today's ranking of the query alone, then ADR 0090 word search over query, guesses and words together. Half the places follow today's order. Guesses are not embedded: that did worse on casually worded notes.
- D3: On the Mac, search by meaning lists rows under the 0.52 cutoff after today's results, closest first, instead of hiding them.
- D4: Default results go from 8 (Mac) and 20 (Cloud Connect, `search` included) to 25. An explicit `limit` is honoured. After the eighth, a memory over 500 characters is shown in part, with its id.
- D5: When every memory the connection may read fits in 18,000 characters, one line each, the reply adds those not already shown. Scope grants, the inbox rule, filters and the paperwork skip apply; the activity log lists every memory shown.
- D6: The reply says how many memories were searched and shown, and to search again with other guesses before saying nothing is saved.
- D7: With name masking on (tier 2 or 3), the default stays 8 and D5 is off: each line would pass through a local model.
- D8: Old AI notes are still listed last, but age no longer decides whether one is returned. `relevance` is dropped: the order is no longer one score.

## Consequences
- Easier: reworded questions work without Ollama.
- Harder: replies grow by up to about 4,500 tokens in a small vault; questions with no answer return unrelated memories.
- Committed to: KNOWN-LIMITS says larger vaults still miss, an app may ignore the fields, and NorthKeep's own search box gets no guesses.
- Ready when, on new questions through the real server, no answer today's search returns is lost, and the full suite passes.

## Rejected
- A model inside the app: larger download, and it still missed.
- Always sending the whole vault: too long past a few hundred memories.
- Search words added when saving: an app could stuff them; old memories have none.
- Promising zero misses: false.

## What leaves the machine
To each connected AI app: more memories per search, only from scopes it may already read. To Cloud Connect: the app's guesses and words, used in memory for one request, never stored; the log keeps counts.

## Links
Design: docs/design/adr-0112-search-guesses-and-words.md · Amends: ADRs 0084 D8, 0090 D4 and D6
