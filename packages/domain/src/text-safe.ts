/**
 * One sanitizer for every client-supplied string that lands in a brief the
 * model reads. A round-2 attack got past the old [\x00-\x1f] class with U+0085
 * and U+2028: both terminate a line for a reader, neither is a C0 control.
 */

/**
 * Cc and Cf cover NEL, the bidi overrides and the BOM; U+2028 and U+2029 are
 * Zl and Zp, so they need naming.
 */
const UNSAFE_CODE_POINTS = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/** A surrogate half without its partner: not a character, and JSON escapes it as one. */
const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * ADR 0095 section 3 / ADR 0092 section 1: the whole of a text an AI app may
 * have written, as one line. Whitespace becomes a space BEFORE the unsafe
 * characters go, so a line break never joins two words, which tameOneLine's
 * order allows.
 */
export function flatLine(input: string): string {
  return input
    .replace(/[\s\u0085\u2028\u2029]+/gu, ' ')
    .replace(UNSAFE_CODE_POINTS, '')
    .replace(UNPAIRED_SURROGATE, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/**
 * Removes rather than substitutes, so a terminator cannot survive as a gap the
 * eye still reads as a break. Caps in UTF-16 units, the unit core's writer
 * validation counts, without splitting a pair.
 */
export function tameOneLine(input: string, max: number): string {
  const stripped = input
    .replace(UNSAFE_CODE_POINTS, '')
    .replace(UNPAIRED_SURROGATE, '')
    .replace(/\s+/g, ' ')
    .trim();
  let out = '';
  for (const cp of stripped) {
    if (out.length + cp.length > max) break;
    out += cp;
  }
  return out;
}

/** ADR 0085 D1: an app's self-reported name as NorthKeep stores it. */
export const APP_NAME_MAX = 80;

/** The OAuth client_name as stored and shown; undefined when nothing printable is left. */
export function tameAppName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const tamed = tameOneLine(raw, APP_NAME_MAX);
  return tamed === '' ? undefined : tamed;
}
