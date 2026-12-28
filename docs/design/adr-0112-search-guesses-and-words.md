# ADR 0112 design record: guesses, words, and longer replies

## Where it came from
The first outside tester asked reworded questions and got nothing back. PR 172 lowered the meaning cutoff from 0.60 to 0.52, which helps only a Mac with Ollama. Jay, 2026-12-28: "I'd like to have no misses at all." Asked whether each connected AI app may see more memories per search (25 instead of 8, or the whole list up to about 300 short memories, only from scopes already shared with it), he wrote "Yes, make that happen."

## What was measured (prototype, not the product code)
40 invented question and memory pairs that share no word, among invented filler. A separate Claude wrote the guesses from the questions alone. "Casual" is the same 40 memories reworded in the first person by a local model. Each cell is plain wording / casual wording: right memory in the results, out of 40.

| Rule | 300 memories | 1,000 | 5,000 |
| --- | --- | --- | --- |
| Word search today, 8 results | 0 / 9 | 0 / 8 | 0 / not run |
| Meaning search today, 8 results | 18 / 23 | 11 / 20 | 6 / 15 |
| Word ranking with guesses, 25 results | 39 / 37 | 38 / 34 | 37 / 34 |
| Meaning ranking of the user's own question and the word ranking with guesses, taking turns, 25 results | 40 / 39 | 39 / 38 | 37 / 35 |
| The same, but the meaning ranking uses the app's rewritten query | 40 / 37 | 39 / 34 | 37 / 33 |
| Every guess and word embedded too, all rankings fused, 25 results | 40 / 32 | 39 / 30 | 37 / 28 |

- The fifth row is why the `query` field asks for the user's question in their own words.
- The last row is why guesses are not embedded.
- The turn-taking rule was chosen after seeing these results, so these numbers flatter it. The build is scored on new questions.
- Given 25 results at 1,000 memories, a separate Claude picked the exact memory for 33 of 40. In one of the other seven the memory was missing; in six it chose another note.

## Field wording
- `query`: the user's question, in their own words.
- `guesses`: "Three to five short guesses at the saved note that would answer this, written as plain statements about the user. Make each guess a different answer." plus one example.
- `words`: "Eight to fifteen single words the saved note may contain, none taken from the question: everyday names for the thing, specific kinds of it, causes, opposites, people and places involved, and other forms of the word." plus one example.

## Rules in detail
- Limits: the first 8 guesses of up to 300 characters and the first 30 words of up to 60 characters are used; longer strings are cut. Null, a missing field, or an entry that is not text is ignored. The query keeps its 1,024 character limit on the Mac.
- The word "user" in a guess is dropped before scoring, since every guess holds it and so do many memories.
- Taking turns: first from today's ranking, then from the word ranking, skipping a memory already taken, until the limit. With 25 places, the first 13 of today's ranking are always there, so nothing today's eight show can be pushed out.
- Without guesses or words there is one ranking and the order is today's.
- Old AI notes: the word ranking picks without looking at age. After picking, old notes move to the end of the list, so ADR 0084 D8's order holds in what the app sees.
- The full list (D5): the test is on every memory the connection may read, before any type or scope filter, so filtering a large vault does not trigger it. What is listed still follows the filter. Lines are flattened to one line each. They carry no id or date; the note tells the app to search for the line to get those.
- The list travels under the `content` key so secret masking (tier 1) covers it.
- `search` in Cloud Connect keeps its one-field input, which ChatGPT's own tools expect. It gets 25 results, and D5 when its result rows fit the same 18,000 characters.
- `brain_context` and NorthKeep's own search box are unchanged.

## Not covered
- Real Claude and ChatGPT apps filling in the fields. A small local model filled them in 1 of 23 calls; a larger one in 54 of 54.
- An app whose tool list was approved in a directory may need to resubmit after a description change.
