import { describe, expect, it } from 'vitest';
import type { MemoryEntry } from '@northkeep/core';
import {
  addBoxNote,
  firstPoints,
  folderName,
  folderScope,
  folders,
  isInstruction,
  memoryTitle,
  newSummaryKey,
  savedBy,
  searchEverything,
  shareNote,
  summaryPoints,
  tabEntries,
} from '../src/lib/memory-view.js';

function entry(content: string, scope = 'personal', extra: Partial<MemoryEntry> = {}): MemoryEntry {
  return { id: content, type: 'semantic', scope, content, source: 'manual', created_at: '2026-12-01T00:00:00Z', metadata: null, ...extra } as MemoryEntry;
}

describe('one line for a memory', () => {
  it.each([
    ['The boiler is due for service. It was last done in May.', 'The boiler is due for service'],
    ['2026-12-28: moved the meeting to noon', 'Moved the meeting to noon'],
    ['Dec 28, 2026 \u2014 picked the blue paint', 'Picked the blue paint'],
    ['## Notes\n- text', 'Notes'],
    ['**Bold** and `code` and [a link](https://example.com)', 'Bold and code and a link'],
    ['Dr. Example moved offices. Call first.', 'Dr. Example moved offices'],
    ['My dentist is Dr. Lane on Main Street. Call first.', 'My dentist is Dr. Lane on Main Street'],
    ['Is the gate locked at night? Yes.', 'Is the gate locked at night?'],
    ['', 'Untitled'],
  ])('%s', (text, title) => expect(memoryTitle(text)).toBe(title));
});

describe('tabs and folders', () => {
  const all = [entry('a'), entry('b', 'work'), entry('c', 'conversations'), entry('d', 'project:garden')];

  it('keeps AI notes out of Memories, and Memories out of AI notes', () => {
    expect(tabEntries(all, 'memories', null).map((e) => e.id)).toEqual(['a', 'b', 'd']);
    expect(tabEntries(all, 'memories', 'work').map((e) => e.id)).toEqual(['b']);
    expect(tabEntries(all, 'notes', 'work').map((e) => e.id)).toEqual(['c']);
  });

  it('leaves a set-aside project version to its project, though search still finds it', () => {
    const aside = { ...entry('x', 'project:garden'), content: '# Version\n\nplum trees', metadata: { connector: { discarded: 'c1' } } };
    expect(tabEntries([...all, aside], 'memories', null).map((e) => e.id)).toEqual(['a', 'b', 'd']);
    expect(searchEverything([aside], 'plum').map((e) => e.id)).toEqual(['x']);
  });

  it('lists plain folders, always with Personal', () => {
    expect(folders(all)).toEqual(['personal', 'work']);
    expect(folders([])).toEqual(['personal']);
    expect([folderName('client:big-shop'), folderName('conversations')]).toEqual(['Client Big Shop', 'AI notes']);
    expect(folderScope('  My Boat! ')).toBe('my-boat');
  });

  it('searches every tab, and nothing until something is typed', () => {
    expect(searchEverything([entry('red kite'), entry('red note', 'conversations')], 'red')).toHaveLength(2);
    expect(searchEverything(all, ' ')).toEqual([]);
  });
});

describe('who can read it', () => {
  it('never lets an unknown answer look private', () => {
    expect(shareNote(null, 'work')).toBe("Can't check what is shared right now.");
    expect(addBoxNote(null, 'work')).toBe("Can't check what is shared right now.");
  });

  it('names a shared folder and stays quiet about a private one', () => {
    expect(addBoxNote(new Set(['work']), 'work')).toBe('Saves to Work. Your web apps can read this folder.');
    expect(addBoxNote(new Set(['work']), 'personal')).toBeNull();
  });
});

describe('who saved it', () => {
  it('says the name is what the app reported', () => {
    expect(savedBy(entry('x', 'work', { source: 'connector', metadata: { connector: { app: 'Claude' } } }))).toBe('Saved by Claude, as the app reported');
    expect(savedBy(entry('x', 'work', { source: 'connector' }))).toBe('Saved by a web app');
    expect(savedBy(entry('x', 'work', { source: 'mobile' }))).toBe('Saved by you');
  });

  it('marks only an instruction that came from a web app', () => {
    expect(isInstruction({ type: 'procedural', source: 'connector' })).toBe(true);
    expect(isInstruction({ type: 'procedural', source: 'manual' })).toBe(false);
  });
});

describe('summaries', () => {
  const view = { content: '## Now\n- First [m:aa1] [m:bb2]\n- Second [m:bb2]\nThird\n- Fourth', cited_ids: ['aa1', 'bb2'] };

  it('numbers each point by its source memories', () => {
    expect(summaryPoints(view)).toEqual([
      { kind: 'heading', text: 'Now', sources: [] },
      { kind: 'point', text: 'First', sources: [1, 2] },
      { kind: 'point', text: 'Second', sources: [2] },
      { kind: 'text', text: 'Third', sources: [] },
      { kind: 'point', text: 'Fourth', sources: [] },
    ]);
    expect(firstPoints(summaryPoints(view)).map((p) => p.text)).toEqual(['First', 'Second', 'Third']);
  });

  it('names a new summary', () => {
    expect([newSummaryKey('Me'), newSummaryKey('The Lake House'), newSummaryKey('!!')]).toEqual(['me', 'topic:the-lake-house', null]);
  });
});
