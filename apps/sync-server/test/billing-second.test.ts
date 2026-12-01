import { PGlite } from '@electric-sql/pglite';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleWebhook, subscriptionActive, type OpenSubscription, type StripeGateway } from '../src/billing.js';
import { NeonStorage } from '../src/neon-storage.js';
import { InMemoryStorage, type Storage } from '../src/storage.js';

const HASH = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const LATER = Math.floor(Date.now() / 1000) + 3600;

type Sub = OpenSubscription;
const sub = (id: string, over: Partial<Sub> = {}): Sub => ({
  id,
  customerId: `cus_${id}`,
  tokenHash: HASH,
  status: 'active',
  currentPeriodEnd: LATER,
  ...over,
});

/** A fake Stripe holding these subscriptions; `down` makes its listing fail. */
function stripe(subs: Sub[]): StripeGateway & { down: boolean; subs: Sub[] } {
  const find = (id: string): Sub => {
    const s = fake.subs.find((x) => x.id === id);
    if (!s) throw new Error(`no such subscription ${id}`);
    return s;
  };
  const fake = {
    down: false,
    subs,
    createCheckoutSession: async () => ({ url: 'https://checkout.test' }),
    createPortalSession: async () => ({ url: 'https://portal.test' }),
    retrieveSubscription: async (id: string) => {
      const s = find(id);
      return { status: s.status, currentPeriodEnd: s.currentPeriodEnd };
    },
    listOpenSubscriptions: async () => {
      if (fake.down) throw new Error('stripe unreachable');
      return fake.subs.filter((s) => ['active', 'trialing', 'past_due'].includes(s.status));
    },
    subscriptionOwner: async (id: string) => {
      const s = find(id);
      return { tokenHash: s.tokenHash, customerId: s.customerId };
    },
    verifyWebhook: (raw: Buffer) => JSON.parse(raw.toString('utf8')) as { type: string; object: Record<string, unknown> },
  };
  return fake;
}

function pgliteAsNeon(db: PGlite): NeonQueryFunction<false, false> {
  return ((strings: TemplateStringsArray | string, ...values: unknown[]) => {
    if (typeof strings === 'string') return db.query(strings).then((r) => r.rows);
    let text = strings[0] ?? '';
    for (let i = 0; i < values.length; i++) text += `$${i + 1}${strings[i + 1] ?? ''}`;
    return db.query(text, values).then((r) => r.rows);
  }) as unknown as NeonQueryFunction<false, false>;
}

describe.each(['memory', 'postgres'])('two subscriptions on one account (%s)', (kind) => {
  let storage: Storage;
  let db: PGlite | null = null;
  beforeEach(() => {
    db = kind === 'postgres' ? new PGlite() : null;
    storage = db ? new NeonStorage(pgliteAsNeon(db)) : new InMemoryStorage();
  });
  afterEach(async () => {
    await db?.close();
  });

  const send = (g: StripeGateway, type: string, object: Record<string, unknown>) =>
    handleWebhook(Buffer.from(JSON.stringify({ type, object })), 'good', g, storage);
  const paid = (g: StripeGateway, s: Sub) =>
    send(g, 'checkout.session.completed', {
      client_reference_id: s.tokenHash,
      customer: s.customerId,
      subscription: s.id,
    });
  const deleted = (g: StripeGateway, id: string) =>
    send(g, 'customer.subscription.deleted', { id, status: 'canceled', current_period_end: LATER });
  const cancel = (g: { subs: Sub[] }, id: string) => {
    g.subs = g.subs.map((s) => (s.id === id ? { ...s, status: 'canceled' } : s));
  };
  const stored = async (hash = HASH) => {
    const r = await storage.getSubscription(hash);
    return r && [r.stripeSubscriptionId, r.stripeCustomerId, r.status];
  };

  it('keeps syncing on the other one when the stored one is cancelled', async () => {
    const [a, b] = [sub('a'), sub('b')];
    const g = stripe([a, b]);
    await paid(g, a);
    await paid(g, b);
    cancel(g, 'b');
    await deleted(g, 'b');
    expect(await stored()).toEqual(['a', 'cus_a', 'active']);
    expect(await subscriptionActive(HASH, storage, Date.now())).toBe(true);
    cancel(g, 'a');
    await deleted(g, 'a');
    expect(await stored()).toEqual(['a', 'cus_a', 'canceled']);
    expect(await subscriptionActive(HASH, storage, Date.now())).toBe(false);
  });

  it('does the same when the end arrives as an update', async () => {
    const [a, b] = [sub('a'), sub('b')];
    const g = stripe([a, b]);
    await paid(g, a);
    await paid(g, b);
    cancel(g, 'b');
    await send(g, 'customer.subscription.updated', { id: 'b' });
    expect(await stored()).toEqual(['a', 'cus_a', 'active']);
  });

  it('never takes another account’s subscription, or one with no account', async () => {
    const b = sub('b');
    const g = stripe([b, sub('x', { tokenHash: OTHER }), sub('y', { tokenHash: null })]);
    await paid(g, b);
    cancel(g, 'b');
    await deleted(g, 'b');
    expect(await stored()).toEqual(['b', 'cus_b', 'canceled']);
    expect(await stored(OTHER)).toBeNull();
  });

  it('prefers a paid one over a past-due one, then the longest paid', async () => {
    const b = sub('b');
    const g = stripe([
      b,
      sub('late', { status: 'past_due', currentPeriodEnd: LATER + 900 }),
      sub('short'),
      sub('long', { currentPeriodEnd: LATER + 500 }),
    ]);
    await paid(g, b);
    cancel(g, 'b');
    await deleted(g, 'b');
    expect(await stored()).toEqual(['long', 'cus_long', 'active']);
  });

  it('fails closed while Stripe cannot answer, and the retry recovers', async () => {
    const [a, b] = [sub('a'), sub('b')];
    const g = stripe([a, b]);
    await paid(g, a);
    await paid(g, b);
    cancel(g, 'b');
    g.down = true;
    await expect(deleted(g, 'b')).rejects.toThrow('stripe unreachable');
    expect(await stored()).toEqual(['b', 'cus_b', 'canceled']);
    g.down = false;
    await deleted(g, 'b');
    expect(await stored()).toEqual(['a', 'cus_a', 'active']);
    await deleted(g, 'b');
    expect(await stored()).toEqual(['a', 'cus_a', 'active']);
  });

  it('does not bring back one that ends while Stripe is being asked', async () => {
    const [a, b] = [sub('a'), sub('b')];
    const g = stripe([a, b]);
    await paid(g, a);
    await paid(g, b);
    cancel(g, 'b');
    const list = g.listOpenSubscriptions;
    g.listOpenSubscriptions = async () => {
      const found = await list();
      g.listOpenSubscriptions = list;
      cancel(g, 'a');
      await deleted(g, 'a');
      return found;
    };
    await deleted(g, 'b');
    expect((await stored())?.[2]).toBe('canceled');
    expect(await subscriptionActive(HASH, storage, Date.now())).toBe(false);
  });

  it('a failed re-read after the switch is made good by the retry', async () => {
    const [a, b] = [sub('a'), sub('b')];
    const g = stripe([a, b]);
    await paid(g, a);
    await paid(g, b);
    cancel(g, 'b');
    const read = g.retrieveSubscription;
    g.retrieveSubscription = async () => {
      throw new Error('stripe unreachable');
    };
    await expect(deleted(g, 'b')).rejects.toThrow('stripe unreachable');
    expect((await stored())?.[0]).toBe('a');
    cancel(g, 'a');
    g.retrieveSubscription = read;
    await deleted(g, 'b');
    expect(await stored()).toEqual(['a', 'cus_a', 'canceled']);
  });

  it('finds the owner of one whose subscription does not name it', async () => {
    const [a, b] = [sub('a'), sub('b')];
    const g = stripe([a, b]);
    const list = g.listOpenSubscriptions;
    g.listOpenSubscriptions = async () => (await list()).map((s) => ({ ...s, tokenHash: null }));
    await paid(g, a);
    await paid(g, b);
    cancel(g, 'b');
    await deleted(g, 'b');
    expect(await stored()).toEqual(['a', 'cus_a', 'active']);
  });

  it('recovers when the end of the stored one was never delivered', async () => {
    const [a, b] = [sub('a'), sub('b')];
    const g = stripe([a, b]);
    await paid(g, a);
    await paid(g, b);
    cancel(g, 'b');
    await send(g, 'customer.subscription.updated', { id: 'a' });
    expect(await stored()).toEqual(['a', 'cus_a', 'active']);
  });

  it('a checkout whose subscription ends while it is stored is not left active', async () => {
    const a = sub('a');
    const g = stripe([a]);
    const read = g.retrieveSubscription;
    g.retrieveSubscription = async (id) => {
      const info = await read(id);
      g.retrieveSubscription = read;
      cancel(g, 'a');
      await deleted(g, 'a');
      return info;
    };
    await paid(g, a);
    expect(await stored()).toEqual(['a', 'cus_a', 'canceled']);
  });

  it('takes a row only when it names the ended one, or when there is none', async () => {
    const row = (id: string, status = 'active') => ({
      tokenHash: HASH,
      stripeCustomerId: `cus_${id}`,
      stripeSubscriptionId: id,
      status,
      currentPeriodEnd: LATER,
    });
    await storage.adoptSubscription('b', row('a'));
    expect(await stored()).toBeNull();
    await storage.adoptSubscription(null, row('b'));
    await storage.adoptSubscription(null, row('a'));
    await storage.adoptSubscription('b', row('a'));
    expect(await stored()).toEqual(['b', 'cus_b', 'active']);
    await storage.updateSubscriptionByStripeId('b', 'canceled', LATER);
    await storage.adoptSubscription('c', row('a'));
    expect(await stored()).toEqual(['b', 'cus_b', 'canceled']);
    await storage.adoptSubscription('b', row('a'));
    expect(await stored()).toEqual(['a', 'cus_a', 'active']);
  });

  it('stores a live subscription no row names, and nothing over a live row', async () => {
    const [a, b] = [sub('a'), sub('b')];
    const g = stripe([a, b]);
    await send(g, 'customer.subscription.updated', { id: 'a' });
    expect(await stored()).toEqual(['a', 'cus_a', 'active']);
    await send(g, 'customer.subscription.updated', { id: 'b' });
    expect(await stored()).toEqual(['a', 'cus_a', 'active']);
  });

  it('a live update takes a row that has ended, and an ended one cannot come back', async () => {
    const [a, b] = [sub('a'), sub('b')];
    const g = stripe([b]);
    await paid(g, b);
    cancel(g, 'b');
    await deleted(g, 'b');
    g.subs = [...g.subs, a];
    await send(g, 'customer.subscription.updated', { id: 'a' });
    expect(await stored()).toEqual(['a', 'cus_a', 'active']);
    await send(g, 'customer.subscription.updated', { id: 'b' });
    expect(await stored()).toEqual(['a', 'cus_a', 'active']);
  });
});
