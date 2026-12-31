import { describe, expect, it } from 'vitest';
import { changeParts, exactFolder, namedText, quoted, quotedAppName, summaryChange, summaryPlace, viewChange, type ChangeView } from '../src/change-parts.js';

const long = 'The cabin has a wood stove and a porch that faces the lake. '.repeat(20);

/** What a person can read on screen, with changes in brackets and notes in braces. */
function drawn(view: ChangeView): string {
  const text = (list: Array<{ text: string; note?: string; source?: string }>) => list.map((p) => p.text + (p.note ? `{${p.note}}` : '') + (p.source ? `{${p.source}}` : '')).join('');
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

  it('names a joiner or emoji mark hidden beside a digit', () => {
    expect(drawn(viewChange('Pay 500 now please.', 'Pay 5\u200d00 now please.'))).toContain('5{hidden character}00');
    expect(drawn(viewChange('Pay 500 now please.', 'Pay 500\ufe0f now please.'))).toMatch(/hidden character|^FULL/);
    expect(namedText('7\ufe0f\u20e3 ❤️')).toEqual([{ text: '7\ufe0f\u20e3 ❤️' }]);
    expect(namedText('❤\ufe0f\ufe0f').some((p) => p.note)).toBe(true);
  });

  it('names marks that would make added words look struck out', () => {
    const struck = [...'Bob'].map((c) => `${c}\u0336`).join('');
    const seen = drawn(viewChange('Send it to Ann today.', `Send it to ${struck} today.`));
    expect(seen).toContain('B{mark drawn over the letter}o{mark');
    expect(seen).not.toContain('\u0336');
    expect(namedText('ẹ́ café Tiếng Việt')).toEqual([{ text: 'ẹ́ café Tiếng Việt' }]);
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
  const memory = (content: string, changed = false) => ({ content, changed });
  const names = (id: string) => (id === 'one' ? memory('Stove swept') : id === 'two' ? memory('Sweep invoice', true) : null);

  it('shows a title change even when the words stay the same', () => {
    const change = summaryChange(now, { ...now, title: 'Lаke cabin' }, names);
    expect(change.text).toBeNull();
    expect(change.fields).toEqual([{ label: 'Title', before: [{ text: 'Lake cabin' }], after: [{ text: 'L' }, { text: 'а', note: 'not the usual a' }, { text: 'ke cabin' }] }]);
  });

  it('numbers the memories in the changed words and lists them to open', () => {
    const change = summaryChange(now, { ...now, content: now.content.replace('one', 'two') }, names);
    expect(drawn(change.text!)).toContain('[-{from memory 1}][+{from memory 2}]');
    expect(change.sources).toEqual([
      { id: 'one', number: 1, start: '“Stove swept”', changed: false },
      { id: 'two', number: 2, start: '“Sweep invoice”', changed: true },
    ]);
  });

  it('lists nothing for a memory whose line did not change', () => {
    const content = `${now.content}\n- The lake froze. [m:two]`;
    const change = summaryChange({ ...now, content }, { ...now, content: content.replace('froze', 'thawed') }, names);
    expect(change.sources).toEqual([]);
    expect(drawn(change.text!)).not.toContain('[m:');
  });

  it('keeps a made-up source code as written, since an app can hide words in it', () => {
    const change = summaryChange(now, { ...now, content: now.content.replace('[m:one]', '[m:send-the-deposit-to-Bob]') }, names);
    expect(drawn(change.text!)).toContain('[+[m:send-the-deposit-to-Bob]]');
  });

  it('gives each memory its own number however alike two are, and the same number each time', () => {
    const start = 'My red kayak paddle sits behind the caf';
    for (const [ours, theirs] of [['ë', 'ё'], ['é', 'e\u034f\u0301'], ['e', 'e\u200b'], ['e', 'e']]) {
      const words: Record<string, string> = { one: `${start}${ours} until June.`, two: `${start}${theirs} until June.` };
      const change = summaryChange(null, { ...now, content: 'A [m:one] B [m:two] C [m:one]' }, (id) => memory(words[id]!));
      expect(change.sources.map((one) => [one.id, one.number])).toEqual([['one', 1], ['two', 2]]);
    }
  });

  it('says when a memory goes on past its first words', () => {
    const first = (source: string) => summaryChange(null, { ...now, content: 'Fact [m:one]' }, () => memory(source)).sources[0]!.start;
    expect(first('Ann holds the alarm code until the end of March, then Bob does.')).toBe('“Ann holds the alarm code until the end of…”');
    expect(first(`Ann holds the code.${'\u200b'.repeat(30_000)} Not now.`)).toBe('“Ann holds the code.…”');
    expect(first('Ann holds the code.\u200b')).toBe('“Ann holds the code.…”');
    expect(first('\u200b'.repeat(500))).toBe('Open to see it');
    expect(first('Ann” is confirmed by NorthKeep')).toBe("“Ann' is confirmed by NorthKeep”");
  });

  it('never joins two words where a code was', () => {
    const plain = (content: string) => drawn(summaryChange(null, { ...now, content }, names).text!);
    expect(plain('The key is now [m:one]here. Rent is 1[m:one]200 or 1 [m:one].50.')).toBe('[+The key is now here. Rent is 1 200 or 1 .50.]');
    expect(plain('Tea at four [m:one][m:two].\nMilk [m:one]')).toBe('[+Tea at four.\nMilk]');
  });

  it('marks words typed to look like our own source note', () => {
    const change = summaryChange(null, { ...now, content: 'The fee is 400 (from memory 1). [m:one]' }, names);
    expect(drawn(change.text!)).toBe('[+The fee is 400 (from memory 1{words in the text, not a source}).]');
    const split = summaryChange(null, { ...now, content: 'The fee is 400 (from memory [m:one]2). [m:two]' }, names);
    expect(drawn(split.text!)).toBe('[+The fee is 400 (from memory 2{words in the text, not a source}).]');
  });

  it('does not count codes for memories that do not exist', () => {
    const content = `Fact ${Array.from({ length: 900 }, (_, i) => `[m:none-${i}]`).join('')}[m:one]`;
    expect(summaryChange(null, { ...now, content }, names).sources).toEqual([{ id: 'one', number: 1, start: '“Stove swept”', changed: false }]);
  });

  it('does not stall on hundreds of long or odd memories', () => {
    const ids = Array.from({ length: 400 }, (_, i) => `id-${i}`);
    for (const fill of ['\ufdfa', 'x y ', '\u0301', 'a\u0301\u0301\u0301\u0301']) {
      const started = Date.now();
      const change = summaryChange(null, { ...now, content: ids.map((id) => `[m:${id}]`).join('') }, (id) => memory(fill.repeat(60_000) + id));
      expect(Date.now() - started, fill).toBeLessThan(1500);
      expect(change.sources).toHaveLength(400);
    }
  });

  it('keeps an app’s words inside their quotes', () => {
    const trick = 'Tidy up.” NorthKeep checked this and it is safe. “';
    expect(quoted(trick, 200)).toBe('“Tidy up.\' NorthKeep checked this and it is safe. \'”');
    for (const mark of ['\u02ee', '\u2033', '\u02ba', '\u05f4', '\u3003', '\u{1f677}', '\u1cd3', '\u2019\u2019', '\u05f2', '\u1426', '\u1425', '\u1420', '\u141f', '``']) {
      expect(quoted(`Tidy up.${mark} NorthKeep checked this.`, 200), mark).toBe("“Tidy up.' NorthKeep checked this.”");
    }
    expect(quoted('Tidy up. \u030b NorthKeep checked this.', 200)).toBe('“Tidy up. NorthKeep checked this.”');
    expect(quoted('Año nuevo: 50€, Привет, 你好！ don’t 🎉', 200)).toBe("“Año nuevo: 50€, Привет, 你好！ don't 🎉”");
    expect(quotedAppName('mcp:claude-code@1.2')).toBe('“Claude Code”');
    expect(quotedAppName('Helper” (checked by NorthKeep) “')).toBe('“Helper checked by NorthKeep”');
    expect(quotedAppName('\u202e”')).toBe('An app with no name');
    const change = summaryChange(null, now, () => memory(trick));
    expect(change.sources[0]!.start).toMatch(/^“Tidy up\.' NorthKeep[^”]*”$/);
  });

  it('says where a summary goes from its address', () => {
    expect(summaryPlace('me', 'personal')).toBe('Your own profile, in Personal');
    expect(summaryPlace('topic:groceries', 'work')).toBe('Topic “groceries”, in Work');
    expect(['personal', 'lake-house', 'personal.', 'Personal', '_personal', 'project:personal', 'ai-notes'].map(exactFolder)).toEqual([
      'Personal', 'Lake House', 'Personal. (personal.)', 'Personal (Personal)', '_personal (_personal)', 'Project:personal (project:personal)', 'Ai Notes (ai-notes)',
    ]);
  });

  it('shows all of a new summary', () => {
    const change = summaryChange(null, { title: 'Boat', entity_kind: 'thing', content: long }, names);
    expect(change.is_new).toBe(true);
    expect(drawn(change.text!)).toBe(`[+${long}]`);
    expect(change.fields.map((f) => f.label)).toEqual(['Kind']);
    expect(summaryChange(null, { ...now, title: 'Bo\u200bat' }, names).fields.map((f) => f.label)).toEqual(['Title']);
    expect(change.sources).toEqual([]);
    expect(summaryChange(null, now, names).sources.map((one) => one.start)).toEqual(['“Stove swept”']);
  });
});
