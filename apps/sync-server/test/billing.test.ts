import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { handleSync, type SyncRequest } from '../src/handler.js';
import { InMemoryStorage } from '../src/storage.js';
import {
  AlreadySubscribedError,
  CustomerMissingError,
  WebhookSignatureError,
  billingFromEnv,
  createCheckout,
  handleWebhook,
  subscriptionActive,
  type StripeGateway,
  type SubscriptionInfo,
} from '../src/billing.js';

const NOW = Date.now();
const nowSec = Math.floor(NOW / 1000);
const TOKEN = 'a'.repeat(64);
const HASH = createHash('sha256').update(TOKEN, 'utf8').digest('hex');

function fakeVaultBlob(size = 200): Buffer {
  const b = Buffer.alloc(size, 0xaa);
  Buffer.from('NKV1', 'ascii').copy(b, 0);
  return b;
}

/** A fake Stripe: verifyWebhook parses the body as the event when signature is 'good'. */
function fakeGateway(subInfo: SubscriptionInfo = { status: 'active', currentPeriodEnd: nowSec + 3600 }): StripeGateway {
  return {
    async createCheckoutSession(a) {
      return { url: `https://checkout.test/${a.clientReferenceId}` };
    },
    async createPortalSession(a) {
      return { url: `https://portal.test/${a.customerId}` };
    },
    async retrieveSubscription() {
      return subInfo;
    },
    async listOpenSubscriptions() {
      return [];
    },
    async subscriptionOwner() {
      return { tokenHash: null, customerId: null };
    },
    verifyWebhook(rawBody, signature) {
      if (signature !== 'good') throw new Error('bad signature');
      return JSON.parse(rawBody.toString('utf8'));
    },
  };
}

describe('subscriptionActive', () => {
  it('is false with no subscription', async () => {
    expect(await subscriptionActive(HASH, new InMemoryStorage(), NOW)).toBe(false);
  });

  it('is true for active/trialing with a future period end, false otherwise', async () => {
    const cases: Array<[string, number, boolean]> = [
      ['active', nowSec + 3600, true],
      ['trialing', nowSec + 3600, true],
      ['active', nowSec - 3600, false], // expired
      ['canceled', nowSec + 3600, false],
      ['past_due', nowSec + 3600, false],
    ];
    for (const [status, periodEnd, expected] of cases) {
      const s = new InMemoryStorage();
      await s.upsertSubscription({
        tokenHash: HASH,
        stripeCustomerId: 'cus_1',
        stripeSubscriptionId: 'sub_1',
        status,
        currentPeriodEnd: periodEnd,
      });
      expect(await subscriptionActive(HASH, s, NOW), `${status} @ ${periodEnd}`).toBe(expected);
    }
  });
});

describe('gate: allowlist OR active subscription', () => {
  function put(): SyncRequest {
    return { method: 'PUT', path: '/api/blob', token: TOKEN, baseVersion: 0, body: fakeVaultBlob() };
  }
  const check = (s: InMemoryStorage) => (h: string) => subscriptionActive(h, s, NOW);

  it('402s an unsubscribed, non-allowlisted account', async () => {
    const s = new InMemoryStorage();
    const res = await handleSync(put(), s, { subscriptionActive: check(s) });
    expect(res.status).toBe(402);
    expect((res.body as { subscribe?: boolean }).subscribe).toBe(true);
  });

  it('allows once a subscription is active', async () => {
    const s = new InMemoryStorage();
    await s.upsertSubscription({
      tokenHash: HASH,
      stripeCustomerId: 'cus_1',
      stripeSubscriptionId: 'sub_1',
      status: 'active',
      currentPeriodEnd: nowSec + 3600,
    });
    const res = await handleSync(put(), s, { subscriptionActive: check(s) });
    expect(res.status).toBe(200);
  });

  it('lets an allowlisted account sync free even with billing on and no subscription', async () => {
    const s = new InMemoryStorage();
    const res = await handleSync(put(), s, {
      allowedTokenHashes: new Set([HASH]),
      subscriptionActive: check(s),
    });
    expect(res.status).toBe(200);
  });
});

describe('handleWebhook', () => {
  it('checkout.session.completed upserts a subscription keyed by the token hash', async () => {
    const s = new InMemoryStorage();
    const gw = fakeGateway({ status: 'active', currentPeriodEnd: nowSec + 3600 });
    const event = Buffer.from(
      JSON.stringify({
        type: 'checkout.session.completed',
        object: { client_reference_id: HASH, customer: 'cus_9', subscription: 'sub_9' },
      }),
    );
    const out = await handleWebhook(event, 'good', gw, s);
    expect(out.handled).toBe(true);
    const sub = await s.getSubscription(HASH);
    expect(sub).toMatchObject({ tokenHash: HASH, stripeCustomerId: 'cus_9', stripeSubscriptionId: 'sub_9', status: 'active' });
    // The account can now sync.
    expect(await subscriptionActive(HASH, s, NOW)).toBe(true);
  });

  it('customer.subscription.deleted flips the account inactive', async () => {
    const s = new InMemoryStorage();
    await s.upsertSubscription({
      tokenHash: HASH,
      stripeCustomerId: 'cus_9',
      stripeSubscriptionId: 'sub_9',
      status: 'active',
      currentPeriodEnd: nowSec + 3600,
    });
    const gw = fakeGateway();
    const event = Buffer.from(
      JSON.stringify({
        type: 'customer.subscription.deleted',
        object: { id: 'sub_9', status: 'canceled', current_period_end: nowSec + 3600 },
      }),
    );
    await handleWebhook(event, 'good', gw, s);
    expect(await subscriptionActive(HASH, s, NOW)).toBe(false);
  });

  it('handles the NEWER API shape: current_period_end under items.data[] (subscription.updated)', async () => {
    const s = new InMemoryStorage();
    await s.upsertSubscription({
      tokenHash: HASH,
      stripeCustomerId: 'cus_9',
      stripeSubscriptionId: 'sub_9',
      status: 'active',
      currentPeriodEnd: nowSec + 3600,
    });
    const gw = fakeGateway({ status: 'past_due', currentPeriodEnd: nowSec + 7200 });
    // Newer Stripe API versions: no top-level current_period_end.
    const event = Buffer.from(
      JSON.stringify({
        type: 'customer.subscription.updated',
        object: {
          id: 'sub_9',
          status: 'past_due',
          items: { data: [{ current_period_end: nowSec + 7200 }] },
        },
      }),
    );
    const out = await handleWebhook(event, 'good', gw, s);
    expect(out.handled).toBe(true);
    const sub = await s.getSubscription(HASH);
    expect(sub).toMatchObject({ status: 'past_due', currentPeriodEnd: nowSec + 7200 });
  });

  it('NEVER ignores a deleted event for a missing period — canceled means blocked (live-test regression)', async () => {
    const s = new InMemoryStorage();
    await s.upsertSubscription({
      tokenHash: HASH,
      stripeCustomerId: 'cus_9',
      stripeSubscriptionId: 'sub_9',
      status: 'active',
      currentPeriodEnd: nowSec + 3600,
    });
    const gw = fakeGateway();
    // A deleted event with NO period field in either shape (worst case).
    const event = Buffer.from(
      JSON.stringify({
        type: 'customer.subscription.deleted',
        object: { id: 'sub_9', status: 'canceled' },
      }),
    );
    const out = await handleWebhook(event, 'good', gw, s);
    expect(out.handled).toBe(true);
    expect(await subscriptionActive(HASH, s, NOW)).toBe(false);
  });

  it('subscription.updated writes Stripe\'s current state, not a stale payload (review H1)', async () => {
    const s = new InMemoryStorage();
    await s.upsertSubscription({
      tokenHash: HASH,
      stripeCustomerId: 'cus_9',
      stripeSubscriptionId: 'sub_9',
      status: 'active',
      currentPeriodEnd: nowSec + 3600,
    });
    // A late retry of an old event: says incomplete with a period already past.
    const gw = fakeGateway({ status: 'active', currentPeriodEnd: nowSec + 3600 });
    const stale = Buffer.from(
      JSON.stringify({
        type: 'customer.subscription.updated',
        object: { id: 'sub_9', status: 'incomplete', current_period_end: nowSec - 3600 },
      }),
    );
    await handleWebhook(stale, 'good', gw, s);
    expect(await s.getSubscription(HASH)).toMatchObject({ status: 'active', currentPeriodEnd: nowSec + 3600 });
    expect(await subscriptionActive(HASH, s, NOW)).toBe(true);
  });

  it('a stale "active" payload cannot reopen an account Stripe has as past_due (review H1)', async () => {
    const s = new InMemoryStorage();
    await s.upsertSubscription({
      tokenHash: HASH,
      stripeCustomerId: 'cus_9',
      stripeSubscriptionId: 'sub_9',
      status: 'past_due',
      currentPeriodEnd: nowSec + 3600,
    });
    const gw = fakeGateway({ status: 'past_due', currentPeriodEnd: nowSec + 3600 });
    const stale = Buffer.from(
      JSON.stringify({
        type: 'customer.subscription.updated',
        object: { id: 'sub_9', status: 'active', current_period_end: nowSec + 3600 },
      }),
    );
    await handleWebhook(stale, 'good', gw, s);
    expect(await subscriptionActive(HASH, s, NOW)).toBe(false);
  });

  it('subscription.updated fails (so Stripe retries) when Stripe cannot be reached, and writes nothing', async () => {
    const s = new InMemoryStorage();
    await s.upsertSubscription({
      tokenHash: HASH,
      stripeCustomerId: 'cus_9',
      stripeSubscriptionId: 'sub_9',
      status: 'active',
      currentPeriodEnd: nowSec + 3600,
    });
    const gw: StripeGateway = {
      ...fakeGateway(),
      async retrieveSubscription() {
        throw new Error('network');
      },
    };
    const event = Buffer.from(
      JSON.stringify({ type: 'customer.subscription.updated', object: { id: 'sub_9', status: 'canceled' } }),
    );
    await expect(handleWebhook(event, 'good', gw, s)).rejects.toThrow();
    expect(await s.getSubscription(HASH)).toMatchObject({ status: 'active' });
  });

  it('an update that lands after a deletion cannot revive the subscription (review F2)', async () => {
    const s = new InMemoryStorage();
    await s.upsertSubscription({
      tokenHash: HASH,
      stripeCustomerId: 'cus_9',
      stripeSubscriptionId: 'sub_9',
      status: 'active',
      currentPeriodEnd: nowSec + 3600,
    });
    const deleted = Buffer.from(
      JSON.stringify({ type: 'customer.subscription.deleted', object: { id: 'sub_9', status: 'canceled' } }),
    );
    await handleWebhook(deleted, 'good', fakeGateway(), s);
    // The update's fetch saw the subscription before the cancellation.
    const late = Buffer.from(
      JSON.stringify({ type: 'customer.subscription.updated', object: { id: 'sub_9', status: 'active' } }),
    );
    await handleWebhook(late, 'good', fakeGateway({ status: 'active', currentPeriodEnd: nowSec + 3600 }), s);
    expect(await s.getSubscription(HASH)).toMatchObject({ status: 'canceled' });
    expect(await subscriptionActive(HASH, s, NOW)).toBe(false);
  });

  it('a late completion for an old, ended subscription does not replace the live one (review F5)', async () => {
    const s = new InMemoryStorage();
    await s.upsertSubscription({
      tokenHash: HASH,
      stripeCustomerId: 'cus_9',
      stripeSubscriptionId: 'sub_new',
      status: 'active',
      currentPeriodEnd: nowSec + 3600,
    });
    const old = Buffer.from(
      JSON.stringify({
        type: 'checkout.session.completed',
        object: { client_reference_id: HASH, customer: 'cus_9', subscription: 'sub_old' },
      }),
    );
    const stripe: StripeGateway = {
      ...fakeGateway(),
      retrieveSubscription: async (id) => ({ status: id === 'sub_new' ? 'active' : 'canceled', currentPeriodEnd: nowSec + 3600 }),
    };
    await handleWebhook(old, 'good', stripe, s);
    expect(await s.getSubscription(HASH)).toMatchObject({ stripeSubscriptionId: 'sub_new', status: 'active' });
  });

  it('rejects a forged event (bad signature)', async () => {
    const s = new InMemoryStorage();
    const gw = fakeGateway();
    const event = Buffer.from(JSON.stringify({ type: 'checkout.session.completed', object: {} }));
    await expect(handleWebhook(event, 'FORGED', gw, s)).rejects.toBeInstanceOf(WebhookSignatureError);
    // Nothing was written.
    expect(await s.getSubscription(HASH)).toBeNull();
  });

  it('stores NO email or card — only the token hash + Stripe ids + status', async () => {
    const s = new InMemoryStorage();
    const gw = fakeGateway();
    const event = Buffer.from(
      JSON.stringify({
        type: 'checkout.session.completed',
        object: {
          client_reference_id: HASH,
          customer: 'cus_9',
          subscription: 'sub_9',
          customer_email: 'jay@example.com', // present on the event; must NOT be stored
        },
      }),
    );
    await handleWebhook(event, 'good', gw, s);
    const sub = await s.getSubscription(HASH);
    expect(JSON.stringify(sub)).not.toContain('example.com');
    expect(Object.keys(sub!)).toEqual(
      expect.arrayContaining(['tokenHash', 'stripeCustomerId', 'stripeSubscriptionId', 'status', 'currentPeriodEnd']),
    );
    expect(JSON.stringify(sub)).not.toMatch(/email|card|number/i);
  });
});

describe('billingFromEnv — fail closed on partial config (M-1)', () => {
  const full = {
    STRIPE_SECRET_KEY: 'sk_test_x',
    STRIPE_WEBHOOK_SECRET: 'whsec_x',
    STRIPE_PRICE_ID: 'price_x',
    PUBLIC_BASE_URL: 'https://nk.test/',
  };

  it('returns null when NO Stripe env is set (self-host / open)', () => {
    expect(billingFromEnv({})).toBeNull();
  });

  it('THROWS when only some Stripe env is set (never silently disable the paywall)', () => {
    expect(() => billingFromEnv({ STRIPE_SECRET_KEY: 'sk_test_x' })).toThrow(/Incomplete Stripe/i);
    const { PUBLIC_BASE_URL: _omit, ...missingOne } = full;
    expect(() => billingFromEnv(missingOne)).toThrow(/Incomplete Stripe/i);
  });

  it('returns billing deps when all four are set, trimming a trailing slash', () => {
    const deps = billingFromEnv(full);
    expect(deps).not.toBeNull();
    expect(deps!.config).toEqual({ priceId: 'price_x', publicBaseUrl: 'https://nk.test' });
  });
});

describe('createCheckout', () => {
  it('passes the token hash as client_reference_id (the account key, not a secret)', async () => {
    const gw = fakeGateway();
    const { url } = await createCheckout(HASH, new InMemoryStorage(), gw, { priceId: 'price_1', publicBaseUrl: 'https://x' });
    expect(url).toContain(HASH);
  });

  const config = { priceId: 'price_1', publicBaseUrl: 'https://x' };
  function recordingGateway() {
    const calls: Array<{ customerId?: string }> = [];
    const gw: StripeGateway = {
      ...fakeGateway(),
      async createCheckoutSession(a) {
        calls.push({ customerId: a.customerId });
        return { url: 'https://checkout.test/s' };
      },
    };
    return { gw, calls };
  }
  async function withRow(status: string): Promise<InMemoryStorage> {
    const s = new InMemoryStorage();
    await s.upsertSubscription({
      tokenHash: HASH,
      stripeCustomerId: 'cus_9',
      stripeSubscriptionId: 'sub_9',
      status,
      currentPeriodEnd: nowSec + 3600,
    });
    return s;
  }

  it('refuses a second checkout while a subscription is not ended, so nobody pays twice (review H2)', async () => {
    for (const status of ['active', 'trialing', 'past_due', 'unpaid', 'paused']) {
      const { gw, calls } = recordingGateway();
      await expect(createCheckout(HASH, await withRow(status), gw, config), status).rejects.toBeInstanceOf(
        AlreadySubscribedError,
      );
      expect(calls, status).toHaveLength(0);
    }
  });

  it('lets an ended or never-paid subscription start again on the same Stripe customer', async () => {
    for (const status of ['canceled', 'incomplete_expired', 'incomplete']) {
      const { gw, calls } = recordingGateway();
      await createCheckout(HASH, await withRow(status), gw, config);
      expect(calls, status).toEqual([{ customerId: 'cus_9' }]);
    }
  });

  it('a customer deleted in Stripe does not lock the account out: checkout retries without it', async () => {
    const calls: Array<string | undefined> = [];
    const gw: StripeGateway = {
      ...fakeGateway(),
      async createCheckoutSession(a) {
        calls.push(a.customerId);
        if (a.customerId) throw new CustomerMissingError();
        return { url: 'https://checkout.test/fresh' };
      },
    };
    const { url } = await createCheckout(HASH, await withRow('canceled'), gw, config);
    expect(url).toBe('https://checkout.test/fresh');
    expect(calls).toEqual(['cus_9', undefined]);
  });

  it('a first checkout names no customer, so Stripe creates one', async () => {
    const { gw, calls } = recordingGateway();
    await createCheckout(HASH, new InMemoryStorage(), gw, config);
    expect(calls).toEqual([{ customerId: undefined }]);
  });
});
