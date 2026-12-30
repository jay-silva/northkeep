import {
  LIVING_PAGE_SECTION_HEADINGS,
  LIVING_PAGE_SUMMARY_MAX_CHARS,
  extractCitedIds,
  getLivingPageSection,
  isLivingPageProposal,
  parseLivingPageDoc,
} from './living-page-doc.js';
import { flatLine } from './text-safe.js';
import type { LivingPageView } from './living-pages.js';
import { isLivingPageDoc, isProjectPaperwork } from './search-rules.js';
import type { Vault } from './vault.js';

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
 * An app's suggested text for someone deciding on it. Only codes of real
 * memories are left out: an app can write words inside a made-up code, and
 * Yes would store them.
 */
export function suggestedSummaryText(content: string, isMemory: (id: string) => boolean): string {
  return content
    .split('\n')
    .map((line) =>
      flatLine(line)
        .replace(/\s*\[m:([A-Za-z0-9_-]{2,80})\]/g, (code, id: string) => (isMemory(id) ? '' : code))
        .replace(/^#{1,6}\s+/, ''),
    )
    .join('\n')
    .trim();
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

/** What the person typed cannot be saved as it is. */
export class SummaryTextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SummaryTextError';
  }
}

export interface PlainSummaryInput {
  key: string;
  scope: string;
  title: string;
  text: string;
  expectedRevision: string | null;
  source: string;
  /** `source` for a memory this save has to add. */
  memorySource: string;
}

/**
 * Saves a summary a person edited as plain text. Lines they added under a
 * sourced heading become memories. A refusal part way keeps none of them.
 */
export function writePlainSummary(vault: Vault, input: PlainSummaryInput): LivingPageView {
  return vault.allOrNothing(() => writeSummary(vault, input));
}

function writeSummary(vault: Vault, input: PlainSummaryInput): LivingPageView {
  const { key, scope, title, text, expectedRevision } = input;
  if (!key || !title) throw new SummaryTextError('Give it a name first.');
  if (!text.trim()) throw new SummaryTextError('Write something first.');
  if (text.length > LIVING_PAGE_SUMMARY_MAX_CHARS * 8) throw new SummaryTextError('That is too long. Shorten it and save again.');
  const current = expectedRevision === null ? null : vault.getLivingPage({ key, scope });
  const known = new Map<string, string>();
  for (const m of vault.list({ scope })) {
    if (!isProjectPaperwork(m) && !isLivingPageDoc(m) && !isLivingPageProposal(m)) known.set(m.content.trim(), m.id);
  }
  const content = restoreSummaryText(current?.content ?? '', text, (fact) => {
    const id = known.get(fact) ?? vault.remember({ type: 'semantic', content: fact, scope, source: input.memorySource }).id;
    known.set(fact, id);
    return id;
  });
  if (getLivingPageSection(parseLivingPageDoc(content), 'Summary').length > LIVING_PAGE_SUMMARY_MAX_CHARS) {
    throw new SummaryTextError('The first part is too long. Shorten it and save again.');
  }
  return vault.updateLivingPage({ key, scope, title, content, expectedRevision, actor: 'owner', source: input.source });
}
