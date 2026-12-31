import type { ChangeView, ShownText } from '@northkeep/core';

export const CHANGE_REMOVED = 'Removed';
export const CHANGE_ADDED = 'Added';

/** Heading marks are dropped only from text that did not change, or is all new. */
export function plainHeadings(text: string): string {
  return text.replace(/(^|\n)#{1,6} /g, '$1');
}

const spoken = (pieces: ShownText[]): string => pieces.map((p) => `${p.text}${p.note ? ` (${p.note}) ` : ''}`).join('');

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
