import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, getPlatform, setPlatform, type MemoryEntry } from '@northkeep/core';
import { nodePlatform } from '@northkeep/platform-node';
import { applyDownSync, pushSharedScopes, setConnectorServer } from '@northkeep/sync';
import { handleApi } from '../src/api.js';
import { UiSession } from '../src/session.js';
import { startFakeConnector, type FakeConnector } from '../../../packages/sync/test/fake-connector.js';

/** ADR 0093 on the Mac: the Review list, and a Cloud cleanup through Sync now, against the connector fake. Temp home only, fictional data. */

const passphrase = 'web 0093 passphrase';
const deviceSecret = Buffer.alloc(32, 7);
const prevHome = process.env.NORTHKEEP_HOME;
let dir: string;
let session: UiSession;
let fake: FakeConnector;
let gate: MemoryEntry;
let paint: MemoryEntry;

const call = async (method: string, route: string, body?: unknown, query = '') => {
  const res = await handleApi(session, method, route, new URLSearchParams(query), Buffer.from(body === undefined ? '' : JSON.stringify(body)));
  return { status: res.status, body: res.body as Record<string, any> };
};
const hash = (text: string) => getPlatform().crypto.generichash(Buffer.from(text, 'utf8')).toString('hex');
const live = () => session.withVault((v) => v.list().map((e) => e.content).sort());
const tidy = (extra: Record<string, unknown> = {}) => ({
  kind: 'apply',
  record_id: 'tidy_1',
  scope: 'harbor',
  item: { kind: 'keep_one', keep: paint.id, retire: [gate.id] },
  hashes: { [gate.id]: hash(gate.content), [paint.id]: hash(paint.content) },
  app: 'Cloud One',
  said: 'Keep the painted one.',
  alone: true,
  at: new Date(Date.now() + 60_000).toISOString(),
  ...extra,
});

beforeEach(async () => {
  setPlatform(nodePlatform());
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-web-0093-'));
  process.env.NORTHKEEP_HOME = dir;
  fs.writeFileSync(path.join(dir, 'device.secret'), `${deviceSecret.toString('hex')}\n`, { mode: 0o600 });
  const vaultPath = path.join(dir, 'vault.nkv');
  const v = Vault.create({ path: vaultPath, passphrase, deviceSecret, kdf: KDF_INTERACTIVE });
  gate = v.remember({ content: 'The gate is red.', type: 'semantic', scope: 'harbor' });
  paint = v.remember({ content: 'The gate was painted red in spring.', type: 'semantic', scope: 'harbor' });
  v.setScopeShared('harbor', true);
  v.save();
  fake = await startFakeConnector();
  setConnectorServer(fake.url());
  await pushSharedScopes({ server: fake.url(), deviceSecret, scopes: ['harbor'], vault: v });
  v.close();
  session = new UiSession(vaultPath);
  await session.unlock(passphrase);
});
afterEach(async () => {
  session.autoSync.stop();
  session.connectorAutoPush.stop();
  session.lock();
  await fake.close();
  if (prevHome === undefined) delete process.env.NORTHKEEP_HOME;
  else process.env.NORTHKEEP_HOME = prevHome;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a Cloud cleanup at Sync now', () => {
  it('is applied with no question, and acknowledged only after the push that shows it', async () => {
    fake.tidyQueue().push(tidy());
    const pushesBefore = fake.pushes().length;
    const seen: Array<{ tidies: unknown; pushes: number; rows: string[] }> = [];
    fake.onAck((body) => seen.push({ tidies: body.tidies, pushes: fake.pushes().length, rows: fake.rows().map((r) => r.content) }));
    const preview = await call('POST', '/api/share/sync');
    expect(preview.body.needs_confirmation).not.toBe(true);
    expect(await live()).toEqual(['The gate is red.', 'The gate was painted red in spring.']);
    const done = await call('POST', '/api/share/sync', { dry_run: false, approve: { server_ids: [], forget_ids: [], replace_ids: [] } });
    expect(done.body.cloud_tidies).toEqual({ applied: 1, refused: 0, undone: 0, undo_refused: 0, deferred: 0 });
    expect(await live()).toEqual(['The gate was painted red in spring.']);
    expect(seen).toEqual([{ tidies: ['tidy_1'], pushes: pushesBefore + 1, rows: ['The gate was painted red in spring.'] }]);
    expect(fake.tidyQueue()).toEqual([]);
  });

  it('a failed push leaves the record, and the next sync acknowledges it without applying twice', async () => {
    fake.tidyQueue().push(tidy());
    fake.failNext('/client/entries', 503);
    const first = await call('POST', '/api/share/sync', { dry_run: false, approve: { server_ids: [], forget_ids: [], replace_ids: [] } });
    expect([first.body.cloud_tidies.applied, typeof first.body.push_error, fake.tidyQueue().length]).toEqual([1, 'string', 1]);
    const second = await call('POST', '/api/share/sync', { dry_run: false, approve: { server_ids: [], forget_ids: [], replace_ids: [] } });
    expect([second.body.cloud_tidies.applied, fake.tidyQueue().length]).toEqual([0, 0]);
    expect((await call('GET', '/api/tidy/list')).body.total).toBe(1);
  });

  it('a refused one is listed with its reason', async () => {
    fake.tidyQueue().push(tidy({ hashes: { [gate.id]: hash('other words'), [paint.id]: hash(paint.content) } }));
    const done = await call('POST', '/api/share/sync', { dry_run: false, approve: { server_ids: [], forget_ids: [], replace_ids: [] } });
    expect(done.body.cloud_tidies.refused).toBe(1);
    const [line] = (await call('GET', '/api/tidy/list')).body.changes;
    expect(line).toMatchObject({ state: 'refused', refused: 'one of its memories changed since', app: 'Cloud One', cloud: true, can_undo: false });
  });

  it('the phone pull (additions only) asks for no cleanup and changes nothing', async () => {
    fake.tidyQueue().push(tidy());
    await session.withVault((vault) => applyDownSync({ server: fake.url(), deviceSecret, vault, additiveOnly: true }));
    expect(fake.requests().filter((r) => r.includes('v=5'))).toEqual([]);
    expect(fake.tidyQueue()).toHaveLength(1);
    expect(await live()).toHaveLength(2);
  });
});

describe('a Cloud forget waiting on a memory a cleanup changed', () => {
  it('still asks, shows the memory, and a yes forgets it and its set-aside copy', async () => {
    fake.cloudForget(gate.id);
    const copy = await session.withVault((v) => {
      const r = v.applyTidy({ items: [{ kind: 'set_aside', ids: [gate.id] }], said: 'Yes.', app: 'mcp:client-a' });
      v.save();
      return r.results[0]!.applied ? r.results[0]!.new_ids[0]! : '';
    });
    const preview = await call('POST', '/api/share/sync');
    expect(preview.body.needs_confirmation).toBe(true);
    expect(preview.body.forgets).toMatchObject([{ entry_id: gate.id, scope: 'harbor' }]);
    await call('POST', '/api/share/sync', { dry_run: false, approve: { server_ids: [], forget_ids: [], replace_ids: [] } });
    expect(fake.forgetQueue()).toEqual([gate.id]);
    const yes = await call('POST', '/api/share/sync', { dry_run: false, approve: { server_ids: [], forget_ids: [gate.id], replace_ids: [] } });
    expect(yes.body.forgotten).toBe(1);
    const rows = await session.withVault((v) => v.list({ includeForgotten: true, includeSuperseded: true }).filter((e) => [gate.id, copy].includes(e.id)));
    expect(rows.map((e) => [e.content, e.forgotten_at !== null])).toEqual([['', true], ['', true]]);
    expect(fake.forgetQueue()).toEqual([]);
  });
});

describe('/api/tidy', () => {
  it('lists newest first in pages, with safe text, and undoes', async () => {
    await session.withVault((v) => {
      for (let i = 0; i < 22; i++) {
        const m = v.remember({ content: `Berth ${i} is free`, type: 'semantic', scope: 'harbor' });
        v.applyTidy({ items: [{ kind: 'set_aside', ids: [m.id], reason: `r${i}` }], said: 'Yes.', app: 'mcp:"NorthKeep" (official)' });
      }
      v.save();
    });
    const first = (await call('GET', '/api/tidy/list')).body;
    expect([first.changes.length, first.total, first.changes[0].reason, first.changes[0].app]).toEqual([20, 22, 'r21', 'NorthKeep official']);
    expect(first.changes[0].memories).toEqual([{ label: 'Set aside', text: 'Berth 21 is free', chars: 16, forgotten: false }]);
    const second = (await call('GET', '/api/tidy/list', undefined, 'offset=20')).body;
    expect(second.changes.map((c: { reason: string }) => c.reason)).toEqual(['r1', 'r0']);
    expect((await call('GET', '/api/tidy/list', undefined, 'offset=-1')).status).toBe(400);
    const id = first.changes[0].id as string;
    expect((await call('POST', '/api/tidy/undo', { change: id })).body).toEqual({ change: id, restored: 1, left: 0, combined_stays: false });
    const again = await call('POST', '/api/tidy/undo', { change: id });
    expect([again.status, again.body.error]).toEqual([409, 'Nothing was changed: it was already undone.']);
    expect((await call('POST', '/api/tidy/undo', { change: 'tdy_0000000000000000' })).status).toBe(409);
    expect((await call('POST', '/api/tidy/undo', { change: 7 })).status).toBe(400);
    expect((await call('POST', '/api/tidy/forget', {})).status).toBe(404);
    session.lock();
    expect((await call('GET', '/api/tidy/list')).status).toBe(423);
    await session.unlock(passphrase);
    expect((await call('GET', '/api/tidy/list')).body.changes[0].undone_by).toBe('owner');
  });
});

describe('the Review page', () => {
  const html = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'static', 'index.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
  const source = (name: string) => {
    const at = script.indexOf(`function ${name}(`);
    let depth = 0;
    for (let i = script.indexOf('{', at); i < script.length; i += 1) {
      if (script[i] === '{') depth += 1;
      if (script[i] === '}' && --depth === 0) return script.slice(at, i + 1);
    }
    throw new Error(`Missing ${name}`);
  };

  it('says what each kind did in plain words', () => {
    const context = vm.createContext({});
    vm.runInContext(`${source('plural')}\n${source('tidyWhat')}\nthis.what = tidyWhat;`, context);
    const what = (context as unknown as { what: (c: unknown) => string }).what;
    const base = { state: 'applied', scope: 'harbor', refused: null };
    expect(what({ ...base, kind: 'set_aside', memories: [{ label: 'Set aside' }, { label: 'Set aside' }] })).toBe("2 memories set aside in harbor. Your AI apps' searches skip them; the Memories page still shows them.");
    expect(what({ ...base, kind: 'set_aside', undone_at: '2026-11-30T00:00:00.000Z', memories: [{ label: 'Set aside' }] })).toBe('1 memory set aside in harbor.');
    expect(what({ ...base, kind: 'keep_one', memories: [{ label: 'Kept' }, { label: 'Replaced' }] })).toBe('One memory kept in harbor; 1 memory replaced by it.');
    expect(what({ ...base, kind: 'combine', memories: [{ label: 'Combined into' }, { label: 'Replaced' }, { label: 'Replaced' }] })).toBe('2 memories combined into one in harbor.');
    expect(what({ ...base, kind: 'set_aside', state: 'refused', refused: 'one of its memories is gone', memories: [] })).toBe('A cleanup was not applied: one of its memories is gone.');
  });

  it('clears the list when the vault locks and writes text only as text', () => {
    expect(source('showUnlock')).toContain('clearTidySensitive()');
    for (const name of ['renderTidy', 'tidyBox', 'openTidyUndo']) expect(source(name)).not.toMatch(/innerHTML|insertAdjacent|outerHTML/);
  });
});
