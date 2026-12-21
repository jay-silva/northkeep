/**
 * The iPhone subscription (ADR 0110), without React Native so it is tested
 * under Node. The server decides who has paid. The phone asks it first, buys
 * through Apple, and hands over what Apple signed.
 */

export const SUBSCRIPTION_PRODUCT_ID = 'com.silvapeak.northkeep.monthly';

export interface StoreTransaction {
  id: string;
  /** The transaction exactly as Apple signed it. */
  signed: string;
}

export type PurchaseOutcome =
  | ({ state: 'bought' } & StoreTransaction)
  | { state: 'pending' | 'cancelled' | 'unavailable' };

export interface StorePort {
  product(id: string): Promise<{ name: string; price: string } | null>;
  purchase(id: string, purchaseId: string): Promise<PurchaseOutcome>;
  owned(id: string): Promise<StoreTransaction[]>;
  finish(transactionId: string): Promise<void>;
  restore(): Promise<void>;
  manage(): Promise<void>;
  onTransaction(listener: (tx: StoreTransaction) => void): () => void;
}

export interface ServerReply {
  status: number;
  body: Record<string, unknown>;
}

/** One request to the sync server as this account. Throws when it cannot be reached. */
export type ServerPort = (method: 'GET' | 'POST', path: string, body?: object) => Promise<ServerReply>;

export interface AppleSeller {
  paid: boolean;
  mayBill: boolean;
  endsAt: number | null;
  renews: boolean | null;
  refunded: boolean;
}

export type SubscriptionView =
  /** Nothing to buy here. `free`: the server said this account has no billing (404), so it needs none. */
  | { kind: 'unavailable'; free: boolean }
  | { kind: 'for-sale'; price: string | null; before: boolean }
  | { kind: 'apple'; apple: AppleSeller }
  | { kind: 'web'; paid: boolean }
  | { kind: 'both'; apple: AppleSeller; webPaid: boolean };

/** What to tell the person after a purchase or a restore. */
export type ActionResult =
  | { kind: 'done' }
  | { kind: 'cancelled' }
  /** Waiting for someone else to approve it, such as a parent. */
  | { kind: 'pending' }
  /** The subscription belongs to another vault. Moving it needs the person's yes. */
  | { kind: 'ask-move' }
  | { kind: 'wait'; until: number }
  | { kind: 'refunded' }
  /** The server has the purchase, and it does not pay for this vault now. */
  | { kind: 'not-paying' }
  | { kind: 'nothing-found' }
  | { kind: 'already'; seller: 'web' | 'apple' }
  /** Apple took the payment and our server has not stored it yet. Sent again at the next unlock. */
  | { kind: 'paid-not-saved' }
  /** A purchase this Apple Account already had, which our server could not check just now. */
  | { kind: 'not-confirmed' }
  | { kind: 'failed' };

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};

export async function loadSubscription(server: ServerPort, store: StorePort | null): Promise<SubscriptionView> {
  const reply = await server('GET', '/api/subscription');
  if (reply.status === 404) return { kind: 'unavailable', free: true };
  if (reply.status !== 200) throw new Error(`Sync server returned HTTP ${reply.status} on subscription.`);
  // Servers that do not sell through Apple leave these two out.
  if (!reply.body.apple || !reply.body.web) {
    return reply.body.active === true ? { kind: 'web', paid: true } : { kind: 'unavailable', free: false };
  }
  const a = record(reply.body.apple);
  const w = record(reply.body.web);
  const apple: AppleSeller = {
    paid: a.paid === true,
    mayBill: a.may_bill === true,
    endsAt: typeof a.ends_at === 'number' ? a.ends_at : null,
    renews: typeof a.renews === 'boolean' ? a.renews : null,
    refunded: a.refunded === true,
  };
  const web = w.paid === true || w.may_bill === true;
  if (apple.mayBill && web) return { kind: 'both', apple, webPaid: w.paid === true };
  if (web) return { kind: 'web', paid: w.paid === true };
  if (apple.paid || apple.mayBill) return { kind: 'apple', apple };
  if (store === null) return { kind: 'unavailable', free: false };
  const product = await store.product(SUBSCRIPTION_PRODUCT_ID).catch(() => null);
  return { kind: 'for-sale', price: product?.price ?? null, before: apple.endsAt !== null || reply.body.status !== null };
}

export async function subscribe(server: ServerPort, store: StorePort): Promise<ActionResult> {
  const reply = await server('POST', '/api/apple/purchase-id');
  if (reply.status === 409) return { kind: 'already', seller: reply.body.seller === 'web' ? 'web' : 'apple' };
  if (reply.status !== 200 || typeof reply.body.purchase_id !== 'string') return { kind: 'failed' };
  // An Apple Account holds one NorthKeep subscription. If it has one already, use it instead of buying.
  const owned = pick(await sendOwned(server, store));
  if (owned !== null && owned.kind !== 'refunded' && owned.kind !== 'not-paying') return owned;
  const bought = await store.purchase(SUBSCRIPTION_PRODUCT_ID, reply.body.purchase_id);
  if (bought.state === 'cancelled' || bought.state === 'pending') return { kind: bought.state };
  if (bought.state !== 'bought') return { kind: 'failed' };
  return deliver(server, store, bought, false).catch(() => ({ kind: 'paid-not-saved' }));
}

/** Restore Purchases, or with `move` the person's yes to taking it from another vault. */
export async function restore(server: ServerPort, store: StorePort, move: boolean): Promise<ActionResult> {
  if (!move) await store.restore();
  const results = await sendOwned(server, store, move);
  return pick(results) ?? { kind: 'nothing-found' };
}

/**
 * At every unlock: repairs a purchase or renewal the server missed. It never
 * moves anything and tells the person nothing; the screen asks when opened.
 */
export async function sendOwned(server: ServerPort, store: StorePort, move = false): Promise<ActionResult[]> {
  const results: ActionResult[] = [];
  for (const tx of await store.owned(SUBSCRIPTION_PRODUCT_ID)) {
    results.push(await deliver(server, store, tx, move).catch((): ActionResult => ({ kind: 'not-confirmed' })));
  }
  return results;
}

/** Hand one transaction to the server, and tell Apple it is finished only once it is stored. */
export async function deliver(
  server: ServerPort,
  store: StorePort,
  tx: StoreTransaction,
  move: boolean,
): Promise<ActionResult> {
  const reply = await server('POST', '/api/apple/transaction', { signed_transaction: tx.signed, move });
  const state = reply.body.state;
  const stored = (reply.status === 200 || reply.status === 409) && typeof state === 'string';
  if (!stored) throw new Error(`Sync server returned HTTP ${reply.status} on a purchase.`);
  await store.finish(tx.id);
  if (state === 'elsewhere') return { kind: 'ask-move' };
  if (state === 'moved-recently') return { kind: 'wait', until: Number(reply.body.retry_at) };
  if (state === 'refunded') return { kind: 'refunded' };
  return { kind: reply.body.paid === true ? 'done' : 'not-paying' };
}

/** With several purchases on one Apple Account, the most useful answer. */
export function pick(results: ActionResult[]): ActionResult | null {
  for (const kind of ['done', 'ask-move', 'wait', 'not-confirmed', 'not-paying', 'refunded'] as const) {
    const found = results.find((r) => r.kind === kind);
    if (found) return found;
  }
  return null;
}

const day = (ms: number): string =>
  new Date(ms).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });

/** What the screen says once the hosted data is deleted: nothing here needs paying for (ADR 0107). */
export function deletedMessage(view: SubscriptionView): string {
  const gone = 'You deleted the hosted data for this vault, so';
  switch (view.kind) {
    case 'unavailable':
    case 'for-sale':
      return `${gone} there is nothing to subscribe to.`;
    case 'web':
      return `${gone} your subscription no longer pays for anything here. Cancel it in NorthKeep on your Mac.`;
    case 'both':
      return view.apple.renews === false
        ? `${gone} your subscriptions no longer pay for anything here. The Apple one will not renew. Cancel the other in NorthKeep on your Mac.`
        : `${gone} your subscriptions no longer pay for anything here. Cancel the Apple one below and the other in NorthKeep on your Mac.`;
    case 'apple':
      return view.apple.renews === false
        ? `${gone} your subscription no longer pays for anything here. It will not renew.`
        : `${gone} your subscription no longer pays for anything here. Cancel it with Apple, or you will keep being charged.`;
  }
}

export function viewMessage(view: SubscriptionView): string {
  switch (view.kind) {
    case 'unavailable':
      return view.free
        ? 'This vault does not need a subscription on this sync server.'
        : 'There is nothing to buy here for this vault.';
    case 'for-sale':
      return view.price === null
        ? 'The App Store did not answer. Try again in a moment.'
        : `${view.price} a month. It renews every month until you cancel.`;
    case 'web':
      return view.paid
        ? 'Your subscription is active. Manage it in NorthKeep on your Mac.'
        : 'There is a problem with the payment for your subscription. Fix it in NorthKeep on your Mac.';
    case 'both': {
      const { renews, endsAt } = view.apple;
      if (renews === false) {
        const ends = endsAt === null ? 'will not renew' : `ends on ${day(endsAt)}`;
        return view.webPaid
          ? `Your Apple subscription ${ends}. Your other subscription keeps this vault syncing. Manage it in NorthKeep on your Mac.`
          : `Your Apple subscription ${ends}. There is a problem with the payment for your other one. Fix it in NorthKeep on your Mac.`;
      }
      return 'Two subscriptions are billing you for this vault. Cancel the Apple one below, or the other in NorthKeep on your Mac. You only need one. If you already cancelled the other, it stops when its paid month ends.';
    }
    case 'apple': {
      const { paid, renews, endsAt, refunded } = view.apple;
      if (refunded) {
        const next =
          renews === true
            ? 'The subscription is still set to renew. Turn that off with Apple if you do not want it.'
            : renews === false
              ? 'It will not renew.'
              : 'Check with Apple whether it will renew.';
        return `Apple refunded your last payment, so this vault is not syncing. ${next}`;
      }
      if (!paid) return 'Apple could not collect your last payment. Update your payment method with Apple to keep syncing.';
      if (endsAt === null) return 'Your subscription is active.';
      if (renews === false) return `Your subscription is active until ${day(endsAt)}. It will not renew.`;
      return renews === true
        ? `Your subscription is active. It renews on ${day(endsAt)}.`
        : `Your subscription is active. The current month ends on ${day(endsAt)}.`;
    }
  }
}

export function resultMessage(result: ActionResult): string | null {
  switch (result.kind) {
    case 'done':
      return 'Your subscription is active for this vault.';
    case 'pending':
      return 'Waiting for approval. Your subscription starts as soon as the purchase is approved.';
    case 'wait':
      return `This subscription moved to another vault recently. You can move it again on ${day(result.until)}.`;
    case 'refunded':
      return 'Apple refunded this purchase, so it no longer pays for a vault.';
    case 'not-paying':
      return 'Apple has a NorthKeep subscription for you, but it is not paying for this vault right now. If you just fixed a payment, try again in a few minutes.';
    case 'nothing-found':
      return 'No NorthKeep subscription was found on this Apple Account.';
    case 'already':
      return result.seller === 'web'
        ? 'This vault already has a subscription. Manage it in NorthKeep on your Mac.'
        : 'This vault already has a subscription through Apple.';
    case 'paid-not-saved':
      return 'Apple took your payment, but NorthKeep could not confirm it yet. Do not buy it again. The app tries again each time you open it, or tap Restore Purchases.';
    case 'not-confirmed':
      return 'This Apple Account has a purchase that NorthKeep could not confirm just now. Try again in a moment.';
    case 'failed':
      return 'That did not work, and you were not charged. Try again in a moment.';
    case 'ask-move':
    case 'cancelled':
      return null;
  }
}
