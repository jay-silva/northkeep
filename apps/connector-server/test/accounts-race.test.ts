import crypto from 'node:crypto';
import type { Server } from 'node:http';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Accounts } from '../src/accounts.js';
import { ClosedAccounts } from '../src/closed-accounts.js';
import { createConnectorServer } from '../src/create-server.js';
import { sha256hex } from '../src/hash.js';
import { NeonConnectorStorage } from '../src/neon-storage.js';
import { REDIRECT_URI, form, freePort, pkce, postForm, registerClient } from './adr0061-support.js';

/**
 * ADR 0116 with several real connections at once, which PGlite cannot do. Run with
 * NORTHKEEP_RACE_PG=<url of an empty throwaway Postgres> and
 * NORTHKEEP_RACE_PG_MODULE=<path to node-postgres>. Skipped without them, as in CI.
 */
const URL_ = process.env.NORTHKEEP_RACE_PG;
const ROUNDS = 60;

function poolAsNeon(pool: any): NeonQueryFunction<false, false> {
  const pending = (text: string, values: unknown[]) => {
    let started: Promise<unknown[]> | undefined;
    const run = () => (started ??= pool.query(text, values).then((r: any) => r.rows));
    return { text, values, then: (a: any, b: any) => run().then(a, b) };
  };
  const sql: any = (strings: TemplateStringsArray | string, ...values: unknown[]) => {
    if (typeof strings === 'string') return pending(strings, (values[0] as unknown[]) ?? []);
    return pending(strings.reduce((text, part, i) => text + (i ? `$${i}` : '') + part, ''), values);
  };
  sql.transaction = async (queries: Array<{ text: string; values: unknown[] }>, opts?: { isolationLevel?: string }) => {
    const client = await pool.connect();
    try {
      await client.query(`BEGIN ISOLATION LEVEL ${opts?.isolationLevel === 'ReadCommitted' ? 'READ COMMITTED' : 'SERIALIZABLE'}`);
      const out = [];
      for (const q of queries) out.push((await client.query(q.text, q.values)).rows);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  };
  return sql;
}

describe.skipIf(!URL_)('ADR 0116 on real Postgres', () => {
  let pool: any;
  let server: Server;
  let base: string;
  let client: { client_id: string };
  let n = 0;
  let OLD: string, NEW: string, NEW2: string;

  beforeAll(async () => {
    const { default: pg } = await import(/* @vite-ignore */ process.env.NORTHKEEP_RACE_PG_MODULE!);
    pool = new pg.Pool({ connectionString: URL_, max: 20 });
    const sql = poolAsNeon(pool);
    process.env.CONNECTOR_KEK_PEPPER = Buffer.alloc(32, 7).toString('base64');
    process.env.NORTHKEEP_CONNECTOR_OPEN = '1';
    process.env.NORTHKEEP_CONNECTOR_RATE_LIMIT = '0';
    const storage = new NeonConnectorStorage('postgres://unused', sql);
    const port = await freePort();
    base = process.env.PUBLIC_URL = `http://127.0.0.1:${port}`;
    const ready = () => storage.ensureSchema();
    const app = createConnectorServer(storage, { closed: new ClosedAccounts(sql, ready), accounts: new Accounts(sql, ready, true) });
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(port, '127.0.0.1', () => resolve(s));
    });
    await ready();
    client = await registerClient(base, { confidential: false });
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await pool.end();
  });
  const fresh = () => {
    n += 1;
    OLD = `old-credential-of-round-${String(n).padStart(6, '0')}`;
    [NEW, NEW2] = ['a', 'b'].map((w) => `nk2_${w}${String(n).padStart(42, '0')}`) as [string, string];
  };
  beforeEach(fresh);

  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
  };
  const open = (t: string) => call(t, 'GET', '/client/manifest');
  const swap = (next = NEW) => call(OLD, 'POST', '/client/account/swap', { new: next });
  const create = (next = NEW, confirmed = false) => call(next, 'POST', '/client/account/create', { old: OLD, confirmed });
  const late = <T>(fn: () => Promise<T>) => new Promise<void>((r) => setTimeout(r, Math.random() * 12)).then(fn);
  const mine = async (): Promise<any[]> => (await pool.query('SELECT account_hash, swap_count FROM connector_accounts WHERE COALESCE(origin, account_hash) = $1', [sha256hex(OLD)])).rows;
  const signIns = async (): Promise<number> => Number((await pool.query(
    `SELECT count(*) FROM (SELECT account_hash, swap_count FROM pairing_codes UNION ALL SELECT account_hash, swap_count FROM oauth_codes UNION ALL SELECT account_hash, swap_count FROM oauth_tokens) s
     WHERE account_hash = $1 AND swap_count = 0`, [sha256hex(OLD)])).rows[0].count);

  it('a create racing an older app opening on first use never strands an account', async () => {
    const seen = new Set<string>();
    for (let i = 0; i < ROUNDS; i++) {
      fresh();
      const [older, a, b] = await Promise.all([late(() => open(OLD)), late(() => create()), late(() => create())]);
      const accounts = await mine();
      expect(accounts).toHaveLength(1);
      if (accounts[0].account_hash === sha256hex(OLD)) {
        seen.add('older app first');
        expect([older.status, a.status, b.status]).toEqual([200, 409, 409]);
        expect(a.body.swap_instead && b.body.swap_instead).toBe(true);
      } else {
        seen.add('create first');
        expect([older.status, a.status, b.status]).toEqual([403, 200, 200]);
        expect([a.body.created, b.body.created].filter(Boolean)).toHaveLength(1);
      }
    }
    expect(seen.size).toBe(2);
  }, 120_000);

  it('two devices of one vault swapping at once both end up in, and two vaults do not', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      fresh();
      await open(OLD);
      const both = await Promise.all([late(() => swap()), late(() => swap())]);
      expect(both.map((r) => r.status)).toEqual([200, 200]);
      expect((await mine())[0].swap_count).toBe(1);
      expect((await call(NEW, 'POST', '/pair/start', {})).status).toBe(200);

      fresh();
      await open(OLD);
      const rivals = await Promise.all([late(() => swap()), late(() => swap(NEW2))]);
      expect(rivals.map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await mine())[0].swap_count).toBe(1);
      const works = await Promise.all([open(NEW), open(NEW2)]);
      expect(works[rivals[0]!.status === 200 ? 0 : 1]!.status).toBe(200);
    }
  }, 120_000);

  it('no sign-in started with the old credential outlives a swap', async () => {
    const lost = { pair: 0, exchange: 0, refresh: 0 };
    const signIn = async (code: string) => {
      const { verifier, challenge } = pkce();
      const consent = await fetch(`${base}/consent`, {
        method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form({ client_id: client.client_id, redirect_uri: REDIRECT_URI, code_challenge: challenge, resource: `${base}/mcp`, pairing_code: code }),
      });
      return { code: new URL(consent.headers.get('location')!).searchParams.get('code')!, verifier };
    };
    const trade = (c: { code: string; verifier: string }) =>
      postForm(base, '/token', form({ grant_type: 'authorization_code', code: c.code, redirect_uri: REDIRECT_URI, client_id: client.client_id, code_verifier: c.verifier }));
    const pair = async () => (await call(OLD, 'POST', '/pair/start', {})).body.pairing_code as string;
    for (let i = 0; i < ROUNDS; i++) {
      fresh();
      const waiting = await signIn(await pair());
      const tokens = (await trade(await signIn(await pair()))).json;
      const [swapped, p, e, r] = await Promise.all([
        late(() => swap()),
        late(() => call(OLD, 'POST', '/pair/start', {})),
        late(() => trade(waiting)),
        late(() => postForm(base, '/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id }))),
      ]);
      expect(swapped.status).toBe(200);
      expect(await signIns()).toBe(0);
      if (p.status !== 200) lost.pair += 1;
      if (e.status !== 200) lost.exchange += 1;
      if (r.status !== 200) lost.refresh += 1;
      for (const res of [p, e, r]) expect(res.status).toBeLessThan(500);
    }
    // Each race went both ways, or this measured nothing.
    for (const n of Object.values(lost)) expect(n > 0 && n < ROUNDS).toBe(true);
  }, 120_000);

  it('two devices starting again at once share one new account', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      fresh();
      await open(OLD);
      await swap();
      await call(OLD, 'DELETE', '/client/account?waiting=any');
      const both = await Promise.all([late(() => create(NEW, true)), late(() => create(NEW, true))]);
      expect(both.map((r) => r.status)).toEqual([200, 200]);
      expect(both.filter((r) => r.body.created)).toHaveLength(1);
      expect(await mine()).toHaveLength(2); // the closed one, and one new one
      expect((await open(NEW)).status).toBe(200);
    }
  }, 120_000);

  it('a swap racing the close leaves no half-moved account', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      fresh();
      await open(OLD);
      const [s] = await Promise.all([late(() => swap()), late(() => call(OLD, 'DELETE', '/client/account?waiting=any'))]);
      expect([200, 403]).toContain(s.status);
      const roles = (await pool.query('SELECT role FROM account_credentials WHERE account_hash = $1 ORDER BY role', [sha256hex(OLD)])).rows.map((r: any) => r.role);
      expect(roles).toEqual(s.status === 200 ? ['close', 'full'] : ['full']);
      expect((await open(NEW)).body.deleted ?? (await open(OLD)).body.deleted).toBe(true);
    }
  }, 120_000);
});
