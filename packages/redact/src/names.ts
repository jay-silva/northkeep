import { ENGLISH_TXT, FIRSTNAMES_TXT, SURNAMES_TXT } from './data.gen.js';
import type { PseudonymMap, Replacement } from './types.js';

const VETO_PREFIX = 2000;
const FIRST_MIN_RANK = VETO_PREFIX;

const CAPS_EXCLUDE = new Set([
  'als', 'bls', 'cpr', 'ems', 'pcr', 'epcr', 'gcs', 'pmh', 'spo2', 'copd',
  'chf', 'cva', 'mi', 'bp', 'hr', 'rr', 'cc', 'iv', 'io', 'o2', 'dnr', 'aed',
  'ecg', 'ekg', 'etco2', 'loc', 'nkda', 'prn', 'npo', 'sob', 'abd', 'ns',
  'lr', 'epi', 'asa', 'ntg', 'avpu', 'cms', 'cpap', 'bvm', 'npa', 'opa',
  'osha', 'hipaa', 'ift', 'aox', 'aox3', 'aox4', 'etoh', 'mvc', 'mva', 'pta',
  'dob', 'yo', 'er', 'ed', 'hx', 'rn', 'emt', 'md', 'do', 'pa', 'ff', 'po',
  'sl', 'im', 'kvo', 'gsw', 'cao', 'wnl',
  'found', 'stable', 'alert', 'left', 'states', 'denies', 'supine', 'prone',
  'reports', 'called', 'moved', 'given', 'taken', 'noted', 'per', 'via',
  'fallen', 'hung', 'ran', 'placed',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
]);

interface NameData {
  first: Set<string>;
  sur: Set<string>;
  english: Set<string>;
  rank: Map<string, number>;
  veto: Set<string>;
}

let data: NameData | null = null;

/** The lists ship as a generated module (src/data.gen.ts) rather than
 * fs-loaded files, so the SAME code path runs under Node and Metro/Hermes
 * (mobile cannot read package data files at runtime). */
function loadList(txt: string): string[] {
  return txt
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function nameData(): NameData {
  if (data) return data;
  const english = loadList(ENGLISH_TXT);
  const rank = new Map<string, number>();
  english.forEach((w, i) => {
    if (!rank.has(w)) rank.set(w, i + 1);
  });
  data = {
    first: new Set(loadList(FIRSTNAMES_TXT)),
    sur: new Set(loadList(SURNAMES_TXT)),
    english: new Set(english),
    rank,
    veto: new Set(english.slice(0, VETO_PREFIX)),
  };
  return data;
}

function normalizeForLookup(word: string): string {
  return word
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // decomposed diacritics
    .replace(/['’\-]/g, '');
}

function hasInternalCapital(word: string): boolean {
  return /[a-zà-öø-ÿ'’][A-ZÀ-ÖØ-Þ]/.test(word);
}

const EPONYM_EXCLUDE = new Set([
  'glasgow', 'apgar', 'braden', 'cincinnati', 'wells', 'morse',
  'temp', 'score', 'scale', 'exam', 'chart', 'triage',
  'onset', 'acuity', 'perl', 'sul', 'payer', 'transfer', 'evaluated',
  'paramedic', 'medic', 'fire', 'rescue', 'ambulance', 'firefighter',
  'male', 'female', 'birth', 'minor', 'vest', 'caregiver', 'ama',
  'gender', 'race', 'ethnicity', 'age', 'barracks', 'transport', 'pilot',
  'shingles', 'flail', 'colic', 'croup', 'bruit', 'clonus', 'emesis',
  'avulsion', 'stent', 'angina', 'ascites', 'stridor', 'rales', 'rhonchi',
]);

function nameEvidence(d: NameData, word: string): boolean {
  const internalCap = hasInternalCapital(word);
  const probe = (lower: string): boolean => {
    if (EPONYM_EXCLUDE.has(lower)) return false;
    const r = d.rank.get(lower);
    if (d.first.has(lower)) return r === undefined || r > FIRST_MIN_RANK;
    if (d.sur.has(lower)) return r === undefined || internalCap;
    return false;
  };
  if (probe(normalizeForLookup(word))) return true;
  if (/['’\-]/.test(word)) {
    for (const part of word.split(/['’\-]+/)) {
      if (part.length >= 2 && probe(normalizeForLookup(part))) return true;
    }
  }
  return false;
}

export function nameListHit(word: string): boolean {
  const d = nameData();
  const probe = (l: string) => d.first.has(l) || d.sur.has(l);
  if (probe(normalizeForLookup(word))) return true;
  if (/['’\-]/.test(word)) {
    for (const part of word.split(/['’\-]+/)) {
      if (part.length >= 2 && probe(normalizeForLookup(part))) return true;
    }
  }
  return false;
}

export function isCommonEnglish(word: string): boolean {
  return nameData().english.has(normalizeForLookup(word));
}

const ANCHOR =
  /\b(?:patient|name|pt|resident|client|member|guardian|spouse|mother|father|mr|mrs|ms|dr|mx)\.?\s*[:\-]?\s*(?=[A-ZÀ-ÖØ-Þ])/gi;

const LETTER = 'A-Za-zÀ-ÖØ-öø-ÿ';
const WORD = new RegExp(`[${LETTER}][${LETTER}'’\\-]*`, 'g');
const TITLE_TOKEN = new RegExp(`^[A-ZÀ-ÖØ-Þ][${LETTER}'’\\-]*[a-zà-öø-ÿ][${LETTER}'’\\-]*$|^[A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'’\\-]*$`);
const ALLCAPS_TOKEN = /^[A-ZÀ-ÖØ-Þ][A-ZÀ-ÖØ-Þ'’\-]+$/;

const PLACEHOLDER = /\[[A-Z_]+(?:-\d{2,4}|_\d+)?\]|(?:Person|Org|Location)-\d+/g;

type TokenKind = 'title' | 'allcaps' | 'lower' | 'other';

interface Token {
  text: string;
  start: number;
  end: number;
  kind: TokenKind;
  sentenceInitial: boolean;
}

function classify(word: string): TokenKind {
  if (ALLCAPS_TOKEN.test(word)) return 'allcaps';
  if (TITLE_TOKEN.test(word)) return 'title';
  if (word === word.toLowerCase()) return 'lower';
  return 'other';
}

function tokenize(text: string): Token[] {
  const blocked: Array<[number, number]> = [];
  PLACEHOLDER.lastIndex = 0;
  for (const m of text.matchAll(PLACEHOLDER)) blocked.push([m.index, m.index + m[0].length]);
  const isBlocked = (s: number, e: number) => blocked.some(([bs, be]) => s < be && e > bs);

  const tokens: Token[] = [];
  WORD.lastIndex = 0;
  for (const m of text.matchAll(WORD)) {
    let word = m[0];
    const start = m.index;
    if (isBlocked(start, start + word.length)) continue;
    word = word.replace(/['’][sS]$/, '');
    if (word.length === 0) continue;
    const end = start + word.length;
    const before = text.slice(0, start);
    const sentenceInitial = /(?:^|[.!?\n])\s*$/.test(before);
    tokens.push({ text: word, start, end, kind: classify(word), sentenceInitial });
  }
  return tokens;
}

function nextPersonCounter(pseudonyms: PseudonymMap): number {
  let max = 0;
  for (const placeholder of Object.values(pseudonyms)) {
    const m = /^Person-(\d+)$/.exec(placeholder);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

interface Span {
  start: number;
  end: number;
  original: string;
}

export function findNameSpans(text: string): Span[] {
  const d = nameData();
  const { english, veto } = d;
  const evidence = (w: string): boolean => nameEvidence(d, w);
  const partsOf = (w: string): string[] => {
    const whole = normalizeForLookup(w);
    const parts = /['’\-]/.test(w)
      ? w.split(/['’\-]+/).filter((p) => p.length >= 2).map(normalizeForLookup)
      : [];
    return [whole, ...parts];
  };
  const pairRankOk = (p: string): boolean => {
    const r = d.rank.get(p);
    return r === undefined || r > 300;
  };
  const nameish = (t: Token): boolean => {
    if (t.text.length < 2 || EPONYM_EXCLUDE.has(normalizeForLookup(t.text))) return false;
    const anyPart = (pred: (p: string) => boolean) => partsOf(t.text).some(pred);
    const rankOk = (p: string) => {
      const r = d.rank.get(p);
      return r === undefined || r > 350;
    };
    if (
      anyPart(
        (p) => (d.first.has(p) || d.sur.has(p)) && rankOk(p) && !EPONYM_EXCLUDE.has(p),
      )
    )
      return true;
    if (/['’\-]/.test(t.text)) {
      const parts = t.text.split(/['’\-]+/).filter((p) => p.length >= 2);
      if (
        parts.length > 0 &&
        parts.every((p) => {
          const n = normalizeForLookup(p);
          return english.has(n) || EPONYM_EXCLUDE.has(n);
        })
      )
        return false;
    }
    return !english.has(normalizeForLookup(t.text));
  };
  const firstAny = (w: string): boolean =>
    partsOf(w).some((p) => d.first.has(p) && !EPONYM_EXCLUDE.has(p) && pairRankOk(p));
  const surAny = (w: string): boolean =>
    partsOf(w).some((p) => d.sur.has(p) && !EPONYM_EXCLUDE.has(p) && pairRankOk(p));
  const listAny = (w: string): boolean => firstAny(w) || surAny(w);
  const capsCandidate = (t: Token): boolean =>
    t.kind === 'allcaps' &&
    !CAPS_EXCLUDE.has(normalizeForLookup(t.text)) &&
    (listAny(t.text) || !english.has(normalizeForLookup(t.text)));
  const capsAnchorable = (t: Token): boolean => {
    if (t.kind !== 'allcaps' || CAPS_EXCLUDE.has(normalizeForLookup(t.text))) return false;
    const norm = normalizeForLookup(t.text);
    if (!english.has(norm)) return true;
    const r = d.rank.get(norm) ?? Number.MAX_SAFE_INTEGER;
    if (firstAny(t.text) && r > 300) return true;
    if (surAny(t.text) && r > 1000) return true;
    return false;
  };
  const runIsName = (run: Token[]): boolean => {
    if (run.some((t) => evidence(t.text))) return true;
    for (let i = 0; i + 1 < run.length; i += 1) {
      if (firstAny(run[i]!.text) && surAny(run[i + 1]!.text)) return true;
    }
    return false;
  };
  const tokens = tokenize(text);
  const splitArtifact = (idx: number): boolean => {
    const t = tokens[idx]!;
    const joined = (a: Token, b: Token): boolean =>
      /^\s+$/.test(text.slice(a.end, b.start)) &&
      english.has(normalizeForLookup(a.text + b.text));
    const next = tokens[idx + 1];
    if (next && joined(t, next)) return true;
    const prev = tokens[idx - 1];
    if (prev && joined(prev, t)) return true;
    return false;
  };
  const spans: Span[] = [];
  const claim = (start: number, end: number) => {
    let s0 = start;
    let e0 = end;
    for (let i = spans.length - 1; i >= 0; i -= 1) {
      const sp = spans[i]!;
      if (s0 < sp.end && e0 > sp.start) {
        s0 = Math.min(s0, sp.start);
        e0 = Math.max(e0, sp.end);
        spans.splice(i, 1);
      }
    }
    spans.push({ start: s0, end: e0, original: text.slice(s0, e0) });
  };
  const contiguous = (a: Token, b: Token) => /^\s+$/.test(text.slice(a.end, b.start));

  ANCHOR.lastIndex = 0;
  for (const m of text.matchAll(ANCHOR)) {
    const anchorEnd = m.index + m[0].length;
    const seq: Token[] = [];
    let cursor = anchorEnd;
    let commaUsed = false;
    for (const t of tokens) {
      if (t.start < anchorEnd) continue;
      if (seq.length === 3) break;
      const gap = text.slice(cursor, t.start);
      if (!/^\s*$/.test(gap)) {
        if (seq.length > 0 && !commaUsed && /^,\s*$/.test(gap)) commaUsed = true;
        else break;
      }
      const acceptable =
        (t.kind === 'title' && nameish(t)) || (t.kind === 'allcaps' && capsAnchorable(t));
      if (!acceptable) break;
      seq.push(t);
      cursor = t.end;
    }
    if (seq.length > 0) claim(seq[0]!.start, seq[seq.length - 1]!.end);
  }

  {
    let run: Token[] = [];
    const flushSegments = () => {
      let seg: Token[] = [];
      const flushSeg = () => {
        if (
          seg.length >= 1 &&
          runIsName(seg) &&
          !(seg.length === 1 && splitArtifact(tokens.indexOf(seg[0]!)))
        )
          claim(seg[0]!.start, seg[seg.length - 1]!.end);
        seg = [];
      };
      for (const t of run) {
        if (nameish(t)) seg.push(t);
        else flushSeg();
      }
      flushSeg();
      run = [];
    };
    for (const t of tokens) {
      if (t.kind === 'title' && (run.length === 0 || contiguous(run[run.length - 1]!, t))) {
        run.push(t);
      } else {
        flushSegments();
        if (t.kind === 'title') run = [t];
      }
    }
    flushSegments();
  }

  {
    let run: Token[] = [];
    const flush = () => {
      if (run.length >= 1 && runIsName(run)) claim(run[0]!.start, run[run.length - 1]!.end);
      run = [];
    };
    for (const t of tokens) {
      if (capsCandidate(t) && (run.length === 0 || contiguous(run[run.length - 1]!, t))) {
        run.push(t);
      } else {
        flush();
        if (capsCandidate(t)) run = [t];
      }
    }
    flush();
  }

  {
    const pairable = (t: Token): boolean =>
      t.kind === 'title' || capsCandidate(t);
    for (let i = 0; i + 1 < tokens.length; i += 1) {
      const a = tokens[i]!;
      const b = tokens[i + 1]!;
      if (!pairable(a) || !pairable(b)) continue;
      const gap = text.slice(a.end, b.start);
      if (/^\s+$/.test(gap)) {
        if (firstAny(a.text) && surAny(b.text)) claim(a.start, b.end);
      } else if (/^,\s*$/.test(gap)) {
        if (surAny(a.text) && firstAny(b.text)) claim(a.start, b.end);
      }
    }
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    if (t.kind === 'title') {
      if (!evidence(t.text)) continue;
      const next = tokens[i + 1];
      const nextIsLower = !!next && t.kind === 'title' && /^[a-zà-öø-ÿ]/.test(next.text);
      if (t.sentenceInitial && veto.has(normalizeForLookup(t.text)) && nextIsLower) continue;
      if (splitArtifact(i)) continue;
      claim(t.start, t.end);
    } else if (t.kind === 'lower') {
      if (
        !splitArtifact(i) &&
        t.text.length >= 5 &&
        evidence(t.text) &&
        !english.has(normalizeForLookup(t.text))
      )
        claim(t.start, t.end);
    }
  }

  return spans.sort((a, b) => a.start - b.start);
}

/**
 * Rewrite every deterministic name span to a Person-N pseudonym, reusing (and
 * extending) the shared PseudonymMap so the same name maps to the same
 * placeholder as Tier-2 NER output.
 */
export function scrubNames(
  text: string,
  pseudonyms: PseudonymMap,
): { text: string; replacements: Replacement[] } {
  const spans = findNameSpans(text);
  let counter = nextPersonCounter(pseudonyms);
  const replacements: Replacement[] = [];
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    const key = span.original.toLowerCase();
    let placeholder = pseudonyms[key];
    if (placeholder === undefined) {
      counter += 1;
      placeholder = `Person-${counter}`;
      pseudonyms[key] = placeholder;
    }
    if (!replacements.some((r) => r.placeholder === placeholder)) {
      replacements.push({
        placeholder,
        original: span.original,
        tier: 2,
        kind: 'person',
        restorable: true,
      });
    }
    out += text.slice(cursor, span.start) + placeholder;
    cursor = span.end;
  }
  out += text.slice(cursor);
  return { text: out, replacements };
}
