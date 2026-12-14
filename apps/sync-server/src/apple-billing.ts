import { randomUUID } from 'node:crypto';
import {
  AutoRenewStatus,
  Environment,
  InAppOwnershipType,
  SignedDataVerifier,
  type JWSRenewalInfoDecodedPayload,
  type JWSTransactionDecodedPayload,
} from '@apple/app-store-server-library';
import { neon, type NeonQueryFunction } from '@neondatabase/serverless';
import { APPLE_ROOT_CA_G3 } from './apple-root.js';

/**
 * Subscriptions bought in the iPhone app (ADR 0110). Everything stored here
 * comes from a message Apple signed; nothing the phone says about payment is
 * believed, and nothing here calls Apple. Times are Unix milliseconds.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** Matches how long Cloud Connect honors a proof, so moves cannot stack up paid vaults. */
export const MOVE_WAIT_MS = 7 * DAY_MS;
export const TEST_PURCHASE_MS = 7 * DAY_MS;
/** Apple retries a failed renewal for this long. */
const APPLE_RETRY_MS = 60 * DAY_MS;

/** One statement per entry: the HTTP driver runs one at a time. */
export const APPLE_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS apple_purchase_ids (
  purchase_id        uuid PRIMARY KEY,
  token_hash         text NOT NULL UNIQUE,
  sandbox_started_at bigint
)`,
  `CREATE TABLE IF NOT EXISTS apple_subscriptions (
  original_transaction_id text PRIMARY KEY,
  token_hash              text NOT NULL,
  environment             text NOT NULL,
  moved_at                bigint,
  renewal_signed_at       bigint,
  auto_renew              boolean,
  grace_until             bigint,
  ended_at                bigint
)`,
  `CREATE INDEX IF NOT EXISTS apple_subscriptions_token_hash ON apple_subscriptions (token_hash)`,
  `CREATE TABLE IF NOT EXISTS apple_transactions (
  transaction_id          text PRIMARY KEY,
  original_transaction_id text NOT NULL,
  purchase_id             uuid,
  expires_at              bigint NOT NULL,
  revoked_at              bigint,
  signed_at               bigint NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS apple_transactions_original ON apple_transactions (original_transaction_id, expires_at)`,
];

/** The message is not one Apple signed for this app and product. Nothing was read or written. */
export class AppleSignatureError extends Error {
  constructor() {
    super('This is not a valid App Store purchase for this app.');
    this.name = 'AppleSignatureError';
  }
}

export interface AppleConfig {
  appId: number;
  bundleId: string;
  productId: string;
}

export interface AppleStatus {
  paid: boolean;
  /** Apple may still collect money for this account, paid or not. */
  mayBill: boolean;
  /** When the paid time or grace period ends, or the last month ended. */
  endsAt: number | null;
  /** Null until Apple has said. */
  renews: boolean | null;
  /** Not paid because Apple refunded the newest month, which can leave renewal on. */
  refunded: boolean;
}

export type PurchaseResult =
  | { state: 'stored' }
  /** Another vault has this subscription; the person must agree to move it. */
  | { state: 'elsewhere' }
  | { state: 'moved' }
  | { state: 'moved-recently'; retryAt: number }
  /** Every month of it was refunded. */
  | { state: 'refunded' };

interface Month {
  transactionId: string;
  originalId: string;
  purchaseId: string | null;
  expiresAt: number;
  revokedAt: number | null;
  signedAt: number;
  environment: string;
}

interface SubscriptionRow {
  environment: string;
  auto_renew: boolean | null;
  grace_until: string | number | null;
  ended_at: string | number | null;
  sandbox_started_at: string | number | null;
  newest_expires: string | number;
  newest_revoked: string | number | null;
  good_until: string | number | null;
}

export class AppleBilling {
  private readonly verifiers: SignedDataVerifier[];
  private schemaReady: Promise<void> | null = null;

  constructor(
    private readonly sql: NeonQueryFunction<false, false>,
    private readonly config: AppleConfig,
    private readonly now: () => number = Date.now,
    roots: Buffer[] = [APPLE_ROOT_CA_G3],
  ) {
    // Only these two: the library skips signatures for its Xcode and local testing modes.
    this.verifiers = [Environment.PRODUCTION, Environment.SANDBOX].map(
      (env) => new SignedDataVerifier(roots, false, env, config.bundleId, config.appId),
    );
  }

  /** The random id this account's purchases carry, made once. */
  async purchaseId(tokenHash: string): Promise<string> {
    await this.ensureSchema();
    await this.sql`
      INSERT INTO apple_purchase_ids (purchase_id, token_hash) VALUES (${randomUUID()}, ${tokenHash})
      ON CONFLICT (token_hash) DO NOTHING
    `;
    const rows = (await this.sql`
      SELECT purchase_id FROM apple_purchase_ids WHERE token_hash = ${tokenHash}
    `) as unknown as Array<{ purchase_id: string }>;
    if (!rows[0]) throw new Error('The purchase id was not stored.');
    return rows[0].purchase_id;
  }

  /** A purchase the phone sent. `move` is the person's yes to taking it from another vault. */
  async recordPurchase(tokenHash: string, signedTransaction: string, move: boolean): Promise<PurchaseResult> {
    const month = await this.readTransaction(signedTransaction);
    await this.ensureSchema();
    await this.storeMonth(month);
    // The purchase id names the buyer, whoever sends it.
    const buyer = await this.accountOf(month.purchaseId);
    const owner = await this.claim(month, buyer ?? tokenHash);
    if (owner === null) return { state: 'refunded' };
    if (owner === tokenHash) return { state: 'stored' };
    if (!move) return { state: 'elsewhere' };
    return this.move(month.originalId, tokenHash);
  }

  /** A server notification. Signature first; a storage failure throws so Apple retries. */
  async handleNotification(signedPayload: string): Promise<void> {
    const note = await this.verify((v) => v.verifyAndDecodeNotification(signedPayload));
    if (!note.data?.signedTransactionInfo) return;
    const month = await this.readTransaction(note.data.signedTransactionInfo);
    const renewalJws = note.data.signedRenewalInfo;
    const renewal = renewalJws ? await this.verify((v) => v.verifyAndDecodeRenewalInfo(renewalJws)) : null;
    await this.ensureSchema();
    await this.pruneUnowned();

    const buyer = await this.accountOf(month.purchaseId);
    const known = await this.isKnown(month.originalId);
    if (!known && buyer === null) {
      // Kept without an account, so an older copy of a refunded month never counts as paid.
      if (month.revokedAt !== null) await this.storeMonth({ ...month, purchaseId: null });
      return;
    }
    await this.storeMonth(month);
    if (!known && buyer !== null && (await this.claim(month, buyer)) === null) return;
    if (renewal && renewal.originalTransactionId === month.originalId) await this.storeRenewal(renewal);
  }

  async status(tokenHash: string): Promise<AppleStatus> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT s.environment, s.auto_renew, s.grace_until, s.ended_at, p.sandbox_started_at,
             newest.expires_at AS newest_expires, newest.revoked_at AS newest_revoked,
             (SELECT max(g.expires_at) FROM apple_transactions g
               WHERE g.original_transaction_id = s.original_transaction_id AND g.revoked_at IS NULL) AS good_until
      FROM apple_subscriptions s
      JOIN LATERAL (
        SELECT expires_at, revoked_at FROM apple_transactions m
        WHERE m.original_transaction_id = s.original_transaction_id
        ORDER BY expires_at DESC, transaction_id DESC LIMIT 1
      ) newest ON true
      LEFT JOIN apple_purchase_ids p ON p.token_hash = s.token_hash
      WHERE s.token_hash = ${tokenHash}
    `) as unknown as SubscriptionRow[];
    const now = this.now();
    const all = rows.map((r) => describe(r, now));
    // A real subscription speaks for the account before a test one, and a paid one before any.
    all.sort((a, b) => rank(b) - rank(a) || (b.endsAt ?? 0) - (a.endsAt ?? 0));
    // Two Apple Accounts can each pay for one vault. One that still charges must never be hidden by one that was cancelled.
    const charging = all.find((s) => s.mayBill && s.renews !== false);
    return {
      paid: all.some((s) => s.paid),
      mayBill: all.some((s) => s.mayBill),
      // The date goes with the answer about renewing, so nobody is told a later day than the charge.
      endsAt: (charging?.paid ? charging : all[0])?.endsAt ?? null,
      renews: (charging ?? all[0])?.renews ?? null,
      refunded: all[0]?.refunded ?? false,
    };
  }

  private async verify<T>(read: (v: SignedDataVerifier) => Promise<T>): Promise<T> {
    for (const verifier of this.verifiers) {
      try {
        return await read(verifier);
      } catch {
        // The other environment may accept it.
      }
    }
    throw new AppleSignatureError();
  }

  private async readTransaction(jws: string): Promise<Month> {
    const t: JWSTransactionDecodedPayload = await this.verify((v) => v.verifyAndDecodeTransaction(jws));
    if (
      t.productId !== this.config.productId ||
      t.inAppOwnershipType === InAppOwnershipType.FAMILY_SHARED ||
      !t.transactionId ||
      !t.originalTransactionId ||
      !t.expiresDate ||
      !t.signedDate ||
      !t.environment
    ) {
      throw new AppleSignatureError();
    }
    return {
      transactionId: t.transactionId,
      originalId: t.originalTransactionId,
      purchaseId: uuidOrNull(t.appAccountToken),
      expiresAt: t.expiresDate,
      revokedAt: t.revocationDate ?? null,
      signedAt: t.signedDate,
      environment: t.environment,
    };
  }

  /** Changes only the month it is about, and only with something Apple signed later. */
  private async storeMonth(m: Month): Promise<void> {
    await this.sql`
      INSERT INTO apple_transactions AS t
        (transaction_id, original_transaction_id, purchase_id, expires_at, revoked_at, signed_at)
      VALUES (${m.transactionId}, ${m.originalId}, ${m.purchaseId}::uuid, ${m.expiresAt}::bigint, ${m.revokedAt}::bigint, ${m.signedAt}::bigint)
      ON CONFLICT (transaction_id) DO UPDATE SET
        purchase_id = COALESCE(t.purchase_id, EXCLUDED.purchase_id),
        expires_at = EXCLUDED.expires_at,
        revoked_at = EXCLUDED.revoked_at,
        signed_at = EXCLUDED.signed_at
      WHERE t.signed_at < EXCLUDED.signed_at
    `;
  }

  /** Give an unowned subscription to this account. Returns whoever owns it, or null if all of it was refunded. */
  private async claim(month: Month, tokenHash: string): Promise<string | null> {
    const made = (await this.sql`
      INSERT INTO apple_subscriptions (original_transaction_id, token_hash, environment)
      SELECT ${month.originalId}, ${tokenHash}, ${month.environment}
      WHERE EXISTS (
        SELECT 1 FROM apple_transactions
        WHERE original_transaction_id = ${month.originalId} AND revoked_at IS NULL
      )
      ON CONFLICT (original_transaction_id) DO NOTHING
      RETURNING token_hash
    `) as unknown as Array<{ token_hash: string }>;
    const owner = made[0]?.token_hash ?? (await this.ownerOf(month.originalId));
    // Not only when just made: a failure between the two writes heals on the next send.
    if (owner !== null && month.environment === Environment.SANDBOX) await this.startTest(owner);
    return owner;
  }

  private async move(originalId: string, tokenHash: string): Promise<PurchaseResult> {
    const now = this.now();
    // One statement, so two moves at once cannot both pass.
    const moved = (await this.sql`
      WITH buyer AS (
        SELECT p.token_hash FROM apple_purchase_ids p
        WHERE p.purchase_id = (
          SELECT purchase_id FROM apple_transactions
          WHERE original_transaction_id = ${originalId}
          ORDER BY expires_at DESC, transaction_id DESC LIMIT 1
        )
      )
      UPDATE apple_subscriptions s
      SET token_hash = ${tokenHash},
          moved_at = CASE WHEN EXISTS (SELECT 1 FROM buyer WHERE token_hash = ${tokenHash})
            THEN s.moved_at ELSE ${now}::bigint END
      WHERE s.original_transaction_id = ${originalId}
        AND (
          s.token_hash = ${tokenHash}
          OR s.environment = ${Environment.SANDBOX}
          OR s.moved_at IS NULL
          OR s.moved_at <= ${now - MOVE_WAIT_MS}::bigint
          OR EXISTS (SELECT 1 FROM buyer WHERE token_hash = ${tokenHash})
        )
      RETURNING s.environment
    `) as unknown as Array<{ environment: string }>;
    if (moved[0]) {
      if (moved[0].environment === Environment.SANDBOX) await this.startTest(tokenHash);
      return { state: 'moved' };
    }
    const rows = (await this.sql`
      SELECT moved_at FROM apple_subscriptions WHERE original_transaction_id = ${originalId}
    `) as unknown as Array<{ moved_at: string | number | null }>;
    return { state: 'moved-recently', retryAt: Number(rows[0]?.moved_at ?? now) + MOVE_WAIT_MS };
  }

  private async storeRenewal(r: JWSRenewalInfoDecodedPayload): Promise<void> {
    if (!r.signedDate || !r.originalTransactionId) return;
    const ended = r.expirationIntent !== undefined && r.isInBillingRetryPeriod !== true ? r.signedDate : null;
    const autoRenew = r.autoRenewStatus === undefined ? null : r.autoRenewStatus === AutoRenewStatus.ON;
    await this.sql`
      UPDATE apple_subscriptions
      SET renewal_signed_at = ${r.signedDate}::bigint, auto_renew = ${autoRenew}::boolean,
          grace_until = ${r.gracePeriodExpiresDate ?? null}::bigint, ended_at = ${ended}::bigint
      WHERE original_transaction_id = ${r.originalTransactionId}
        AND (renewal_signed_at IS NULL OR renewal_signed_at < ${r.signedDate}::bigint)
    `;
  }

  /** The 7 test days belong to the vault, so a move or a second purchase never restarts them. */
  private async startTest(tokenHash: string): Promise<void> {
    await this.purchaseId(tokenHash);
    await this.sql`
      UPDATE apple_purchase_ids SET sandbox_started_at = ${this.now()}::bigint
      WHERE token_hash = ${tokenHash} AND sandbox_started_at IS NULL
    `;
  }

  private async accountOf(purchaseId: string | null): Promise<string | null> {
    if (purchaseId === null) return null;
    const rows = (await this.sql`
      SELECT token_hash FROM apple_purchase_ids WHERE purchase_id = ${purchaseId}::uuid
    `) as unknown as Array<{ token_hash: string }>;
    return rows[0]?.token_hash ?? null;
  }

  private async ownerOf(originalId: string): Promise<string | null> {
    const rows = (await this.sql`
      SELECT token_hash FROM apple_subscriptions WHERE original_transaction_id = ${originalId}
    `) as unknown as Array<{ token_hash: string }>;
    return rows[0]?.token_hash ?? null;
  }

  private async isKnown(originalId: string): Promise<boolean> {
    return (await this.ownerOf(originalId)) !== null;
  }

  /** Months with no account are refunds kept only until the date they would have ended. */
  private async pruneUnowned(): Promise<void> {
    await this.sql`
      DELETE FROM apple_transactions t
      WHERE t.expires_at <= ${this.now()}::bigint AND t.revoked_at IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM apple_subscriptions s WHERE s.original_transaction_id = t.original_transaction_id
        )
    `;
  }

  private async ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      const attempt = (async () => {
        for (const statement of APPLE_SCHEMA) {
          // Two servers creating the same table at once: the loser finds it there the second time.
          await this.sql(statement).catch(() => this.sql(statement));
        }
      })();
      this.schemaReady = attempt;
      attempt.catch(() => {
        if (this.schemaReady === attempt) this.schemaReady = null;
      });
    }
    await this.schemaReady;
  }
}

function describe(r: SubscriptionRow, now: number): AppleStatus {
  const good = Number(r.good_until ?? 0);
  const grace = r.newest_revoked === null ? Number(r.grace_until ?? 0) : 0;
  const newest = Number(r.newest_expires);
  const test = r.environment === Environment.SANDBOX;
  const testOver = test && now >= Number(r.sandbox_started_at ?? now) + TEST_PURCHASE_MS;
  const paid = !testOver && Math.max(good, grace) > now;
  const mayRenew = r.auto_renew !== false && r.ended_at === null && newest > now - APPLE_RETRY_MS;
  return {
    paid,
    mayBill: !test && (paid || mayRenew),
    endsAt: paid ? Math.max(good, grace) : newest,
    renews: r.auto_renew,
    refunded: !paid && r.newest_revoked !== null,
  };
}

const rank = (s: AppleStatus): number => (s.mayBill ? 2 : 0) + (s.paid ? 1 : 0);

function uuidOrNull(value: string | undefined): string | null {
  return value && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : null;
}

/**
 * Null when nothing is set (self-hosted, or before the product exists), so the
 * routes answer 404. Some but not all set stops the server at start.
 */
export function appleBillingFromEnv(
  databaseUrl: string | null,
  env: NodeJS.ProcessEnv = process.env,
): AppleBilling | null {
  const appId = env.APPLE_APP_ID;
  const bundleId = env.APPLE_BUNDLE_ID;
  const productId = env.APPLE_PRODUCT_ID;
  const present = [appId, bundleId, productId].filter(Boolean).length;
  if (present === 0) return null;
  if (present < 3 || !/^\d+$/.test(appId!) || !databaseUrl) {
    throw new Error(
      'Incomplete App Store billing configuration. Set ALL of APPLE_APP_ID, APPLE_BUNDLE_ID, ' +
        'APPLE_PRODUCT_ID and a database, or NONE of the three.',
    );
  }
  return new AppleBilling(neon(databaseUrl), { appId: Number(appId), bundleId: bundleId!, productId: productId! });
}
