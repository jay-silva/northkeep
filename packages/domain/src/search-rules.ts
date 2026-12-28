import { isProjectLogArchive, parseProjectSlug } from './project-doc.js';
import { isLivingPageDoc, isLivingPageProposal } from './living-page-doc.js';

/**
 * Words too common to count as a keyword match on their own (D5). A query
 * made only of these finds nothing by keyword.
 */
export const SEARCH_STOPWORDS: ReadonlySet<string> = new Set([
  'a', 'about', 'after', 'all', 'also', 'am', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'been', 'before',
  'being', 'but', 'by', 'can', 'did', 'do', 'does', 'doing', 'for', 'from', 'had', 'has', 'have', 'having',
  'he', 'her', 'here', 'hers', 'him', 'his', 'how', 'if', 'in', 'into', 'is', 'it', 'its', 'just', 'me',
  'my', 'no', 'not', 'now', 'of', 'on', 'or', 'our', 'ours', 'she', 'so', 'some', 'than', 'that', 'the',
  'their', 'theirs', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'to', 'too', 'up', 'us',
  'very', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who', 'whom', 'whose', 'why', 'will',
  'with', 'would', 'you', 'your', 'yours',
]);

/**
 * Lower-cased words of two or more letters or digits, stopwords removed, with
 * a plain trailing "s" folded so "dogs" finds "dog".
 */
export function searchTerms(text: string): Set<string> {
  const terms = new Set<string>();
  for (const match of text.toLowerCase().normalize('NFC').matchAll(/[a-z0-9]{2,}/g)) {
    const word = match[0];
    if (SEARCH_STOPWORDS.has(word)) continue;
    terms.add(word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word);
  }
  return terms;
}

export function wordWeights(queryTerms: ReadonlySet<string>, rows: ReadonlyArray<ReadonlySet<string>>): Map<string, number> {
  const weights = new Map<string, number>();
  for (const term of queryTerms) {
    let holding = 0;
    for (const row of rows) if (row.has(term)) holding += 1;
    weights.set(term, holding === 0 ? 0 : Math.log((rows.length + 10.5) / (holding + 0.5)));
  }
  return weights;
}

/** Zero exactly when the row holds none of the query's words, so it doubles as the admission test. */
export function weightedMatch(weights: ReadonlyMap<string, number>, rowTerms: ReadonlySet<string>): number {
  let matched = 0;
  let total = 0;
  for (const [term, weight] of weights) {
    total += weight;
    if (rowTerms.has(term)) matched += weight;
  }
  return total === 0 ? 0 : matched / total;
}

/** ADR 0112: how many memories one search returns unless the app asks for fewer. */
export const SEARCH_LIMIT = 25;
/** The first places of today's order: always returned, and shown whole on the Mac. */
export const SEARCH_KEPT = 8;
/** ADR 0112 D5: the whole list goes along when every readable memory fits in this. */
export const WHOLE_LIST_MAX_CHARS = 18_000;
const GUESSES_MAX = 8;
const GUESS_CHARS = 300;
const WORDS_MAX = 30;
const WORD_CHARS = 60;

export interface SearchHelp { guesses: string[]; words: string[] }

function helpList(raw: unknown, separator: RegExp, max: number, chars: number): string[] {
  let value = raw;
  if (typeof value === 'string') {
    const text = value;
    try { value = JSON.parse(text); } catch { value = undefined; }
    if (!Array.isArray(value)) value = text.slice(0, max * chars).split(separator);
  }
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') continue;
    out.push(item.trim().slice(0, chars));
    if (out.length === max) break;
  }
  return out;
}

/** Whatever an app sends as guesses, read as far as it can be, so a bad field never fails a search. */
export function readGuesses(raw: unknown): string[] {
  return helpList(raw, /[\n;]+/, GUESSES_MAX, GUESS_CHARS);
}

/** The same for likely words. */
export function readWords(raw: unknown): string[] {
  return helpList(raw, /[\n;,]+/, WORDS_MAX, WORD_CHARS);
}

/** The query's words plus the app's, or null when the app sent none. "user" is in every guess, so it says nothing. */
export function helpedTerms(query: string, help: SearchHelp): Set<string> | null {
  const extra = new Set<string>();
  for (const text of [...help.guesses, ...help.words]) for (const term of searchTerms(text)) if (term !== 'user') extra.add(term);
  return extra.size === 0 ? null : new Set([...searchTerms(query), ...extra]);
}

/** The words that pick a long memory's second stretch: a reworded question may share none of its words. */
export function excerptQuery(query: string, help: SearchHelp): string | undefined {
  const terms = helpedTerms(query, help);
  return terms === null ? undefined : [...terms].join(' ');
}

/**
 * With help, a limit of up to 12 gets as many places again, so all of today's
 * order still fits. SEARCH_LIMIT is the ceiling: above 12, only the first 13 of
 * today's order are sure of a place.
 */
export function helpedLimit(limit: number, helped: boolean): number {
  return helped ? Math.min(SEARCH_LIMIT, limit * 2) : limit;
}

/** One from each list in turn, first list first, no repeats. */
export function takeTurns<T>(first: readonly T[], second: readonly T[], limit: number): T[] {
  const taken = new Set<T>();
  for (let i = 0; taken.size < limit && i < Math.max(first.length, second.length); i += 1) {
    if (i < first.length) taken.add(first[i]!);
    if (taken.size < limit && i < second.length) taken.add(second[i]!);
  }
  return [...taken];
}

export function flatText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Lines of the whole list carry no id. Searching for a line, or 40 characters of its start, finds that memory in any script. */
export function lineFinder(query: string): (content: string) => boolean {
  const asked = flatText(query);
  // The line may come back as it was printed, with its dash and scope.
  const wanted = [asked, asked.replace(/^- /, ''), asked.replace(/^(?:- )?\[[^\]]*\] /, '')].filter((line) => line !== '');
  return (content) => {
    const flat = flatText(content);
    return wanted.some((line) => flat === line || (line.length >= 40 && flat.startsWith(line)));
  };
}

export function fitsWholeList(contents: readonly string[]): boolean {
  let total = 0;
  for (const content of contents) {
    total += flatText(content).length + 3;
    if (total > WHOLE_LIST_MAX_CHARS) return false;
  }
  return true;
}

export const QUERY_FIELD = "The user's question, in their own words";
export const GUESSES_FIELD =
  'Three to five short guesses at the saved note that would answer this, written as plain statements about the user. ' +
  'Make each guess a different answer. For "Will I be warm enough at the match?": "The user feels the cold easily", ' +
  '"The user has poor circulation in their hands", "The user owns a heated jacket".';
export const WORDS_FIELD =
  'Eight to fifteen single words the saved note may contain, none taken from the question: everyday names for the thing, ' +
  'specific kinds of it, causes, opposites, people and places involved, and other forms of the word. For "Will I be warm ' +
  'enough at the match?": cold, chilly, shiver, circulation, coat, jacket, gloves, thermal, outdoors, stadium.';
export const GUESSES_DECIDE =
  'Memories are short plain statements that often share no word with the question, so the guesses and words decide what is found.';

export const FIND_LINE = 'search with its line as the query (the first 120 characters are enough)';

/** Tells the app how much it saw, and to look again before saying nothing is saved (D6). `partly`: a long memory was cut. */
export function searchedNote(searched: number, shown: number, partly: boolean): string {
  if (shown === searched && !partly) return `Memories searched: ${searched}, all of them in this reply. Searching again with the same filters finds nothing more.`;
  if (shown === searched) return `Memories searched: ${searched}, all of them in this reply, but long ones only in part. Read those in full before telling the user nothing is saved.`;
  return (
    `Memories searched: ${searched}. Shown: ${shown}, and some may not fit the question. If none answers it, search again ` +
    'with different guesses and words before telling the user nothing is saved.'
  );
}

/** ADR 0085 D3: the share of a save's word weight a memory must already hold for the save to be held. */
export const SAVE_HOLD_COVER = 0.6;
/** How many near matches a held save lists. */
export const SAVE_HOLD_LIST = 3;

/**
 * Text as the identical-save test compares it: the same characters, give or
 * take outer whitespace and one closing full stop. Case, symbols and layout
 * all carry facts (a password, mW and MW, nested steps); a looser test lost saves.
 */
export function saveNormalForm(text: string): string {
  const trimmed = text.normalize('NFC').replace(/\r\n/g, '\n').trim();
  return trimmed.endsWith('.') && !trimmed.endsWith('..') ? trimmed.slice(0, -1).trimEnd() : trimmed;
}

/**
 * ADR 0085 D3. A word no memory holds weighs most here, where wordWeights
 * gives it nothing: in a save the new word is the new information. Only the
 * save's side is measured, or a short memory would hold every later fact.
 */
export function checkSave<T extends { content: string }>(content: string, candidates: readonly T[]): { identical: T | null; held: T[] } {
  const normal = saveNormalForm(content);
  const identical = normal === '' ? undefined : candidates.find((row) => saveNormalForm(row.content) === normal);
  if (identical !== undefined) return { identical, held: [] };
  const terms = searchTerms(content);
  const rows = candidates.map((row) => ({ row, terms: searchTerms(row.content) }));
  const weights = new Map<string, number>();
  let total = 0;
  for (const term of terms) {
    let holding = 0;
    for (const row of rows) if (row.terms.has(term)) holding += 1;
    const weight = Math.log((rows.length + 10.5) / (holding + 0.5));
    weights.set(term, weight);
    total += weight;
  }
  if (total === 0) return { identical: null, held: [] };
  const held: Array<{ row: T; cover: number }> = [];
  for (const row of rows) {
    let shared = 0;
    let matched = 0;
    for (const [term, weight] of weights) {
      if (!row.terms.has(term)) continue;
      shared += 1;
      matched += weight;
    }
    if (shared >= 2 && matched / total >= SAVE_HOLD_COVER) held.push({ row: row.row, cover: matched / total });
  }
  held.sort((a, b) => b.cover - a.cover);
  return { identical: null, held: held.slice(0, SAVE_HOLD_LIST).map((entry) => entry.row) };
}

export function lengthPenalty(distinctWords: number): number {
  return Math.min(0.3, 0.1 * Math.log2(Math.max(1, distinctWords / 64)));
}

/** An AI app's session note older than this ranks below every other match (D8). */
export const OLD_NOTE_DAYS = 30;

/**
 * D8: an episodic memory an AI app wrote ("mcp", "mcp:<host>", "connector:<host>")
 * more than OLD_NOTE_DAYS ago. Old notes are often stale, so search lists them
 * after every other match instead of dropping them. A confirmed one is not demoted.
 */
export function isOldAgentNote(
  row: { type: string; source: string; created_at: string; metadata?: Record<string, unknown> | null },
  now: number,
): boolean {
  if (row.type !== 'episodic' || confirmationLevel(row.metadata) > 0) return false;
  if (!(row.source === 'mcp' || row.source.startsWith('mcp:') || row.source.startsWith('connector:'))) return false;
  return now - Date.parse(row.created_at) > OLD_NOTE_DAYS * 86_400_000;
}

/** Search order: old agent notes last, then by score. */
export function compareSearchResults(
  a: { entry: { type: string; source: string; created_at: string; metadata?: Record<string, unknown> | null }; score: number },
  b: { entry: { type: string; source: string; created_at: string; metadata?: Record<string, unknown> | null }; score: number },
  now: number,
): number {
  const tier = Number(isOldAgentNote(a.entry, now)) - Number(isOldAgentNote(b.entry, now));
  return tier !== 0 ? tier : b.score - a.score;
}

/** Metadata key for a memory the user confirmed (D4). Only the app and CLI write it. */
export const CONFIRMED_METADATA_KEY = 'confirmed';
/** Metadata key NorthKeep's own writers set on a row moved out of a project document. */
export const ARCHIVE_METADATA_KEY = 'archive';

/** How much a confirmed memory rises once admitted. It never admits a row on its own. */
export const CONFIRMED_BOOST = 0.5;

export function isConfirmed(metadata: Record<string, unknown> | null | undefined): boolean {
  const value = metadata?.[CONFIRMED_METADATA_KEY];
  return typeof value === 'object' && value !== null && (value as { by?: unknown }).by === 'user';
}

/**
 * ADR 0092 section 4: 0 never checked, 1 the user said so in a conversation an
 * app reported (`by: "chat"`), 2 the user confirmed it in NorthKeep.
 */
export function confirmationLevel(metadata: Record<string, unknown> | null | undefined): 0 | 1 | 2 {
  if (isConfirmed(metadata)) return 2;
  const value = metadata?.[CONFIRMED_METADATA_KEY];
  return typeof value === 'object' && value !== null && (value as { by?: unknown }).by === 'chat' ? 1 : 0;
}

export function isMarkedArchive(metadata: Record<string, unknown> | null | undefined): boolean {
  const value = metadata?.[ARCHIVE_METADATA_KEY];
  return typeof value === 'object' && value !== null;
}

/**
 * D3: rows memory search leaves to the project tools. A live project document
 * is read with project_get, a log archive with project_get history, and a
 * marked archive is old project paperwork that would outrank real facts.
 */
export function isProjectPaperwork(row: {
  type: string;
  scope: string;
  content: string;
  archive?: boolean;
  metadata?: Record<string, unknown> | null;
  superseded_at?: string | null;
  forgotten_at?: string | null;
}): boolean {
  const inProject = parseProjectSlug(row.scope) !== null;
  if (inProject && row.type === 'working' && !row.superseded_at && !row.forgotten_at) return true;
  if (inProject && isProjectLogArchive(row.content)) return true;
  return row.archive === true || isMarkedArchive(row.metadata);
}

type SharedRow = { type: string; scope: string; content: string; confirmed?: boolean; archive?: boolean; chat?: unknown; page?: unknown; page_proposal?: unknown; metadata?: Record<string, unknown> | null };

/** The shared rows a hosted search looks at. */
export function searchableShared<T extends SharedRow>(entries: readonly T[]): T[] {
  return entries.filter((entry) => !isProjectPaperwork(entry) && !isLivingPageDoc(entry) && !isLivingPageProposal(entry));
}

/**
 * One ranker for both hosted search tools, so they cannot drift (ADR 0090 D5).
 * A word found only in a scope or type name counts half, so filing a memory
 * under a word never counts for more than saying it.
 */
export function rankSharedEntries<T extends SharedRow>(
  entries: readonly T[],
  query: string,
  limit: number,
  help: SearchHelp = { guesses: [], words: [] },
): T[] {
  const rows = searchableShared(entries)
    .map((entry) => ({ entry, text: searchTerms(entry.content), names: searchTerms(`${entry.scope} ${entry.type}`) }));
  const all = rows.map((row) => new Set([...row.text, ...row.names]));
  const rank = (terms: ReadonlySet<string>): T[] => {
    const weights = wordWeights(terms, all);
    let total = 0;
    for (const weight of weights.values()) total += weight;
    if (total === 0) return [];
    return rows
      .map(({ entry, text, names }) => {
        let matched = 0;
        for (const [term, weight] of weights) matched += text.has(term) ? weight : names.has(term) ? 0.5 * weight : 0;
        const kept = entry.confirmed === true
          ? 1 + CONFIRMED_BOOST
          : (entry.chat !== undefined ? 1 + CONFIRMED_BOOST / 2 : 1) - lengthPenalty(text.size);
        return { entry, score: (matched / total) * kept };
      })
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((row) => row.entry);
  };
  const helped = helpedTerms(query, help);
  const isLine = lineFinder(query);
  const exact = rows.filter((row) => isLine(row.entry.content)).map((row) => row.entry);
  // A query with no Latin word lists what there is, as it did before ADR 0112.
  const listed = /[a-z0-9]{2,}/i.test(query) ? rank(searchTerms(query)) : rows.map((row) => row.entry);
  const own = [...new Set([...exact, ...listed])];
  return takeTurns(own, helped === null ? [] : rank(helped), helpedLimit(limit, helped !== null));
}

export const EXCERPT_OVER = 500;
const EXCERPT_LENGTH = 400;

type ExcerptWord = { at: number; end: number; terms: Set<string> };

/** The last stretch holding the most wanted words, or its middle position when several hold as many. */
function stretchOf(words: readonly ExcerptWord[], wanted: ReadonlySet<string>, centred: boolean): { from: number; to: number } {
  const span = (i: number): number => {
    const start = words[i]?.at ?? 0;
    let j = i;
    while (j + 1 < words.length && (words[j + 1]?.end ?? 0) - start <= EXCERPT_LENGTH) j += 1;
    return j;
  };
  let first = 0;
  let last = 0;
  let bestHits = 0;
  if (wanted.size > 0) {
    for (let i = 0; i < words.length; i += 1) {
      const hits = new Set<string>();
      for (const word of words.slice(i, span(i) + 1)) for (const term of word.terms) if (wanted.has(term)) hits.add(term);
      if (hits.size === 0 || hits.size < bestHits) continue;
      if (hits.size > bestHits || last !== i - 1) first = i;
      bestHits = hits.size;
      last = i;
    }
  }
  const best = centred ? Math.floor((first + last) / 2) : last;
  return { from: words[best]?.at ?? 0, to: words[span(best)]?.end ?? 0 };
}

/**
 * The part of a long memory to show. `query` picks the stretch it always has;
 * `helped` (the app's guesses and words) adds a second one, so a guess never
 * replaces text the question alone would show. Null leaves the first out.
 */
export function excerptFor(content: string, query: string | null, helped?: string): { text: string; cut: boolean } {
  const flat = flatText(content);
  if (flat.length <= EXCERPT_OVER) return { text: content, cut: false };
  const words = [...flat.matchAll(/\S+/g)].map((m) => ({ at: m.index, end: m.index + m[0].length, terms: searchTerms(m[0]) }));
  // Text with no spaces is one word here. The second stretch splits it, or it would not be cut at all.
  const pieces = (): ExcerptWord[] => words.flatMap((word) => word.end - word.at <= EXCERPT_LENGTH
    ? [word]
    : [...flat.slice(word.at, word.end).matchAll(/.{1,60}/gu)].map((m) => ({ at: word.at + m.index, end: word.at + m.index + m[0].length, terms: searchTerms(m[0]) })));
  const parts = [
    ...(query === null ? [] : [stretchOf(words, searchTerms(query), false)]),
    ...(helped === undefined ? [] : [stretchOf(pieces(), searchTerms(helped), true)]),
  ].sort((a, b) => a.from - b.from);
  const joined: { from: number; to: number }[] = [];
  for (const part of parts) {
    const before = joined.at(-1);
    if (before && part.from <= before.to + 1) before.to = Math.max(before.to, part.to);
    else joined.push({ ...part });
  }
  const text = joined.map((part) => flat.slice(part.from, part.to)).join(' … ');
  return { text: `${(joined[0]?.from ?? 0) > 0 ? '… ' : ''}${text}${(joined.at(-1)?.to ?? 0) < flat.length ? ' …' : ''}`, cut: true };
}
