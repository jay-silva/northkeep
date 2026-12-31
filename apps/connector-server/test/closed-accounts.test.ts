import crypto from 'node:crypto';
import type { Server } from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ACCOUNT_TABLES, ClosedAccounts, OLD_PROBE_TOKEN } from '../src/closed-accounts.js';
import { createConnectorServer } from '../src/create-server.js';
import { sha256hex } from '../src/hash.js';
import { NeonConnectorStorage } from '../src/neon-storage.js';
import { freePort, pgliteAsNeon } from './adr0061-support.js';

/** ADR 0107 on the Cloud Connect server, on real Postgres. */

const ANA = 'ana-connector-token-aaaaaaaaaaaa';
const BEN = 'ben-connector-token-bbbbbbbbbbbb';
const [A, B] = [sha256hex(ANA), sha256hex(BEN)];
const REDIRECT = 'http://localhost:9999/callback';
const SEED_SECRET = 'seed-secret-for-tests-'.padEnd(48, 's');

let db: PGlite;
let closed: ClosedAccounts;
let server: Server;
let base: string;
let clock: number;

beforeEach(async () => {
  db = new PGlite();
  const sql = pgliteAsNeon(db);
  const storage = new NeonConnectorStorage('postgres://unused', sql);
  process.env.CONNECTOR_KEK_PEPPER = Buffer.alloc(32, 7).toString('base64');
  process.env.NORTHKEEP_CONNECTOR_OPEN = '1';
  process.env.NORTHKEEP_REVIEWER_SEED_SECRET = SEED_SECRET;
  const port = await freePort();
  base = process.env.PUBLIC_URL = `http://127.0.0.1:${port}`;
  clock = 1_000_000_000;
  closed = new ClosedAccounts(sql, () => storage.ensureSchema(), () => clock);
  const app = createConnectorServer(storage, { closed });
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
  });
  await storage.ensureSchema();
});

afterEach(async () => {
  for (const k of ['CONNECTOR_KEK_PEPPER', 'NORTHKEEP_CONNECTOR_OPEN', 'NORTHKEEP_REVIEWER_SEED_SECRET', 'PUBLIC_URL']) delete process.env[k];
  await new Promise<void>((r) => server.close(() => r()));
  await db.close();
});

async function call(token: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    redirect: 'manual',
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, text, location: res.headers.get('location'), body: (text.startsWith('{') ? JSON.parse(text) : {}) as any };
}
const form = (path: string, fields: Record<string, string>) =>
  call(null, 'POST', path, new URLSearchParams(fields).toString(), { 'content-type': 'application/x-www-form-urlencoded' });
const rows = async (text: string): Promise<any[]> => (await db.query(text)).rows;
const anHourLater = () => db.query(`UPDATE closed_accounts SET closed_at = closed_at - interval '61 minutes'`);
const look = async () => {
  clock += 61_000;
  await closed.look();
};

async function fill(me: string, n: string): Promise<void> {
  for (const text of [
    `INSERT INTO connector_accounts (account_hash, dek_wrap) VALUES ('${me}', 'w-${n}') ON CONFLICT DO NOTHING`,
    `INSERT INTO entitlement_nonces (nonce_hash, account_hash, expires_at) VALUES ('n-${n}', '${me}', 1)`,
    `INSERT INTO pairing_codes (code_hash, account_hash, expires_at) VALUES ('p-${n}', '${me}', now())`,
    `INSERT INTO oauth_codes (code_hash, client_id, account_hash, pkce_challenge, redirect_uri, audience, expires_at) VALUES ('c-${n}', 'x', '${me}', 'x', 'x', 'x', now())`,
    `INSERT INTO oauth_tokens (token_hash, client_id, account_hash, audience, kind, expires_at) VALUES ('t-${n}', 'x', '${me}', 'x', 'access', 1)`,
    `INSERT INTO shared_entries (account_hash, entry_id, scope, type, content, origin, pending, base_revision) VALUES
       ('${me}', 'e1', 'notes', '', 'nkc1:x', 'vault', false, NULL), ('${me}', 'e2', 'notes', '', 'nkc1:x', 'connector', true, NULL),
       ('${me}', 'e3', 'notes', '', 'nkc1:x', 'connector', true, 'r1'), ('${me}', 'e4', 'gone', '', 'nkc1:x', 'connector', true, NULL)`,
    `INSERT INTO pending_forgets (account_hash, entry_id) VALUES ('${me}', 'e1')`,
    `INSERT INTO scope_tombstones (account_hash, scope) VALUES ('${me}', 'gone')`,
    `INSERT INTO connector_audit (account_hash, tool, result_count, result_ids, ok) VALUES ('${me}', 'x', 0, '[]', true)`,
    `INSERT INTO scope_seq (account_hash, scope) VALUES ('${me}', 'notes')`,
    `INSERT INTO doc_seq (account_hash, scope, doc_tag) VALUES ('${me}', 'notes', 'd')`,
    `INSERT INTO pending_replaces (account_hash, replace_id, scope, old_id, new_id) VALUES ('${me}', 'r', 'notes', 'e1', 'e2')`,
    `INSERT INTO shared_answers (account_hash, answer_id, origin, pending, content) VALUES ('${me}', 'a1', 'connector', true, 'x'), ('${me}', 'a2', 'vault', false, 'x')`,
  ]) {
    await db.query(text);
  }
}
async function countAll(account: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of ACCOUNT_TABLES) {
    const n = Number((await rows(`SELECT count(*)::int AS n FROM ${t} WHERE account_hash = '${account}'`))[0].n);
    if (n > 0) out[t] = n;
  }
  return out;
}

/** The real sign-in: a pairing code, the consent page, then the code for tokens. */
async function connectApp(token: string) {
  const client = (await call(null, 'POST', '/register', { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', client_name: 'App' })).body;
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const consent = async () =>
    form('/consent', {
      client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: challenge, resource: `${base}/mcp`,
      pairing_code: (await call(token, 'POST', '/pair/start', {})).body.pairing_code,
    });
  const codeFrom = (location: string | null) => new URL(location!).searchParams.get('code')!;
  const trade = (code: string) =>
    form('/token', { grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier: verifier, redirect_uri: REDIRECT });
  return { client, challenge, consent, codeFrom, trade };
}
const mcp = (token: string) =>
  call(token, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { accept: 'application/json, text/event-stream' });

describe('closing', () => {
  it('knows every table that names an account', async () => {
    const found = await rows(`SELECT table_name AS t FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'account_hash'`);
    // Hashes only, kept after an erase so a closed account's old credential cannot open a new one (ADR 0116).
    expect(found.map((r) => r.t).sort()).toEqual([...ACCOUNT_TABLES, 'account_credentials'].sort());
  });

  it('works for an account never seen before, and keeps the first time when repeated', async () => {
    expect((await call(ANA, 'GET', '/client/account')).body.state).toBe('open');
    expect(await countAll(A)).toEqual({});
    const first = await call(ANA, 'DELETE', '/client/account');
    expect(first).toMatchObject({ status: 200, body: { state: 'closing', deleted_at: null } });
    expect((await call(ANA, 'DELETE', '/client/account')).body.closed_at).toBe(first.body.closed_at);
    expect((await call(null, 'DELETE', '/client/account')).status).toBe(401);
  });

  it('asks once more when more saves wait than were shown, and never refuses the second time', async () => {
    await fill(A, 'ana');
    const waiting = { entries: 1, page_edits: 1, answers: 1, replaces: 1 };
    expect((await call(ANA, 'GET', '/client/account')).body.waiting).toEqual(waiting);
    for (const path of ['/client/account', '/client/account?waiting=3', '/client/account?waiting=x']) {
      expect(await call(ANA, 'DELETE', path)).toMatchObject({ status: 409, body: { waiting } });
    }
    expect(await closed.isClosed(A)).toBe(false);
    expect((await call(ANA, 'DELETE', '/client/account?waiting=any')).body.state).toBe('closing');
  });

  it('closes for someone whose subscription lapsed, with a save still waiting', async () => {
    await fill(A, 'ana');
    delete process.env.NORTHKEEP_CONNECTOR_OPEN; // The gate then admits nobody without a subscription.
    const gated = createConnectorServer(new NeonConnectorStorage('postgres://unused', pgliteAsNeon(db)), { closed });
    const paid = await new Promise<Server>((resolve) => {
      const s = gated.listen(0, '127.0.0.1', () => resolve(s));
    });
    const openBase = base;
    base = `http://127.0.0.1:${(paid.address() as { port: number }).port}`;
    try {
      expect((await call(ANA, 'GET', '/client/pending?v=6')).status).toBe(402);
      expect((await call(ANA, 'GET', '/client/account')).body.waiting.entries).toBe(1);
      expect((await call(ANA, 'DELETE', '/client/account?waiting=0')).status).toBe(409);
      expect((await call(ANA, 'DELETE', '/client/account?waiting=any')).body.state).toBe('closing');
    } finally {
      base = openBase;
      await new Promise<void>((r) => paid.close(() => r()));
    }
  });

  it('accepts the number the person was shown', async () => {
    await fill(A, 'ana');
    expect((await call(ANA, 'DELETE', '/client/account?waiting=4')).status).toBe(200);
  });

  it('refuses every device route, listed from the code', async () => {
    const app = createConnectorServer(new NeonConnectorStorage('x', pgliteAsNeon(db)), { closed });
    const routes: Array<[string, string]> = (app as any)._router.stack
      .filter((l: any) => l.route)
      .flatMap((l: any) => Object.keys(l.route.methods).map((m) => [m.toUpperCase(), l.route.path.replace(':scope', 'notes')]));
    const device = routes.filter(([, p]) => /^\/(client|pair)\//.test(p) && p !== '/client/account');
    expect(device.length).toBeGreaterThanOrEqual(7);
    await call(ANA, 'DELETE', '/client/account');
    for (const [method, path] of device) {
      const res = await call(ANA, method, path, method === 'GET' ? undefined : {});
      expect([method, path, res.status, res.body.deleted]).toEqual([method, path, 403, true]);
    }
    expect(await countAll(A)).toEqual({});
    // Every other route: none may read a device's token.
    expect(routes.map(([, p]) => p).filter((p) => !/^\/(client|pair)\//.test(p)).sort()).toEqual([
      '/', '/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp', '/consent', '/mcp', '/mcp', '/operator/reviewer-seed',
    ]);
  });

  it('ends every sign-in an AI app holds, at each step', async () => {
    const app = await connectApp(ANA);
    const tokens = (await app.trade(app.codeFrom((await app.consent()).location))).body;
    expect((await mcp(tokens.access_token)).status).toBe(200);
    const code = app.codeFrom((await app.consent()).location);
    const pairing = (await call(ANA, 'POST', '/pair/start', {})).body.pairing_code;

    await call(ANA, 'DELETE', '/client/account?waiting=any');
    expect((await mcp(tokens.access_token)).status).toBe(401);
    expect(await app.trade(code)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    const refresh = { grant_type: 'refresh_token', client_id: app.client.client_id, refresh_token: tokens.refresh_token };
    expect(await form('/token', refresh)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    const page = await form('/consent', { client_id: app.client.client_id, redirect_uri: REDIRECT, code_challenge: app.challenge, pairing_code: pairing });
    expect([page.status, page.location]).toEqual([200, null]);
    expect(page.text).toContain('That code is wrong, used, or expired.');
  });

  it('refuses the operator seed for a closed account, and closing the old health check token', async () => {
    await call(ANA, 'DELETE', '/client/account');
    expect((await call(SEED_SECRET, 'POST', '/operator/reviewer-seed', { connectorToken: ANA })).status).toBe(409);
    expect(await countAll(A)).toEqual({});
    expect((await call(OLD_PROBE_TOKEN, 'DELETE', '/client/account')).status).toBe(403);
  });

  it('refuses the request when the check cannot run', async () => {
    await db.query('ALTER TABLE closed_accounts RENAME TO moved_away');
    expect((await call(ANA, 'GET', '/client/manifest')).status).toBe(500);
  });
});

describe('erasing', () => {
  it("removes everything of one account an hour later and nothing of the other's", async () => {
    await fill(A, 'ana');
    await fill(B, 'ben');
    const all = await countAll(B);
    expect(Object.keys(all).sort()).toEqual([...ACCOUNT_TABLES].sort());
    const bens = () => Promise.all(ACCOUNT_TABLES.map((t) => rows(`SELECT * FROM ${t} WHERE account_hash = '${B}' ORDER BY 1, 2`)));
    const before = await bens();
    await closed.close(A);
    await look();
    expect(await countAll(A)).toEqual(all);
    await anHourLater();
    await look();
    expect(await countAll(A)).toEqual({});
    expect(await bens()).toEqual(before);
    expect((await call(ANA, 'GET', '/client/account')).body.state).toBe('deleted');
    expect((await call(ANA, 'GET', '/client/pending')).status).toBe(403);
  });

  it('finishes when the person opens the app, or when the health check calls', async () => {
    await fill(A, 'ana');
    await fill(B, 'ben');
    await closed.close(A);
    await closed.close(B);
    await anHourLater();
    expect((await call(ANA, 'GET', '/client/account')).body.state).toBe('deleted');
    clock += 61_000;
    expect((await mcp('probe-some-random-token')).status).toBe(401);
    expect(await countAll(B)).toEqual({});
  });

  it('deletes all or nothing, and one that keeps failing does not hold up the next', async () => {
    await fill(A, 'ana');
    await fill(B, 'ben');
    await closed.close(A);
    await anHourLater();
    await closed.close(B);
    await anHourLater();
    await db.query(`CREATE FUNCTION no() RETURNS trigger AS $$ BEGIN IF OLD.account_hash = '${A}' THEN RAISE 'no'; END IF; RETURN OLD; END $$ LANGUAGE plpgsql`);
    await db.query('CREATE TRIGGER no BEFORE DELETE ON connector_accounts FOR EACH ROW EXECUTE FUNCTION no()');
    const before = await countAll(A);
    await look();
    expect(await countAll(A)).toEqual(before);
    expect(await countAll(B)).toEqual({});
    expect(await rows(`SELECT failures AS f, purged_at AS p FROM closed_accounts WHERE token_hash = '${A}'`)).toEqual([{ f: 1, p: null }]);
  });
});
