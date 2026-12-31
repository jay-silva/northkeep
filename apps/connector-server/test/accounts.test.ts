import crypto from 'node:crypto';
import type { Server } from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Accounts } from '../src/accounts.js';
import { ClosedAccounts } from '../src/closed-accounts.js';
import { createConnectorServer } from '../src/create-server.js';
import { sha256hex } from '../src/hash.js';
import { NeonConnectorStorage } from '../src/neon-storage.js';
import { connectMcpApp, freePort, nowSec, pgliteAsNeon } from './adr0061-support.js';

/** ADR 0116: connecting takes the password as well as the recovery key. */

const OLD = 'old-credential-from-the-key-aaaa';
const NEW = `nk2_${'b'.repeat(43)}`;
const OTHER = `nk2_${'c'.repeat(43)}`;
const SECRET = 'adr0116-entitlement-secret-012345';
const O = sha256hex(OLD);
const ENV = ['CONNECTOR_KEK_PEPPER', 'NORTHKEEP_CONNECTOR_OPEN', 'CONNECTOR_ENTITLEMENT_SECRET', 'NORTHKEEP_CONNECTOR_ALLOWED_TOKEN_HASHES', 'NORTHKEEP_REVIEWER_SEED_SECRET', 'NORTHKEEP_CONNECTOR_RATE_LIMIT', 'PUBLIC_URL'];

let db: PGlite;
let closed: ClosedAccounts;
let base: string;
let servers: Server[];

async function start(on = true): Promise<string> {
  const sql = pgliteAsNeon(db);
  const storage = new NeonConnectorStorage('postgres://unused', sql);
  const port = await freePort();
  base = process.env.PUBLIC_URL = `http://127.0.0.1:${port}`;
  closed = new ClosedAccounts(sql, () => storage.ensureSchema());
  const app = createConnectorServer(storage, { closed, accounts: new Accounts(sql, () => storage.ensureSchema(), on) });
  servers.push(await new Promise<Server>((resolve) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
  }));
  routes = (app as any)._router.stack
    .filter((l: any) => l.route)
    .flatMap((l: any) => Object.keys(l.route.methods).map((m) => [m.toUpperCase(), l.route.path.replace(':scope', 'notes')]));
  return base;
}
let routes: Array<[string, string]>;

beforeEach(async () => {
  db = new PGlite();
  servers = [];
  process.env.CONNECTOR_KEK_PEPPER = Buffer.alloc(32, 7).toString('base64');
  process.env.NORTHKEEP_CONNECTOR_OPEN = '1';
  process.env.NORTHKEEP_CONNECTOR_RATE_LIMIT = '0';
  await start();
});
afterEach(async () => {
  for (const k of ENV) delete process.env[k];
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
  await db.close();
});

async function call(token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text.startsWith('{') ? JSON.parse(text) : {}) as any };
}
const rows = async (text: string): Promise<any[]> => (await db.query(text)).rows;
const accounts = async () => (await rows('SELECT account_hash, origin, swap_count FROM connector_accounts ORDER BY created_at')) as any[];
const swap = (old = OLD, next = NEW) => call(old, 'POST', '/client/account/swap', { new: next });
const create = (next = NEW, old: unknown = OLD, more = {}, headers = {}) => call(next, 'POST', '/client/account/create', { old, ...more }, headers);
const state = async (token: string) => (await call(token, 'GET', '/client/account')).body;
const close = (token: string) => call(token, 'DELETE', '/client/account?waiting=any');
const push = (token: string, content = 'The boat is blue.') =>
  call(token, 'PUT', '/client/entries', { scopes: ['notes'], entries: [{ entry_id: 'e1', entry_hash: 'h', scope: 'notes', type: 'semantic', content }] });
const pair = async (token: string) => (await call(token, 'POST', '/pair/start', {})).body.pairing_code as string;
const pass = (nonce: string) => {
  const body = JSON.stringify({ active: true, period_end: nowSec() + 86400, exp: nowSec() + 3600, nonce });
  return { 'x-nb-entitlement': `${Buffer.from(body).toString('base64url')}.${crypto.createHmac('sha256', SECRET).update(body).digest('hex')}` };
};

describe('the recovery key\'s credential passed off as one that needs the password', () => {
  const Z = 'made-up-by-whoever-found-the-key-zz';

  it('is refused by create, before and after a deletion, and by swap', async () => {
    expect((await create(OLD, Z)).status).toBe(400);
    await push(OLD);
    await close(OLD);
    expect((await create(OLD, Z, { confirmed: true })).status).toBe(400);
    expect((await push(OLD)).body.deleted).toBe(true);
    await push(Z);
    expect((await swap(Z, OLD)).status).toBe(400);
    expect((await create(NEW, OTHER)).status).toBe(400);
  });

  it('nothing but create opens an account for one that needs the password', async () => {
    expect((await push(NEW)).status).toBe(404);
    expect((await pair(NEW))).toBe(undefined);
    expect(await accounts()).toEqual([]);
  });
});

it('a swap repeated after the copy was deleted says deleted', async () => {
  await push(OLD);
  await swap();
  await close(NEW);
  expect((await swap()).body.deleted).toBe(true);
});

describe('swapping', () => {
  it('moves the account to the new credential and keeps what was shared', async () => {
    await push(OLD);
    expect(await state(NEW)).toMatchObject({ known: false, state: 'open' });
    expect(await swap()).toMatchObject({ status: 200, body: { ok: true } });
    expect(await state(NEW)).toMatchObject({ known: true, role: 'full' });
    expect((await call(NEW, 'GET', '/client/manifest')).body.entries).toHaveLength(1);
    const app = await connectMcpApp(base, await pair(NEW));
    expect((await app('memory_retrieve', { query: 'boat' })).text).toContain('The boat is blue.');
    expect(await accounts()).toEqual([{ account_hash: O, origin: O, swap_count: 1 }]);
  });

  it('leaves the old credential able to read the state and close, on every device route', async () => {
    await push(OLD);
    await swap();
    const device = routes.filter(([, p]) => /^\/(client|pair)\//.test(p));
    expect(device.length).toBeGreaterThanOrEqual(11);
    const answers: Record<string, unknown> = {};
    for (const [method, path] of device) {
      if (method === 'DELETE' && path === '/client/account') continue;
      if (path === '/client/account/create') continue; // refused for its shape, tested below
      const res = await call(OLD, method, path, method === 'GET' ? undefined : { new: NEW, old: OTHER });
      answers[`${method} ${path}`] = res.body.moved === true ? res.status : 'allowed';
    }
    const allowed = Object.entries(answers).filter(([, a]) => a === 'allowed').map(([k]) => k).sort();
    expect(allowed).toEqual(['GET /client/account', 'POST /client/account/swap']);
    expect(new Set(Object.values(answers))).toEqual(new Set(['allowed', 403]));
    for (const path of ['/CLIENT/manifest', '/client/manifest/', '/Client/Manifest']) expect((await call(OLD, 'GET', path)).status).toBe(403);
    expect((await close(OLD)).body.state).toBe('closing');
    expect((await call(NEW, 'GET', '/client/manifest')).body.deleted).toBe(true);
  });

  it('signs out every app, code and pairing made before it', async () => {
    const app = await connectMcpApp(base, await pair(OLD));
    expect((await app('memory_list', {})).isError).toBe(false);
    const waiting = await pair(OLD);
    await swap();
    expect((await app('memory_list', {})).text).not.toContain('boat');
    expect(await rows('SELECT 1 FROM oauth_tokens UNION ALL SELECT 1 FROM oauth_codes UNION ALL SELECT 1 FROM pairing_codes')).toEqual([]);
    await expect(connectMcpApp(base, waiting)).rejects.toThrow();
  });

  it('answers a repeat, a second vault, a used credential, and nothing to move', async () => {
    expect((await swap()).status).toBe(404);
    await push(OLD);
    await swap();
    expect((await swap()).body).toEqual({ ok: true });
    expect(await swap(OLD, OTHER)).toMatchObject({ status: 409, body: { moved_elsewhere: true } });
    expect((await swap(NEW, OLD)).status).toBe(400);
    await push('someone-elses-old-credential-dddd');
    expect((await swap('someone-elses-old-credential-dddd', NEW)).body.moved_elsewhere).toBe(true);
    expect((await accounts()).map((a) => a.swap_count)).toEqual([1, 0]);
  });

  it('refuses a missing, short or identical second credential', async () => {
    for (const bad of [undefined, null, 'short', 7, {}, OLD]) expect((await call(OLD, 'POST', '/client/account/swap', { new: bad })).status).toBe(400);
    for (const bad of [undefined, null, 'short', NEW]) expect((await call(NEW, 'POST', '/client/account/create', { old: bad })).status).toBe(400);
    expect(await rows('SELECT * FROM account_credentials')).toEqual([]);
  });

  it('refuses to save a sign-in made under an earlier count', async () => {
    await push(OLD);
    const storage = new NeonConnectorStorage('x', pgliteAsNeon(db));
    await swap();
    const rec = { clientId: 'c', accountHash: O, audience: 'a', expiresAt: Date.now() + 1e6, dekWrap: 'w' };
    expect(await storage.putPairingCode('p', O, Date.now() + 1e6, 'w', 0)).toBe(false);
    expect(await storage.putCode('c', { ...rec, pkceChallenge: 'x', redirectUri: 'x', swaps: 0 })).toBe(false);
    expect(await storage.putToken('t', { ...rec, kind: 'refresh', swaps: 0 })).toBe(false);
    expect(await storage.putToken('t', { ...rec, kind: 'refresh', swaps: 1 })).toBe(true);
    expect((await storage.consumeToken('t'))?.swaps).toBe(1);
  });
});

describe('opening an account with the new credential', () => {
  it('opens one with a random id, and the old credential can only close it', async () => {
    expect((await create()).body).toEqual({ ok: true, created: true });
    expect((await create()).body).toEqual({ ok: true, created: false });
    const [a, ...rest] = await accounts();
    expect(rest).toEqual([]);
    expect([O, sha256hex(NEW)]).not.toContain(a.account_hash);
    expect((await push(NEW)).status).toBe(200);
    expect(await push(OLD)).toMatchObject({ status: 403, body: { moved: true } });
    expect((await close(OLD)).status).toBe(200);
    expect((await push(NEW)).body.deleted).toBe(true);
  });

  it('asks for a swap when the old credential already has one', async () => {
    await push(OLD);
    expect(await create()).toMatchObject({ status: 409, body: { swap_instead: true } });
    expect(await accounts()).toHaveLength(1);
  });

  it('starts again after a close only when confirmed, out of the old credential\'s reach', async () => {
    await push(OLD);
    await swap();
    await close(OLD);
    expect(await create()).toMatchObject({ status: 409, body: { deleted: true } });
    expect((await create(NEW, OLD, { confirmed: true })).body).toEqual({ ok: true, created: true });
    expect((await push(NEW)).status).toBe(200);
    // The found key's close reaches only the closed copy, and says another is open.
    expect(await close(OLD)).toMatchObject({ status: 409, body: { other_account_open: true, own_closed: true } });
    expect((await push(NEW)).status).toBe(200);
    expect((await call(OLD, 'GET', '/client/manifest')).body.deleted).toBe(true);
  });

  it('starts again after the old credential closed an account that never swapped', async () => {
    await push(OLD);
    await close(OLD);
    expect((await create(NEW, OLD, { confirmed: true })).body.created).toBe(true);
    expect((await push(NEW)).status).toBe(200);
    expect((await close(OLD)).status).toBe(409);
    expect((await push(NEW)).status).toBe(200);
  });

  it('gives a second vault its own account when the first was moved', async () => {
    await push(OLD);
    await swap();
    expect((await create(OTHER)).body.created).toBe(true);
    expect((await call(OTHER, 'GET', '/client/manifest')).body.entries).toEqual([]);
    expect(await close(OLD)).toMatchObject({ status: 409, body: { other_account_open: true, own_closed: true } });
    expect((await push(OTHER)).status).toBe(200);
  });

  it('keeps the credential rows after an erase', async () => {
    await push(OLD);
    await swap();
    await close(OLD);
    await db.query(`UPDATE closed_accounts SET closed_at = closed_at - interval '61 minutes'`);
    expect(await state(NEW)).toMatchObject({ state: 'deleted', known: true });
    expect(await accounts()).toEqual([]);
    expect(await rows('SELECT role FROM account_credentials ORDER BY role')).toEqual([{ role: 'close' }, { role: 'full' }]);
    expect((await push(OLD)).body.deleted).toBe(true);
    expect((await create(NEW, OLD, { confirmed: true })).body.created).toBe(true);
  });
});

describe('subscriptions', () => {
  beforeEach(async () => {
    delete process.env.NORTHKEEP_CONNECTOR_OPEN;
    process.env.CONNECTOR_ENTITLEMENT_SECRET = SECRET;
    await start();
  });

  it('opens nothing without a pass', async () => {
    expect((await create()).status).toBe(402);
    expect((await call(OLD, 'GET', '/client/manifest')).status).toBe(402);
    expect(await rows('SELECT cred_hash FROM account_credentials')).toEqual([]);
    expect(await accounts()).toEqual([]);
  });

  it('shares one pass between accounts from one key, and not with a stranger', async () => {
    const p = pass('n1');
    expect((await create(NEW, OLD, {}, p)).status).toBe(200);
    expect((await create(OTHER, OLD, {}, p)).status).toBe(200);
    expect((await call(NEW, 'GET', '/client/manifest')).status).toBe(200);
    expect((await call('a-stranger-with-the-same-pass', 'GET', '/client/manifest', undefined, p)).status).toBe(402);
    const app = await connectMcpApp(base, (await call(NEW, 'POST', '/pair/start', {}, p)).body.pairing_code);
    expect((await app('memory_list', {})).isError).toBe(false);
  });

  it('never refuses an origin that held a pass, because someone else used this one first', async () => {
    expect((await call(OLD, 'GET', '/client/manifest', undefined, pass('n1'))).status).toBe(200);
    expect((await call('a-stranger-with-the-same-pass', 'GET', '/client/manifest', undefined, pass('n2'))).status).toBe(200);
    await db.query('UPDATE connector_accounts SET entitled_until = 1');
    expect((await call(OLD, 'GET', '/client/manifest')).status).toBe(402);
    expect((await call(OLD, 'GET', '/client/manifest', undefined, pass('n2'))).status).toBe(200);
  });

  it('counts people subscribed before the switch as having held one', async () => {
    await state(OTHER); // makes the tables
    await db.query(`INSERT INTO connector_accounts (account_hash, entitled_until) VALUES ('${O}', 1), ('never-paid', NULL)`);
    await start();
    await state(OLD);
    expect(await rows('SELECT origin FROM pass_history')).toEqual([{ origin: O }]);
  });

  it('lets a self-hosted list of old ids cover the account made with the new credential', async () => {
    delete process.env.CONNECTOR_ENTITLEMENT_SECRET;
    process.env.NORTHKEEP_CONNECTOR_ALLOWED_TOKEN_HASHES = O;
    await start();
    expect((await create()).status).toBe(200);
    const app = await connectMcpApp(base, await pair(NEW));
    expect((await app('memory_list', {})).isError).toBe(false);
    expect((await create(OTHER, 'someone-elses-old-credential-dddd')).status).toBe(402);
  });
});

describe('switched off', () => {
  it('offers neither route, says nothing new, and records nothing new', async () => {
    await start(false);
    expect((await push(OLD)).status).toBe(200);
    expect((await swap()).status).toBe(404);
    expect((await create()).status).toBe(404);
    expect(Object.keys(await state(OLD))).toEqual(['state', 'closed_at', 'deleted_at', 'waiting']);
    expect(Object.keys(await state(NEW))).not.toContain('known');
    expect(await rows('SELECT cred_hash FROM account_credentials UNION ALL SELECT origin FROM pass_history')).toEqual([]);
    await start(true);
    expect((await swap()).status).toBe(200);
  });

  it('still honours a swap already made', async () => {
    await push(OLD);
    await swap();
    await start(false);
    expect(await state(NEW)).toMatchObject({ known: true });
    expect((await push(NEW)).status).toBe(200);
    expect((await push(OLD)).body.moved).toBe(true);
  });
});

it('seeds no reviewer account for a credential that was moved', async () => {
  process.env.NORTHKEEP_REVIEWER_SEED_SECRET = 'seed-secret-for-tests-'.padEnd(48, 's');
  await start();
  await push(OLD);
  await swap();
  expect((await call(process.env.NORTHKEEP_REVIEWER_SEED_SECRET, 'POST', '/operator/reviewer-seed', { connectorToken: OLD })).status).toBe(409);
});

it('hashes a device credential in one place only', async () => {
  const fs = await import('node:fs');
  const source = fs.readFileSync(new URL('../src/create-server.ts', import.meta.url), 'utf8');
  const hashed = [...source.matchAll(/sha256hex\(([^)]*)\)/g)].map((m) => m[1]).sort();
  expect(hashed).toEqual(['claims.nonce', 'code', 'connectorToken', 'connectorToken', 'next', 'next', 'old', 'pairingCode', 'token', 'token'].sort());
});
