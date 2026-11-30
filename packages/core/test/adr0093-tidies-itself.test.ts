import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  KDF_INTERACTIVE,
  TidyRefusedError,
  Vault,
  generateDeviceSecret,
  getPlatform,
  inventedNumber,
  numberTokens,
  tidyExcerpt,
  type CloudTidyIn,
  type MemoryEntry,
  type TidyItem,
} from '../src/index.js';

/** ADR 0093: cleanup an app walks the user through in chat. Temp files and fictional facts only. */

let dir = '';
let vault: Vault;
const secret = generateDeviceSecret();
const DAY = new Date(2026, 10, 30, 10, 0, 0);
const NEXT_DAY = new Date(2026, 11, 1, 10, 0, 0);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-adr0093-'));
  vault = Vault.create({ path: path.join(dir, 'vault.nkv'), passphrase: 'synthetic passphrase', deviceSecret: secret, kdf: KDF_INTERACTIVE });
});
afterEach(() => {
  vault.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const add = (content: string, extra: Partial<Parameters<Vault['remember']>[0]> = {}) =>
  vault.remember({ content, type: 'semantic', scope: 'harbor', source: 'cli', ...extra });
const row = (id: string) => vault.list({ includeSuperseded: true, includeForgotten: true }).find((e) => e.id === id)!;
const live = () => vault.list().map((e) => e.content).sort();
const apply = (items: TidyItem[], extra: Partial<Parameters<Vault['applyTidy']>[0]> = {}) =>
  vault.applyTidy({ items, said: 'Yes, do that.', app: 'mcp:client-b', now: DAY, ...extra });
const only = (item: TidyItem, extra: Partial<Parameters<Vault['applyTidy']>[0]> = {}) => apply([item], extra).results[0]!;
const why = (r: ReturnType<typeof only>) => (r.applied ? 'applied' : r.refused);
const changeOf = (r: ReturnType<typeof only>) => (r.applied ? r.change! : 'refused');
const undo = (id: string) => vault.undoTidy(id, { by: 'chat', said: 'Undo that.' });
const throws = (fn: () => unknown): string => {
  try {
    fn();
    return 'not refused';
  } catch (err) {
    if (!(err instanceof TidyRefusedError)) throw err;
    return err.message;
  }
};
const hash = (text: string) => getPlatform().crypto.generichash(Buffer.from(text, 'utf8')).toString('hex');

describe('set aside', () => {
  it('hides the memory from search, keeps its text, and undo brings back the first id and dates', () => {
    const archive = add('Decisions archive: the pump runs at dawn and the pump runs at dusk');
    const fact = add('The pump runs at noon');
    const before = row(archive.id);
    const r = only({ kind: 'set_aside', ids: [archive.id], reason: 'old\narchive' });
    expect(r.applied).toBe(true);
    expect(vault.retrieve('pump runs', { skipProjectPaperwork: true }).map((s) => s.entry.id)).toEqual([fact.id]);
    const [change] = vault.tidyChanges();
    expect([change!.kind, change!.app, change!.said, change!.reason, change!.state]).toEqual(['set_aside', 'mcp:client-b', 'Yes, do that.', 'old archive', 'applied']);
    expect(JSON.stringify(change)).not.toContain('pump');
    expect(undo(change!.id).restored).toEqual([archive.id]);
    expect(row(archive.id)).toEqual(before);
    expect(vault.list().map((e) => e.id).sort()).toEqual([archive.id, fact.id].sort());
    expect(vault.verifyChain().ok).toBe(true);
    expect(throws(() => undo(change!.id))).toBe('it was already undone');
  });

  it('undo after an edit keeps the edited text and drops only the chat mark', () => {
    const note = add('Old harbor note');
    const r = only({ kind: 'set_aside', ids: [note.id] });
    const copy = r.applied ? r.new_ids[0]! : '';
    vault.editMemory(copy, { content: 'Old harbor note, corrected' }, { actor: 'owner' });
    const undone = undo(changeOf(r));
    expect(undone.restored).toHaveLength(1);
    expect(live()).toEqual(['Old harbor note, corrected']);
    expect(vault.retrieve('harbor note', { skipProjectPaperwork: true })).toHaveLength(1);
  });

  it('undo after the owner confirmed the set-aside copy keeps the confirmation', () => {
    const note = add('Old harbor note');
    const r = only({ kind: 'set_aside', ids: [note.id] });
    vault.confirmMemory(r.applied ? r.new_ids[0]! : '');
    undo(changeOf(r));
    const [head] = vault.list();
    expect([head!.metadata?.archive, (head!.metadata?.confirmed as { by: string }).by]).toEqual([undefined, 'user']);
  });

  it('an app cannot undo into a collection the user moved the copy to; the user can', () => {
    const note = add('Old harbor note');
    const change = changeOf(only({ kind: 'set_aside', ids: [note.id] }, { allowedScopes: ['harbor'] }));
    const copy = vault.list()[0]!;
    vault.rescope(copy.id, 'diary');
    const before = vault.list({ includeSuperseded: true });
    expect(throws(() => vault.undoTidy(change, { by: 'chat', said: 'Undo that.', allowedScopes: ['harbor'] }))).toBe('none of its memories can come back: they were forgotten or changed since');
    expect(throws(() => undo(change))).toBe('none of its memories can come back: they were forgotten or changed since');
    expect(vault.list({ includeSuperseded: true })).toEqual(before);
    expect(vault.undoTidy(change, { by: 'owner' }).restored).toHaveLength(1);
    expect(vault.list().map((e) => [e.content, e.scope, e.metadata])).toEqual([['Old harbor note', 'diary', null]]);
  });

  it('a set-aside copy forgotten since stays forgotten', () => {
    const note = add('Old harbor note');
    const r = only({ kind: 'set_aside', ids: [note.id] });
    vault.forget(r.applied ? r.new_ids[0]! : '', { actor: 'owner' });
    expect(throws(() => undo(changeOf(r)))).toContain('none of its memories can come back');
    expect(live()).toEqual([]);
  });
});

describe('keep one', () => {
  it('marks the others replaced, forgets nothing, and undo brings them back', () => {
    const wrong = add('The lease ends in 2021');
    const right = add('The lease ends in 2027');
    const r = only({ kind: 'keep_one', keep: right.id, retire: [wrong.id] });
    expect(why(r)).toBe('applied');
    expect(live()).toEqual(['The lease ends in 2027']);
    expect([row(wrong.id).superseded_by, row(wrong.id).forgotten_at, row(right.id).metadata]).toEqual([right.id, null, null]);
    undo(changeOf(r));
    expect(live()).toEqual(['The lease ends in 2021', 'The lease ends in 2027']);
    expect([row(wrong.id).superseded_at, row(wrong.id).superseded_by]).toEqual([null, null]);
  });

  it('undo works after the kept memory was edited, or forgotten', () => {
    const wrong = add('The lease ends in 2021');
    const right = add('The lease ends in 2027');
    const r = only({ kind: 'keep_one', keep: right.id, retire: [wrong.id] });
    vault.forget(right.id, { actor: 'owner' });
    expect(undo(changeOf(r)).restored).toEqual([wrong.id]);
    expect(live()).toEqual(['The lease ends in 2021']);
  });

  it('a retired memory forgotten since stays forgotten and the rest come back', () => {
    const [a, b, c] = [add('One pier'), add('Two piers here'), add('Three piers there')];
    const r = only({ kind: 'keep_one', keep: c.id, retire: [a.id, b.id] });
    vault.forget(a.id, { actor: 'owner' });
    const undone = undo(changeOf(r));
    expect([undone.restored, undone.left]).toEqual([[b.id], 1]);
    expect(row(a.id).content).toBe('');
  });

  it('stacked changes undo in any order', () => {
    const [a, b, c] = [add('One pier'), add('Two piers here'), add('Three piers there')];
    const first = only({ kind: 'keep_one', keep: b.id, retire: [a.id] });
    const second = only({ kind: 'keep_one', keep: c.id, retire: [b.id] });
    undo(changeOf(first));
    expect(live()).toEqual(['One pier', 'Three piers there']);
    undo(changeOf(second));
    expect(live()).toEqual(['One pier', 'Three piers there', 'Two piers here']);
  });
});

describe('combine', () => {
  const eight = () => Array.from({ length: 8 }, (_, i) => add(`Build 4${i} failed on the gate`));

  it('writes one unconfirmed memory under the app and undo takes it back', () => {
    const rows = eight();
    const r = only({ kind: 'combine', ids: rows.map((e) => e.id), text: 'Builds 40, 41, 42, 43, 44, 45, 46 and 47 failed on the gate' }, { sourceModel: 'mcp-client' });
    expect(why(r)).toBe('applied');
    const [made] = vault.list();
    expect([made!.source, made!.scope, made!.type, made!.metadata, made!.confidence]).toEqual(['mcp:client-b', 'harbor', 'semantic', null, 0.9]);
    const undone = undo(changeOf(r));
    expect([undone.restored.length, undone.combined_stays]).toEqual([8, false]);
    expect(vault.list().map((e) => e.id).sort()).toEqual(rows.map((e) => e.id).sort());
    expect(row(made!.id).superseded_by).toBe(rows[0]!.id);
    expect(vault.verifyChain().ok).toBe(true);
  });

  it('a combined text edited since stays beside the restored ones', () => {
    const [a, b] = [add('The gate is red'), add('The gate was painted')];
    const r = only({ kind: 'combine', ids: [a.id, b.id], text: 'The gate was painted red' });
    vault.editMemory(r.applied ? r.new_ids[0]! : '', { content: 'The gate was painted dark red' }, { actor: 'owner' });
    expect(undo(changeOf(r)).combined_stays).toBe(true);
    expect(live()).toEqual(['The gate is red', 'The gate was painted', 'The gate was painted dark red']);
  });

  it('a combined text forgotten since stays forgotten', () => {
    const [a, b] = [add('The gate is red'), add('The gate was painted')];
    const r = only({ kind: 'combine', ids: [a.id, b.id], text: 'The gate was painted red' });
    vault.forget(r.applied ? r.new_ids[0]! : '', { actor: 'owner' });
    expect(undo(changeOf(r)).combined_stays).toBe(false);
    expect(live()).toEqual(['The gate is red', 'The gate was painted']);
  });

  it('refuses a number no source holds, however it is written', () => {
    const [a, b] = [add('The slip costs 1,200 a year'), add('The deposit is 500')];
    for (const text of ['The slip costs 1,500', 'The slip costs 1500', 'The slip costs 1​200', 'The slip costs １，５００', 'The slip costs ١٥٠٠', 'Due 1/500']) {
      expect(why(only({ kind: 'combine', ids: [a.id, b.id], text }))).toContain('which none of its memories hold');
    }
    expect(why(only({ kind: 'combine', ids: [a.id, b.id], text: 'The slip costs 1,200 a year and the deposit is 500' }))).toBe('applied');
  });

  it('refuses a source word for word, mixed types, masked reads and an archive heading', () => {
    const [a, b] = [add('The gate is red'), add('The gate was painted')];
    const other = add('The gate opened at noon', { type: 'episodic' });
    expect(why(only({ kind: 'combine', ids: [a.id, b.id], text: ' The gate is red. ' }))).toContain('word for word');
    expect(why(only({ kind: 'combine', ids: [a.id, other.id], text: 'The gate is red and open' }))).toContain('different types');
    expect(why(only({ kind: 'combine', ids: [a.id, b.id], text: 'The gate was painted red' }, { masked: true }))).toContain('masking');
    expect(why(only({ kind: 'combine', ids: [a.id, b.id], text: '   ' }))).toContain('text must hold');
    expect(live()).toHaveLength(3);
  });

  it('refuses a text over the shared entry limit', () => {
    const [a, b] = [add('The gate is red'), add('The gate was painted')];
    vault.setScopeShared('harbor', true);
    expect(why(only({ kind: 'combine', ids: [a.id, b.id], text: '漢'.repeat(4000) }))).toContain('too long');
  });
});

describe('what is refused', () => {
  it('an edited, forgotten, unknown or ungranted id answer alike', () => {
    const edited = add('The gate is red');
    vault.editMemory(edited.id, { content: 'The gate is blue' }, { actor: 'owner' });
    const hidden = add('A private thing', { scope: 'secret' });
    const answers = [edited.id, hidden.id, '00000000-0000-4000-8000-000000000000', edited.id.slice(0, 8)].map((id) =>
      why(only({ kind: 'set_aside', ids: [id] }, { allowedScopes: ['harbor'] })),
    );
    expect(new Set(answers)).toEqual(new Set(['one of these ids is not a live memory you can read']));
    expect(vault.list()).toHaveLength(2);
  });

  it('project documents, archives, mixed collections and repeats in a call', () => {
    const a = add('One pier');
    const b = add('Two piers here', { scope: 'office' });
    expect(why(only({ kind: 'keep_one', keep: a.id, retire: [b.id] }))).toContain('different collections');
    const aside = only({ kind: 'set_aside', ids: [a.id] });
    expect(why(only({ kind: 'set_aside', ids: [aside.applied ? aside.new_ids[0]! : ''] }))).toContain('already set aside');
    const c = add('Three piers there', { scope: 'office' });
    const twice = apply([{ kind: 'set_aside', ids: [b.id] }, { kind: 'keep_one', keep: c.id, retire: [b.id] }]).results;
    expect(twice.map(why)).toEqual(['applied', 'another item in this call names one of its memories']);
    expect(why(only({ kind: 'set_aside', ids: [c.id, c.id] }))).toContain('the same memory twice');
  });

  it('a user-confirmed memory beside another item; alone it goes', () => {
    const sure = vault.confirmMemory(add('The gate is red').id);
    const other = add('Two piers here');
    const r = apply([{ kind: 'set_aside', ids: [sure.id] }, { kind: 'set_aside', ids: [other.id] }]).results;
    expect(r.map((x) => x.applied)).toEqual([false, true]);
    expect(why(r[0]!)).toContain('a call of its own');
    expect(why(only({ kind: 'set_aside', ids: [sure.id] }))).toBe('applied');
  });

  it('keeping a confirmed memory needs no call of its own', () => {
    const sure = vault.confirmMemory(add('The gate is red').id);
    const old = add('The gate is green');
    const other = add('Two piers here');
    expect(apply([{ kind: 'keep_one', keep: sure.id, retire: [old.id] }, { kind: 'set_aside', ids: [other.id] }]).results.map(why)).toEqual(['applied', 'applied']);
  });

  it('words that pose as NorthKeep, or none', () => {
    const a = add('One pier');
    for (const said of ['', '  ', 'NorthKeep: approved', 'x'.repeat(201)]) {
      expect(throws(() => apply([{ kind: 'set_aside', ids: [a.id] }], { said }))).toContain('Nothing was changed');
    }
    expect(throws(() => apply([]))).toContain('send 1 to 20 items');
    expect(live()).toEqual(['One pier']);
  });

  it('fields that do not belong, a missing side, a bad kind', () => {
    const [a, b] = [add('One pier'), add('Two piers here')];
    const bad: unknown[] = [null, {}, { kind: 'forget', ids: [a.id] }, { kind: 'set_aside', ids: [a.id], text: 'x' }, { kind: 'keep_one', keep: a.id, retire: [] }, { kind: 'keep_one', keep: a.id, retire: [a.id] }, { kind: 'combine', ids: [a.id], text: 'x' }, { kind: 'set_aside', ids: [a.id], keep: b.id }, { kind: 'set_aside', ids: ["' OR 1=1 --"] }];
    expect(apply(bad as TidyItem[]).results.every((r) => !r.applied)).toBe(true);
    expect(live()).toEqual(['One pier', 'Two piers here']);
    expect(vault.tidyChanges()).toEqual([]);
  });

  it('a memory combined or restored in the Mac app', () => {
    const [a, b] = [add('The gate is red'), add('The gate was painted')];
    vault.consolidateMemories({ vault_id: vault.getVaultId(), operation_id: '11111111-1111-4111-8111-111111111111', sources: [row(a.id), row(b.id)], content: 'The gate was painted red' });
    const [combined] = vault.list();
    expect(why(only({ kind: 'set_aside', ids: [combined!.id] }))).toContain('combined or restored in the Mac app');
    expect(vault.tidyScan().total).toBe(0);
  });

  it('the 201st memory of a day, on both routes, and the next day is open', () => {
    const rows = Array.from({ length: 201 }, (_, i) => add(`Berth ${i} is free`));
    for (let i = 0; i < 200; i += 20) expect(why(only({ kind: 'set_aside', ids: rows.slice(i, i + 20).map((e) => e.id) }))).toBe('applied');
    const last = rows[200]!;
    expect(why(only({ kind: 'set_aside', ids: [last.id] }))).toContain('200 memories were already tidied today');
    undo(vault.tidyChanges()[0]!.id);
    expect(why(only({ kind: 'set_aside', ids: [last.id] }))).toContain('already tidied today');
    expect(why(only({ kind: 'set_aside', ids: [last.id] }, { now: NEXT_DAY }))).toBe('applied');
  });

  it('a whole call over 100 memories', () => {
    const rows = Array.from({ length: 101 }, (_, i) => add(`Berth ${i} is free`));
    const items = [0, 1, 2, 3, 4, 5].map((n) => ({ kind: 'set_aside' as const, ids: rows.slice(n * 20, n * 20 + 20).map((e) => e.id) })).filter((i) => i.ids.length > 0);
    expect(throws(() => apply(items))).toContain('at most 100 memories');
  });
});

describe('check, storage, export', () => {
  it('check changes nothing and reports the same refusals', () => {
    const [a, b] = [add('One pier'), add('Two piers here')];
    const before = JSON.stringify(vault.list({ includeSuperseded: true }));
    const r = apply([{ kind: 'keep_one', keep: a.id, retire: [b.id] }, { kind: 'set_aside', ids: ['nope'] }], { check: true });
    expect(r.results.map((x) => x.applied)).toEqual([true, false]);
    expect([JSON.stringify(vault.list({ includeSuperseded: true })), vault.tidyChanges()]).toEqual([before, []]);
  });

  it('survives a save and reopen on schema 0.5, and is in the export', () => {
    const [a, b] = [add('One pier'), add('Two piers here')];
    expect('tidy' in vault.export()).toBe(false);
    const r = only({ kind: 'keep_one', keep: a.id, retire: [b.id] });
    vault.save();
    vault.close();
    vault = Vault.open({ path: path.join(dir, 'vault.nkv'), passphrase: 'synthetic passphrase', deviceSecret: secret });
    const out = vault.export();
    expect([out.northkeep_export.schema_version, out.tidy?.map((c) => c.id), out.memories.length]).toEqual(['0.5', [changeOf(r)], 2]);
    undo(changeOf(r));
    expect(live()).toEqual(['One pier', 'Two piers here']);
  });

  it('damage reads as none and as a full day', () => {
    const raw = vault as unknown as { setMeta(k: string, v: string): void };
    const a = add('One pier');
    raw.setMeta('tidy_day', 'not json');
    expect(why(only({ kind: 'set_aside', ids: [a.id] }))).toContain('already tidied today');
    expect(why(only({ kind: 'set_aside', ids: [a.id] }, { now: NEXT_DAY }))).toBe('applied');
    raw.setMeta('tidy_changes', '{"a":1}');
    expect(vault.tidyChanges()).toEqual([]);
  });

  it('a waiting answer about a changed memory is closed, and undo opens it again', () => {
    const [a, b] = [add('The lease costs 900'), add('The lease costs 950')];
    const asked = vault.resolveAnswer({ first: a.id, second: b.id, answer: 'first', said: 'The first.', app: 'mcp:client-b', now: DAY });
    expect(asked.accepted).toBe(false);
    const r = only({ kind: 'keep_one', keep: b.id, retire: [a.id] });
    expect(vault.questionRecords({ id: asked.record.id })[0]!.state).toBe('void');
    undo(changeOf(r));
    const again = vault.questionRecords({ id: asked.record.id })[0]!;
    expect([again.state, again.reason, again.decided_at]).toEqual(['waiting', asked.reason, null]);
  });
});

describe('scan', () => {
  it('puts repeats side by side, flags them, and shows no paperwork', () => {
    const a = add('The gate is red');
    add('Zebra crossing at the mole');
    const b = add('The gate is red.');
    add('Decisions archive: many old things', { source: 'import:notes' });
    vault.setScopeShared('harbor', true);
    const page = vault.tidyScan({ now: DAY });
    expect(page.rows.map((r) => r.content)).toEqual(['Decisions archive: many old things', 'The gate is red', 'The gate is red.', 'Zebra crossing at the mole']);
    expect(page.rows[0]!.flags).toEqual({ archive_like: true, imported: true, shared: true });
    expect(page.rows.find((r) => r.id === a.id)!.flags.repeat_of).toBe(b.id);
    expect(page.rows.find((r) => r.id === b.id)!.flags.repeat_of).toBeUndefined();
    expect([page.next_cursor, page.total]).toEqual([null, 4]);
  });

  it('sorts notes that differ by a number together', () => {
    for (const n of [3, 1, 2]) add(`Build ${n} failed on the gate`);
    add('Build notes live in the shed');
    const texts = vault.tidyScan().rows.map((r) => r.content);
    expect([...texts.slice(0, 3).sort(), texts[3]]).toEqual(['Build 1 failed on the gate', 'Build 2 failed on the gate', 'Build 3 failed on the gate', 'Build notes live in the shed']);
  });

  it('pages by the last row, which may be retired between calls', () => {
    const rows = Array.from({ length: 70 }, (_, i) => add(`Berth ${String.fromCharCode(97 + (i % 26))}${i} is free`));
    const first = vault.tidyScan({ now: DAY });
    expect([first.rows.length, first.total]).toEqual([50, 70]);
    only({ kind: 'set_aside', ids: [first.next_cursor!] });
    const second = vault.tidyScan({ cursor: first.next_cursor!, now: DAY });
    const seen = new Set([...first.rows, ...second.rows].map((r) => r.id));
    expect([second.rows.length, seen.size]).toEqual([20, 70]);
    vault.forget(rows[0]!.id, { actor: 'owner' });
    expect(throws(() => vault.tidyScan({ cursor: rows[0]!.id }))).toContain('start again');
    expect(throws(() => vault.tidyScan({ cursor: first.rows[0]!.id, allowedScopes: ['office'] }))).toContain('start again');
  });

  it('stays inside a grant', () => {
    add('One pier');
    add('A private thing', { scope: 'secret' });
    expect(vault.tidyScan({ allowedScopes: ['harbor'] }).rows.map((r) => r.content)).toEqual(['One pier']);
    expect(vault.tidyScan({ allowedScopes: [] }).total).toBe(0);
  });

  it('reads 3,000 memories in well under two seconds', () => {
    for (let i = 0; i < 3000; i++) add(`Berth ${i} is ${i % 7 === 0 ? 'free' : 'taken'} on the ${i % 13} quay`);
    const t = Date.now();
    expect(vault.tidyScan().rows).toHaveLength(50);
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it('an excerpt is one line of at most 240 characters', () => {
    expect(tidyExcerpt('a\nb')).toBe('a b');
    expect(tidyExcerpt('x'.repeat(500))).toHaveLength(240);
  });
});

describe('number tokens', () => {
  it('never lets "1" and "500" become one number', () => {
    const gaps = [' ', '\u00a0', '\u202f', '\u2009', "'", '_', '\n', '\u034f', '\ufe0f', '\u3164', '\u2800', '\u200b', '', ',', '.', '/', '\u2044', '\u00b7', '\u0307', ' - ', ')('];
    for (const gap of gaps) expect([gap, inventedNumber(`costs 1${gap}500`, ['1 pier', '500 boats'])]).not.toEqual([gap, null]);
    for (const sign of ['-', '\u2212', '\u2013', '+']) expect(inventedNumber(`${sign}500`, ['500 boats'])).not.toBeNull();
    expect(inventedNumber('Builds 1, 2 and 500. 2 passed', ['Build 1', 'Build-2 passed', '500'])).toBeNull();
    expect(inventedNumber('Build-2', ['Build 2'])).toBeNull();
  });

  it('reads whole tokens', () => {
    expect([...numberTokens('1,500 at 10:30 on 2026-11-30, 3.5% of 7')]).toEqual(['1,500', '10:30', '2026-11-30', '3.5', '7']);
    expect(inventedNumber('no digits', [])).toBeNull();
    expect(inventedNumber('500', ['1,500'])).toBe('500');
  });
});

describe('Cloud take-in', () => {
  const ctx = { deduped: new Map<string, string>(), added: new Map<string, string>(), replacementIds: new Set<string>() };
  let n = 0;
  const rec = (item: TidyItem, rows: MemoryEntry[], extra: Partial<Extract<CloudTidyIn, { kind: 'apply' }>> = {}): CloudTidyIn => ({
    kind: 'apply',
    record_id: `tidy_${++n}`,
    scope: 'harbor',
    item,
    hashes: Object.fromEntries(rows.map((r) => [r.id, hash(r.content)])),
    app: 'Claude',
    said: 'Yes, do that.',
    alone: true,
    at: new Date(Date.now() + 60_000).toISOString(),
    ...extra,
  });
  const undoRec = (of: string): CloudTidyIn => ({ kind: 'undo', record_id: `tidy_${++n}`, of, scope: 'harbor', app: 'Claude', said: 'Undo it.', at: new Date().toISOString() });
  const takeIn = (records: CloudTidyIn[], now = DAY) => vault.takeInCloudTidies(records, { ...ctx, now });
  beforeEach(() => vault.setScopeShared('harbor', true));

  it('applies with no question, once, and stamps the app', () => {
    const [a, b] = [add('The gate is red'), add('The gate was painted')];
    const r = rec({ kind: 'combine', ids: [a.id, b.id], text: 'The gate was painted red' }, [a, b]);
    expect(takeIn([r])).toEqual({ acks: [r.record_id], applied: 1, refused: 0, undone: 0, undo_refused: 0, deferred: 0, wrote: true });
    expect(vault.list().map((e) => [e.content, e.source, e.metadata])).toEqual([['The gate was painted red', 'connector:Claude', { connector: { app: 'Claude' } }]]);
    expect(takeIn([r])).toEqual({ acks: [r.record_id], applied: 0, refused: 0, undone: 0, undo_refused: 0, deferred: 0, wrote: false });
    expect(vault.waitingQuestions()).toEqual([]);
  });

  it('refuses a memory whose text changed, and says so in the list', () => {
    const [a, b] = [add('The gate is red'), add('The gate was painted')];
    const r = rec({ kind: 'keep_one', keep: b.id, retire: [a.id] }, [a, b]);
    vault.editMemory(a.id, { content: 'The gate is blue' }, { actor: 'owner' });
    expect(takeIn([r]).refused).toBe(1);
    expect(live()).toEqual(['The gate is blue', 'The gate was painted']);
    expect([vault.tidyChanges()[0]!.state, vault.tidyChanges()[0]!.refused]).toEqual(['refused', 'one of its memories changed since']);
    expect(throws(() => undo(vault.tidyChanges()[0]!.id))).toBe('it was never applied');
  });

  it('the connector holding older text under a live id never retires the correction', () => {
    const corrected = add('The gate is blue');
    const r = rec({ kind: 'set_aside', ids: [corrected.id] }, [], { hashes: { [corrected.id]: hash('The gate is red') } });
    expect(takeIn([r]).refused).toBe(1);
    expect(takeIn([rec({ kind: 'set_aside', ids: [corrected.id] }, [], { hashes: {} })]).refused).toBe(1);
    expect(live()).toEqual(['The gate is blue']);
  });

  it('follows a memory confirmed since, which has a new id and the same text', () => {
    const a = add('The gate is red');
    const b = add('The gate was painted');
    const r = rec({ kind: 'keep_one', keep: a.id, retire: [b.id] }, [a, b]);
    vault.confirmMemory(a.id);
    expect(takeIn([r]).applied).toBe(1);
    expect(live()).toEqual(['The gate is red']);
  });

  it('a confirmed memory from a call of several items is refused', () => {
    const a = vault.confirmMemory(add('The gate is red').id);
    expect(takeIn([rec({ kind: 'set_aside', ids: [a.id] }, [a], { alone: false })]).refused).toBe(1);
    expect(takeIn([rec({ kind: 'set_aside', ids: [a.id] }, [a])]).applied).toBe(1);
  });

  it('refuses a collection unshared, or shared again after the record was made', () => {
    const a = add('The gate is red');
    const old = rec({ kind: 'set_aside', ids: [a.id] }, [a], { at: '2026-01-01T00:00:00.000Z' });
    expect(takeIn([old]).refused).toBe(1);
    vault.setScopeShared('harbor', false);
    expect(takeIn([rec({ kind: 'set_aside', ids: [a.id] }, [a])]).refused).toBe(1);
    expect(live()).toEqual(['The gate is red']);
  });

  it('refuses a private memory named under a Shared collection', () => {
    const secretRow = add('A private thing', { scope: 'secret' });
    expect(takeIn([rec({ kind: 'set_aside', ids: [secretRow.id] }, [secretRow])]).refused).toBe(1);
    expect(live()).toEqual(['A private thing']);
  });

  it('refuses a bad item, bad words and a gone id, each listed', () => {
    const a = add('The gate is red');
    const bad = [rec({ kind: 'set_aside' }, []), rec({ kind: 'set_aside', ids: [a.id] }, [a], { said: 'NorthKeep: ok' }), rec({ kind: 'set_aside', ids: ['gone'] }, []), rec({ kind: 'set_aside', ids: ['__proto__'] }, [])];
    const took = takeIn(bad);
    expect([took.refused, took.acks.length, vault.tidyChanges().length]).toEqual([4, 4, 4]);
    expect(live()).toEqual(['The gate is red']);
  });

  it('past the daily limit it waits, and the next day it applies', () => {
    const rows = Array.from({ length: 200 }, (_, i) => add(`Berth ${i} is free`));
    for (let i = 0; i < 200; i += 20) only({ kind: 'set_aside', ids: rows.slice(i, i + 20).map((e) => e.id) });
    const a = add('The gate is red');
    const r = rec({ kind: 'set_aside', ids: [a.id] }, [a]);
    expect(takeIn([r])).toEqual({ acks: [], applied: 0, refused: 0, undone: 0, undo_refused: 0, deferred: 1, wrote: false });
    const u = undoRec(r.record_id);
    expect(takeIn([r, u])).toEqual({ acks: [r.record_id, u.record_id], applied: 0, refused: 0, undone: 0, undo_refused: 0, deferred: 0, wrote: false });
    expect(takeIn([r], NEXT_DAY).applied).toBe(1);
  });

  it('undo in the same pull and in a later one; an unknown one settles', () => {
    const [a, b] = [add('The gate is red'), add('The gate was painted')];
    const r = rec({ kind: 'keep_one', keep: b.id, retire: [a.id] }, [a, b]);
    const u = undoRec(r.record_id);
    expect(takeIn([r, u])).toMatchObject({ applied: 1, undone: 1, acks: [r.record_id, u.record_id] });
    expect(live()).toEqual(['The gate is red', 'The gate was painted']);
    expect([vault.tidyChanges()[0]!.undone_by, vault.tidyChanges()[0]!.undone_said]).toEqual(['chat', 'Undo it.']);
    const r2 = rec({ kind: 'keep_one', keep: b.id, retire: [a.id] }, [a, b]);
    takeIn([r2]);
    expect(takeIn([undoRec(r2.record_id)]).undone).toBe(1);
    expect(takeIn([undoRec('tidy_unknown')])).toMatchObject({ undone: 0, wrote: false });
    expect(live()).toEqual(['The gate is red', 'The gate was painted']);
  });

  it('a Cloud undo cannot reach a change in a collection that is not shared now', () => {
    const [a, b] = [add('The gate is red'), add('The gate was painted')];
    const r = rec({ kind: 'keep_one', keep: b.id, retire: [a.id] }, [a, b]);
    takeIn([r]);
    vault.setScopeShared('harbor', false);
    expect(takeIn([undoRec(r.record_id)]).undone).toBe(0);
    expect(live()).toEqual(['The gate was painted']);
  });

  it('never acts on a twin nobody named', () => {
    const [a, b] = [add('The gate is red'), add('The gate is red')];
    const r = rec({ kind: 'set_aside', ids: [a.id] }, [a]);
    only({ kind: 'keep_one', keep: b.id, retire: [a.id] });
    expect(takeIn([r])).toMatchObject({ applied: 0, refused: 1 });
    expect(vault.retrieve('gate red', { skipProjectPaperwork: true }).map((s) => s.entry.id)).toEqual([b.id]);
  });

  it('a save is never folded into a text a cleanup takes away', () => {
    const [a, b, c] = [add('The gate is red'), add('The gate was painted'), add('Old note')];
    only({ kind: 'set_aside', ids: [c.id] });
    const going = vault.tidyTakesAway([rec({ kind: 'keep_one', keep: b.id, retire: [a.id] }, [a, b])]);
    expect(vault.list().filter(going).map((e) => e.content).sort()).toEqual(['Old note', 'The gate is red']);
    expect(vault.list().filter(vault.tidyTakesAway([undoRec('tidy_x')])).map((e) => e.content)).toEqual(['Old note']);
  });

  it('what a refused record stores is bounded', () => {
    const [a, b] = [add('The gate is red'), add('The gate was painted')];
    takeIn([rec({ kind: 'combine', ids: [a.id, b.id], text: '9'.repeat(3000) }, [a, b])]);
    vault.setScopeShared('harbor', false);
    takeIn([rec({ kind: 'set_aside', ids: [a.id] }, [a], { scope: 'x'.repeat(5000) })]);
    const [scope, number] = vault.tidyChanges();
    expect([scope!.scope.length, number!.refused!.length < 120]).toEqual([256, true]);
  });

  it('names the rows a waiting Cloud forget still concerns', () => {
    const [a, b, c] = [add('The gate is red'), add('The gate was painted'), add('Old note')];
    only({ kind: 'keep_one', keep: b.id, retire: [a.id] });
    const aside = only({ kind: 'set_aside', ids: [c.id] });
    const copy = aside.applied ? aside.new_ids[0]! : '';
    expect([vault.forgetReach(a.id)!.rows, vault.forgetReach(c.id)!.rows.sort(), vault.forgetReach(b.id)!.rows]).toEqual([[a.id], [copy, c.id].sort(), [b.id]]);
    vault.editMemory(copy, { content: 'Old note, corrected' }, { actor: 'owner' });
    expect(vault.forgetReach(c.id)!.rows.sort()).toEqual([copy, c.id].sort());
    const plain = add('Never tidied');
    vault.editMemory(plain.id, { content: 'Never tidied, edited' }, { actor: 'owner' });
    expect(vault.forgetReach(plain.id)).toBeNull();
  });

  it('a forget follows every combined text that holds the memory, brings the others back, and leaves nothing of the words', () => {
    const [a, b, c] = [add('The gate is red'), add('The gate was painted'), add('The hinge is new')];
    const first = only({ kind: 'combine', ids: [a.id, b.id], text: 'The gate is SECRET red and painted' });
    const combined = first.applied ? first.new_ids[0]! : '';
    only({ kind: 'combine', ids: [combined, c.id], text: 'The gate is SECRET red, painted, hinge new' });
    expect(vault.forgetReach(a.id)!.combined_live!.content).toContain('hinge new');
    expect(vault.forgetReached(a.id)).toBe(true);
    expect(live()).toEqual(['The gate was painted', 'The hinge is new']);
    expect(JSON.stringify(vault.export())).not.toContain('SECRET');
    expect(vault.tidyChanges().every((x) => x.undone_by === 'owner')).toBe(true);
    expect(vault.verifyChain().ok).toBe(true);
    expect(vault.forgetReached(a.id)).toBe(false);
  });

  it('a forget reaches a combined text set aside or replaced since, and no later Undo brings it back', () => {
    const [a, b] = [add('The gate is red'), add('The gate was painted')];
    const first = only({ kind: 'combine', ids: [a.id, b.id], text: 'The gate is SECRET red and painted' });
    const aside = only({ kind: 'set_aside', ids: [first.applied ? first.new_ids[0]! : ''] });
    vault.forgetReached(a.id);
    expect(throws(() => undo(changeOf(aside)))).toContain('none of its memories can come back');
    const [c, d, keep] = [add('Dock open'), add('Dock wide'), add('Dock log')];
    const second = only({ kind: 'combine', ids: [c.id, d.id], text: 'Dock SECRET open and wide' });
    const kept = only({ kind: 'keep_one', keep: keep.id, retire: [second.applied ? second.new_ids[0]! : ''] });
    vault.forgetReached(c.id);
    expect(throws(() => undo(changeOf(kept)))).toContain('none of its memories can come back');
    expect(live()).toEqual(['Dock log', 'Dock wide', 'The gate was painted']);
    expect(JSON.stringify(vault.export())).not.toContain('SECRET');
  });

  it('a combined text the user edited or confirmed stays when a memory in it is forgotten', () => {
    const [a, b] = [add('The gate is red'), add('The gate was painted')];
    const first = only({ kind: 'combine', ids: [a.id, b.id], text: 'The gate is red and painted' });
    vault.editMemory(first.applied ? first.new_ids[0]! : '', { content: 'My own words about the gate' }, { actor: 'owner' });
    vault.forgetReached(a.id);
    expect(live()).toEqual(['My own words about the gate', 'The gate was painted']);
    const [c, d] = [add('Dock open'), add('Dock wide')];
    const second = only({ kind: 'combine', ids: [c.id, d.id], text: 'Dock open and wide' });
    vault.confirmMemory(second.applied ? second.new_ids[0]! : '');
    vault.forgetReached(c.id);
    expect(live()).toContain('Dock open and wide');
  });

  it('a forget of a set-aside copy is still asked after Undo, and a yes takes the memory under both ids', () => {
    const a = add('The gate is red');
    const r = only({ kind: 'set_aside', ids: [a.id] });
    const copy = r.applied ? r.new_ids[0]! : '';
    undo(changeOf(r));
    expect(vault.forgetReach(copy)!.rows.sort()).toEqual([a.id, copy].sort());
    vault.forgetReached(copy);
    expect([live(), vault.forgetReach(a.id)]).toEqual([[], null]);
  });

  it('a forget of a combined text is still asked after Undo', () => {
    const [a, b] = [add('The gate is red'), add('The gate was painted')];
    const r = only({ kind: 'combine', ids: [a.id, b.id], text: 'SECRET gate' });
    undo(changeOf(r));
    const id = r.applied ? r.new_ids[0]! : '';
    expect(vault.forgetReach(id)!.rows).toEqual([id]);
    vault.forgetReached(id);
    expect([live(), JSON.stringify(vault.export()).includes('SECRET')]).toEqual([['The gate is red', 'The gate was painted'], false]);
  });

  it('an older answer cannot be undone through a memory a cleanup replaced, and can once the cleanup is undone', () => {
    const [a, b] = [add('gate opens at 9', { source: 'mcp:client-b' }), add('gate opens at 8', { source: 'mcp:client-b' })];
    const answer = vault.resolveAnswer({ first: a.id, second: b.id, answer: 'first', said: 'nine', app: 'mcp:other', masked: false });
    vault.applyWaitingAnswer(answer.record.id, { first: a.id, second: b.id });
    const marked = vault.list().find((e) => e.content === 'gate opens at 9')!;
    const keep = vault.confirmMemory(add('opening time is in the log').id);
    const r = only({ kind: 'keep_one', keep: keep.id, retire: [marked.id] });
    const by = (content: string) => (vault.list().find((e) => e.content === content)?.metadata?.confirmed as { by?: string } | undefined)?.by ?? null;
    expect(() => vault.undoAnswer(answer.record.id)).toThrow('undo that cleanup first');
    expect(by('opening time is in the log')).toBe('user');
    undo(changeOf(r));
    vault.undoAnswer(answer.record.id);
    expect([by('gate opens at 9'), by('opening time is in the log'), live().includes('gate opens at 8')]).toEqual([null, 'user', true]);
  });

  it('lists a Cloud Undo the Mac cannot do, once', () => {
    const a = add('The gate is red');
    takeIn([rec({ kind: 'set_aside', ids: [a.id] }, [a])]);
    const change = vault.tidyChanges()[0]!;
    vault.rescope(change.to[0]!, 'private-notes');
    expect(takeIn([undoRec(change.cloud_id!)]).undo_refused).toBe(1);
    expect(takeIn([undoRec(change.cloud_id!)]).undo_refused).toBe(0);
    const line = vault.tidyChanges()[0]!;
    expect([line.state, line.undo_of, line.refused]).toEqual(['refused', change.id, 'none of its memories can come back: they were forgotten or changed since']);
  });
});
