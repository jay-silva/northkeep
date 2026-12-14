import { createHash, randomUUID } from 'node:crypto';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppleBilling, AppleSignatureError, appleBillingFromEnv } from '../src/apple-billing.js';
import { APPLE_ROOT_CA_G3 } from '../src/apple-root.js';
import type { BillingDeps } from '../src/billing.js';
import { createSyncServer } from '../src/server.js';
import { InMemoryStorage } from '../src/storage.js';
import { APP, DAY, makeSigner, month, notification, type Signer, type Tx } from './apple-signer.js';

/** ADR 0110: subscriptions bought in the iPhone app, on real Postgres, signed by a stand-in for Apple. */

const ANA = 'ana-token-'.padEnd(40, 'a');
const BEN = 'ben-token-'.padEnd(40, 'b');
const CAL = 'cal-token-'.padEnd(40, 'c');
const hash = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');
const START = Date.parse('2027-01-01T00:00:00Z');

let signer: Signer;
let db: PGlite;
let now: number;
let apple: AppleBilling;
let storage: InMemoryStorage;
let server: http.Server;
let base: string;

const asNeon = (pg: PGlite): NeonQueryFunction<false, false> =>
  ((strings: TemplateStringsArray | string, ...values: unknown[]) => {
    if (typeof strings === 'string') return pg.query(strings).then((r) => r.rows);
    return pg.query(strings.reduce((t, s, i) => `${t}$${i}${s}`), values).then((r) => r.rows);
  }) as unknown as NeonQueryFunction<false, false>;

beforeAll(() => {
  signer = makeSigner();
});

beforeEach(async () => {
  db = new PGlite();
  now = START;
  apple = new AppleBilling(asNeon(db), APP, () => now, [signer.root]);
  storage = new InMemoryStorage();
  const billing = {
    gateway: {
      createCheckoutSession: async () => ({ url: 'https://checkout.test/s' }),
      createPortalSession: async () => ({ url: 'https://portal.test/p' }),
    },
    config: { priceId: 'price_1', publicBaseUrl: 'https://sync.test' },
    apple,
  } as unknown as BillingDeps;
  server = createSyncServer(storage, billing);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.close();
});

async function call(token: string | null, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text.startsWith('{') ? JSON.parse(text) : text) as any };
}
const send = (token: string, tx: Tx, move?: boolean) =>
  call(token, 'POST', '/api/apple/transaction', { signed_transaction: signer.sign(tx), move });
const notify = (type: string, tx: Tx, renewal?: Record<string, unknown>) =>
  call(null, 'POST', '/api/apple/notifications', { signedPayload: notification(signer, type, tx, renewal) });
const purchaseId = async (token: string): Promise<string> =>
  (await call(token, 'POST', '/api/apple/purchase-id')).body.purchase_id;
const paid = async (token: string): Promise<boolean> => (await apple.status(hash(token))).paid;
const checkout = async (token: string): Promise<number> => (await call(token, 'POST', '/api/checkout')).status;
const buyable = async (token: string): Promise<number> => (await call(token, 'POST', '/api/apple/purchase-id')).status;
const syncs = async (token: string): Promise<boolean> => (await call(token, 'GET', '/api/status')).status !== 402;
const web = (token: string, status: string) =>
  storage.upsertSubscription({
    tokenHash: hash(token),
    stripeCustomerId: `cus_${status}`,
    stripeSubscriptionId: `sub_${status}`,
    status,
    currentPeriodEnd: Math.floor(Date.now() / 1000) + 3600,
  });
const rows = async (table: string): Promise<number> =>
  Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n);

describe('whose signature counts', () => {
  it("ships Apple's published root, and it refuses a purchase signed by anyone else", async () => {
    expect(createHash('sha256').update(APPLE_ROOT_CA_G3).digest('hex')).toBe(
      '63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179',
    );
    const real = new AppleBilling(asNeon(db), APP, () => now);
    await expect(real.recordPurchase(hash(ANA), signer.sign(month('1', now)), false)).rejects.toThrow(AppleSignatureError);
  });

  it.each([
    ['another app', { bundleId: 'com.other.app' }],
    ['another product', { productId: 'com.silvapeak.northkeep.other' }],
    ['a family member', { inAppOwnershipType: 'FAMILY_SHARED' }],
    ['a local test build', { environment: 'Xcode' }],
    ['a purchase that never ends', { expiresDate: undefined }],
  ])('refuses a purchase for %s and stores nothing', async (_name, over) => {
    expect((await send(ANA, month('1', now, over as Partial<Tx>))).status).toBe(400);
    expect((await notify('DID_RENEW', month('1', now, over as Partial<Tx>))).status).toBe(400);
    expect(await paid(ANA)).toBe(false);
    expect(await rows('apple_transactions')).toBe(0);
  });

  it('refuses an altered purchase, an unsigned one, and a malformed request', async () => {
    const [head, , sig] = signer.sign(month('1', now)).split('.');
    const longer = Buffer.from(JSON.stringify(month('1', now, { expiresDate: now + 999 * DAY }))).toString('base64url');
    expect((await call(ANA, 'POST', '/api/apple/transaction', { signed_transaction: `${head}.${longer}.${sig}` })).status).toBe(400);
    expect((await call(ANA, 'POST', '/api/apple/transaction', {})).status).toBe(400);
    expect((await call(null, 'POST', '/api/apple/transaction', { signed_transaction: 'x' })).status).toBe(401);
    expect((await call(null, 'POST', '/api/apple/purchase-id')).status).toBe(401);
    expect((await call(null, 'POST', '/api/apple/notifications', {})).status).toBe(400);
  });
});

describe('buying', () => {
  it('unlocks sync for the buyer, and only the buyer', async () => {
    expect(await syncs(ANA)).toBe(false);
    const id = await purchaseId(ANA);
    expect(await purchaseId(ANA)).toBe(id);
    expect((await send(ANA, month('1', now, { appAccountToken: id }))).body).toMatchObject({ state: 'stored' });
    expect(await syncs(ANA)).toBe(true);
    expect(await syncs(BEN)).toBe(false);
    now += 31 * DAY;
    expect(await syncs(ANA)).toBe(false);
  });

  it('stores one subscription when the phone and Apple send it at once', async () => {
    const tx = month('1', now, { appAccountToken: await purchaseId(ANA) });
    const all = await Promise.all([send(ANA, tx), send(ANA, tx), notify('SUBSCRIBED', tx)]);
    expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
    expect([await rows('apple_subscriptions'), await rows('apple_transactions')]).toEqual([1, 1]);
  });

  it('belongs to the vault that bought it, even when another vault sends it first', async () => {
    const tx = month('1', now, { appAccountToken: await purchaseId(ANA) });
    expect((await send(BEN, tx)).body).toEqual({ state: 'elsewhere', paid: false });
    expect([await paid(ANA), await paid(BEN)]).toEqual([true, false]);
  });

  it('falls to the sender when the purchase names no vault we know', async () => {
    expect((await send(BEN, month('1', now))).status).toBe(200);
    expect((await send(CAL, month('2', now, { appAccountToken: randomUUID() }))).status).toBe(200);
    expect([await paid(BEN), await paid(CAL)]).toEqual([true, true]);
  });

  it("stores nothing from Apple's message about a vault it does not know, and waits for the phone", async () => {
    expect((await notify('SUBSCRIBED', month('1', now))).status).toBe(200);
    expect(await rows('apple_transactions')).toBe(0);
  });

  it('answers 500 when it cannot store a message, so Apple sends it again', async () => {
    await db.close();
    expect((await notify('SUBSCRIBED', month('1', now))).status).toBe(500);
    db = new PGlite();
  });
});

describe('renewal, refund and grace', () => {
  let id: string;
  let first: Tx;
  let second: Tx;
  beforeEach(async () => {
    id = await purchaseId(ANA);
    first = month('1', now, { appAccountToken: id });
    await send(ANA, first);
    now += 30 * DAY;
    second = month('2', now, { originalTransactionId: '1', appAccountToken: id });
    await notify('DID_RENEW', second, { autoRenewStatus: 1 });
    now += 5 * DAY;
  });

  it('a refund of last month does not end this month', async () => {
    await notify('REFUND', { ...first, signedDate: now, revocationDate: now }, { autoRenewStatus: 1 });
    expect(await paid(ANA)).toBe(true);
    expect(await checkout(ANA)).toBe(409);
  });

  it('a refund of this month ends it, and an older message cannot bring it back', async () => {
    await notify('REFUND', { ...second, signedDate: now, revocationDate: now }, { autoRenewStatus: 0 });
    expect(await paid(ANA)).toBe(false);
    await notify('DID_RENEW', second, { autoRenewStatus: 1 });
    await send(ANA, second);
    expect(await paid(ANA)).toBe(false);
    expect([await checkout(ANA), await buyable(ANA)]).toEqual([200, 200]);
  });

  it('a reversed refund brings the month back', async () => {
    await notify('REFUND', { ...second, signedDate: now, revocationDate: now });
    await notify('REFUND_REVERSED', { ...second, signedDate: now + 1 });
    expect(await paid(ANA)).toBe(true);
  });

  it('does not sell a second subscription to someone refunded while renewal is on', async () => {
    await notify('REFUND', { ...second, signedDate: now, revocationDate: now }, { autoRenewStatus: 1 });
    expect(await paid(ANA)).toBe(false);
    expect([await checkout(ANA), await buyable(ANA)]).toEqual([409, 409]);
    expect((await call(ANA, 'GET', '/api/subscription')).body.apple).toMatchObject({ paid: false, may_bill: true, renews: true, refunded: true });
  });

  it('keeps service through the grace period, even after a fresh copy of the old month', async () => {
    now = second.expiresDate;
    await notify('DID_FAIL_TO_RENEW', { ...second, signedDate: now }, {
      autoRenewStatus: 1,
      isInBillingRetryPeriod: true,
      gracePeriodExpiresDate: now + 16 * DAY,
      expirationIntent: 2,
    });
    now += 10 * DAY;
    await send(ANA, { ...second, signedDate: now });
    expect(await paid(ANA)).toBe(true);
    now += 7 * DAY;
    expect(await paid(ANA)).toBe(false);
  });

  it('holds both sellers back while Apple retries a failed card, then lets go', async () => {
    now = second.expiresDate + 1;
    await notify('DID_FAIL_TO_RENEW', { ...second, signedDate: now }, {
      autoRenewStatus: 1,
      isInBillingRetryPeriod: true,
      expirationIntent: 2,
    });
    now += 40 * DAY;
    expect([await paid(ANA), await checkout(ANA), await buyable(ANA)]).toEqual([false, 409, 409]);
    await notify('EXPIRED', { ...second, signedDate: now }, {
      autoRenewStatus: 0,
      isInBillingRetryPeriod: false,
      expirationIntent: 2,
    });
    expect([await checkout(ANA), await buyable(ANA)]).toEqual([200, 200]);
  });

  it('lets go after 60 days even if Apple never says it ended', async () => {
    now = second.expiresDate + 59 * DAY;
    expect(await checkout(ANA)).toBe(409);
    now += 2 * DAY;
    expect(await checkout(ANA)).toBe(200);
  });
});

describe('refunds of purchases the server never stored', () => {
  it('are remembered without an account, and an older copy never counts as paid', async () => {
    const tx = month('1', now);
    await notify('REFUND', { ...tx, signedDate: now + DAY, revocationDate: now + DAY });
    const kept = (await db.query<{ purchase_id: string | null }>('SELECT purchase_id FROM apple_transactions')).rows;
    expect(kept).toEqual([{ purchase_id: null }]);
    expect((await send(BEN, tx)).body).toEqual({ state: 'refunded', paid: false });
    expect(await paid(BEN)).toBe(false);
    expect([await checkout(BEN), await buyable(BEN)]).toEqual([200, 200]);
  });

  it('are forgotten once the month would have ended', async () => {
    await notify('REFUND', month('1', now, { revocationDate: now }));
    now += 31 * DAY;
    await notify('REFUND', month('2', now, { revocationDate: now }));
    const left = (await db.query<{ transaction_id: string }>('SELECT transaction_id FROM apple_transactions')).rows;
    expect(left).toEqual([{ transaction_id: '2' }]);
  });
});

describe('moving to another vault', () => {
  let tx: Tx;
  beforeEach(async () => {
    tx = month('1', now, { appAccountToken: await purchaseId(ANA) });
    await send(ANA, tx);
  });

  it('asks first, then moves once every 7 days', async () => {
    expect(await send(BEN, tx)).toMatchObject({ status: 409, body: { state: 'elsewhere' } });
    expect(await paid(ANA)).toBe(true);
    expect((await send(BEN, tx, true)).body).toMatchObject({ state: 'moved' });
    expect([await paid(ANA), await paid(BEN)]).toEqual([false, true]);

    now += 6 * DAY;
    expect(await send(CAL, tx, true)).toMatchObject({ status: 409, body: { state: 'moved-recently', retry_at: START + 7 * DAY } });
    now += DAY;
    expect((await send(CAL, tx, true)).body).toMatchObject({ state: 'moved' });
  });

  it('lets the buyer take it back at once, without restarting the wait for anyone else', async () => {
    await send(BEN, tx, true);
    now += DAY;
    expect((await send(ANA, tx)).body).toEqual({ state: 'elsewhere', paid: false });
    expect((await send(ANA, tx, true)).body).toMatchObject({ state: 'moved' });
    expect(await paid(ANA)).toBe(true);
    expect((await send(CAL, tx, true)).body.state).toBe('moved-recently');
    now = START + 7 * DAY;
    expect((await send(CAL, tx, true)).body).toMatchObject({ state: 'moved' });
  });

  it('still says it renews when one of two on a vault was cancelled', async () => {
    const other = month('9', now + 5 * DAY, { appAccountToken: await purchaseId(BEN) });
    await send(BEN, other);
    await notify('DID_CHANGE_RENEWAL_STATUS', tx, { autoRenewStatus: 1 });
    await send(ANA, other, true);
    await notify('DID_CHANGE_RENEWAL_STATUS', other, { autoRenewStatus: 0 });
    expect((await call(ANA, 'GET', '/api/subscription')).body.apple).toMatchObject({ paid: true, renews: true, ends_at: tx.expiresDate });
    await notify('DID_CHANGE_RENEWAL_STATUS', { ...tx, signedDate: now + 1 }, { autoRenewStatus: 0 });
    expect((await call(ANA, 'GET', '/api/subscription')).body.apple).toMatchObject({ paid: true, renews: false });
  });

  it('lets one of two moves at once win', async () => {
    const states = (await Promise.all([send(BEN, tx, true), send(CAL, tx, true)])).map((r) => r.body.state).sort();
    expect(states).toEqual(['moved', 'moved-recently']);
  });
});

describe('test purchases', () => {
  const test = (id: string, over: Partial<Tx> = {}) => month(id, now, { environment: 'Sandbox', ...over });

  it('pay for 7 days from the first one that vault used', async () => {
    const tx = test('1', { appAccountToken: await purchaseId(ANA) });
    await send(ANA, tx);
    now += 6 * DAY;
    expect(await paid(ANA)).toBe(true);
    expect((await send(ANA, test('2'))).body).toEqual({ state: 'stored', paid: true });
    now += 2 * DAY;
    expect(await paid(ANA)).toBe(false);
    expect((await send(ANA, test('3'))).body).toEqual({ state: 'stored', paid: false });

    expect((await send(BEN, tx, true)).body).toMatchObject({ state: 'moved' });
    expect(await paid(BEN)).toBe(true);
    expect((await send(ANA, tx, true)).body).toMatchObject({ state: 'moved' });
    expect(await paid(ANA)).toBe(false);
  });

  it('never block a real purchase', async () => {
    await send(ANA, test('1'));
    expect([await paid(ANA), await checkout(ANA), await buyable(ANA)]).toEqual([true, 200, 200]);
  });
});

describe('two sellers', () => {
  it.each(['active', 'past_due', 'unpaid'])('does not sell in the app while a web subscription is %s', async (status) => {
    await web(ANA, status);
    expect(await call(ANA, 'POST', '/api/apple/purchase-id')).toMatchObject({ status: 409, body: { seller: 'web' } });
  });

  it('answers installed Mac apps in the form they know, and sends Manage billing somewhere useful', async () => {
    await web(ANA, 'canceled');
    const tx = month('1', now);
    await send(ANA, tx);
    const sub = (await call(ANA, 'GET', '/api/subscription')).body;
    expect(sub).toMatchObject({ active: true, status: 'active', current_period_end: tx.expiresDate / 1000 });
    expect(sub.apple).toEqual({ paid: true, may_bill: true, ends_at: tx.expiresDate, renews: null, refunded: false });
    expect((await call(ANA, 'POST', '/api/portal')).body).toEqual({ url: 'https://sync.test/billing/apple' });
    expect((await call(null, 'GET', '/billing/apple')).body).toContain('Apple bills this subscription.');
  });

  it("opens Stripe's page whenever the web subscription has not ended", async () => {
    await send(ANA, month('1', now));
    await web(ANA, 'past_due');
    expect((await call(ANA, 'POST', '/api/portal')).body).toEqual({ url: 'https://portal.test/p' });
    expect((await call(ANA, 'GET', '/api/subscription')).body).toMatchObject({
      active: true,
      status: 'past_due',
      web: { paid: false, may_bill: true },
      apple: { paid: true, may_bill: true },
    });
  });

  it('keeps today\'s answers for someone who never used Apple', async () => {
    expect((await call(ANA, 'POST', '/api/portal')).status).toBe(404);
    await web(BEN, 'canceled');
    expect((await call(BEN, 'POST', '/api/portal')).body).toEqual({ url: 'https://portal.test/p' });
    expect((await call(BEN, 'GET', '/api/subscription')).body).toMatchObject({ active: false, status: 'canceled' });
  });
});

describe('configuration', () => {
  const set = { APPLE_APP_ID: '1', APPLE_BUNDLE_ID: 'b', APPLE_PRODUCT_ID: 'p' };
  it('is off when nothing is set, and refuses to start when part is', () => {
    expect(appleBillingFromEnv('postgres://x', {})).toBeNull();
    for (const missing of Object.keys(set)) {
      expect(() => appleBillingFromEnv('postgres://x', { ...set, [missing]: undefined })).toThrow(/Incomplete/);
    }
    expect(() => appleBillingFromEnv(null, set)).toThrow(/Incomplete/);
    expect(() => appleBillingFromEnv('postgres://x', { ...set, APPLE_APP_ID: 'abc' })).toThrow(/Incomplete/);
  });

  it('answers 404 on every route when it is off', async () => {
    const off = createSyncServer(new InMemoryStorage(), null);
    await new Promise<void>((resolve) => off.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(off.address() as AddressInfo).port}`;
    for (const route of ['purchase-id', 'transaction', 'notifications']) {
      const res = await fetch(`${url}/api/apple/${route}`, { method: 'POST', headers: { authorization: `Bearer ${ANA}` }, body: '{}' });
      expect(res.status).toBe(404);
    }
    await new Promise<void>((resolve) => off.close(() => resolve()));
  });
});
