import type { NeonQueryFunction } from '@neondatabase/serverless';

/**
 * Accounts whose hosted data was deleted (ADR 0107). Closing writes one row and
 * nothing else, and every request for a closed account is refused from then on.
 * The erase runs an hour later, when no request that began before the close can
 * still be writing. A row is never removed. All times are the database's.
 */

export const CLOSED_SCHEMA = `CREATE TABLE IF NOT EXISTS closed_accounts (
  token_hash text PRIMARY KEY,
  closed_at  timestamptz NOT NULL DEFAULT now(),
  purged_at  timestamptz,
  held_data  boolean NOT NULL DEFAULT false,
  failures   integer NOT NULL DEFAULT 0
)`;

/** The written token in health checks from before this release. It is public, so nobody may close it. */
export const OLD_PROBE_TOKEN = 'probe-token-not-a-real-account-0000';

const LOOK_EVERY_MS = 60_000;
const LOOK_LIMIT_MS = 10_000;
const DUE = `closed_at < now() - interval '1 hour' AND purged_at IS NULL`;

/** Every column that names an account. A test compares this with the tables themselves. */
export const ACCOUNT_COLUMNS: ReadonlyArray<readonly [table: string, column: string]> = [
  ['sync_blobs', 'token_hash'],
  ['subscriptions', 'token_hash'],
  ['sync_uploads', 'token_hash'],
  ['sync_v2_accounts', 'token_hash'],
  ['sync_v2_snapshots', 'uploader_token_hash'],
  ['shared_brains', 'owner_token_hash'],
  ['shared_brain_members', 'member_token_hash'],
  ['shared_brain_pairing', 'peer_token_hash'],
  ['apple_purchase_ids', 'token_hash'],
  ['apple_subscriptions', 'token_hash'],
];

export interface ClosedStatus {
  state: 'open' | 'closing' | 'deleted';
  closed_at: string | null;
  deleted_at: string | null;
  /** Shared brains this account owns, which end for every member. */
  brains_owned: number;
}

type Sql = NeonQueryFunction<false, false>;

export class ClosedAccounts {
  private lastLook = 0;

  constructor(
    private readonly sql: Sql,
    private readonly ensureSchema: () => Promise<void>,
    private readonly now: () => number = Date.now,
  ) {}

  async isClosed(tokenHash: string): Promise<boolean> {
    await this.ensureSchema();
    return (await this.sql`SELECT 1 FROM closed_accounts WHERE token_hash = ${tokenHash}`).length > 0;
  }

  /** A repeat keeps the first time. */
  async close(tokenHash: string): Promise<void> {
    await this.ensureSchema();
    // Anyone can ask for a purchase id, so one alone must not put a made-up account ahead of real ones.
    const held = ACCOUNT_COLUMNS.filter(([t]) => t !== 'apple_purchase_ids').map(([t, c]) => `EXISTS (SELECT 1 FROM ${t} WHERE ${c} = $1)`).join(' OR ');
    await this.sql(
      `INSERT INTO closed_accounts (token_hash, held_data) SELECT $1, ${held} ON CONFLICT (token_hash) DO NOTHING`,
      [tokenHash],
    );
  }

  /** Erases the account first if it is due, so opening the app is enough to finish. */
  async status(tokenHash: string): Promise<ClosedStatus> {
    await this.ensureSchema();
    await this.erase(tokenHash).catch(() => false);
    const rows = (await this.sql`
      SELECT c.closed_at, c.purged_at,
             (SELECT count(*)::int FROM shared_brains WHERE owner_token_hash = ${tokenHash}) AS brains
      FROM (SELECT 1) one LEFT JOIN closed_accounts c ON c.token_hash = ${tokenHash}
    `) as unknown as Array<{ closed_at: string | null; purged_at: string | null; brains: number }>;
    const row = rows[0]!;
    return {
      state: row.purged_at ? 'deleted' : row.closed_at ? 'closing' : 'open',
      closed_at: row.closed_at ? new Date(row.closed_at).toISOString() : null,
      deleted_at: row.purged_at ? new Date(row.purged_at).toISOString() : null,
      brains_owned: Number(row.brains),
    };
  }

  /**
   * Erase what is due, at most once a minute per process. Never throws: it runs
   * at the start of other people's requests.
   */
  async look(): Promise<void> {
    const start = this.now();
    if (start - this.lastLook < LOOK_EVERY_MS) return;
    this.lastLook = start;
    try {
      await this.ensureSchema();
      const due = (await this.sql(
        `SELECT token_hash FROM closed_accounts WHERE ${DUE}
         ORDER BY held_data DESC, failures, closed_at LIMIT 50`,
      )) as unknown as Array<{ token_hash: string }>;
      for (const { token_hash: tokenHash } of due) {
        if (this.now() - start > LOOK_LIMIT_MS) return;
        await this.erase(tokenHash).catch(() => false);
      }
      await this.dropEndedBilling();
    } catch {
      // The next look tries again.
    }
  }

  /** True if this call erased the account. All of it goes, or none of it does. */
  async erase(tokenHash: string): Promise<boolean> {
    // Counted before it starts, so a process that dies in the middle counts too.
    const due = await this.sql(
      `UPDATE closed_accounts SET failures = failures + 1 WHERE token_hash = $1 AND ${DUE} RETURNING 1`,
      [tokenHash],
    );
    if (due.length === 0) return false;
    // Inside one transaction now() is constant, so this names the row claimed below.
    const mine = `EXISTS (SELECT 1 FROM closed_accounts WHERE token_hash = $1 AND purged_at = now())`;
    // A personal account with the same id as a brain (from before ADR 0109) keeps its rows.
    const ownBrains = `SELECT brain_id FROM shared_brains b WHERE owner_token_hash = $1
      AND NOT EXISTS (SELECT 1 FROM sync_v2_accounts a WHERE a.account_id = b.brain_id)`;
    const ownName = `SELECT account_id FROM sync_v2_accounts WHERE token_hash = $1`;
    const statements = [
      `UPDATE closed_accounts SET purged_at = now() WHERE token_hash = (
         SELECT token_hash FROM closed_accounts WHERE token_hash = $1 AND ${DUE} FOR UPDATE SKIP LOCKED
       ) RETURNING token_hash`,
      `DELETE FROM sync_v2_ops WHERE ${mine} AND target_id IN (${ownName})`,
      `DELETE FROM sync_v2_snapshots WHERE ${mine} AND target_id IN (${ownName})`,
      `DELETE FROM sync_v2_accounts WHERE ${mine} AND token_hash = $1`,
      `DELETE FROM sync_v2_ops WHERE ${mine} AND target_id IN (${ownBrains})`,
      `DELETE FROM sync_v2_snapshots WHERE ${mine} AND target_id IN (${ownBrains})`,
      `DELETE FROM shared_brains WHERE ${mine} AND owner_token_hash = $1`,
      // An upgrade cut short leaves a snapshot no account names.
      `DELETE FROM sync_v2_snapshots s WHERE ${mine} AND uploader_token_hash = $1
         AND NOT EXISTS (SELECT 1 FROM shared_brains b WHERE b.brain_id = s.target_id AND b.owner_token_hash <> $1)`,
      `UPDATE sync_v2_snapshots SET uploader_token_hash = '' WHERE ${mine} AND uploader_token_hash = $1`,
      `DELETE FROM sync_blobs WHERE ${mine} AND token_hash = $1`,
      `DELETE FROM sync_uploads WHERE ${mine} AND token_hash = $1`,
      `DELETE FROM shared_brain_members WHERE ${mine} AND member_token_hash = $1`,
      `DELETE FROM shared_brain_pairing WHERE ${mine} AND peer_token_hash = $1`,
    ];
    const [claimed] = await this.sql.transaction(
      statements.map((text) => this.sql(text, [tokenHash])),
      { isolationLevel: 'ReadCommitted' },
    );
    if (claimed!.length === 0) return false;
    await this.dropEndedBilling();
    return true;
  }

  /**
   * Billing rows outlive the erase while a seller may still collect, so the
   * person can see the subscription and cancel it. They go once it has ended.
   * The purchase id stays, a random id beside the kept hash: a purchase approved
   * later, or a renewal restarted in Apple's settings, must still be shown.
   */
  private async dropEndedBilling(): Promise<void> {
    await this.sql`
      DELETE FROM subscriptions s USING closed_accounts c
      WHERE c.token_hash = s.token_hash AND c.purged_at IS NOT NULL
        AND s.status IN ('canceled', 'incomplete_expired')
    `;
    // The same rule as "may still bill" in apple-billing.ts. A refunded month
    // stays until it would have ended, with nothing that leads to an account.
    await this.sql`
      WITH clock AS (SELECT (extract(epoch FROM now()) * 1000)::bigint AS ms),
      done AS (
        DELETE FROM apple_subscriptions s USING closed_accounts c, clock
        WHERE c.token_hash = s.token_hash AND c.purged_at IS NOT NULL
          AND COALESCE(s.grace_until, 0) <= clock.ms
          AND NOT EXISTS (
            SELECT 1 FROM apple_transactions t
            WHERE t.original_transaction_id = s.original_transaction_id AND (
              (t.revoked_at IS NULL AND t.expires_at > clock.ms)
              OR (s.auto_renew IS DISTINCT FROM false AND s.ended_at IS NULL
                  AND t.expires_at > clock.ms - ${60 * 24 * 60 * 60 * 1000}::bigint)
            )
          )
        RETURNING s.original_transaction_id AS id
      ),
      gone AS (
        DELETE FROM apple_transactions t USING done, clock
        WHERE t.original_transaction_id = done.id AND (t.revoked_at IS NULL OR t.expires_at <= clock.ms)
      )
      UPDATE apple_transactions t SET purchase_id = NULL FROM done, clock
      WHERE t.original_transaction_id = done.id AND t.revoked_at IS NOT NULL AND t.expires_at > clock.ms
    `;
  }
}
