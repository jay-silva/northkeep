import Stripe from 'stripe';
import type { AppleBilling } from './apple-billing.js';
import { ENDED, type Storage, type StoredSubscription } from './storage.js';

/**
 * Billing (M5b, ADR 0010). A $10/mo Stripe subscription gates the hosted sync
 * service for accounts not on the allowlist.
 *
 * Privacy posture (bounded, honest): we store ONLY `token_hash ↔ Stripe
 * customer/subscription id + status`. The email and card live ONLY in Stripe —
 * they never touch our server or DB. Checkout is Stripe-HOSTED, so no card
 * data (and no PCI scope) ever reaches us. The link this creates is
 * "which paying customer owns which ENCRYPTED vault", never its contents.
 *
 * The Stripe operations are behind a small `StripeGateway` interface so the
 * e2e suite can inject a fake; production uses `createStripeGateway`.
 */

export interface SubscriptionInfo {
  status: string;
  /** Unix seconds. */
  currentPeriodEnd: number;
}

/** A subscription Stripe still holds open, and the account whose checkout started it. */
export interface OpenSubscription extends SubscriptionInfo {
  id: string;
  customerId: string;
  tokenHash: string | null;
}

export interface WebhookEvent {
  type: string;
  // The Stripe object payload (session or subscription); typed loosely so the
  // fake gateway can construct one without the full SDK types.
  object: Record<string, unknown>;
}

export interface StripeGateway {
  createCheckoutSession(args: {
    priceId: string;
    clientReferenceId: string;
    /** The account's existing Stripe customer; absent on a first checkout. */
    customerId?: string;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ url: string }>;
  createPortalSession(args: { customerId: string; returnUrl: string }): Promise<{ url: string }>;
  retrieveSubscription(subscriptionId: string): Promise<SubscriptionInfo>;
  /** Every active, trialing or past-due subscription, with its account where the subscription names it. */
  listOpenSubscriptions(): Promise<OpenSubscription[]>;
  /** The account and customer of one subscription. */
  subscriptionOwner(subscriptionId: string): Promise<{ tokenHash: string | null; customerId: string | null }>;
  /** Verify the signature over the RAW body; throws if invalid. */
  verifyWebhook(rawBody: Buffer, signature: string): WebhookEvent;
}

export interface BillingConfig {
  priceId: string;
  publicBaseUrl: string;
}

/** True when the account has paid, non-expired time from either seller. */
export async function subscriptionActive(
  tokenHash: string,
  storage: Storage,
  now: number = Date.now(),
  apple?: AppleBilling,
): Promise<boolean> {
  return stripePaid(await storage.getSubscription(tokenHash), now) || ((await apple?.status(tokenHash))?.paid ?? false);
}

export function stripePaid(sub: StoredSubscription | null, now: number = Date.now()): boolean {
  if (!sub) return false;
  const live = sub.status === 'active' || sub.status === 'trialing';
  return live && sub.currentPeriodEnd * 1000 > now;
}


/**
 * Statuses that may start a new checkout: ended ones, plus `incomplete` (a first
 * payment that never completed; Stripe expires it within a day and never bills it).
 */
const RESUBSCRIBABLE = new Set([...ENDED, 'incomplete']);

/** Stripe may still collect money for this subscription, paid or not. */
export function stripeMayBill(sub: StoredSubscription | null): boolean {
  return sub !== null && !RESUBSCRIBABLE.has(sub.status);
}

/** Stripe no longer has the stored customer (for example, deleted on request). */
export class CustomerMissingError extends Error {
  constructor() {
    super('The stored Stripe customer no longer exists.');
    this.name = 'CustomerMissingError';
  }
}

/** The webhook's signature did not verify; nothing was read or written. */
export class WebhookSignatureError extends Error {
  constructor() {
    super('Invalid webhook signature.');
    this.name = 'WebhookSignatureError';
  }
}

/** The account already has a subscription that has not ended; manage it in the portal. */
export class AlreadySubscribedError extends Error {
  constructor() {
    super('This account already has a subscription. Manage it in the billing portal.');
    this.name = 'AlreadySubscribedError';
  }
}

/**
 * Create a hosted Checkout session for this account; returns the URL to open.
 * A second checkout would leave the first subscription billing with no way to
 * cancel it from the app, so a not-yet-ended subscription refuses (review H2).
 */
export async function createCheckout(
  tokenHash: string,
  storage: Storage,
  gateway: StripeGateway,
  config: BillingConfig,
  apple?: AppleBilling,
): Promise<{ url: string }> {
  const existing = await storage.getSubscription(tokenHash);
  if (stripeMayBill(existing) || (await apple?.status(tokenHash))?.mayBill) throw new AlreadySubscribedError();
  const args = {
    priceId: config.priceId,
    clientReferenceId: tokenHash,
    successUrl: `${config.publicBaseUrl}/billing/success`,
    cancelUrl: `${config.publicBaseUrl}/billing/cancel`,
  };
  if (!existing) return { url: (await gateway.createCheckoutSession(args)).url };
  try {
    return { url: (await gateway.createCheckoutSession({ ...args, customerId: existing.stripeCustomerId })).url };
  } catch (err) {
    // A deleted customer must not lock the account out; Stripe makes a new one.
    if (!(err instanceof CustomerMissingError)) throw err;
    return { url: (await gateway.createCheckoutSession(args)).url };
  }
}

/**
 * Create a billing-portal session (manage/cancel), or null if not subscribed.
 * When only Apple may still bill, a plain page that says where to manage it:
 * installed Mac apps open whatever address this returns (ADR 0110).
 */
export async function createPortal(
  tokenHash: string,
  storage: Storage,
  gateway: StripeGateway,
  config: BillingConfig,
  apple?: AppleBilling,
): Promise<{ url: string } | null> {
  const sub = await storage.getSubscription(tokenHash);
  if (!stripeMayBill(sub) && (await apple?.status(tokenHash))?.mayBill) {
    return { url: `${config.publicBaseUrl}/billing/apple` };
  }
  if (!sub) return null;
  const session = await gateway.createPortalSession({
    customerId: sub.stripeCustomerId,
    returnUrl: `${config.publicBaseUrl}/billing/success`,
  });
  return { url: session.url };
}

/**
 * Handle a Stripe webhook. The signature is verified over the raw body FIRST
 * (a forged event is rejected). We map the account by:
 *  - checkout.session.completed → carries client_reference_id (= token hash),
 *    customer, subscription. Retrieve the subscription for accurate status and
 *    period, then upsert.
 *  - customer.subscription.updated | .deleted → carry the subscription id (not
 *    the token hash); update the existing row by that id, then look for another
 *    subscription of the same account that Stripe still bills.
 */
export async function handleWebhook(
  rawBody: Buffer,
  signature: string,
  gateway: StripeGateway,
  storage: Storage,
): Promise<{ handled: boolean }> {
  let event: WebhookEvent;
  try {
    event = gateway.verifyWebhook(rawBody, signature);
  } catch {
    throw new WebhookSignatureError();
  }

  if (event.type === 'checkout.session.completed') {
    const s = event.object;
    const tokenHash = typeof s.client_reference_id === 'string' ? s.client_reference_id : null;
    const customer = stringId(s.customer);
    const subscriptionId = stringId(s.subscription);
    if (!tokenHash || !customer || !subscriptionId) return { handled: false };
    const info = await gateway.retrieveSubscription(subscriptionId);
    await storage.upsertSubscription({
      tokenHash,
      stripeCustomerId: customer,
      stripeSubscriptionId: subscriptionId,
      status: info.status,
      currentPeriodEnd: info.currentPeriodEnd,
    });
    // It can end between the read and the write, and that event finds no row.
    await settle(tokenHash, gateway, storage);
    return { handled: true };
  }

  if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
    const sub = event.object;
    const subscriptionId = typeof sub.id === 'string' ? sub.id : null;
    if (!subscriptionId) return { handled: false };
    // Stripe does not deliver events in order, so a late retry can carry an old
    // state. Write what Stripe says now; a fetch failure throws, and Stripe
    // retries the event (review H1). A deletion is final, so its payload is trusted.
    if (event.type === 'customer.subscription.updated') {
      const info = await gateway.retrieveSubscription(subscriptionId);
      await storage.updateSubscriptionByStripeId(subscriptionId, info.status, info.currentPeriodEnd);
      if (ENDED.has(info.status)) await afterEnd(subscriptionId, gateway, storage);
      else await adoptUnknown(subscriptionId, info, gateway, storage);
      return { handled: true };
    }
    const status = typeof sub.status === 'string' ? sub.status : null;
    // The event payload is shaped by the WEBHOOK ENDPOINT's API version — not
    // our SDK pin. Newer Stripe API versions moved current_period_end off the
    // top-level subscription into items.data[]. Read both shapes; and a
    // `deleted` event must NEVER be ignored for a missing period (that left a
    // canceled account syncing in the live self-test) — canceled is canceled,
    // so default its period to 0 (already ended).
    const periodEnd =
      readPeriodEnd(sub) ?? (event.type === 'customer.subscription.deleted' ? 0 : null);
    if (!subscriptionId || !status || periodEnd === null) return { handled: false };
    await storage.updateSubscriptionByStripeId(subscriptionId, status, periodEnd);
    await afterEnd(subscriptionId, gateway, storage);
    return { handled: true };
  }

  return { handled: false }; // ignored event type
}

/** Statuses that keep an account's place; unpaid is left out so the account may subscribe again. */
const OPEN: readonly string[] = ['active', 'trialing', 'past_due'];

/**
 * Make an account's row true: re-read the stored subscription, and if it has
 * ended, store another one of the same account that Stripe still bills. Each
 * stored one is re-read after the write, since it can end while Stripe is
 * asked. A failure throws, and Stripe's retry runs this again.
 */
async function settle(tokenHash: string, gateway: StripeGateway, storage: Storage): Promise<void> {
  const ended = new Set<string>();
  for (let i = 0; i < 4; i++) {
    const row = await storage.getSubscription(tokenHash);
    if (row === null) return;
    if (!ENDED.has(row.status)) {
      const info = await gateway.retrieveSubscription(row.stripeSubscriptionId);
      await storage.updateSubscriptionByStripeId(row.stripeSubscriptionId, info.status, info.currentPeriodEnd);
      if (!ENDED.has(info.status)) return;
    }
    ended.add(row.stripeSubscriptionId);
    const next = await otherOpen(tokenHash, ended, gateway, storage);
    if (next === null) return;
    await storage.adoptSubscription(row.stripeSubscriptionId, next);
  }
  throw new Error('The account\'s subscriptions kept changing.');
}

/** The account's best open subscription outside these: paid before past due, then the longest paid. */
async function otherOpen(
  tokenHash: string,
  ended: Set<string>,
  gateway: StripeGateway,
  storage: Storage,
): Promise<StoredSubscription | null> {
  const mine: OpenSubscription[] = [];
  for (const s of await gateway.listOpenSubscriptions()) {
    if (ended.has(s.id)) continue;
    // One stored for an account belongs to it, which spares a Stripe call each.
    const owner =
      s.tokenHash ??
      (await storage.tokenHashOfSubscription(s.id)) ??
      (await gateway.subscriptionOwner(s.id)).tokenHash;
    if (owner === tokenHash) mine.push(s);
  }
  mine.sort((a, b) => OPEN.indexOf(a.status) - OPEN.indexOf(b.status) || b.currentPeriodEnd - a.currentPeriodEnd);
  return mine[0] ? toStored(tokenHash, mine[0]) : null;
}

/** A subscription ended. Its row may already name another, if an earlier try stored that and then failed. */
async function afterEnd(id: string, gateway: StripeGateway, storage: Storage): Promise<void> {
  const tokenHash = (await storage.tokenHashOfSubscription(id)) ?? (await gateway.subscriptionOwner(id)).tokenHash;
  if (tokenHash !== null) await settle(tokenHash, gateway, storage);
}

/** A live subscription no row names (its checkout event was lost, or a second one took the row). */
async function adoptUnknown(id: string, info: SubscriptionInfo, gateway: StripeGateway, storage: Storage): Promise<void> {
  if (!OPEN.includes(info.status) || (await storage.tokenHashOfSubscription(id)) !== null) return;
  const { tokenHash, customerId } = await gateway.subscriptionOwner(id);
  if (tokenHash === null || customerId === null) return;
  const row = await storage.getSubscription(tokenHash);
  if (row !== null && !ENDED.has(row.status)) {
    // The row may be a subscription whose end was lost; this one replaces it if so.
    await settle(tokenHash, gateway, storage);
    return;
  }
  await storage.adoptSubscription(row?.stripeSubscriptionId ?? null, toStored(tokenHash, { ...info, id, customerId, tokenHash }));
  await settle(tokenHash, gateway, storage);
}

function toStored(tokenHash: string, s: OpenSubscription): StoredSubscription {
  return { tokenHash, stripeCustomerId: s.customerId, stripeSubscriptionId: s.id, status: s.status, currentPeriodEnd: s.currentPeriodEnd };
}

/**
 * current_period_end across Stripe API versions: top-level on the subscription
 * (≤ early-2025 versions) or per-item under items.data[].current_period_end
 * (newer versions). Take the max item so a multi-item subscription stays
 * active until its longest-paid item ends.
 */
function readPeriodEnd(sub: Record<string, unknown>): number | null {
  if (typeof sub.current_period_end === 'number') return sub.current_period_end;
  const items = (sub.items as { data?: unknown } | undefined)?.data;
  if (!Array.isArray(items)) return null;
  const ends = items
    .map((it) => (it as { current_period_end?: unknown }).current_period_end)
    .filter((v): v is number => typeof v === 'number');
  return ends.length > 0 ? Math.max(...ends) : null;
}

/** A Stripe id field may be a bare id string or an expanded object with `.id`. */
function stringId(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string') {
    return (v as { id: string }).id;
  }
  return null;
}

export interface BillingDeps {
  gateway: StripeGateway;
  config: BillingConfig;
  /** Present when the iPhone app sells the same subscription (ADR 0110). */
  apple?: AppleBilling;
}

/**
 * Build billing from the environment, or null when Stripe isn't configured
 * (self-host / open server — no Stripe account needed). Requires
 * STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_ID, PUBLIC_BASE_URL.
 */
export function billingFromEnv(env: NodeJS.ProcessEnv = process.env): BillingDeps | null {
  const secretKey = env.STRIPE_SECRET_KEY;
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET;
  const priceId = env.STRIPE_PRICE_ID;
  const publicBaseUrl = env.PUBLIC_BASE_URL;
  const present = [secretKey, webhookSecret, priceId, publicBaseUrl].filter(Boolean).length;
  // None set → billing is legitimately OFF (self-host / open server, ADR 0009).
  if (present === 0) return null;
  // Some but not all set → a misconfiguration. FAIL CLOSED: never silently
  // disable the paywall (adversarial review M-1). A hosted deploy that loses one
  // Stripe var should crash visibly, not degrade to a free-for-all.
  if (present < 4) {
    throw new Error(
      'Incomplete Stripe billing configuration. Set ALL of STRIPE_SECRET_KEY, ' +
        'STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_ID, PUBLIC_BASE_URL, or NONE (to run without billing).',
    );
  }
  return {
    gateway: createStripeGateway(secretKey!, webhookSecret!),
    config: { priceId: priceId!, publicBaseUrl: publicBaseUrl!.replace(/\/$/, '') },
  };
}

// Shown beside Checkout's pay button so the renewal terms sit next to the
// action that starts billing. No price here: Checkout shows the live one.
const RENEWAL_NOTICE =
  'Your subscription renews automatically every month at the price shown until you cancel. ' +
  'You can cancel any time in the billing portal: choose Manage billing in the NorthKeep app for Mac, ' +
  'or run northkeep sync billing.';

/** Production gateway backed by the Stripe SDK. */
export function createStripeGateway(
  secretKey: string,
  webhookSecret: string,
  connection: Pick<Stripe.StripeConfig, 'host' | 'port' | 'protocol'> = {},
): StripeGateway {
  // Pin the API version to the one this SDK's types describe (adversarial review
  // M-2). Without a pin, the account's default API version is used at runtime,
  // which can differ from the compiled types — e.g. a newer version relocates
  // `current_period_end` off the top-level Subscription, silently breaking the
  // gate for real subscribers. A pinned version keeps runtime and types in sync;
  // a future SDK upgrade must re-verify the period fields.
  const stripe = new Stripe(secretKey, { apiVersion: '2025-02-24.acacia', ...connection });
  // Metadata on new subscriptions; the checkout session for those from before it.
  const ownerOf = async (sub: Stripe.Subscription): Promise<string | null> => {
    if (sub.metadata?.token_hash) return namedOwner(sub);
    const sessions = await stripe.checkout.sessions.list({ subscription: sub.id, limit: 1 });
    const ref = sessions.data[0]?.client_reference_id ?? null;
    return ref !== null && isTokenHash(ref) ? ref : null;
  };
  return {
    async createCheckoutSession({ priceId, clientReferenceId, customerId, successUrl, cancelUrl }) {
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        line_items: [{ price: priceId, quantity: 1 }],
        client_reference_id: clientReferenceId,
        // The same value again, where it can be read from the subscription.
        subscription_data: { metadata: { token_hash: clientReferenceId } },
        ...(customerId ? { customer: customerId } : {}),
        success_url: successUrl,
        cancel_url: cancelUrl,
        // Just over the 30 minutes Stripe allows, so an open page cannot outlive a closed account (ADR 0107) or add a second subscription (ADR 0110).
        expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
        custom_text: { submit: { message: RENEWAL_NOTICE } },
      }).catch((err: unknown) => {
        if (isMissing(err, 'customer')) throw new CustomerMissingError();
        throw err;
      });
      if (!session.url) throw new Error('Stripe did not return a Checkout URL.');
      return { url: session.url };
    },
    async createPortalSession({ customerId, returnUrl }) {
      const session = await stripe.billingPortal.sessions.create({
        customer: customerId,
        return_url: returnUrl,
      });
      return { url: session.url };
    },
    async retrieveSubscription(subscriptionId) {
      let sub: Stripe.Subscription;
      try {
        sub = await stripe.subscriptions.retrieve(subscriptionId);
      } catch (err) {
        // Gone from Stripe (test data, a switched account): it can never bill,
        // so record it ended instead of failing the webhook for days.
        if (isMissing(err)) return { status: 'canceled', currentPeriodEnd: 0 };
        throw err;
      }
      // Version-robust: top-level on the pinned version, items.data[] on newer.
      const periodEnd = readPeriodEnd(sub as unknown as Record<string, unknown>) ?? 0;
      return { status: sub.status, currentPeriodEnd: periodEnd };
    },
    async listOpenSubscriptions() {
      const out: OpenSubscription[] = [];
      for (const status of ['active', 'trialing', 'past_due'] as const) {
        for await (const sub of stripe.subscriptions.list({ status, limit: 100 })) {
          const customerId = stringId(sub.customer);
          if (customerId === null) continue;
          out.push({
            id: sub.id,
            customerId,
            tokenHash: namedOwner(sub),
            status: sub.status,
            currentPeriodEnd: readPeriodEnd(sub as unknown as Record<string, unknown>) ?? 0,
          });
        }
      }
      return out;
    },
    async subscriptionOwner(subscriptionId) {
      try {
        const sub = await stripe.subscriptions.retrieve(subscriptionId);
        return { tokenHash: await ownerOf(sub), customerId: stringId(sub.customer) };
      } catch (err) {
        if (isMissing(err)) return { tokenHash: null, customerId: null };
        throw err;
      }
    },
    verifyWebhook(rawBody, signature) {
      const event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
      return { type: event.type, object: event.data.object as unknown as Record<string, unknown> };
    },
  };
}

function namedOwner(sub: Stripe.Subscription): string | null {
  const named = sub.metadata?.token_hash;
  return named && isTokenHash(named) ? named : null;
}

function isTokenHash(v: string): boolean {
  return /^[0-9a-f]{64}$/.test(v);
}

/** Stripe's "no such object" error, optionally for one request parameter. */
function isMissing(err: unknown, param?: string): boolean {
  const e = err as { code?: unknown; param?: unknown } | null;
  return !!e && e.code === 'resource_missing' && (param === undefined || e.param === param);
}
