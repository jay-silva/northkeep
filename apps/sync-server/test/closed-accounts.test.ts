import { createHash } from 'node:crypto';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppleBilling } from '../src/apple-billing.js';
import type { BillingDeps } from '../src/billing.js';
import { ACCOUNT_COLUMNS, ClosedAccounts, OLD_PROBE_TOKEN } from '../src/closed-accounts.js';
import { NeonStorage } from '../src/neon-storage.js';
import { createSyncServer } from '../src/server.js';
import { asNeon } from './pglite-neon.js';
import { APP, DAY, makeSigner, month, notification } from './apple-signer.js';

/** ADR 0107 on the sync server, on real Postgres. */

const ANA = 'ana-token-'.padEnd(40, 'a');
const BEN = 'ben-token-'.padEnd(40, 'b');
const hash = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');
const id = (name: string): string => createHash('sha256').update(name).digest('hex');
const [A, B] = [hash(ANA), hash(BEN)];

let db: PGlite;
let storage: NeonStorage;
let closed: ClosedAccounts;
let server: http.Server;
let base: string;
let clock: number;

beforeEach(async () => {
  db = new PGlite();
  const sql = asNeon(db);
  storage = new NeonStorage(sql);
  clock = 1_000_000_000;
  closed = new ClosedAccounts(sql, () => storage.ensureSchema(), () => clock);
  const billing = {
    gateway: {
      createCheckoutSession: async () => ({ url: 'https://checkout.test/s' }),
      createPortalSession: async () => ({ url: 'https://portal.test/p' }),
    },
    config: { priceId: 'p', publicBaseUrl: 'https://sync.test' },
    apple: new AppleBilling(sql, APP),
  } as unknown as BillingDeps;
  server = createSyncServer(storage, billing, closed);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await storage.ensureSchema();
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.close();
});

async function call(token: string | null, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text.startsWith('{') ? JSON.parse(text) : text) as Record<string, unknown> };
}
const rows = async (text: string): Promise<any[]> => (await db.query(text)).rows;
/** Times come from the database, so an hour passes by moving the close back. */
const anHourLater = () => db.query(`UPDATE closed_accounts SET closed_at = closed_at - interval '61 minutes'`);
const look = async () => {
  clock += 61_000;
  await closed.look();
};

/** One row in every table for this account: a vault, an owned brain with the other as member, uploads, billing. */
async function fill(who: string, me: string, other: string, status = 'active'): Promise<void> {
  const [acct, brain, n] = [id(`${who}-acct`), id(`${who}-brain`), who];
  const op = (target: string, o: string) =>
    `('${target}', 1, '${o}', 's', 1, 'd', 1, '{}')`;
  const snap = (sid: string, target: string, up: string) => `('${sid}', '${target}', 1, 1, 'x', 1, 1, 'committed', '${up}')`;
  for (const text of [
    `INSERT INTO sync_blobs (token_hash, blob_b64, version, ciphertext_sha256, size_bytes) VALUES ('${me}', 'AA', 1, 'x', 1)`,
    `INSERT INTO sync_uploads (upload_id, token_hash, state) VALUES ('${n}-up', '${me}', 'open')`,
    `INSERT INTO sync_parts (upload_id, n, b64) VALUES ('${n}-up', 0, 'AA')`,
    `INSERT INTO sync_v2_accounts (token_hash, account_id, migration_epoch, genesis_snapshot_id, latest_snapshot_id) VALUES ('${me}', '${acct}', 1, 'g', 'g')`,
    `INSERT INTO shared_brains (brain_id, scope_id, owner_token_hash, owner_signing_pk) VALUES ('${brain}', 's', '${me}', 'pk')`,
    `INSERT INTO shared_brain_members VALUES ('${brain}', 'm-${n}', '${me}', 'pk', 'kx', 'owner', 1), ('${brain}', 'm-other', '${other}', 'pk', 'kx', 'member', 1)`,
    `INSERT INTO shared_brain_control (brain_id, seq, epoch, op_id, envelope_json) VALUES ('${brain}', 1, 1, '${n}-c', '{}')`,
    `INSERT INTO shared_brain_pairing (brain_id, pairing_id, initiator_signing_pk, initiator_kx_pk, peer_token_hash) VALUES ('${brain}', 'p', 'a', 'b', '${other}')`,
    `INSERT INTO sync_v2_ops (target_id, server_seq, op_id, scope_id, epoch, device_id, device_seq, envelope_json) VALUES ${op(acct, `${n}-o1`)}, ${op(brain, `${n}-o2`)}`,
    `INSERT INTO sync_v2_snapshots (snapshot_id, target_id, snapshot_seq, epoch, sha256, size_bytes, parts, state, uploader_token_hash) VALUES ${snap(`${n}-s1`, acct, me)}, ${snap(`${n}-s2`, brain, other)}, ${snap(`${n}-s3`, id(`${who}-cut-short`), me)}`,
    `INSERT INTO sync_v2_snapshot_parts (snapshot_id, n, b64) VALUES ('${n}-s1', 0, 'AA'), ('${n}-s2', 0, 'AA'), ('${n}-s3', 0, 'AA')`,
    `INSERT INTO subscriptions (token_hash, stripe_customer_id, stripe_subscription_id, status, current_period_end) VALUES ('${me}', 'cus', 'sub-${n}', '${status}', 9999999999)`,
  ]) {
    await db.query(text);
  }
}

const TABLES = `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1`;
/** Every row of every table that mentions the account's hash or one of its made-up ids. */
async function traces(needles: string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const { t } of await rows(TABLES)) {
    const found = (await rows(`SELECT x::text AS x FROM ${t} x`)).filter(({ x }) => needles.some((n) => x.includes(n)));
    if (found.length > 0) out[t] = found.length;
  }
  return out;
}
const ofAna = [A, id('ana-acct'), id('ana-brain'), id('ana-cut-short'), 'ana-'];

describe('closing', () => {
  it('knows every column that names an account', async () => {
    const found = await rows(
      `SELECT table_name AS t, column_name AS c FROM information_schema.columns
       WHERE table_schema = 'public' AND column_name LIKE '%token_hash' AND table_name <> 'closed_accounts'`,
    );
    const names = (list: ReadonlyArray<readonly [string, string]>) => list.map((x) => x.join('.')).sort();
    expect(names(found.map((r) => [r.t, r.c] as const))).toEqual(names(ACCOUNT_COLUMNS));
  });

  it('works without a subscription, changes nothing yet, and keeps the first time when repeated', async () => {
    await fill('ana', A, B, 'canceled');
    expect((await call(ANA, 'GET', '/api/account')).body).toMatchObject({ state: 'open', brains_owned: 1 });
    const before = await traces(ofAna);
    const first = await call(ANA, 'DELETE', '/api/account');
    expect(first).toMatchObject({ status: 200, body: { state: 'closing', deleted_at: null } });
    expect((await call(ANA, 'DELETE', '/api/account')).body.closed_at).toBe(first.body.closed_at);
    expect(await traces(ofAna)).toEqual({ ...before, closed_accounts: 1 });
    expect((await call(null, 'DELETE', '/api/account')).status).toBe(404);
  });

  it('refuses every other request at once, except the two that show and cancel billing', async () => {
    await fill('ana', A, B);
    await call(ANA, 'DELETE', '/api/account');
    for (const [method, path] of [
      ['GET', '/api/status'], ['GET', '/api/blob'], ['PUT', '/api/blob'], ['POST', '/api/blob/uploads'],
      ['GET', '/api/v2/status'], ['POST', '/api/v2/ops'], ['POST', '/api/v2/migrate-from-v1'], ['POST', '/api/v2/brains'],
      ['POST', `/api/v2/brains/${id('ben-brain')}/pairing/p/respond`],
      ['POST', '/api/entitlement'], ['POST', '/api/checkout'],
      ['POST', '/api/apple/purchase-id'], ['POST', '/api/apple/transaction'], ['GET', '/api/anything-new'],
    ] as const) {
      const res = await call(ANA, method, path, method === 'GET' ? undefined : {});
      expect([path, res.status, res.body.deleted]).toEqual([path, 403, true]);
    }
    expect((await call(ANA, 'GET', '/api/subscription')).body).toMatchObject({ active: true });
    expect((await call(ANA, 'POST', '/api/portal')).body).toEqual({ url: 'https://portal.test/p' });
  });

  it('ends the brains it owns for every member, and cannot be added to one', async () => {
    await fill('ana', A, B);
    await fill('ben', B, A);
    const brain = id('ana-brain');
    const asMember: Array<[string, string, unknown?]> = [
      ['GET', `/api/v2/status?target_id=${brain}`],
      ['GET', `/api/v2/ops?target_id=${brain}`],
      ['POST', '/api/v2/ops', { target_id: brain, client_cursor: 1, ops: [] }],
      ['POST', '/api/v2/snapshots/uploads', { target_id: brain, snapshot_seq: 1, epoch: 1 }],
      ['GET', '/api/v2/snapshots/ana-s2'],
      ['GET', '/api/v2/snapshots/ana-s2/parts/0'],
      ['GET', `/api/v2/brains/${brain}/control`],
      ['GET', `/api/v2/brains/${brain}/pairing/p`],
    ];
    for (const [m, p, b] of asMember) expect([p, (await call(BEN, m, p, b)).status]).toEqual([p, 200]);
    await call(ANA, 'DELETE', '/api/account');
    for (const [m, p, b] of asMember) expect([p, (await call(BEN, m, p, b)).status]).toEqual([p, 404]);
    const add = { member_id: 'm9', member_token_hash: A, member_signing_pk: 'a', member_kx_pk: 'b' };
    expect((await call(BEN, 'POST', `/api/v2/brains/${id('ben-brain')}/members`, add)).status).toBe(409);
  });

  it('does not let anyone close the old health check token', async () => {
    expect((await call(OLD_PROBE_TOKEN, 'DELETE', '/api/account')).status).toBe(403);
    expect(await closed.isClosed(hash(OLD_PROBE_TOKEN))).toBe(false);
  });

  it('refuses the request when the check cannot run', async () => {
    await db.query('ALTER TABLE closed_accounts RENAME TO moved_away');
    expect((await call(ANA, 'GET', '/api/status')).status).toBe(500);
    await db.query('ALTER TABLE moved_away RENAME TO closed_accounts');
  });
});

describe('erasing', () => {
  it("removes everything of one account an hour later and nothing of the other's", async () => {
    await fill('ana', A, B, 'canceled');
    await fill('ben', B, A);
    // Ana also uploaded a snapshot that stays in Ben's brain.
    expect((await rows(`SELECT uploader_token_hash AS u FROM sync_v2_snapshots WHERE snapshot_id = 'ben-s2'`))[0].u).toBe(A);
    const bens = async () => ({
      ops: await rows(`SELECT * FROM sync_v2_ops WHERE op_id LIKE 'ben-%' ORDER BY op_id`),
      snaps: await rows(`SELECT snapshot_id, target_id, state FROM sync_v2_snapshots WHERE snapshot_id LIKE 'ben-%' ORDER BY 1`),
      parts: await rows(`SELECT * FROM sync_v2_snapshot_parts WHERE snapshot_id LIKE 'ben-%' ORDER BY 1`),
      rest: await Promise.all(['sync_blobs', 'sync_uploads', 'sync_v2_accounts', 'subscriptions'].map((t) => rows(`SELECT * FROM ${t} WHERE token_hash = '${B}'`))),
      brain: await rows(`SELECT * FROM shared_brains WHERE owner_token_hash = '${B}'`),
      members: await rows(`SELECT * FROM shared_brain_members WHERE brain_id = '${id('ben-brain')}' AND member_token_hash = '${B}'`),
    });
    const before = await bens();

    await call(ANA, 'DELETE', '/api/account');
    await look();
    expect((await call(ANA, 'GET', '/api/account')).body.state).toBe('closing');
    expect(await traces([id('ana-acct')])).not.toEqual({});

    await anHourLater();
    await look();
    expect(await traces(ofAna)).toEqual({ closed_accounts: 1 });
    expect(await bens()).toEqual(before);
    expect((await call(ANA, 'GET', '/api/account')).body).toMatchObject({ state: 'deleted', brains_owned: 0 });
    expect((await call(ANA, 'GET', '/api/status')).status).toBe(403);
  });

  it('finishes when the person opens the app, with no one else calling', async () => {
    await fill('ana', A, B, 'canceled');
    await call(ANA, 'DELETE', '/api/account');
    await anHourLater();
    expect((await call(ANA, 'GET', '/api/account')).body.state).toBe('deleted');
    expect(await traces(ofAna)).toEqual({ closed_accounts: 1 });
  });

  it('deletes all or nothing, and one that keeps failing does not hold up the next', async () => {
    await fill('ana', A, B, 'canceled');
    await fill('ben', B, A, 'canceled');
    await call(ANA, 'DELETE', '/api/account');
    await call(BEN, 'DELETE', '/api/account');
    await anHourLater();
    await db.query(`UPDATE closed_accounts SET closed_at = closed_at - interval '1 hour' WHERE token_hash = '${A}'`);
    await db.query(`CREATE FUNCTION no() RETURNS trigger AS $$ BEGIN IF OLD.token_hash = '${A}' THEN RAISE 'no'; END IF; RETURN OLD; END $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER no BEFORE DELETE ON sync_uploads FOR EACH ROW EXECUTE FUNCTION no()`);
    const before = await traces([id('ana-acct'), 'ana-']);
    await look();
    expect((await rows(`SELECT failures AS f, purged_at AS p FROM closed_accounts WHERE token_hash = '${A}'`))[0]).toEqual({ f: 1, p: null });
    expect((await traces([id('ana-acct'), 'ana-'])).sync_v2_ops).toBe(before.sync_v2_ops);
    expect((await call(BEN, 'GET', '/api/account')).body.state).toBe('deleted');
    await db.query('DROP TRIGGER no ON sync_uploads');
    await look();
    expect((await call(ANA, 'GET', '/api/account')).body.state).toBe('deleted');
  });

  it('takes accounts that held data before any number of made-up ones', async () => {
    for (let i = 0; i < 120; i++) {
      await db.query(`INSERT INTO apple_purchase_ids (purchase_id, token_hash) VALUES (gen_random_uuid(), '${id(`made-up-${i}`)}')`);
      await closed.close(id(`made-up-${i}`));
    }
    await fill('ana', A, B, 'canceled');
    await closed.close(A);
    await anHourLater();
    await look();
    expect((await closed.status(A)).state).toBe('deleted');
    expect(await rows('SELECT count(*)::int AS n FROM closed_accounts WHERE purged_at IS NULL')).toEqual([{ n: 71 }]);
  });

  it('erases once when two processes look together', async () => {
    await fill('ana', A, B, 'canceled');
    await closed.close(A);
    await anHourLater();
    expect((await Promise.all([closed.erase(A), closed.erase(A)])).filter(Boolean)).toHaveLength(1);
  });

  it("keeps a personal account whose id equals the closed account's old brain id", async () => {
    await fill('ana', A, B, 'canceled');
    await fill('ben', B, A);
    await db.query(`UPDATE sync_v2_accounts SET account_id = '${id('ana-brain')}' WHERE token_hash = '${B}'`);
    await closed.close(A);
    await anHourLater();
    await closed.erase(A);
    expect(await rows(`SELECT op_id FROM sync_v2_ops WHERE target_id = '${id('ana-brain')}'`)).toEqual([{ op_id: 'ana-o2' }]);
  });
});

describe('billing after the erase', () => {
  const erase = async () => {
    await closed.close(A);
    await anHourLater();
    expect(await closed.erase(A)).toBe(true);
  };

  it('keeps a live web subscription until Stripe says it ended', async () => {
    await fill('ana', A, B);
    await erase();
    expect(await traces(ofAna)).toEqual({ closed_accounts: 1, subscriptions: 1 });
    await storage.updateSubscriptionByStripeId('sub-ana', 'canceled', 0);
    await look();
    expect(await traces(ofAna)).toEqual({ closed_accounts: 1 });
  });

  it('keeps an Apple subscription while Apple may still bill, then keeps only an unnamed refund', async () => {
    const now = Date.now();
    const DAY = 86_400_000;
    const pid = '6f0d0f2e-3a0b-4f7a-9f0e-5b1c2d3e4f50';
    await db.query(`INSERT INTO apple_purchase_ids (purchase_id, token_hash) VALUES ('${pid}', '${A}')`);
    await db.query(`INSERT INTO apple_subscriptions (original_transaction_id, token_hash, environment, auto_renew) VALUES ('o1', '${A}', 'Production', true)`);
    await db.query(
      `INSERT INTO apple_transactions VALUES ('t1', 'o1', '${pid}', ${now - 5 * DAY}, NULL, 1), ('t2', 'o1', '${pid}', ${now + 25 * DAY}, ${now}, 2)`,
    );
    await erase();
    expect(await traces([A, pid])).toEqual({ closed_accounts: 1, apple_purchase_ids: 1, apple_subscriptions: 1, apple_transactions: 2 });
    await db.query(`UPDATE apple_subscriptions SET auto_renew = false`);
    await look();
    expect(await traces([A, pid])).toEqual({ closed_accounts: 1, apple_purchase_ids: 1 });
    expect(await rows('SELECT transaction_id, purchase_id FROM apple_transactions')).toEqual([{ transaction_id: 't2', purchase_id: null }]);
  });

  it('still shows an Apple subscription that starts after the erase, and lets it go once it ends', async () => {
    const signer = makeSigner();
    const apple = new AppleBilling(asNeon(db), APP, Date.now, [signer.root]);
    const pid = await apple.purchaseId(A);
    await erase();
    const tx = month('late', Date.now(), { appAccountToken: pid });
    await apple.handleNotification(notification(signer, 'SUBSCRIBED', tx));
    expect(await apple.status(A)).toMatchObject({ paid: true, mayBill: true });
    expect((await call(ANA, 'GET', '/api/subscription')).body.apple).toMatchObject({ paid: true });
    expect((await call(ANA, 'GET', '/api/status')).status).toBe(403);
    await look();
    expect((await apple.status(A)).mayBill).toBe(true);
    await db.query(`UPDATE apple_subscriptions SET auto_renew = false`);
    await db.query(`UPDATE apple_transactions SET expires_at = ${Date.now() - DAY}`);
    await look();
    expect(await traces([A, pid])).toEqual({ closed_accounts: 1, apple_purchase_ids: 1 });
  });

  it('does not touch billing of an account that is open', async () => {
    await fill('ben', B, A, 'canceled');
    await look();
    expect((await rows('SELECT token_hash FROM subscriptions'))).toEqual([{ token_hash: B }]);
  });
});
