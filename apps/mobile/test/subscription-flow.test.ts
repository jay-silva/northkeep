import { describe, expect, it } from 'vitest';
import {
  SUBSCRIPTION_PRODUCT_ID,
  deliver,
  deletedMessage,
  loadSubscription,
  restore,
  resultMessage,
  sendOwned,
  subscribe,
  viewMessage,
  type PurchaseOutcome,
  type ServerPort,
  type ServerReply,
  type StorePort,
  type StoreTransaction,
} from '../src/lib/subscription-flow.js';

/** ADR 0110 on the phone: what is offered, and that a paid purchase is never lost or bought twice. */

const ID = '6f0d0f2e-3a0b-4f7a-9f0e-5b1c2d3e4f50';

function world(options: {
  replies?: Record<string, ServerReply | Error | Array<ServerReply | Error>>;
  owned?: StoreTransaction[];
  buys?: PurchaseOutcome;
  price?: string | null;
}) {
  const log: string[] = [];
  const server: ServerPort = async (method, path, body) => {
    const sent = body as { move?: boolean; signed_transaction?: string } | undefined;
    log.push(`${method} ${path}${sent?.signed_transaction ? ` ${sent.signed_transaction}` : ''}${sent?.move ? ' move' : ''}`);
    const next = options.replies?.[path];
    const reply = Array.isArray(next) ? next.shift() : next;
    if (reply instanceof Error) throw reply;
    return reply ?? { status: 404, body: {} };
  };
  const store: StorePort = {
    product: async () => (options.price === null ? null : { name: 'NorthKeep', price: options.price ?? '$10.00' }),
    purchase: async (id, purchaseId) => {
      log.push(`buy ${id} ${purchaseId}`);
      return options.buys ?? { state: 'bought', id: 't1', signed: 'jws1' };
    },
    owned: async () => options.owned ?? [],
    finish: async (id) => void log.push(`finish ${id}`),
    restore: async () => void log.push('ask Apple'),
    manage: async () => {},
    onTransaction: () => () => {},
  };
  return { server, store, log };
}

const ok = (body: Record<string, unknown>): ServerReply => ({ status: 200, body });
const none = { paid: false, may_bill: false };
const status = (apple: object, web: object = none, extra: object = {}): ServerReply =>
  ok({ active: false, status: null, web, apple: { ends_at: null, renews: null, ...none, ...apple }, ...extra });
const view = (reply: ServerReply, price?: string | null) => {
  const w = world({ replies: { '/api/subscription': reply }, price });
  return loadSubscription(w.server, w.store);
};

describe('what the screen offers', () => {
  it('sells only when neither seller is billing, at the App Store price', async () => {
    const sale = await view(status({}), '9,99 €');
    expect(sale).toEqual({ kind: 'for-sale', price: '9,99 €', before: false });
    expect(viewMessage(sale)).toBe('9,99 € a month. It renews every month until you cancel.');
  });

  it.each([
    ['web paid', status({}, { paid: true, may_bill: true }), 'web'],
    ['web payment failing', status({}, { paid: false, may_bill: true }), 'web'],
    ['Apple paid', status({ paid: true, may_bill: true }), 'apple'],
    ['Apple payment failing', status({ may_bill: true }), 'apple'],
    ['a test purchase', status({ paid: true }), 'apple'],
    ['both', status({ paid: true, may_bill: true }, { paid: true, may_bill: true }), 'both'],
    ['a server that does not sell', { status: 404, body: {} }, 'unavailable'],
    ['an older server, paid on the web', ok({ active: true, status: 'active' }), 'web'],
    ['an older server, not paid', ok({ active: false, status: null }), 'unavailable'],
  ] as const)('%s: offers nothing to buy', async (_name, reply, kind) => {
    expect((await view(reply)).kind).toBe(kind);
  });

  it('tells a vault on the free list it needs no subscription', async () => {
    expect(viewMessage(await view({ status: 404, body: {} }))).toBe(
      'This vault does not need a subscription on this sync server.',
    );
  });

  it('offers nothing when the server fails or the App Store is silent', async () => {
    await expect(view({ status: 500, body: {} })).rejects.toThrow('500');
    expect(await view(status({}), null)).toMatchObject({ kind: 'for-sale', price: null });
    const w = world({ replies: { '/api/subscription': status({}) } });
    const none = await loadSubscription(w.server, null);
    expect(none).toEqual({ kind: 'unavailable', free: false });
    expect(viewMessage(none)).toBe('There is nothing to buy here for this vault.');
  });

  it('never names a web price, a site or a link', async () => {
    const all = [
      await view(status({}, { paid: true, may_bill: true })),
      await view(status({}, { paid: false, may_bill: true })),
      await view(status({ paid: true, may_bill: true }, { paid: true, may_bill: true })),
    ].map(viewMessage);
    for (const text of all) expect(text).not.toMatch(/\$|https?:|www\.|\.ai\b|[—–]/);
  });
});

describe('a purchase that does not pay (review of ADR 0110)', () => {
  const old = { id: 't0', signed: 'old' };
  const stale = ok({ state: 'stored', paid: false });

  it('never says active, and still lets the person buy', async () => {
    const w = world({
      owned: [old],
      replies: { '/api/apple/purchase-id': ok({ purchase_id: ID }), '/api/apple/transaction': [stale, ok({ state: 'stored', paid: true })] },
    });
    expect(await subscribe(w.server, w.store)).toEqual({ kind: 'done' });
    expect(w.log).toContain(`buy ${SUBSCRIPTION_PRODUCT_ID} ${ID}`);
    const r = world({ owned: [old], replies: { '/api/apple/transaction': stale } });
    const result = await restore(r.server, r.store, false);
    expect(result).toEqual({ kind: 'not-paying' });
    expect(resultMessage(result)).not.toMatch(/is active/);
  });

  it('tells someone refunded about the refund, not about their card', async () => {
    const text = viewMessage(await view(status({ may_bill: true, renews: true, refunded: true })));
    expect(text).toContain('Apple refunded your last payment');
    expect(text).toContain('still set to renew');
    expect(viewMessage(await view(status({ may_bill: true, renews: true })))).toContain('could not collect');
  });

  it('claims a refunded subscription will renew only when Apple said so', async () => {
    const text = async (renews: boolean | null) => viewMessage(await view(status({ may_bill: true, renews, refunded: true })));
    expect(await text(true)).toContain('still set to renew');
    expect(await text(false)).toContain('It will not renew.');
    expect(await text(null)).toContain('Check with Apple whether it will renew.');
  });

  it('does not ask someone to cancel Apple again after they did', async () => {
    const endsAt = Date.UTC(2027, 0, 12, 12);
    const text = async (renews: boolean, webPaid: boolean) =>
      viewMessage(await view(status({ paid: true, may_bill: true, renews, ends_at: endsAt }, { paid: webPaid, may_bill: true })));
    expect(await text(true, true)).toContain('Two subscriptions are billing you');
    expect(await text(false, true)).toMatch(/^Your Apple subscription ends on .*2027\. Your other subscription keeps this vault syncing\./);
    expect(await text(false, false)).toContain('There is a problem with the payment for your other one.');
  });
});

describe('after the hosted data is deleted', () => {
  it('tells a paying person to cancel, and never that the subscription is fine', async () => {
    const text = async (apple: object, web?: object) => deletedMessage(await view(status(apple, web)));
    const paid = { paid: true, may_bill: true };
    expect(await text({ ...paid, renews: true })).toContain('Cancel it with Apple, or you will keep being charged.');
    expect(await text({ ...paid, renews: false })).toContain('It will not renew.');
    expect(await text({}, paid)).toContain('Cancel it in NorthKeep on your Mac.');
    expect(await text(paid, paid)).toContain('Cancel the Apple one below and the other in NorthKeep on your Mac.');
    expect(await text({ ...paid, renews: false }, paid)).toContain('The Apple one will not renew. Cancel the other in NorthKeep on your Mac.');
    expect(await text({})).toBe('You deleted the hosted data for this vault, so there is nothing to subscribe to.');
  });
});

describe('buying', () => {
  const buyable = { '/api/apple/purchase-id': ok({ purchase_id: ID }) };

  it('tells Apple it is finished only after the server stored it', async () => {
    const w = world({ replies: { ...buyable, '/api/apple/transaction': ok({ state: 'stored', paid: true }) } });
    expect(await subscribe(w.server, w.store)).toEqual({ kind: 'done' });
    expect(w.log).toEqual([
      'POST /api/apple/purchase-id',
      `buy ${SUBSCRIPTION_PRODUCT_ID} ${ID}`,
      'POST /api/apple/transaction jws1',
      'finish t1',
    ]);
  });

  it.each([['the connection drops', new Error('offline')], ['the server fails', { status: 500, body: {} }]])(
    'keeps the purchase for next time when %s after paying',
    async (_name, reply) => {
      const w = world({ replies: { ...buyable, '/api/apple/transaction': reply } });
      const result = await subscribe(w.server, w.store);
      expect(result).toEqual({ kind: 'paid-not-saved' });
      expect(resultMessage(result)).toContain('Do not buy it again');
      expect(w.log).not.toContain('finish t1');
    },
  );

  it('does not reach the App Store when the server says someone is already billing', async () => {
    const w = world({ replies: { '/api/apple/purchase-id': { status: 409, body: { seller: 'web' } } } });
    expect(await subscribe(w.server, w.store)).toEqual({ kind: 'already', seller: 'web' });
    expect(w.log).toEqual(['POST /api/apple/purchase-id']);
  });

  it('uses a subscription the Apple Account already has instead of buying another', async () => {
    const w = world({
      owned: [{ id: 't0', signed: 'jws0' }],
      replies: { ...buyable, '/api/apple/transaction': { status: 409, body: { state: 'elsewhere' } } },
    });
    expect(await subscribe(w.server, w.store)).toEqual({ kind: 'ask-move' });
    expect(w.log.some((l) => l.startsWith('buy'))).toBe(false);
  });

  it('does not buy again over a purchase the server could not check', async () => {
    const w = world({
      owned: [{ id: 't0', signed: 'jws0' }],
      replies: { ...buyable, '/api/apple/transaction': new Error('offline') },
    });
    expect(await subscribe(w.server, w.store)).toEqual({ kind: 'not-confirmed' });
    expect(w.log.some((l) => l.startsWith('buy') || l.startsWith('finish'))).toBe(false);
  });

  it.each(['cancelled', 'pending'] as const)('sends nothing when the purchase is %s', async (state) => {
    const w = world({ replies: buyable, buys: { state } });
    expect(await subscribe(w.server, w.store)).toEqual({ kind: state });
    expect(w.log.at(-1)).toContain('buy');
  });
});

describe('restoring and moving', () => {
  const owned = [{ id: 't1', signed: 'jws1' }];

  it('asks first, and moves only on the second call', async () => {
    const w = world({
      owned,
      replies: { '/api/apple/transaction': [{ status: 409, body: { state: 'elsewhere' } }, ok({ state: 'moved', paid: true })] },
    });
    expect(await restore(w.server, w.store, false)).toEqual({ kind: 'ask-move' });
    expect(await restore(w.server, w.store, true)).toEqual({ kind: 'done' });
    expect(w.log.filter((l) => l.startsWith('POST'))).toEqual([
      'POST /api/apple/transaction jws1',
      'POST /api/apple/transaction jws1 move',
    ]);
  });

  it('says when it can move again, and when there is nothing to restore', async () => {
    const until = Date.parse('2027-01-08T12:00:00Z');
    const w = world({ owned, replies: { '/api/apple/transaction': { status: 409, body: { state: 'moved-recently', retry_at: until } } } });
    const result = await restore(w.server, w.store, true);
    expect(result).toEqual({ kind: 'wait', until });
    expect(resultMessage(result)).toContain('2027');
    const empty = world({});
    expect(await restore(empty.server, empty.store, false)).toEqual({ kind: 'nothing-found' });
  });

  it('never moves anything on its own at unlock, and one failure does not stop the rest', async () => {
    const w = world({
      owned: [...owned, { id: 't2', signed: 'jws2' }],
      replies: { '/api/apple/transaction': [new Error('offline'), ok({ state: 'stored', paid: true })] },
    });
    expect(await sendOwned(w.server, w.store)).toEqual([{ kind: 'not-confirmed' }, { kind: 'done' }]);
    expect(w.log).toEqual(['POST /api/apple/transaction jws1', 'POST /api/apple/transaction jws2', 'finish t2']);
  });

  it('leaves a purchase unfinished when the server refuses the signature', async () => {
    const w = world({ replies: { '/api/apple/transaction': { status: 400, body: { error: 'no' } } } });
    await expect(deliver(w.server, w.store, owned[0]!, false)).rejects.toThrow('400');
    expect(w.log).not.toContain('finish t1');
  });
});
