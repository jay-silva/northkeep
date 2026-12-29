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
- Limits: the first 8 guesses of up to 300 characters and the first 30 words of up to 60 characters are used; longer strings are cut. Null, a missing field, or an entry that is not text is ignored. Text in place of a list is split into one. The query keeps its 1,024 character limit on the Mac. Cloud Connect still refuses any call holding more than 1,000 list entries (GHSA-46jr-4wx8-v453).
- The word "user" in a guess is dropped before scoring, since every guess holds it and so do many memories.
- Taking turns: first from today's order, then from the word ranking, skipping a memory already taken. With 25 places the first 13 of today's order are always there. A `limit` up to 12 with guesses returns twice as many, so all of what that limit returns today is there too. Above 12, and in Cloud Connect, places 14 and later can be lost.
- Without guesses or words there is one ranking and the order is today's.
- Old AI notes: the word ranking picks without looking at age, since with this many words nearly every memory matches something and an old note would never be picked. After picking, old notes move to the end, as ADR 0084 D8 has it. Without guesses, age decides as it does today. Cloud Connect cannot see who wrote a row, so it does none of this.
- What is shown whole on the Mac: the first eight of today's order (or as many as an explicit `limit` asks for), wherever they land in the reply. Weak matches under the cutoff do not count. Everything else over 500 characters is cut to one stretch of about 400, centred on the words of the query, guesses and words together.
- What Cloud Connect shows of a long memory: the stretch it shows today, chosen by the query alone, and beside it a second one chosen by the query, guesses and words. A memory the query alone would not return gets only the second. So a guess can add text but never replace what is shown today. The second one also works on text without spaces, which the first cuts as today: whole when the match is inside the unbroken text.
- Reading the rest: on the Mac, searching with a memory's id returns that memory whole. Cloud Connect has `fetch`.
- Masking runs on the whole text of every memory, listed ones included, and only then is anything cut or joined into lines.
- The whole list (D5): the size test is on every searchable memory the connection may read, before any type or scope filter, so filtering a large vault does not trigger it. Project documents, archives, pages and page proposals are not searchable, so they are neither counted nor listed. Lines carry no id or date. Searching with a line as printed, or the first 120 characters of one, puts that memory first, in any script. The reply says so.
- The closing note says the reply is complete only when nothing was left out and nothing was cut.
- `search` in Cloud Connect keeps its one-field input, which ChatGPT's own tools expect. It gets 25 results, or all of them when the result rows fit in 18,000 characters. Its rows stay short snippets.
- `memory_list`, `brain_context` and NorthKeep's own search box are unchanged.

## Review 1 (2026-12-28, fresh eyes, design only, rules run in throwaway scripts): CLEARED WITH WOUNDS
1. Answers today's search returns were pushed out except at the Mac default. Answered in part: a `limit` up to 12 now keeps all of today's. Cloud Connect's places 14 to 20 and a Mac `limit` above 13 can still lose one, since going past 25 is more than Jay was asked about. In KNOWN-LIMITS.
2. Cutting before masking exposed secrets. Fixed: masking first, with a test.
3. The whole list escaped tier 1 masking as an array of strings. Fixed: rows under `content` until masked, with a test.
4. An answer's text could vanish while its id was returned. Fixed: today's first eight are whole wherever they land, and nothing is cut when the whole list is sent.
5. The cut did not bound text without spaces. Fixed, with a test.
6. Searching for a line to get its id failed for long lines and other scripts. Fixed, with tests.
7. D8 claimed more than the rules did. Reworded.

### Recheck 1 (the same reviewer, on the built code): CLEARED WITH WOUNDS
No scope, inbox, masking, log or audit fault. Five findings closed, the first open as disclosed. Three faults, fixed with tests:
- A. In Cloud Connect a guess could move the cut off an answer today's search shows, and centring the cut could too. Fixed by showing both stretches, the first cut exactly as today.
- B. A listed line searched for as printed, with its dash and scope, was not found in other scripts. Fixed.
- C. The note called a reply complete when long memories in it were cut. Fixed.

### Recheck 2 (the same reviewer): CLEARED WITH WOUNDS
B and C closed, no scope, masking or log fault. A was still open for links: words over 60 characters were split before the first stretch was chosen, so a link could lose its start. Fixed: the first stretch uses today's words unchanged, and the second splits only text over 400 characters without a space. A 900 KB query to Cloud Connect took 5.6 seconds; fixed by reading the query once.

Left as they are: a line holding a masked secret in a script without spaces is not found again by that line; and at tier 1 a memory just under 500 characters can grow past it when masked, so it is cut, marked as cut, while the closing note still calls the reply complete.

### Recheck 3 (the same reviewer): CLEARED WITH WOUNDS, nothing to fix
A closed: 11,244 rows compared with today's Cloud Connect, no text lost. The large query takes 27 ms. The verdict is held back only because the hosted service is untested until this is merged: check one search there after the merge. The place 14 to 20 loss is disclosed and is Jay's to accept.

Not answered: a small `limit` turns the whole list off (decided, not a gap); the log entry for a whole list of very short memories can be long.

## The build, scored on new questions
60 invented pairs that share no word, 150 other invented memories, both written by a Claude that had not seen the design; guesses written by another that saw only the questions and the field wording. Padding to 1,000 and 5,000 is the invented filler from the first test. Run through the real stdio server (Mac) and the real connector code in process (Cloud Connect). A question counts only when the memory's full text is in the reply. "Today" is the version before this change, given the same question.

| Memories | Today, no Ollama | Now, no Ollama | Today, Ollama | Now, Ollama | Cloud today | Cloud now |
| --- | --- | --- | --- | --- | --- | --- |
| 210 (whole list sent) | 0 | 60 | 31 | 60 | 0 | 60 |
| 1,000 | 0 | 58 | 14 | 58 | 0 | 58 |
| 5,000 | 0 | 56 | not run | not run | 0 | 55 |
| 1,000, the 60 buried mid-way in long notes | 3 | 57 | 5 | 57 | 4 | 57 |

- With `limit` 8 at 1,000: 57 now with or without Ollama, against 14 today with it. With `limit` 25: 58 against 31 with Ollama, 0 without.
- An app that sends no guesses, 1,000 memories: 37 with Ollama, 0 without.
- With Ollama, no question today's version answers was lost in any run.
- Real Claude Code (a Sonnet model), asked 16 of the 60 as plain questions with this server connected to the 1,000-memory vault and no Ollama: it chose to search for 13, filled in both fields every time, and the right memory was in the reply for 12. For the other three it answered without searching, which this change cannot fix.
- Zero for word search today is by construction: the pairs share no word. Ordinary questions often do share one.
- These are a strong model's guesses. A smaller one does worse.
- Reply size, median characters: about 21,000 for 210 memories, 8,000 for 1,000, against 2,000 to 3,300 today.

## Not covered
- ChatGPT and the Claude app. In the first test a small local model filled the fields in 1 of 23 calls; a larger one in 54 of 54.
- An app whose tool list was approved in a directory may need to resubmit after a description change.
- Masking tiers 2 and 3 with a live name model.
