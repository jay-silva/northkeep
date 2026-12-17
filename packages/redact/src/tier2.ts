import type { OllamaClient } from '@northkeep/librarian';
import { isCommonEnglish, nameListHit } from './names.js';
import { readNerReply } from './ner-reply.js';
import type { EntityKind, PseudonymMap, Replacement } from './types.js';

const PREFIX: Record<EntityKind, string> = { person: 'Person', org: 'Org', location: 'Place' };

interface EntityHit {
  text: string;
  kind: EntityKind;
}

export interface Tier2Outcome {
  text: string;
  replacements: Replacement[];
  degraded: boolean;
}

export async function applyTier2(
  text: string,
  ollama: OllamaClient | null,
  pseudonyms: PseudonymMap,
  strictGate = false,
  detectText?: string,
): Promise<Tier2Outcome> {
  if (ollama === null || !(await ollama.available())) {
    return { text, replacements: [], degraded: true };
  }
  let entities: EntityHit[];
  try {
    entities = await detectEntities(detectText ?? text, ollama, strictGate);
  } catch {
    return { text, replacements: [], degraded: true };
  }

  entities.sort((a, b) => b.text.length - a.text.length);
  const counters = new Map<EntityKind, number>();
  for (const placeholder of Object.values(pseudonyms)) {
    const m = /^([A-Za-z]+)-(\d+)$/.exec(placeholder);
    if (m) {
      const kind = (Object.keys(PREFIX) as EntityKind[]).find((k) => PREFIX[k] === m[1]);
      if (kind) counters.set(kind, Math.max(counters.get(kind) ?? 0, Number(m[2])));
    }
  }

  const replacements: Replacement[] = [];
  let out = text;
  for (const entity of entities) {
    const key = entity.text.toLowerCase();
    let placeholder = pseudonyms[key];
    if (placeholder === undefined) {
      const n = (counters.get(entity.kind) ?? 0) + 1;
      counters.set(entity.kind, n);
      placeholder = `${PREFIX[entity.kind]}-${n}`;
      pseudonyms[key] = placeholder;
    }
    // JavaScript \b is ASCII even with the u flag, so non-Latin letters need Unicode lookaround.
    const re = new RegExp(
      `(?<![\\p{L}\\p{N}_])${escapeRegex(entity.text)}(?![\\p{L}\\p{N}_])`,
      'giu',
    );
    if (re.test(out)) {
      out = out.replace(re, placeholder);
    } else if (!boundaryFriendly(entity.text) && out.includes(entity.text)) {
      out = out.split(entity.text).join(placeholder);
    } else if (detectText !== undefined) {
      let masked = false;
      for (const word of entity.text.match(/\p{L}[\p{L}'\u2019\-]*/gu) ?? []) {
        if (word.length < 2 || PLACEHOLDER_SPAN.test(word)) continue;
        const wre = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(word)}(?![\\p{L}\\p{N}_])`, 'giu');
        if (wre.test(out)) {
          out = out.replace(wre, placeholder);
          masked = true;
        }
      }
      if (!masked) continue;
    } else {
      continue;
    }
    if (!replacements.some((r) => r.placeholder === placeholder)) {
      replacements.push({
        placeholder,
        original: entity.text,
        tier: 2,
        kind: entity.kind,
        restorable: true,
      });
    }
  }
  return { text: out, replacements, degraded: false };
}

export const NER_WINDOW_CHARS = 6000;
/** Overlap between windows, so a name on a boundary is whole in one of them. */
export const NER_WINDOW_OVERLAP = 500;

/**
 * Split text into overlapping windows that together cover all of it.
 * A boundary backs off to whitespace in its last 200 characters and never
 * splits a surrogate pair.
 */
export function nerWindows(
  text: string,
  size = NER_WINDOW_CHARS,
  overlap = NER_WINDOW_OVERLAP,
): Array<{ start: number; text: string }> {
  if (text.length <= size) return [{ start: 0, text }];
  const out: Array<{ start: number; text: string }> = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + size, text.length);
    if (end < text.length) {
      const ws = text.slice(end - 200, end).search(/\s[^\s]*$/);
      if (ws >= 0) end = end - 200 + ws + 1;
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    out.push({ start, text: text.slice(start, end) });
    if (end >= text.length) break;
    let next = end - overlap;
    const lead = text.charCodeAt(next);
    if (lead >= 0xdc00 && lead <= 0xdfff) next -= 1;
    start = Math.max(next, start + 1);
  }
  return out;
}

async function detectEntities(
  text: string,
  ollama: OllamaClient,
  strictGate: boolean,
): Promise<EntityHit[]> {
  const hits: EntityHit[] = [];
  const seen = new Set<string>();
  for (const window of nerWindows(text)) {
    for (const hit of await detectEntitiesInWindow(window.text, ollama, strictGate)) {
      const key = hit.text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push(hit);
    }
  }
  return hits;
}

async function detectEntitiesInWindow(
  text: string,
  ollama: OllamaClient,
  strictGate: boolean,
): Promise<EntityHit[]> {
  const prompt = `Extract named entities from the text. Respond with JSON only:
{"entities":[{"text":"exact span","kind":"person|org|location"}]}

Rules: person = individual people's names; org = companies/institutions;
location = specific places (streets, cities, buildings). Copy the span
EXACTLY as it appears. Skip generic words, titles alone, dates, and numbers.
{"entities":[]} if none.

Text:
${text}`;
  const raw = await ollama.generateJson(prompt);
  const list = readNerReply(raw);
  const hits: EntityHit[] = [];
  const seen = new Set<string>();
  for (const record of list) {
    const span = record.text.trim();
    if (span.length > 100) continue;
    if (span.length < 2 && boundaryFriendly(span)) continue;
    if (!text.includes(span)) continue;
    if (!plausibleEntity(span, strictGate)) continue;
    const kind =
      record.kind === 'org' || record.kind === 'location' ? record.kind : 'person';
    const key = span.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push({ text: span, kind: kind as EntityKind });
  }
  return hits;
}

const PLACEHOLDER_SPAN = /\[[A-Z_]+(?:-\d{2,4}|_\d+)?\]|\b(?:Person|Org|Place|Location)-\d+\b/;

function plausibleEntity(span: string, strictGate: boolean): boolean {
  if (PLACEHOLDER_SPAN.test(span)) return false;
  const tokens = span.match(/\p{L}[\p{L}'’\-]*/gu) ?? [];
  if (tokens.length === 0) return false;
  if (!strictGate) {
    return true;
  }
  const nameLike = (t: string) => !/^\p{Ll}/u.test(t);
  if (!tokens.some(nameLike)) return false;
  return tokens.some((t) => {
    if (isCommonEnglish(t)) return false;
    const latinOnly = /^[A-Za-zÀ-ÖØ-öø-ÿ'’\-]+$/.test(t);
    if (!latinOnly) return true;
    return t.length >= 3 || nameListHit(t);
  });
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const SAFE_SCRIPT_LETTER =
  /[A-Za-z\u00C0-\u024F\u1E00-\u1EFF\u0370-\u03FF\u1F00-\u1FFF\u0400-\u052F\u0531-\u058F\u10A0-\u10FF\u1C90-\u1CBF]/u;
const ANY_LETTER = /\p{L}/u;

/**
 * True when EVERY letter in the span belongs to a space-delimited, cased
 * alphabetic script (Latin incl. extended for Vietnamese, Cyrillic, Greek incl.
 * extended, Armenian, Georgian) - the scripts where a word-boundary FAILURE
 * reliably means the span is a genuine substring of a longer word, so the caller
 * must NOT substring-mask it ("Ann" inside "Anna").
 *
 * Callers treat !boundaryFriendly as "use the exact-substring fallback = OVER-MASK"
 * (the safe direction). So every OTHER script - no-space (CJK/kana/Hangul/Thai/Lao/Khmer/
 * Myanmar/Tibetan), clitic-attaching (Arabic/Hebrew), Indic, halfwidth katakana,
 * AND any script not enumerated here or invented later - over-masks on a boundary
 * miss instead of silently leaking. Omitting a script from the SAFE set costs
 * over-masking, never a leak; that is why we list the SAFE set, not the dangerous
 * one.
 */
export function boundaryFriendly(s: string): boolean {
  for (const ch of s) {
    if (ANY_LETTER.test(ch) && !SAFE_SCRIPT_LETTER.test(ch)) return false;
  }
  return true;
}
