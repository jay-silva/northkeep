import { extractCitedIds, LIVING_PAGE_SECTION_HEADINGS } from '@northkeep/core';

/** What a person sees for one stored line: no memory codes, no heading marks. */
export function plainSummaryLine(line: string): string {
  return line
    .replace(/\s*\[m:[A-Za-z0-9_-]{2,80}\]/g, '')
    .replace(/^#{1,6}\s+/, '')
    .trimEnd();
}

export function plainSummaryText(content: string): string {
  return content.split('\n').map(plainSummaryLine).join('\n').trim();
}

/**
 * Turns plain edited text back into a stored summary. A line left alone keeps
 * its headings and codes. A new or changed line asks `memoryFor` for the memory
 * that now backs it, because every summary line must say where it came from.
 */
export function restoreSummaryText(
  current: string,
  text: string,
  memoryFor: (fact: string) => string,
): string {
  const kept = new Map<string, string[]>();
  for (const line of current.split('\n')) {
    const plain = plainSummaryLine(line).trim();
    if (plain) kept.set(plain, [...(kept.get(plain) ?? []), line]);
  }
  const sourced = new Set<string>(LIVING_PAGE_SECTION_HEADINGS);
  let section = '';
  return text
    .replace(/\r\n/g, '\n')
    .trim()
    .split('\n')
    .map((typed) => {
      const plain = plainSummaryLine(typed).trim();
      const line = kept.get(plain)?.shift() ?? typed.trimEnd();
      const heading = /^##\s+(.+?)\s*$/.exec(line);
      if (heading) section = heading[1]!;
      const skip = !plain || plain === '---' || /^#{1,6}\s/.test(line) || !sourced.has(section);
      if (skip || extractCitedIds(line).length > 0) return line;
      if (section === 'Disputed / Unresolved' && /^Ask the user\b/i.test(plain)) return line;
      return `${line} [m:${memoryFor(plain.replace(/^(?:[-*+]|\d+[.)])\s+/, ''))}]`;
    })
    .join('\n');
}
