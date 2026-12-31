import { randomBytes } from 'node:crypto';
import type { NeonQueryFunction } from '@neondatabase/serverless';

/**
 * Which account a device's credential opens (ADR 0116). The old credential comes
 * from the recovery key alone; the new one also takes the password. Hashes only.
 */

/** Kept after an erase, so a closed account's old credential cannot open a new one. */
export const CREDENTIAL_SCHEMA = `CREATE TABLE IF NOT EXISTS account_credentials (
  cred_hash    text PRIMARY KEY,
  account_hash text NOT NULL,
  role         text NOT NULL CHECK (role IN ('full', 'close')),
  created_at   timestamptz NOT NULL DEFAULT now()
)`;
/** Old credentials whose accounts have held a subscription pass. */
export const PASS_HISTORY_SCHEMA = `CREATE TABLE IF NOT EXISTS pass_history (
  origin   text PRIMARY KEY,
  first_at timestamptz NOT NULL DEFAULT now()
)`;

export interface AccountRef {
  id: string;
  /** `close` may only read the account's state and close it. */
  role: 'full' | 'close';
  /** False when the server has never seen this credential. */
  known: boolean;
  /** The old credential's hash, shared by every account made from one recovery key. */
  origin: string;
  /** How many times the account's credential was swapped. Sign-ins made under another count are refused. */
  swaps: number;
}

export type CreateAnswer = 'created' | 'existing' | 'swap_instead' | 'deleted';
export type SwapAnswer = 'swapped' | 'again' | 'moved_elsewhere' | 'new_in_use' | 'deleted' | 'unknown' | 'changed';

/** This credential no longer opens an account. */
export class MovedError extends Error {
  constructor() {
    super('moved');
    this.name = 'MovedError';
  }
}

type Sql = NeonQueryFunction<false, false>;
const READ_COMMITTED = { isolationLevel: 'ReadCommitted' } as const;

/**
 * What a credential that needs the password looks like. Its own shape, so the
 * recovery key's credential can never be passed off as one. 43 characters keep it
 * under the 64 bytes the key derivation takes.
 */
export const isPasswordCredential = (token: string): boolean => /^nk2_[A-Za-z0-9_-]{43}$/.test(token);

export class Accounts {
  private seeded: Promise<unknown> | null = null;

  constructor(
    private readonly sql: Sql,
    private readonly ensureSchema: () => Promise<void>,
    /** Off: no account can be created or swapped, and nothing new is recorded. Swaps already made still hold. */
    readonly on: boolean,
  ) {}

  private async ready(): Promise<void> {
    await this.ensureSchema();
    if (!this.on) return;
    if (!this.seeded) {
      // People already subscribed when this is switched on count as having held a pass.
      const attempt = Promise.resolve(this.sql`
        INSERT INTO pass_history (origin)
        SELECT COALESCE(origin, account_hash) FROM connector_accounts WHERE entitled_until IS NOT NULL
        ON CONFLICT (origin) DO NOTHING
      `);
      this.seeded = attempt;
      attempt.catch(() => {
        if (this.seeded === attempt) this.seeded = null;
      });
    }
    await this.seeded;
  }

  async resolve(credHash: string): Promise<AccountRef> {
    await this.ready();
    const rows = (await this.sql`
      SELECT COALESCE(c.account_hash, a.account_hash) AS id, COALESCE(c.role, 'full') AS role,
             COALESCE(a.origin, CASE WHEN c.role = 'close' THEN c.cred_hash END, a.account_hash, c.account_hash) AS origin,
             COALESCE(a.swap_count, 0)::int AS swaps
      FROM (SELECT ${credHash}::text AS h) q
      LEFT JOIN account_credentials c ON c.cred_hash = q.h
      LEFT JOIN connector_accounts a ON a.account_hash = COALESCE(c.account_hash, q.h)
    `) as unknown as Array<{ id: string | null; role: string; origin: string | null; swaps: number | string }>;
    const r = rows[0];
    if (!r || r.id === null) return { id: credHash, role: 'full', known: false, origin: credHash, swaps: 0 };
    return { id: r.id, role: r.role === 'full' ? 'full' : 'close', known: true, origin: r.origin ?? credHash, swaps: Number(r.swaps) };
  }

  async originOf(accountHash: string): Promise<string> {
    await this.ready();
    const rows = (await this.sql`
      SELECT origin FROM connector_accounts WHERE account_hash = ${accountHash}
    `) as unknown as Array<{ origin: string | null }>;
    return rows[0]?.origin ?? accountHash;
  }

  /**
   * The older apps' way in: the account's id is the credential's hash. Inserting
   * the credential's row is what decides against a create running at the same time.
   */
  async openFirst(credHash: string): Promise<void> {
    await this.ready();
    if (!this.on) {
      await this.sql`
        INSERT INTO connector_accounts (account_hash)
        SELECT ${credHash} WHERE NOT EXISTS (SELECT 1 FROM account_credentials WHERE cred_hash = ${credHash})
        ON CONFLICT (account_hash) DO NOTHING
      `;
      return this.mustOpen(credHash);
    }
    await this.sql`
      WITH won AS (
        INSERT INTO account_credentials (cred_hash, account_hash, role) VALUES (${credHash}, ${credHash}, 'full')
        ON CONFLICT (cred_hash) DO NOTHING RETURNING 1
      )
      INSERT INTO connector_accounts (account_hash, origin) SELECT ${credHash}, ${credHash} FROM won
      ON CONFLICT (account_hash) DO NOTHING
    `;
    return this.mustOpen(credHash);
  }

  private async mustOpen(credHash: string): Promise<void> {
    const now = await this.resolve(credHash);
    if (now.id !== credHash || now.role !== 'full') throw new MovedError();
  }

  async create(newHash: string, oldHash: string, confirmed: boolean): Promise<{ answer: CreateAnswer; id: string }> {
    await this.ready();
    const mine = await this.resolve(newHash);
    if (mine.known && !(await this.isClosed(mine.id))) return { answer: 'existing', id: mine.id };
    const old = await this.resolve(oldHash);
    if (old.role === 'full' && old.known && !(await this.isClosed(old.id))) return { answer: 'swap_instead', id: old.id };
    if (!confirmed && ((await this.isClosed(mine.id)) || (await this.isClosed(old.id)))) return { answer: 'deleted', id: mine.id };
    const id = randomBytes(32).toString('hex');
    await this.sql.transaction(
      [
        // The first writer of this row wins against openFirst. An account from before this table has no row.
        this.sql`
          INSERT INTO account_credentials AS c (cred_hash, account_hash, role)
          SELECT ${oldHash}, CASE WHEN shut.yes THEN ${oldHash} ELSE ${id} END, 'close'
          FROM (SELECT EXISTS (SELECT 1 FROM closed_accounts WHERE token_hash = ${oldHash}) AS yes) shut
          WHERE shut.yes OR NOT EXISTS (SELECT 1 FROM connector_accounts WHERE account_hash = ${oldHash})
          ON CONFLICT (cred_hash) DO UPDATE SET role = 'close'
          WHERE c.role = 'full' AND EXISTS (SELECT 1 FROM closed_accounts WHERE token_hash = c.account_hash)
        `,
        this.sql`
          INSERT INTO account_credentials AS c (cred_hash, account_hash, role)
          SELECT ${newHash}, ${id}, 'full'
          WHERE EXISTS (SELECT 1 FROM account_credentials WHERE cred_hash = ${oldHash} AND role = 'close')
          ON CONFLICT (cred_hash) DO UPDATE SET account_hash = EXCLUDED.account_hash
          WHERE ${confirmed}::boolean AND c.role = 'full' AND c.account_hash = ${mine.id}
            AND EXISTS (SELECT 1 FROM closed_accounts WHERE token_hash = c.account_hash)
        `,
        this.sql`
          INSERT INTO connector_accounts (account_hash, origin)
          SELECT ${id}, ${oldHash}
          WHERE EXISTS (SELECT 1 FROM account_credentials WHERE cred_hash = ${newHash} AND account_hash = ${id})
        `,
        // Another device opened first: leave the old credential nothing that points at an account never made.
        this.sql`
          DELETE FROM account_credentials
          WHERE cred_hash = ${oldHash} AND account_hash = ${id}
            AND NOT EXISTS (SELECT 1 FROM connector_accounts WHERE account_hash = ${id})
        `,
      ],
      READ_COMMITTED,
    );
    const now = await this.resolve(newHash);
    if (now.known && now.id === id) return { answer: 'created', id };
    if (now.known && !(await this.isClosed(now.id))) return { answer: 'existing', id: now.id };
    return { answer: now.known ? 'deleted' : 'swap_instead', id: now.id };
  }

  /**
   * Hands an account from the old credential to the new one and ends every sign-in
   * made before. `expectedWrap` and `newWrap` lock the data key to each.
   */
  async swap(oldHash: string, newHash: string, wraps: () => Promise<{ expectedWrap: string; newWrap: string }>): Promise<SwapAnswer> {
    const cur = await this.resolve(oldHash);
    if (!cur.known) return 'unknown';
    const before = await this.settled(cur, newHash);
    if (before !== null) return before;
    const { expectedWrap, newWrap } = await wraps();
    try {
      await this.sql.transaction(
        [
          // First, so the account row stays locked: a sign-in being saved waits, then finds another count.
          this.sql`
            UPDATE connector_accounts
            SET dek_wrap = ${newWrap}, swap_count = swap_count + 1, origin = COALESCE(origin, account_hash)
            WHERE account_hash = ${cur.id} AND swap_count = ${cur.swaps} AND dek_wrap = ${expectedWrap}
              AND NOT EXISTS (SELECT 1 FROM closed_accounts WHERE token_hash = ${cur.id})
          `,
          this.sql`
            INSERT INTO account_credentials AS c (cred_hash, account_hash, role) VALUES (${oldHash}, ${cur.id}, 'close')
            ON CONFLICT (cred_hash) DO UPDATE SET role = 'close' WHERE c.role = 'full' AND c.account_hash = ${cur.id}
          `,
          // A plain insert: a new credential already in use aborts everything.
          this.sql`INSERT INTO account_credentials (cred_hash, account_hash, role) VALUES (${newHash}, ${cur.id}, 'full')`,
          // 1/0 aborts everything when the first statement changed nothing.
          this.sql`
            SELECT 1 / CASE WHEN EXISTS (
              SELECT 1 FROM connector_accounts WHERE account_hash = ${cur.id} AND dek_wrap = ${newWrap}
            ) AND EXISTS (
              SELECT 1 FROM account_credentials WHERE cred_hash = ${oldHash} AND account_hash = ${cur.id} AND role = 'close'
            ) THEN 1 ELSE 0 END
          `,
          this.sql`DELETE FROM pairing_codes WHERE account_hash = ${cur.id}`,
          this.sql`DELETE FROM oauth_codes WHERE account_hash = ${cur.id}`,
          this.sql`DELETE FROM oauth_tokens WHERE account_hash = ${cur.id}`,
        ],
        READ_COMMITTED,
      );
      return 'swapped';
    } catch (err) {
      const why = err instanceof Error ? err.message : '';
      if (!/division by zero|account_credentials_pkey|duplicate key/i.test(why)) throw err;
      return (await this.settled(await this.resolve(oldHash), newHash)) ?? 'changed';
    }
  }

  /** The answer when there is nothing to swap, or null. */
  private async settled(cur: AccountRef, newHash: string): Promise<SwapAnswer | null> {
    const next = await this.resolve(newHash);
    // Also true when another device's swap finished between the two reads.
    if (next.role === 'full' && next.id === cur.id) return (await this.isClosed(cur.id)) ? 'deleted' : 'again';
    if (cur.role === 'close') return 'moved_elsewhere';
    if (await this.isClosed(cur.id)) return 'deleted';
    return next.known ? 'new_in_use' : null;
  }

  /** Is another account made from the same recovery key still open? */
  async otherOpen(accountHash: string, origin: string): Promise<boolean> {
    await this.ready();
    return (
      (await this.sql`
        SELECT 1 FROM connector_accounts a
        WHERE COALESCE(a.origin, a.account_hash) = ${origin} AND a.account_hash <> ${accountHash}
          AND NOT EXISTS (SELECT 1 FROM closed_accounts c WHERE c.token_hash = a.account_hash)
        LIMIT 1
      `).length > 0
    );
  }

  /** Does the recovery key's credential still open or close a different account, left behind by starting again? */
  async leftOpen(ref: AccountRef): Promise<boolean> {
    const old = await this.resolve(ref.origin);
    return old.known && old.id !== ref.id && !(await this.isClosed(old.id));
  }

  async heldPass(origin: string): Promise<boolean> {
    await this.ready();
    return this.on && (await this.sql`SELECT 1 FROM pass_history WHERE origin = ${origin}`).length > 0;
  }

  async recordPass(origin: string): Promise<void> {
    if (!this.on) return;
    await this.ready();
    await this.sql`INSERT INTO pass_history (origin) VALUES (${origin}) ON CONFLICT (origin) DO NOTHING`;
  }

  private async isClosed(accountHash: string): Promise<boolean> {
    return (await this.sql`SELECT 1 FROM closed_accounts WHERE token_hash = ${accountHash}`).length > 0;
  }
}
