import type { Replacement } from './types.js';

const MONTH =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';

const DATE_PATTERNS: RegExp[] = [
  /\b(?<year>(?:19|20)\d{2})[-/](?:0?[1-9]|1[0-2])[-/](?:0?[1-9]|[12]\d|3[01])(?:T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g,
  new RegExp(
    `\\b${MONTH}\\.?\\s+(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?(?:,?\\s+(?<year>(?:19|20)\\d{2}))?\\b`,
    'gi',
  ),
  new RegExp(
    `\\b(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?(?:\\s+of)?\\s+${MONTH}\\.?(?:,?\\s+(?<year>(?:19|20)\\d{2}))?\\b`,
    'gi',
  ),
  /\b(?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])[-/.](?<year>\d{4}|\d{2})\b/g,
  /\b(?:1[3-9]|2\d|3[01])[-/.](?:0?[1-9]|1[0-2])[-/.](?<year>\d{4}|\d{2})\b/g,
];

const YEARLESS_MD = /\b(?:0?[1-9]|1[0-2])[/](?:0?[1-9]|[12]\d|3[01])\b(?![/.\d])/g;
const YEARLESS_CONTEXT =
  /\b(?:on|date|dob|until|by|since|seen|admitted|discharged|arrived|transported|incident|onset|dispatched|recheck|follow(?:-?\s?up)?|f\/u)\b[:\s]*$/i;

const DOB_LABEL = /\b(?:dob|d\.o\.b\.?|date of birth|birth\s*date|birthdate|born(?:\s+on)?)\b[:\s]*/gi;
const DOB_REACH = 20;

function normalizeYear(raw: string | undefined): string | null {
  if (!raw) return null;
  if (raw.length === 4) return raw;
  const n = Number(raw);
  return n < 30 ? `20${raw.padStart(2, '0')}` : `19${raw}`;
}

interface DateHit {
  start: number;
  end: number;
  original: string;
  year: string | null;
}

function findDates(text: string): DateHit[] {
  const hits: DateHit[] = [];
  for (const pattern of DATE_PATTERNS) {
    pattern.lastIndex = 0;
    for (const m of text.matchAll(pattern)) {
      const start = m.index;
      const end = start + m[0].length;
      if (hits.some((h) => start < h.end && end > h.start)) continue;
      hits.push({ start, end, original: m[0], year: normalizeYear(m.groups?.year) });
    }
  }
  YEARLESS_MD.lastIndex = 0;
  for (const m of text.matchAll(YEARLESS_MD)) {
    const start = m.index;
    const end = start + m[0].length;
    if (hits.some((h) => start < h.end && end > h.start)) continue;
    if (!YEARLESS_CONTEXT.test(text.slice(Math.max(0, start - 16), start))) continue;
    hits.push({ start, end, original: m[0], year: null });
  }
  return hits.sort((a, b) => a.start - b.start);
}

/**
 * Rewrite dates to `[DATE-YYYY]` / `[DATE]`. Same original → same placeholder
 * within a call. Mode 'dob-labeled' keeps only dates anchored to a DOB label.
 */
export function generalizeDates(
  text: string,
  mode: 'all' | 'dob-labeled',
): { text: string; replacements: Replacement[] } {
  let hits = findDates(text);
  if (mode === 'dob-labeled') {
    const anchors: Array<{ end: number }> = [];
    DOB_LABEL.lastIndex = 0;
    for (const m of text.matchAll(DOB_LABEL)) anchors.push({ end: m.index + m[0].length });
    hits = hits.filter((h) => anchors.some((a) => h.start >= a.end && h.start - a.end <= DOB_REACH));
  }

  const replacements: Replacement[] = [];
  const seen = new Map<string, string>();
  let out = '';
  let cursor = 0;
  for (const hit of hits) {
    let placeholder = seen.get(hit.original);
    if (placeholder === undefined) {
      placeholder = hit.year ? `[DATE-${hit.year}]` : '[DATE]';
      seen.set(hit.original, placeholder);
      replacements.push({
        placeholder,
        original: hit.original,
        tier: 1,
        kind: 'date',
        restorable: false,
      });
    }
    out += text.slice(cursor, hit.start) + placeholder;
    cursor = hit.end;
  }
  out += text.slice(cursor);
  return { text: out, replacements };
}
