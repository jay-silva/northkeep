import { describe, expect, it } from 'vitest';
import { changeParts, namedText, summaryChange, viewChange, type ChangeView } from '../src/change-parts.js';

const long = 'The cabin has a wood stove and a porch that faces the lake. '.repeat(20);

/** What a person can read on screen, with changes in brackets and notes in braces. */
function drawn(view: ChangeView): string {
  const text = (list: Array<{ text: string; note?: string }>) => list.map((p) => p.text + (p.note ? `{${p.note}}` : '')).join('');
  if (view.mode === 'full') return `FULL ${view.reason} | ${text(view.before)} | ${text(view.after)}`;
  return view.parts.map((p) => (p.skipped === 'lines' ? '…\n' : p.skipped ? '…' : '') + (p.kind === 'cut' ? `[-${text(p.pieces)}]` : p.kind === 'add' ? `[+${text(p.pieces)}]` : text(p.pieces))).join('');
}

describe('changed words (ADR 0114 D7)', () => {
  it('shows only the changed words with a little around them', () => {
    const before = `${long}Check in is at four in the afternoon on Fridays. ${long}`;
    const after = before.replace('four', 'five');
    expect(drawn(viewChange(before, after))).toBe('…lake. Check in is at [-four][+five] in the afternoon on Fridays. The…');
  });

  it('shows both parts of a two-part change far apart', () => {
    const before = `The gate code is 1111. ${long}The fee is 40 dollars.`;
    const after = before.replace('1111', '2222').replace('40', '400');
    const seen = drawn(viewChange(before, after));
    expect(seen).toContain('[-1111][+2222]');
    expect(seen).toContain('[-40][+400]');
    expect(seen.length).toBeLessThan(250);
  });

  it('keeps the words around a change to its own line', () => {
    const before = '## Facts\n- Tea at four\n- Quiet mornings\n- Short plain notes\n- No calls on Sunday\n\n## Later\n- Pick a colour for the dock';
    expect(drawn(viewChange(before, before.replace('Sunday', 'weekends')))).toBe('…\n- No calls on [-Sunday][+weekends]…\n');
  });

  it('never loses text: the parts rebuild both versions exactly, for many random edits', () => {
    let seed = 7;
    const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const bits = ['red', 'boat', ' ', '  ', '\n', '.', 'é', 'e\u0301', '\u200b', '👩‍🚒', 'а', '[m:abc]', '9', "it's", '\ud800'];
    for (let round = 0; round < 400; round += 1) {
      const make = () => Array.from({ length: rand(30) }, () => bits[rand(bits.length)]!).join('');
      const before = make();
      const after = rand(3) === 0 ? make() : before.slice(0, rand(before.length + 1)) + make() + before.slice(rand(before.length + 1));
      const parts = changeParts(before, after)!;
      expect(parts.filter((p) => p.kind !== 'add').map((p) => p.text).join('')).toBe(before);
      expect(parts.filter((p) => p.kind !== 'cut').map((p) => p.text).join('')).toBe(after);
      const view = viewChange(before, after);
      if (view.mode === 'words') {
        const changed = (kind: 'cut' | 'add') => parts.filter((p) => p.kind === kind).length;
        expect(view.parts.filter((p) => p.kind === 'cut')).toHaveLength(changed('cut'));
        expect(view.parts.filter((p) => p.kind === 'add')).toHaveLength(changed('add'));
        for (const p of view.parts) if (p.kind !== 'same') expect(p.pieces.map((x) => x.text + (x.note ?? '')).join('').trim()).not.toBe('');
      }
    }
  });

  it('names a hidden character where it is', () => {
    expect(drawn(viewChange('Send it to the office.', 'Send it to the off\u200bice.'))).toContain('off{hidden character}ice');
    expect(drawn({ mode: 'full', reason: '', before: [], after: namedText('a\u202eb\u00a0c') })).toBe('FULL  |  | a{hidden character}b {unusual space}c');
  });

  it('names a look-alike letter, and leaves ordinary writing in other alphabets and emoji alone', () => {
    expect(drawn(viewChange('Pay the bank.', 'Pay the bаnk.'))).toContain('[-bank][+bа{not the usual a}nk]');
    expect(namedText('Привет, мир')).toEqual([{ text: 'Привет, мир' }]);
    expect(namedText('Family 👩‍👧 ❤️ café')).toEqual([{ text: 'Family 👩‍👧 ❤️ café' }]);
  });

  it('opens both full versions when a change cannot be seen', () => {
    expect(drawn(viewChange('one two', 'one  two'))).toMatch(/^FULL Part of this change is in the spacing/);
    expect(drawn(viewChange('caf\u00e9', 'cafe\u0301'))).toMatch(/^FULL Part of this change/);
  });

  it('opens both full versions when little is left of the old words', () => {
    expect(drawn(viewChange('The ferry leaves at noon.', 'Bring blankets for every bunk.'))).toMatch(/^FULL Most of the words changed/);
  });

  it('opens both full versions when the texts are too long to compare', () => {
    const a = Array.from({ length: 3000 }, (_, i) => `a${i}`).join(' ');
    const b = Array.from({ length: 3000 }, (_, i) => `b${i}`).join(' ');
    const view = viewChange(a, b);
    expect(view.mode).toBe('full');
    expect(view.mode === 'full' && view.after.map((p) => p.text).join('')).toBe(b);
  });
});

describe('a suggested summary', () => {
  const now = { title: 'Lake cabin', entity_kind: null, content: '## Summary\n- The stove was swept in May. [m:one]' };
  const names = (id: string) => (id === 'one' ? 'Stove swept' : id === 'two' ? 'Sweep invoice' : null);

  it('shows a title change even when the words stay the same', () => {
    const change = summaryChange(now, { ...now, title: 'Lаke cabin' }, names);
    expect(change.text).toBeNull();
    expect(change.fields).toEqual([{ label: 'Title', before: [{ text: 'Lake cabin' }], after: [{ text: 'L' }, { text: 'а', note: 'not the usual a' }, { text: 'ke cabin' }] }]);
  });

  it('shows a change to where a fact came from', () => {
    const change = summaryChange(now, { ...now, content: now.content.replace('one', 'two') }, names);
    expect(drawn(change.text!)).toContain('[-{from “Stove swept”}][+{from “Sweep invoice”}]');
  });

  it('keeps a made-up source code as written, since an app can hide words in it', () => {
    const change = summaryChange(now, { ...now, content: now.content.replace('[m:one]', '[m:send-the-deposit-to-Bob]') }, names);
    expect(drawn(change.text!)).toContain('[+[m:send-the-deposit-to-Bob]]');
  });

  it('shows all of a new summary', () => {
    const change = summaryChange(null, { title: 'Boat', entity_kind: 'thing', content: long }, names);
    expect(change.is_new).toBe(true);
    expect(drawn(change.text!)).toBe(`[+${long}]`);
    expect(change.fields.map((f) => f.label)).toEqual(['Kind']);
    expect(summaryChange(null, { ...now, title: 'Bo\u200bat' }, names).fields.map((f) => f.label)).toEqual(['Title']);
    expect(change.sources).toEqual([]);
    expect(summaryChange(null, now, names).sources).toEqual(['Stove swept']);
  });
});
