import type { ChangeView, ShownText } from '@northkeep/core';

export const CHANGE_REMOVED = 'Removed';
export const CHANGE_ADDED = 'Added';

/** A summary's own "## " marks are dropped at the start of a line, only from text that did not change or is all new. */
export function plainHeadings(text: string, startsLine = true): string {
  return text.replace(/(^|\n)#{2,6} /g, (mark, line: string) => (line === '' && !startsLine ? mark : line));
}

/** What to show next. The one being read keeps its place; if it vanished unanswered, nothing takes its place by itself. */
export function keepPlace<T extends { id: string }>(queue: readonly T[], shown: string | null, answered: ReadonlySet<string>): { current: T | undefined; gone: boolean } {
  const kept = queue.find((item) => item.id === shown);
  if (kept) return { current: kept, gone: false };
  if (shown !== null && !answered.has(shown)) return { current: undefined, gone: true };
  return { current: queue[0], gone: false };
}

export const spoken = (pieces: ShownText[]): string => pieces.map((p) => `${p.text}${p.note ? ` (${p.note}) ` : p.source ? ` (${p.source}) ` : ''}`).join('');

/** Colour and strike-through say nothing to someone listening, so the words do. */
export function spokenChange(view: ChangeView, isNew = false): string {
  if (view.mode === 'full') return `${view.reason} Before: ${spoken(view.before)}. After: ${spoken(view.after)}`;
  return view.parts
    .map((part) => {
      const words = spoken(part.pieces).trim();
      if (words === '') return '';
      return part.kind === 'cut' ? `${CHANGE_REMOVED}: ${words}.` : part.kind === 'add' && !isNew ? `${CHANGE_ADDED}: ${words}.` : words;
    })
    .filter(Boolean)
    .join(' ');
}
