import crypto from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import { pairKey } from '../src/answers.js';
import { createConnectorServer } from '../src/create-server.js';
import { sha256hex } from '../src/hash.js';
import { NeonConnectorStorage } from '../src/neon-storage.js';
import { InMemoryConnectorStorage, type ConnectorStorage } from '../src/storage.js';
import { TEST_PEPPER_B64, connectMcpApp, pgliteAsNeon, startServer } from './adr0061-support.js';

/** ADR 0099 acceptance tests, through the HTTP routes on both stores. Fictional facts only. */

process.env.CONNECTOR_KEK_PEPPER = TEST_PEPPER_B64;
const SECRET = 'fictional-secret';
const TWO = (s: string): [string, string] => [`The ${s} office is on Bay Street.`, `The ${s} office is on Front Street.`];
const DAY = 86_400_000;

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

for (const kind of ['memory', 'pglite'] as const) {
  describe(`ADR 0099 on ${kind}`, { timeout: 60_000 }, () => {
    async function world(opts: { gated?: boolean } = {}) {
      const db = kind === 'pglite' ? new PGlite() : null;
      const real: any = db ? new NeonConnectorStorage('postgres://unused', pgliteAsNeon(db)) : new InMemoryConnectorStorage();
      if (db) await real.ensureSchema();
      // before/after: one-shot hooks around a storage call. calls: every storage call made.
      const calls: string[] = [];
      const before: Record<string, () => Promise<void>> = {};
      const after: Record<string, () => Promise<void>> = {};
      const store = new Proxy(real, {
        get(target, name: string) {
          const value = target[name];
          if (typeof value !== 'function') return value;
          return async (...args: unknown[]) => {
            calls.push(name);
            const b = before[name];
            if (b) {
              delete before[name];
              await b();
            }
            const out = await value.apply(target, args);
            const a = after[name];
            if (a) {
              delete after[name];
              await a();
            }
            return out;
          };
        },
      }) as ConnectorStorage;
      const token = crypto.randomBytes(24).toString('hex');
      const account = sha256hex(token);
      const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      if (opts.gated) process.env.CONNECTOR_ENTITLEMENT_SECRET = SECRET;
      const { base, close } = await startServer(() =>
        createConnectorServer(store, { maintenance: { run: false, purge: false, notes: ['test'] } as any, tombstoneEnforce: true }),
      );
      delete process.env.CONNECTOR_ENTITLEMENT_SECRET;
      closers.push(close);
      const paidUntil = async (ms: number) => {
        await real.upsertAccount(account);
        if (db) await db.query('UPDATE connector_accounts SET entitled_until = $1 WHERE account_hash = $2', [ms, account]);
        else real.entitledUntil.set(account, ms);
      };
      if (opts.gated) await paidUntil(Date.now() + DAY);
      const push = async (map: Record<string, string[]>, extra: { answers?: unknown[]; skewMs?: number } = {}) => {
        await new Promise((r) => setTimeout(r, 5));
        const scopes = Object.keys(map);
        const entries = scopes.flatMap((s) => map[s]!.map((content, i) => ({ entry_id: `${s}-${i}`, entry_hash: `h${i}`, scope: s, type: 'semantic', content })));
        const shared_at = Object.fromEntries(scopes.map((s) => [s, new Date(Date.now() + (extra.skewMs ?? 0)).toISOString()]));
        const r = await fetch(`${base}/client/entries`, {
          method: 'PUT', headers: H, body: JSON.stringify({ scopes, entries, shared_at, ...(extra.answers ? { answers: extra.answers } : {}) }),
        });
        return r.status;
      };
      const unshare = async (s: string) => (await fetch(`${base}/client/scope/${encodeURIComponent(s)}`, { method: 'DELETE', headers: H })).status;
      const pull = async (v = 4) => {
        const r = await fetch(`${base}/client/pending?v=${v}`, { headers: H });
        const body = (await r.json()) as { answers?: { scope: string }[]; tidies?: { kind: string; scope: string; said: string }[] };
        return { status: r.status, scopes: (body.answers ?? []).map((a) => a.scope), ...(v >= 5 ? { tidies: body.tidies ?? [] } : {}) };
      };
      const app = async () => {
        const p = (await (await fetch(`${base}/pair/start`, { method: 'POST', headers: H, body: '{}' })).json()) as any;
        return connectMcpApp(base, p.pairing_code ?? p.code);
      };
      const records = async (origin = 'connector') =>
        ((await real.readReports(account)).records as { origin: string; answerId: string; content: string }[]).filter((r) => r.origin === origin);
      const insertRecord = async (answerId: string, origin: string, content: string) => {
        if (db) await db.query('INSERT INTO shared_answers (account_hash, answer_id, origin, pending, content) VALUES ($1,$2,$3,true,$4)', [account, answerId, origin, content]);
        else real.answers.get(account).set(answerId, { answerId, origin, pending: true, content, createdAt: new Date().toISOString() });
      };
      const dropCounter = async (scope: string) => {
        if (db) await db.query('DELETE FROM scope_seq WHERE account_hash = $1 AND scope = $2', [account, scope]);
        else real.scopeSeq.delete(`${account}\0${scope}`);
      };
      const tombstoneOnly = async (scope: string) => {
        if (db) await db.query('INSERT INTO scope_tombstones (account_hash, scope, unshared_at) VALUES ($1, $2, now())', [account, scope]);
        else real.tombstones.set(account, [{ scope, unsharedAt: new Date().toISOString() }]);
      };
      const keyCalls = () => calls.filter((c) => /DekWrap/.test(c));
      return { real, store, base, account, calls, before, after, push, unshare, pull, app, records, insertRecord, dropCounter, tombstoneOnly, paidUntil, keyCalls };
    }
    type Call = Awaited<ReturnType<typeof connectMcpApp>>;
    const answer = async (call: Call, s: string) => {
      const r = await call('memory_resolve', { first: `${s}-0`, second: `${s}-1`, answer: 'first', said: 'Bay is right.' });
      expect(r.isError, r.text).toBe(false);
    };
    const both = { harbor: TWO('harbor'), boats: TWO('boats') };
    const filed = async (opts: { gated?: boolean } = {}) => {
      const w = await world(opts);
      expect(await w.push(both, { answers: [] })).toBe(200);
      const call = await w.app();
      await answer(call, 'harbor');
      await answer(call, 'boats');
      return { ...w, call };
    };

    for (const lapsed of [false, true]) {
      it(`1. unshares harbor without the key and keeps boats (${lapsed ? 'lapsed' : 'paid'})`, async () => {
        const w = await filed({ gated: true });
        if (lapsed) await w.paidUntil(Date.now() - DAY);
        w.calls.length = 0;
        expect(await w.unshare('harbor')).toBe(200);
        expect(w.keyCalls()).toEqual([]);
        expect((await w.real.listEntries(w.account)).map((e: any) => e.scope)).toEqual(['boats', 'boats']);
        expect(await w.records()).toHaveLength(2);
        await w.paidUntil(Date.now() + DAY);
        expect((await w.call('search', { query: 'harbor office' })).text).not.toContain('Bay is right');
        expect(await w.pull()).toEqual({ status: 200, scopes: ['boats'] });
        expect(await w.records()).toHaveLength(1);
      });
    }

    it('2. a failing payment store or stamp deletes nothing about boats', async () => {
      const w = await filed({ gated: true });
      for (const name of ['getEntitledUntil', 'setEntitledUntil']) w.before[name] = async () => { throw new Error('payment store down'); };
      await w.unshare('harbor');
      expect(await w.records()).toHaveLength(2);
      await w.paidUntil(Date.now() - DAY);
      await w.unshare('harbor');
      expect(await w.records()).toHaveLength(2);
      await w.paidUntil(Date.now() + DAY);
      expect((await w.pull()).scopes).toEqual(['boats']);
    });

    it('3. v1 to v3 pulls open no key and delete nothing; a v4 pull deletes the harbor record', async () => {
      const w = await filed();
      await w.unshare('harbor');
      w.calls.length = 0;
      for (const v of [1, 2, 3]) await w.pull(v);
      expect(w.keyCalls()).toEqual([]);
      expect(await w.records()).toHaveLength(2);
      await w.pull(4);
      expect(await w.records()).toHaveLength(1);
    });

    it('3. a push deletes it, and a re-share push does not bring it back', async () => {
      for (const map of [{ boats: TWO('boats') }, both]) {
        const w = await filed();
        await w.unshare('harbor');
        expect(await w.push(map)).toBe(200);
        expect(await w.records()).toHaveLength(1);
        expect((await w.pull()).scopes).toEqual(['boats']);
      }
    });

    it('3. a memory_resolve deletes it', async () => {
      const w = await world();
      await w.push(both);
      const call = await w.app();
      await answer(call, 'harbor');
      await w.unshare('harbor');
      await answer(call, 'boats');
      expect(await w.records()).toHaveLength(1);
      expect((await w.pull()).scopes).toEqual(['boats']);
    });

    it('3. a sweep that fails stops the push before it clears a tombstone', async () => {
      const w = await filed();
      await w.unshare('harbor');
      w.before.readReports = async () => { throw new Error('storage down'); };
      expect(await w.push(both)).toBe(500);
      expect((await w.real.listTombstones(w.account)).map((t: any) => t.scope)).toEqual(['harbor']);
      expect(await w.records()).toHaveLength(2);
    });

    for (const lapsed of [false, true]) {
      it(`4. the last unshare deletes every report and keeps the pairs record (${lapsed ? 'lapsed' : 'paid'})`, async () => {
        const w = await filed({ gated: true });
        await w.call('project_update', { project: 'ghost', status: 'x', expected_revision: 'x' });
        if (lapsed) await w.paidUntil(Date.now() - DAY);
        await w.unshare('harbor');
        await w.real.writeConnectorRows(w.account, 'harbor', { expectedSeq: null, rows: [{ entryId: 'late', content: 'nkc1:AAAA:BBBB', baseRevision: null }], replacedId: null });
        expect(await w.records()).toHaveLength(2);
        await w.unshare('boats');
        expect(await w.records()).toEqual([]);
        expect(await w.records('vault')).toHaveLength(1);
      });
    }

    it('4. a shared but empty collection keeps its report', async () => {
      const w = await filed();
      await w.push({ harbor: TWO('harbor'), boats: [] });
      await w.unshare('harbor');
      expect((await w.pull()).scopes).toEqual(['boats']);
    });

    it('4. a collection whose memories have no counter counts as shared', async () => {
      const w = await filed();
      await w.dropCounter('boats');
      await w.unshare('harbor');
      expect(await w.records()).toHaveLength(2);
    });

    it('1. the note about a waiting answer stops once its collection has a tombstone, whatever rows remain', async () => {
      const w = await filed();
      expect((await w.call('search', { query: 'harbor office' })).text).toContain("harbor-1 (an app's answer waits");
      await w.tombstoneOnly('harbor');
      expect((await w.call('search', { query: 'harbor office' })).text).not.toContain("harbor-1 (an app's answer waits");
    });

    it('4. an app row a device has not taken in, and a project an app made, keep the reports', async () => {
      const w = await filed();
      await w.call('project_create', { project: 'fitness', what_why: 'w', status: 's', next_actions: 'n', milestones: 'M1 One | test: it runs' });
      await w.unshare('harbor');
      await w.unshare('boats');
      expect(await w.records()).toHaveLength(2);
      expect((await w.pull()).scopes).toEqual([]);
      await w.unshare('project:fitness');
      expect(await w.records()).toEqual([]);
    });

    it('4. leaves other accounts and other kinds alone', async () => {
      const w = await filed();
      await w.insertRecord('newer', 'future', 'nkz9:AAAA:BBBB');
      const dek = (await w.records())[0]!.content;
      await w.real.upsertAccount('other');
      await w.real.putCloudAnswer('other', 'theirs', dek, 20);
      await w.unshare('harbor');
      await w.unshare('boats');
      expect(await w.records()).toEqual([]);
      expect(await w.records('future')).toHaveLength(1);
      expect((await w.real.readReports('other')).records).toHaveLength(1);
    });

    it('5. the pairs record survives a phone push and a phone re-share of everything', async () => {
      const w = await world();
      const [a, b] = TWO('harbor');
      await w.push(both, { answers: [{ pair_key: await pairKey('harbor', a, b), state: 'declined', at: 'x' }] });
      const call = await w.app();
      const sealed = (await w.records('vault'))[0]!.content;
      await w.unshare('harbor');
      await w.unshare('boats');
      expect(await w.push(both)).toBe(200);
      expect((await w.records('vault'))[0]!.content).toBe(sealed);
      expect((await call('search', { query: 'harbor office' })).text).toContain('declined');
    });

    it('6. hidden reports at the limit do not stop a new report', async () => {
      const w = await world();
      await w.push(both);
      const call = await w.app();
      await answer(call, 'harbor');
      const { content } = (await w.records())[0]!;
      for (let i = 0; i < 19; i += 1) await w.real.putCloudAnswer(w.account, `more${i}`, content, 20);
      await w.unshare('harbor');
      await answer(call, 'boats');
      expect(await w.records()).toHaveLength(1);
    });

    it('7. a re-share and a new answer inside a pull or a push lose nothing', async () => {
      const w = await filed();
      for (const act of [() => w.pull(), () => w.push({ boats: TWO('boats') })]) {
        await w.unshare('harbor');
        w.after.readReports = async () => {
          expect(await w.push(both)).toBe(200);
          await answer(w.call, 'harbor');
        };
        await act();
        expect((await w.pull()).scopes.sort()).toEqual(['boats', 'harbor']);
        const ids = (await w.records()).map((r) => r.answerId);
        expect(ids).toHaveLength(2);
      }
    });

    it('7. an unshare inside a pull or a push serves nothing about it afterwards', async () => {
      for (const act of ['pull', 'push'] as const) {
        const w = await filed();
        w.after.readReports = async () => {
          await w.unshare('harbor');
        };
        if (act === 'pull') await w.pull();
        else expect(await w.push(both)).toBe(412);
        expect((await w.pull()).scopes).toEqual(['boats']);
      }
    });

    it('7. a record rewritten under the same id after the read is kept', async () => {
      const w = await filed();
      const [first] = await w.records();
      await w.real.dropReports(w.account, [{ answerId: first!.answerId, content: `${first!.content}x` }]);
      expect(await w.records()).toHaveLength(2);
      await w.real.dropReports(w.account, [first!]);
      expect(await w.records()).toHaveLength(1);
    });

    it('8. one record that will not open is dropped by a pull, which serves the rest', async () => {
      const w = await filed();
      await w.insertRecord('bad', 'connector', 'nka1:AAAAAAAA:BBBBBBBB');
      const pulled = await w.pull();
      expect(pulled.status).toBe(200);
      expect(pulled.scopes.sort()).toEqual(['boats', 'harbor']);
      expect((await w.records()).map((r) => r.answerId)).not.toContain('bad');
    });

    it('8. memory_resolve leaves a record that will not open, and still files', async () => {
      const w = await world();
      await w.push(both);
      const call = await w.app();
      await w.real.putCloudAnswer(w.account, 'bad', 'nka1:AAAAAAAA:BBBBBBBB', 20);
      await answer(call, 'boats');
      expect(await w.records()).toHaveLength(2);
    });

    it('8. a key that will not open answers 409 and deletes nothing', async () => {
      const w = await filed();
      await w.unshare('harbor');
      const good = await w.real.getAccountDekWrap(w.account);
      await w.real.replaceAccountDekWrap(w.account, good, 'nkw1:AAAAAAAA:BBBBBBBB');
      expect((await w.pull()).status).toBe(409);
      expect(await w.records()).toHaveLength(2);
    });

    it('9. unknown origins and unknown prefixes survive a pull, a push and a resolve', async () => {
      const w = await filed();
      await w.insertRecord('newer', 'future', 'nkz9:AAAA:BBBB');
      await w.insertRecord('next', 'connector', 'nka9:AAAA:BBBB');
      await w.unshare('harbor');
      await w.pull();
      await w.push({ boats: TWO('boats') });
      await w.call('memory_resolve', { first: 'boats-0', second: 'boats-1', answer: 'second', said: 'Front.' });
      const ids = [...(await w.records('future')), ...(await w.records())].map((r) => r.answerId);
      expect(ids).toEqual(expect.arrayContaining(['newer', 'next']));
    });

    const tidied = async () => {
      const w = await world();
      await w.push({ harbor: TWO('harbor'), boats: [...TWO('boats'), 'The boats ramp opens at six.', 'The boats ramp opens at seven.'] });
      const call = await w.app();
      const ids: string[] = [];
      for (const s of ['harbor', 'boats']) {
        const r = await call('memory_tidy_apply', { items: [{ kind: 'keep_one', keep: `${s}-0`, retire: [`${s}-1`] }], said: 'Yes, tidy it.' });
        ids.push(JSON.parse(r.text).results[0].record as string);
      }
      expect(await w.records('tidy')).toHaveLength(2);
      return { ...w, call, ids };
    };

    it('10. a cleanup about an unshared collection: no key, hidden, deleted by a pull, push, answer, cleanup or undo', async () => {
      for (const act of ['pull4', 'pull5', 'push', 'answer', 'apply', 'undo'] as const) {
        const w = await tidied();
        w.calls.length = 0;
        await w.unshare('harbor');
        expect(w.keyCalls()).toEqual([]);
        expect(await w.records('tidy')).toHaveLength(2);
        expect(JSON.parse((await w.call('memory_tidy_scan', {})).text).waiting.map((x: any) => x.scope)).toEqual(['boats']);
        expect(await w.records('tidy')).toHaveLength(2);
        if (act === 'pull4') await w.pull(4);
        if (act === 'pull5') expect((await w.pull(5)).tidies!.map((t) => t.scope)).toEqual(['boats']);
        if (act === 'push') expect(await w.push({ harbor: TWO('harbor'), boats: TWO('boats') })).toBe(200);
        if (act === 'answer') expect((await w.call('memory_resolve', { first: 'boats-2', second: 'boats-3', answer: 'first', said: 'Six is right.' })).isError).toBe(false);
        if (act === 'apply') await w.call('memory_tidy_apply', { items: [{ kind: 'set_aside', ids: ['boats-0'] }], said: 'Yes.' });
        if (act === 'undo') await w.call('memory_tidy_undo', { records: [w.ids[1]], said: 'Undo boats.' });
        expect((await w.records('tidy')).some((r) => r.answerId === w.ids[0]), act).toBe(false);
        const pulled = (await w.pull(5)).tidies!;
        expect(pulled.filter((t) => t.kind === 'apply').map((t) => t.scope), act).toEqual(['boats']);
      }
    });

    it('10. a check changes nothing, and the last unshare deletes cleanups and undos', async () => {
      const w = await tidied();
      await w.unshare('harbor');
      await w.call('memory_tidy_apply', { items: [{ kind: 'set_aside', ids: ['boats-0'] }], said: 'Yes.', check: true });
      expect(await w.records('tidy')).toHaveLength(2);
      await w.call('memory_tidy_undo', { records: [w.ids[1], `tidy_${'a'.repeat(32)}`], said: 'Undo boats.' });
      await w.unshare('boats');
      expect(await w.records('tidy')).toEqual([]);
    });

    it('10. an undo that cannot name its collection carries none of the words said', async () => {
      const w = await tidied();
      await w.unshare('harbor');
      await w.call('memory_tidy_undo', { records: w.ids, said: 'Undo the harbor one.' });
      const undos = (await w.pull(5)).tidies!.filter((t) => t.kind === 'undo');
      expect(undos.map((u) => [u.scope, u.said]).sort()).toEqual([
        ['', 'Undo, asked in a connected app.'],
        ['boats', 'Undo the harbor one.'],
      ]);
    });

    it('10. a cleanup record that will not open is dropped by a pull, and a forget drops one it names', async () => {
      const w = await tidied();
      await w.insertRecord('bad', 'tidy', 'nka1:AAAAAAAA:BBBBBBBB');
      await w.real.enqueueForget(w.account, 'boats-1');
      const pulled = await w.pull(5);
      expect([pulled.status, pulled.tidies!.map((t) => t.scope)]).toEqual([200, ['harbor']]);
      expect(await w.records('tidy')).toHaveLength(1);
    });
  });
}
