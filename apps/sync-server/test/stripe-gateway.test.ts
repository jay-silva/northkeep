import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStripeGateway, type StripeGateway } from '../src/billing.js';

/** The real Stripe SDK against a local stand-in: checks what is asked and how pages are read. */
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
let server: http.Server;
let gateway: StripeGateway;
let posted: string;

const sub = (id: string, status: string, metadata: Record<string, string> = {}) => ({
  id,
  object: 'subscription',
  customer: `cus_${id}`,
  status,
  metadata,
  current_period_end: 2000000000,
});
const list = (data: unknown[], more = false) => ({ object: 'list', data, has_more: more, url: '/v1/subscriptions' });

beforeEach(async () => {
  posted = '';
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const reply = (body: unknown): void => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST') {
      req.on('data', (c: Buffer) => (posted += c.toString('utf8')));
      req.on('end', () => reply({ id: 'cs_1', url: 'https://checkout.test' }));
      return;
    }
    if (url.pathname === '/v1/checkout/sessions') {
      const refs: Record<string, string> = { old: B, junk: 'not-an-account' };
      const ref = refs[url.searchParams.get('subscription') ?? ''];
      return reply(list(ref ? [{ id: 'cs_old', object: 'checkout.session', client_reference_id: ref }] : []));
    }
    const one = /^\/v1\/subscriptions\/(\w+)$/.exec(url.pathname)?.[1];
    if (one === 'gone') {
      res.statusCode = 404;
      return reply({ error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such subscription' } });
    }
    if (one === 'due') return reply(sub('due', 'past_due', { token_hash: 'ZZ' }));
    if (one !== undefined) return reply(sub(one, 'active', one === 'new' ? { token_hash: A } : {}));
    const status = url.searchParams.get('status') ?? '';
    const after = url.searchParams.get('starting_after');
    if (status === 'active' && after === null) return reply(list([sub('new', 'active', { token_hash: A })], true));
    if (status === 'active') return reply(list([sub('old', 'active'), sub('junk', 'active'), sub('none', 'active')]));
    if (status === 'past_due') return reply(list([sub('due', 'past_due', { token_hash: 'ZZ' })]));
    return reply(list([]));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  gateway = createStripeGateway('placeholder', 'placeholder', { host: '127.0.0.1', port, protocol: 'http' });
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('the Stripe gateway', () => {
  it('lists every page of open subscriptions with the account each one names', async () => {
    const found = await gateway.listOpenSubscriptions();
    expect(found.map((s) => [s.id, s.status, s.customerId, s.tokenHash])).toEqual([
      ['new', 'active', 'cus_new', A],
      ['old', 'active', 'cus_old', null],
      ['junk', 'active', 'cus_junk', null],
      ['none', 'active', 'cus_none', null],
      ['due', 'past_due', 'cus_due', null],
    ]);
    expect(found[0]?.currentPeriodEnd).toBe(2000000000);
  });

  it('reads the owner of one subscription', async () => {
    expect(await gateway.subscriptionOwner('new')).toEqual({ tokenHash: A, customerId: 'cus_new' });
    expect(await gateway.subscriptionOwner('old')).toEqual({ tokenHash: B, customerId: 'cus_old' });
    expect((await gateway.subscriptionOwner('junk')).tokenHash).toBeNull();
    expect((await gateway.subscriptionOwner('none')).tokenHash).toBeNull();
    expect((await gateway.subscriptionOwner('due')).tokenHash).toBeNull();
    expect(await gateway.subscriptionOwner('gone')).toEqual({ tokenHash: null, customerId: null });
  });

  it('names the account on the subscription a checkout starts', async () => {
    await gateway.createCheckoutSession({ priceId: 'price_1', clientReferenceId: A, successUrl: 'https://x/s', cancelUrl: 'https://x/c' });
    const form = new URLSearchParams(posted);
    expect(form.get('subscription_data[metadata][token_hash]')).toBe(A);
    expect(form.get('client_reference_id')).toBe(A);
  });
});
