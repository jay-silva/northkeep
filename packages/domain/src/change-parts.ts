import { flatLine, tameOneLine } from './text-safe.js';

/**
 * ADR 0114 D7: what an approval screen shows for a change. Worked out from the
 * two exact texts, never from the app's own description, and nothing that
 * changed may be left out: `same` and `cut` parts join to the old text exactly,
 * `same` and `add` parts to the new one.
 */
export interface ChangePart {
  kind: 'same' | 'cut' | 'add';
  text: string;
}

/** A piece of text to draw. `note` names what the eye cannot see in it. */
export interface ShownText {
  text: string;
  note?: string;
}

/** Changed parts in reading order; `skipped` marks unchanged text left out before it, whole lines or only words. */
export interface ShownChange {
  kind: 'same' | 'cut' | 'add';
  pieces: ShownText[];
  skipped?: 'lines' | 'words';
}

export type ChangeView =
  | { mode: 'words'; parts: ShownChange[] }
  /** Not drawable as changed words: show both versions whole, and `reason`. */
  | { mode: 'full'; reason: string; before: ShownText[]; after: ShownText[] };

/** Work limit for the comparison. Past it both full versions are shown instead. */
const MAX_CELLS = 4_000_000;
const CONTEXT_WORDS = 6;
/** With less than this share kept, struck-out and new words interleave into nonsense. */
const MOSTLY_NEW = 0.3;

const tokens = (text: string): string[] => text.match(/\[m:[A-Za-z0-9_-]{2,80}\]|[\p{L}\p{M}\p{N}_'’]+|\s+|[^\p{L}\p{M}\p{N}_'’\s]/gu) ?? [];

/** Null when the texts are too long to compare in reasonable time. */
export function changeParts(before: string, after: string): ChangePart[] | null {
  const a = tokens(before);
  const b = tokens(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  if (n * m > MAX_CELLS) return null;

  const width = m + 1;
  const longest = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      longest[i * width + j] = a[head + i] === b[head + j]
        ? longest[(i + 1) * width + j + 1]! + 1
        : Math.max(longest[(i + 1) * width + j]!, longest[i * width + j + 1]!);
    }
  }

  const out: ChangePart[] = [];
  let cut = '';
  let add = '';
  const flush = (): void => {
    if (cut) out.push({ kind: 'cut', text: cut });
    if (add) out.push({ kind: 'add', text: add });
    cut = '';
    add = '';
  };
  const same = (text: string): void => {
    if (!text) return;
    flush();
    const last = out[out.length - 1];
    if (last?.kind === 'same') last.text += text;
    else out.push({ kind: 'same', text });
  };
  same(a.slice(0, head).join(''));
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[head + i] === b[head + j]) {
      same(a[head + i]!);
      i += 1;
      j += 1;
    } else if (j >= m || (i < n && longest[(i + 1) * width + j]! >= longest[i * width + j + 1]!)) {
      cut += a[head + i]!;
      i += 1;
    } else {
      add += b[head + j]!;
      j += 1;
    }
  }
  flush();
  same(a.slice(a.length - tail).join(''));
  return joinAcrossSpaces(out);
}

/** "red boat" to "blue ship" reads as one change, not two split by a shared space. */
function joinAcrossSpaces(parts: ChangePart[]): ChangePart[] {
  const out: ChangePart[] = [];
  let cut = '';
  let add = '';
  const flush = (): void => {
    if (cut) out.push({ kind: 'cut', text: cut });
    if (add) out.push({ kind: 'add', text: add });
    cut = '';
    add = '';
  };
  parts.forEach((part, at) => {
    if (part.kind === 'cut') cut += part.text;
    else if (part.kind === 'add') add += part.text;
    else if (at > 0 && at < parts.length - 1 && /^[^\S\n]+$/.test(part.text) && cut && add) {
      cut += part.text;
      add += part.text;
    } else {
      flush();
      out.push(part);
    }
  });
  flush();
  return out;
}

const EMOJI = /\p{Extended_Pictographic}/u;
const EMOJI_END = /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\ufe0f/u;
/** Marks drawn through or around a letter. Struck-out text is this screen's sign for removed words. */
const STRIKE = /[\u0334-\u0338\u1cd4\u1ce2-\u1ce8\u20d2\u20d3\u20d8-\u20da\u20dd-\u20e0\u20e2-\u20e6\u20ea\u20eb\u{10a39}\u{16af0}-\u{16af4}\u{1bc9e}\u{1d167}-\u{1d169}]/u;
/** More marks than this on one letter spill over the lines around it. */
const MARKS_ON_A_LETTER = 3;
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\ufe00-\ufe0f\uffa0\u{e0100}-\u{e01ef}]/u;
const ODD_SPACE = /[^\S \n\t]/u;
/** Letters of other alphabets that are drawn like a plain Latin one. */
const LOOKS_LIKE = new Map<string, string>(
  Object.entries({
    a: 'аɑα', b: 'ЬƄ', c: 'сϲⅽ', d: 'ԁⅾ', e: 'еҽ', g: 'ɡ', h: 'һ', i: 'іι', j: 'јϳ', k: 'κк', l: 'ӏⅼǀ', m: 'ⅿ', n: 'ո', o: 'оοօ', p: 'рρ', q: 'ԛ',
    r: 'г', s: 'ѕ', t: 'т', u: 'υս', v: 'νѵⅴ', w: 'ѡԝ', x: 'хⅹ', y: 'уү', z: 'ᴢ',
    A: 'АΑ', B: 'ВΒ', C: 'СϹⅭ', D: 'Ⅾ', E: 'ЕΕ', H: 'НΗ', I: 'ІΙӀⅠ', J: 'Ј', K: 'КΚ', L: 'Ⅼ', M: 'МΜⅯ', N: 'Ν', O: 'ОΟՕ', P: 'РΡ', Q: 'Ԛ',
    S: 'Ѕ', T: 'ТΤ', V: 'ѴⅤ', W: 'Ԝ', X: 'ХΧⅩ', Y: 'УΥҮ', Z: 'Ζ',
  }).flatMap(([plain, odd]) => [...odd].map((c): [string, string] => [c, plain])),
);

function oddLetter(c: string): string | null {
  const plain = LOOKS_LIKE.get(c);
  if (plain !== undefined) return plain;
  const folded = c.normalize('NFKC');
  return folded !== c && /^[A-Za-z0-9]$/.test(folded) ? folded : null;
}

/** `raw` is how much of the exact text the piece stands for, since a hidden character draws as nothing. */
interface Piece extends ShownText {
  raw: number;
}

/** Splits text so each character the eye would miss or misread sits in its own piece, with a note. */
export function namedText(text: string): ShownText[] {
  return bare(pieces(text));
}

const bare = (list: Piece[]): ShownText[] => list.map(({ text, note }) => (note === undefined ? { text } : { text, note }));

function slice(list: Piece[], from: number, to: number): Piece[] {
  const out: Piece[] = [];
  let at = 0;
  for (const piece of list) {
    const start = Math.max(from, at) - at;
    const end = Math.min(to, at + piece.raw) - at;
    if (end > start) out.push(piece.note === undefined ? { text: piece.text.slice(start, end), raw: end - start } : { ...piece, raw: end - start });
    at += piece.raw;
  }
  return out;
}

function pieces(text: string): Piece[] {
  const chars = [...text];
  // A word wholly in another alphabet is ordinary writing, unless every letter passes for a Latin one.
  const suspect = new Set<number>();
  for (let start = 0; start < chars.length; ) {
    if (!/[\p{L}\p{M}]/u.test(chars[start]!)) {
      if (oddLetter(chars[start]!) !== null) suspect.add(start);
      start += 1;
      continue;
    }
    let end = start;
    while (end < chars.length && /[\p{L}\p{M}]/u.test(chars[end]!)) end += 1;
    const word = chars.slice(start, end);
    const odd = word.flatMap((c, k) => (oddLetter(c) === null ? [] : [start + k]));
    if (odd.length > 0 && (odd.length === word.length || word.some((c) => /\p{Script=Latin}/u.test(c)))) odd.forEach((k) => suspect.add(k));
    start = end;
  }
  const out: Piece[] = [];
  let plain = '';
  const flush = (): void => {
    if (plain) out.push({ text: plain, raw: plain.length });
    plain = '';
  };
  const note = (c: string, shown: string, words: string): void => {
    flush();
    const last = out[out.length - 1];
    if (last?.note === words && shown === '') last.raw += c.length;
    else out.push({ text: shown, note: words, raw: c.length });
  };
  let marks = 0;
  chars.forEach((c, k) => {
    marks = /\p{M}/u.test(c) ? marks + 1 : 0;
    const before = chars[k - 1] ?? '';
    const after = chars[k + 1] ?? '';
    const partOfEmoji =
      (c === '\u200d' && EMOJI_END.test(before) && EMOJI.test(after)) ||
      (c === '\u20e3' && before === '\ufe0f' && /[#*0-9]/.test(chars[k - 2] ?? '')) ||
      (c === '\ufe0f' && (EMOJI.test(before) || (/[#*0-9]/.test(before) && after === '\u20e3')));
    if (c === '\n' || c === '\t' || partOfEmoji) plain += c;
    else if (STRIKE.test(c) || (marks > MARKS_ON_A_LETTER && !HIDDEN.test(c))) note(c, '', 'mark drawn over the letter');
    else if (HIDDEN.test(c)) note(c, '', 'hidden character');
    else if (ODD_SPACE.test(c)) note(c, ' ', 'unusual space');
    else if (suspect.has(k)) note(c, c, `not the usual ${oddLetter(c)!}`);
    else plain += c;
  });
  flush();
  return out;
}

const visible = (pieces: ShownText[]): string => pieces.map((p) => p.text + (p.note ? `\u0000${p.note}` : '')).join('').normalize('NFKC');

/** Only the changed words, with a few unchanged ones around them. */
export function viewChange(before: string, after: string): ChangeView {
  const full = (reason: string): ChangeView => ({ mode: 'full', reason, before: namedText(before), after: namedText(after) });
  const parts = changeParts(before, after);
  if (parts === null) return full('This change is too big to show word by word.');
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part.kind === 'same') continue;
    const pair = part.kind === 'cut' && parts[i + 1]?.kind === 'add' ? parts[i + 1]! : null;
    const shown = visible(namedText(part.text));
    const other = pair && visible(namedText(pair.text));
    if (shown === other || shown.trim() === '' || other?.trim() === '') {
      return full('Part of this change is in the spacing or in characters that look the same.');
    }
    if (pair) i += 1;
  }
  const kept = parts.reduce((sum, part) => sum + (part.kind === 'same' ? part.text.trim().length : 0), 0);
  if (before.trim() && kept < Math.max(before.length, after.length) * MOSTLY_NEW) return full('Most of the words changed.');
  // Notes depend on the whole word, so they come from each full text and are then cut to the part.
  const oldPieces = pieces(before);
  const newPieces = pieces(after);
  let oldAt = 0;
  let newAt = 0;
  const shown: ShownChange[] = [];
  let skipped: ShownChange['skipped'];
  const show = (kind: ShownChange['kind'], list: Piece[]): void => {
    shown.push({ kind, pieces: bare(list), ...(skipped ? { skipped } : {}) });
    skipped = undefined;
  };
  parts.forEach((part, at) => {
    const size = part.text.length;
    if (part.kind === 'cut') {
      show('cut', slice(oldPieces, oldAt, oldAt + size));
      oldAt += size;
      return;
    }
    const from = newAt;
    newAt += size;
    if (part.kind === 'add') return show('add', slice(newPieces, from, newAt));
    oldAt += size;
    const words = part.text.match(/\s*\S+|\s+$/g) ?? [part.text];
    const first = at === 0;
    const last = at === parts.length - 1;
    if (words.length <= CONTEXT_WORDS * (first || last ? 1 : 2)) return show('same', slice(newPieces, from, newAt));
    // Context stays on the changed line; a neighbouring line tells the reader nothing about the change.
    const lead = first ? 0 : words.slice(0, CONTEXT_WORDS).join('').split('\n')[0]!.length;
    const trail = last ? 0 : words.slice(-CONTEXT_WORDS).join('').split('\n').pop()!.trimStart().length;
    if (lead) show('same', slice(newPieces, from, from + lead));
    skipped = part.text.slice(lead, size - trail).includes('\n') ? 'lines' : 'words';
    if (trail) show('same', slice(newPieces, newAt - trail, newAt));
  });
  if (skipped) show('same', []);
  return { mode: 'words', parts: shown };
}

export interface SummarySide {
  title: string;
  entity_kind: string | null;
  content: string;
}

export interface SummaryChange {
  is_new: boolean;
  /** Title and kind, when they change. */
  fields: Array<{ label: 'Title' | 'Kind'; before: ShownText[]; after: ShownText[] }>;
  /** Names of the memories a new summary cites, already in quotes. A change marks its sources in place instead. */
  sources: string[];
  /** Null when the text itself stays the same. */
  text: ChangeView | null;
}

const SOURCE = /\[m:([A-Za-z0-9_-]{2,80})\]/g;

const all = (one: RegExp): RegExp => new RegExp(one.source, 'gu');
const NEVER_DRAWN = [all(HIDDEN), all(STRIKE), /(?<![\p{L}\p{M}\p{N}])\p{M}+/gu, /(?<=\p{M}{3})\p{M}+/gu];
/** Letters that are drawn like a quote mark. */
const QUOTE_LETTER = /[\u05f2\u141f\u1420\u1425\u1426\u144a\ua78b\ua78c]/gu;
/** Everything but letters, digits, emoji and everyday punctuation. A list of quote marks would always miss one. */
const NOT_PLAIN = /[^\p{Lu}\p{Ll}\p{Lt}\p{Lo}\p{M}\p{N}\p{Sc}\p{Extended_Pictographic}\p{Emoji_Modifier} !#-_a-~–—…•·°×÷±⁄©®™§¿¡。、，！？：；（）]/gu;

function plainOnly(text: string): string {
  const drawn = NEVER_DRAWN.reduce((rest, gone) => rest.replace(gone, ''), flatLine(text));
  return drawn.replace(QUOTE_LETTER, "'").replace(NOT_PLAIN, "'").replace(/'(?:\s*')+/g, "'").trim();
}

/** An app's own words, on one line inside quotes they cannot close. */
export function quoted(text: string, max: number): string {
  return `“${tameOneLine(plainOnly(text), max)}”`;
}

/** The name an app gives itself, in plain letters because our own words follow it. */
export function quotedAppName(name: string): string {
  const plain = tameOneLine(name.replace(/^mcp:/, '').split('@')[0]!.replace(/[^A-Za-z0-9 ._-]/g, ''), 40);
  return plain === '' ? 'An app with no name' : `“${plain}”`;
}

const PAGE_KINDS: Record<string, string> = { person: 'Person', org: 'Company', property: 'Property', topic: 'Topic' };

/** Where a suggested summary goes, from its address and never from the app's own title or kind. */
export function summaryPlace(key: string, scope: string): string {
  const [kind = '', name = ''] = key.split(':');
  const what = key === 'me' ? 'Your own profile' : `${PAGE_KINDS[kind] ?? 'Summary'} ${quoted(name || key, 80)}`;
  return `${what}, in ${exactFolder(scope)}`;
}

/** A folder's friendly name, with its full name too whenever another folder could be drawn the same. */
export function exactFolder(scope: string): string {
  if (scope === 'conversations') return 'AI notes';
  const words = scope.split('-');
  const name = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(scope) && scope !== 'ai-notes' ? name : `${name} (${tameOneLine(scope, 200)})`;
}

const SOURCE_NAME_MAX = 60;

/** How much is read of one source, and of all in one change. Some characters grow eighteenfold when made plain. */
const SOURCE_READ_MAX = 20_000;
const SOURCES_READ_MAX = 1_000_000;

/** Made plain until nothing more changes: taking out a hidden character can join a letter to its accent. */
function sourceWords(source: string, max: number): string {
  let text = source.slice(0, max);
  for (let pass = 0; pass < 4; pass += 1) {
    const next = plainOnly(text.normalize('NFKC').slice(0, max));
    if (next === text) break;
    text = next;
  }
  return text || 'no words that can be shown';
}

const LOOKALIKES = new RegExp(`[${[...LOOKS_LIKE.keys()].join('')}]`, 'gu');

/** Letters without their accents, in one alphabet, to notice sources a person could mix up. */
const roughly = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').replace(LOOKALIKES, (c) => LOOKS_LIKE.get(c)!);

/**
 * With more than one source each has its number, so no two names can be the same,
 * whatever their letters look like. Those that start alike also get the words that differ.
 */
function sourceNames(ids: Iterable<string>, sourceText: (id: string) => string | null): Map<string, string> {
  const found = [...new Set(ids)].flatMap((id) => {
    const source = sourceText(id);
    return source === null ? [] : [{ id, source }];
  });
  const max = Math.min(SOURCE_READ_MAX, Math.floor(SOURCES_READ_MAX / found.length));
  const list = found.map(({ source }, at) => {
    const text = sourceWords(source, max);
    return { at, text, more: text.length > SOURCE_NAME_MAX || source.length > max, rough: roughly(text), apart: 0 };
  });
  const groups = new Map<string, typeof list>();
  for (const one of list) {
    const start = one.rough.slice(0, SOURCE_NAME_MAX / 2);
    const group = groups.get(start);
    if (group) group.push(one);
    else groups.set(start, [one]);
  }
  for (const group of groups.values()) {
    // Sorted, the longest start a text shares with any other is one it shares with a neighbour.
    group.sort((x, y) => (x.rough < y.rough ? -1 : x.rough > y.rough ? 1 : 0));
    for (let i = 1; i < group.length; i += 1) {
      const shared = sharedStart(group[i - 1]!.rough, group[i]!.rough);
      group[i - 1]!.apart = Math.max(group[i - 1]!.apart, shared);
      group[i]!.apart = shared;
    }
  }
  return new Map(list.map(({ at, text, more, rough, apart }) => {
    let name = quoted(text, SOURCE_NAME_MAX) + (more ? ' …' : '');
    if (apart > SOURCE_NAME_MAX / 2 && apart < rough.length) name += ` ${quoted(text.slice(Math.max(0, roughIndex(text, apart) - 10)), SOURCE_NAME_MAX)}`;
    if (list.length > 1) name += ` (memory ${at + 1} of ${list.length})`;
    return [found[at]!.id, name];
  }));
}

/** Where in `text` the letter at `at` of its rough form sits. */
function roughIndex(text: string, at: number): number {
  let seen = 0;
  let index = 0;
  for (const c of text) {
    if (seen >= at) break;
    seen += roughly(c).length;
    index += c.length;
  }
  return index;
}

function sharedStart(a: string, b: string): number {
  let at = 0;
  while (at < a.length && at < b.length && a.charCodeAt(at) === b.charCodeAt(at)) at += 1;
  return at;
}

/**
 * A suggested summary, ready to draw. `sourceText` gives a real memory's words;
 * a code for anything else stays as written, because an app can put words in one.
 */
export function summaryChange(current: SummarySide | null, next: SummarySide, sourceText: (id: string) => string | null): SummaryChange {
  const ids = `${current?.content ?? ''}\n${next.content}`.matchAll(SOURCE);
  const names = sourceNames([...ids].map((m) => m[1]!), sourceText);
  const cited = new Set<string>();
  const sources = (list: ShownText[], changed: boolean): ShownText[] =>
    list.flatMap((piece) => {
      if (piece.note !== undefined) return [piece];
      const out: ShownText[] = [];
      let from = 0;
      for (const match of piece.text.matchAll(SOURCE)) {
        const name = names.get(match[1]!);
        if (name === undefined) continue;
        cited.add(name);
        const before = piece.text.slice(from, match.index);
        const shown = changed ? before : before.replace(/ $/, '');
        if (shown) out.push({ text: shown });
        if (changed) out.push({ text: '', note: `from ${name}` });
        from = match.index + match[0].length;
      }
      const rest = piece.text.slice(from);
      if (rest) out.push({ text: rest });
      return out;
    });
  const draw = (view: ChangeView): ChangeView =>
    view.mode === 'full'
      ? { ...view, before: sources(view.before, true), after: sources(view.after, true) }
      : { mode: 'words', parts: view.parts.map((part) => ({ ...part, pieces: sources(part.pieces, part.kind !== 'same') })) };
  const fields: SummaryChange['fields'] = [];
  const field = (label: 'Title' | 'Kind', before: string, after: string): void => {
    if (before !== after) fields.push({ label, before: namedText(before), after: namedText(after) });
  };
  // A new summary's title is the card's heading, unless something in it needs naming.
  if (current !== null || namedText(next.title).some((piece) => piece.note !== undefined)) field('Title', current?.title ?? '', next.title);
  field('Kind', current?.entity_kind ?? '', next.entity_kind ?? '');
  const text: ChangeView | null =
    current === null
      ? { mode: 'words', parts: [{ kind: 'add', pieces: sources(namedText(next.content), false) }] }
      : current.content === next.content ? null : draw(viewChange(current.content, next.content));
  return { is_new: current === null, fields, sources: current === null ? [...cited] : [], text };
}
