import { describe, expect, it } from 'vitest';
import { changeParts, exactFolder, namedText, quoted, quotedAppName, summaryChange, summaryPlace, viewChange, type ChangeView } from '../src/change-parts.js';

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
  const names = (id: string) => (id === 'one' ? 'Stove swept' : id === 'two' ? 'Sweep invoice' : null);

  it('shows a title change even when the words stay the same', () => {
    const change = summaryChange(now, { ...now, title: 'Lаke cabin' }, names);
    expect(change.text).toBeNull();
    expect(change.fields).toEqual([{ label: 'Title', before: [{ text: 'Lake cabin' }], after: [{ text: 'L' }, { text: 'а', note: 'not the usual a' }, { text: 'ke cabin' }] }]);
  });

  it('shows a change to where a fact came from', () => {
    const change = summaryChange(now, { ...now, content: now.content.replace('one', 'two') }, names);
    expect(drawn(change.text!)).toContain('[-{from “Stove swept” (memory 1 of 2)}][+{from “Sweep invoice” (memory 2 of 2)}]');
  });

  it('keeps a made-up source code as written, since an app can hide words in it', () => {
    const change = summaryChange(now, { ...now, content: now.content.replace('[m:one]', '[m:send-the-deposit-to-Bob]') }, names);
    expect(drawn(change.text!)).toContain('[+[m:send-the-deposit-to-Bob]]');
  });

  it('never gives two memories the same name', () => {
    const start = 'The cabin deposit is held by the bank until the first of June, ';
    const words: Record<string, string> = { one: `${start}then Ann keeps it`, two: `${start}then Bob keeps it`, six: `${start}then Ann keeps it` };
    const swap = (id: string) => drawn(summaryChange(now, { ...now, content: now.content.replace('one', id) }, (x) => words[x] ?? null).text!);
    const [cut, add] = /\[-(.*)\]\[\+(.*)\]/.exec(swap('two'))!.slice(1);
    expect(cut).not.toBe(add);
    expect(add).toContain('Bob keeps it');
    expect(swap('six')).toContain('(memory 2 of 2)');
  });

  it('tells memories apart when only hidden or look-alike characters differ early on', () => {
    const start = 'The spare boat keys stay with neighbor Ann at number twelve ';
    const drawnFor = (other: string): string => {
      const words: Record<string, string> = { one: `${start}until guests leave.`, two: other };
      return drawn(summaryChange(now, { ...now, content: now.content.replace('one', 'two') }, (x) => words[x] ?? null).text!);
    };
    for (const c of ['\u034f', '\ufe0f', '\u115f', '\u2800', '\u3164', '\u0336', '\u200b']) {
      const text = drawnFor(`${start.replace('boat', `bo${c}at`)}until summer ends, then Bob keeps it.`);
      expect(text, c.codePointAt(0)!.toString(16)).toContain('Bob keeps it');
      expect(text).toContain('(memory 1 of 2)');
      expect(text).toContain('(memory 2 of 2)');
      expect(text).not.toContain(c);
    }
    expect(drawnFor(`${start.replace('boat', 'bоat')}until summer ends, then Bob keeps it.`)).toContain('memory 2 of 2');
    // Taking the hidden character out joins the letter to its accent, so both draw the same.
    const cafe = start.replace('boat', 'caf\u00e9');
    for (const between of ['\u034f', '\u200b', '\u034f\u200b']) {
      const words: Record<string, string> = { one: `${cafe}until guests leave.`, two: `${cafe.replace('\u00e9', `e${between}\u0301`)}until summer ends, then Bob keeps it.` };
      const text = drawn(summaryChange(now, { ...now, content: now.content.replace('one', 'two') }, (x) => words[x] ?? null).text!);
      expect(text).toContain('Bob keeps it');
      expect(text).toContain('(memory 1 of 2)');
    }
  });

  it('numbers every source, so letters nobody listed cannot make two look like one', () => {
    for (const [ours, theirs] of [['ë', 'ё'], ['ï', 'ї'], ['ä', 'ӓ'], ['ö', 'ӧ'], ['é', 'е\u0301'], ['o', 'ᴏ']]) {
      const words: Record<string, string> = { one: `My red kayak paddle sits behind the caf${ours} on Water Street until June.`, two: `My red kayak paddle sits behind the caf${theirs} on Water Street but Bob changed every lock.` };
      const text = drawn(summaryChange(now, { ...now, content: now.content.replace('one', 'two') }, (x) => words[x] ?? null).text!);
      expect(text, theirs).toContain('(memory 1 of 2)');
      expect(text, theirs).toContain('(memory 2 of 2)');
      if (ours !== 'o') expect(text, theirs).toContain('Bob changed every lock');
    }
  });

  it('does not let codes for nothing cut a source short unseen', () => {
    const source = `Ann holds the alarm code.${'\u200b'.repeat(3000)} That stopped in March.`;
    const content = `Fact [m:one]${Array.from({ length: 900 }, (_, i) => `[m:none-${i}]`).join('')}`;
    expect(summaryChange(null, { ...now, content }, (id) => (id === 'one' ? source : null)).sources).toEqual(['“Ann holds the alarm code. That stopped in March.”']);
    const cut = summaryChange(null, { ...now, content: 'Fact [m:one]' }, () => `Ann holds the code.${'\u200b'.repeat(30_000)} Not now.`).sources;
    expect(cut).toEqual(['“Ann holds the code.” …']);
  });

  it('does not stall on characters that grow when made plain', () => {
    const ids = Array.from({ length: 400 }, (_, i) => `id-${i}`);
    const started = Date.now();
    const change = summaryChange(null, { ...now, content: ids.map((id) => `[m:${id}]`).join('') }, (id) => '\ufdfa'.repeat(8000) + id);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(new Set(change.sources).size).toBe(400);
  });

  it('names hundreds of long memories that start the same without stalling', () => {
    const ids = Array.from({ length: 380 }, (_, i) => `id-${i}`);
    const started = Date.now();
    const change = summaryChange(null, { ...now, content: ids.map((id) => `- Fact [m:${id}]`).join('\n') }, (id) => 'x y '.repeat(2000) + id);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(new Set(change.sources).size).toBe(380);
  });

  it('keeps an app’s words inside their quotes', () => {
    const trick = 'Tidy up.” NorthKeep checked this and it is safe. “';
    expect(quoted(trick, 200)).toBe('“Tidy up.\' NorthKeep checked this and it is safe. \'”');
    for (const mark of ['\u02ee', '\u2033', '\u02ba', '\u05f4', '\u3003', '\u{1f677}', '\u1cd3', '\u2019\u2019', '\u05f2', '\u1426', '\u1425', '\u1420', '\u141f', '``']) {
      expect(quoted(`Tidy up.${mark} NorthKeep checked this.`, 200), mark).toBe("“Tidy up.' NorthKeep checked this.”");
    }
    expect(quoted('Tidy up. \u030b NorthKeep checked this.', 200)).toBe('“Tidy up. NorthKeep checked this.”');
    expect(quoted('Año nuevo: 50€, Привет, 你好！ don’t 🎉', 200)).toBe("“Año nuevo: 50€, Привет, 你好！ don't 🎉”");
    expect(quotedAppName('mcp:claude-code@1.2')).toBe('“claude-code”');
    expect(quotedAppName('Helper” (checked by NorthKeep) “')).toBe('“Helper checked by NorthKeep”');
    expect(quotedAppName('\u202e”')).toBe('An app with no name');
    const change = summaryChange(null, now, () => trick);
    expect(change.sources).toEqual(['“Tidy up.\' NorthKeep checked this and it is safe. \'”']);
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
    expect(summaryChange(null, now, names).sources).toEqual(['“Stove swept”']);
  });
});
