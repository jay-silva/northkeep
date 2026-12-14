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

/** Every table with an account_hash. A test compares this with the tables themselves. */
export const ACCOUNT_TABLES: readonly string[] = [
  'entitlement_nonces',
  'pairing_codes',
  'oauth_codes',
  'oauth_tokens',
  'shared_entries',
  'pending_forgets',
  'scope_tombstones',
  'connector_audit',
  'scope_seq',
  'doc_seq',
  'pending_replaces',
  'shared_answers',
  'connector_accounts',
];

/** What AI apps saved that no device has taken in yet. */
export interface Waiting {
  entries: number;
  page_edits: number;
  answers: number;
  replaces: number;
}

export interface ClosedStatus {
  state: 'open' | 'closing' | 'deleted';
  closed_at: string | null;
  deleted_at: string | null;
  waiting: Waiting;
}

export const waitingTotal = (w: Waiting): number => w.entries + w.page_edits + w.answers + w.replaces;

type Sql = NeonQueryFunction<false, false>;

export class ClosedAccounts {
  private lastLook = 0;

  constructor(
    private readonly sql: Sql,
    private readonly ensureSchema: () => Promise<void>,
    private readonly now: () => number = Date.now,
  ) {}

  async isClosed(accountHash: string): Promise<boolean> {
    await this.ensureSchema();
    return (await this.sql`SELECT 1 FROM closed_accounts WHERE token_hash = ${accountHash}`).length > 0;
  }

  /** A repeat keeps the first time. */
  async close(accountHash: string): Promise<void> {
    await this.ensureSchema();
    const held = ACCOUNT_TABLES.map((t) => `EXISTS (SELECT 1 FROM ${t} WHERE account_hash = $1)`).join(' OR ');
    await this.sql(
      `INSERT INTO closed_accounts (token_hash, held_data) SELECT $1, ${held} ON CONFLICT (token_hash) DO NOTHING`,
      [accountHash],
    );
  }

  /** Erases the account first if it is due, so opening the app is enough to finish. */
  async status(accountHash: string): Promise<ClosedStatus> {
    await this.ensureSchema();
    await this.erase(accountHash).catch(() => false);
    // An unshared scope's rows are never delivered, so they are not waiting.
    const rows = (await this.sql`
      WITH saved AS (
        SELECT base_revision FROM shared_entries e
        WHERE account_hash = ${accountHash} AND origin = 'connector' AND pending
          AND NOT EXISTS (SELECT 1 FROM scope_tombstones t WHERE t.account_hash = e.account_hash AND t.scope = e.scope)
          AND NOT EXISTS (SELECT 1 FROM pending_forgets f WHERE f.account_hash = e.account_hash AND f.entry_id = e.entry_id)
      )
      SELECT c.closed_at, c.purged_at,
        (SELECT count(*)::int FROM saved WHERE base_revision IS NULL) AS entries,
        (SELECT count(*)::int FROM saved WHERE base_revision IS NOT NULL) AS page_edits,
        (SELECT count(*)::int FROM shared_answers WHERE account_hash = ${accountHash} AND origin <> 'vault' AND pending) AS answers,
        (SELECT count(*)::int FROM pending_replaces WHERE account_hash = ${accountHash}) AS replaces
      FROM (SELECT 1) one LEFT JOIN closed_accounts c ON c.token_hash = ${accountHash}
    `) as unknown as Array<{ closed_at: string | null; purged_at: string | null } & Waiting>;
    const row = rows[0]!;
    return {
      state: row.purged_at ? 'deleted' : row.closed_at ? 'closing' : 'open',
      closed_at: row.closed_at ? new Date(row.closed_at).toISOString() : null,
      deleted_at: row.purged_at ? new Date(row.purged_at).toISOString() : null,
      waiting: {
        entries: Number(row.entries),
        page_edits: Number(row.page_edits),
        answers: Number(row.answers),
        replaces: Number(row.replaces),
      },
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
      for (const { token_hash: accountHash } of due) {
        if (this.now() - start > LOOK_LIMIT_MS) return;
        await this.erase(accountHash).catch(() => false);
      }
    } catch {
      // The next look tries again.
    }
  }

  /** True if this call erased the account. All of it goes, or none of it does. */
  async erase(accountHash: string): Promise<boolean> {
    // Counted before it starts, so a process that dies in the middle counts too.
    const due = await this.sql(
      `UPDATE closed_accounts SET failures = failures + 1 WHERE token_hash = $1 AND ${DUE} RETURNING 1`,
      [accountHash],
    );
    if (due.length === 0) return false;
    const statements = [
      `UPDATE closed_accounts SET purged_at = now() WHERE token_hash = (
         SELECT token_hash FROM closed_accounts WHERE token_hash = $1 AND ${DUE} FOR UPDATE SKIP LOCKED
       ) RETURNING token_hash`,
      // Inside one transaction now() is constant, so this names the row claimed above.
      ...ACCOUNT_TABLES.map(
        (t) => `DELETE FROM ${t} WHERE account_hash = $1
          AND EXISTS (SELECT 1 FROM closed_accounts WHERE token_hash = $1 AND purged_at = now())`,
      ),
    ];
    const [claimed] = await this.sql.transaction(
      statements.map((text) => this.sql(text, [accountHash])),
      { isolationLevel: 'ReadCommitted' },
    );
    return claimed!.length > 0;
  }
}
