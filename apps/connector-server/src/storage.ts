/**
 * Storage abstraction for the hosted shareable-scope connector (Track C, phase
 * C1). Every OAuth/auth artifact the connector issues is persisted here so ANY
 * serverless instance can serve ANY request — this is the whole point of C1 and
 * the exact failure mode of the C0 in-memory spike (a token minted on one Vercel
 * worker 401'd on the next).
 *
 * Two implementations mirror the sync server: `InMemoryConnectorStorage` (tests
 * and local dev) and `NeonConnectorStorage` (production). The interface is the
 * seam; the handlers/provider are written against it and never touch a Map or a
 * SQL string directly.
 *
 * Storage discipline (invariant #2 spirit + ADR 0016/0020 threat model):
 *  - Token, authorization-code, pairing-code and OAuth client-secret values are
 *    stored as sha256 hex ONLY (client secrets since ADR 0061; the client JSON
 *    holds a random sentinel in their place). The raw value lives only in the client's possession. A DB thief gets
 *    hashes, never a usable credential.
 *  - `shared_entries.content` holds CIPHERTEXT only (ADR 0020): the "nkc1:"
 *    envelope encrypted under a per-account DEK. The DEK itself is stored only
 *    WRAPPED ("nkw1:", in the `dek_wrap` column of each credential row), under
 *    KEKs derived from credentials the server sees only transiently. Storage is
 *    a dumb string store: it NEVER imports crypto.ts and never sees a key —
 *    encryption/decryption happens strictly above this layer.
 *  - `connector_audit` is content-free: what was asked and how many rows came
 *    back, never what they said (mirrors packages/mcp-server/src/log.ts).
 */

import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { tidyRecordRows } from './tidy.js';
import { findTombstoneConflicts, shouldKeepTombstone, TombstoneConflictError } from './tombstones.js';
import type { LivingPageMeta } from './generated/living-page-doc.js';

/** An authorization-code record, bound to an account once the pairing code is accepted. */
export interface StoredOAuthCode {
  clientId: string;
  /** sha256(connector_token) — the anonymous account key. Never a raw secret. */
  accountHash: string;
  /** PKCE S256 code_challenge captured at authorize; verified by the SDK at token. */
  pkceChallenge: string;
  redirectUri: string;
  /** RFC 8707 resource this code is bound to (always <PUBLIC_URL>/mcp). */
  audience: string;
  /** ms since epoch. */
  expiresAt: number;
  /** The account DEK wrapped under the auth-code KEK ("nkw1:...", ADR 0020). '' if absent. */
  dekWrap: string;
}

/** An access- or refresh-token record. `expiresAt` is SECONDS since epoch (matches AuthInfo). */
export interface StoredOAuthToken {
  clientId: string;
  accountHash: string;
  audience: string;
  /** seconds since epoch. */
  expiresAt: number;
  kind: 'access' | 'refresh';
  /** The account DEK wrapped under this token's KEK ("nkw1:...", ADR 0020). '' if absent. */
  dekWrap: string;
}

/**
 * One shared-scope entry, scoped to a single account. PK is (accountHash, entryId).
 * Since ADR 0020, `content` is the "nkc1:" ciphertext envelope (which also
 * carries the encrypted `type`) and the `type` column is '' — the scope label,
 * ids, and entry_hash stay plaintext metadata for diffing/reconciliation.
 */
export interface SharedEntry {
  entryId: string;
  scope: string;
  type: string;
  content: string;
  /** The vault entry_hash (BLAKE2b chain hash) — lets the client diff cheaply
   * via /client/manifest. Optional so C1 seeded rows (no hash) still typecheck. */
  entryHash?: string;
  /**
   * Where the row came from (C3 write-back). 'vault' = pushed from the desktop
   * (the C1/C2 default). 'connector' = born INSIDE an AI flow via memory_remember,
   * not yet in the user's vault. Optional (absent ⇒ 'vault') so pre-C3 rows read.
   */
  origin?: 'vault' | 'connector';
  /**
   * A connector-born row that has NOT yet been delivered to the client by a
   * down-sync. It is served on /client/pending and must survive an intervening
   * push reconcile-delete. Cleared (false) once the client acks it. Absent ⇒ false.
   */
  pending?: boolean;
  /**
   * ADR 0063: on a pending project document, the pushed head this cloud edit
   * started from (a vault entry id), or BASE_NEW for a document created on the
   * connector. Absent means legacy: written before ADR 0063, base unknown.
   */
  baseRevision?: string;
  /** ADR 0063: the scope counter at the write that last touched this row. Rows written before it read 0. */
  writeSeq?: number;
  createdAt: string;
  /** ADR 0084: decrypted view only, read from inside the ciphertext. Never stored as a column. */
  confirmed?: boolean;
  /** ADR 0084: decrypted view only, like confirmed. */
  archive?: boolean;
  /** ADR 0092: decrypted view only. An app reported the user said this is right. */
  chat?: { app: string; at: string };
  /** ADR 0101: decrypted view only. Living Page metadata from inside ciphertext. */
  page?: LivingPageMeta;
}

/**
 * ADR 0085 D4: a connected app asked that `newId` replace `oldId`. It waits
 * here until the user confirms it on a device. Ids only, never content.
 */
export interface PendingReplace {
  /** Stable for the life of the entry: row ids are renamed by an ack, this never is. */
  replaceId: string;
  scope: string;
  oldId: string;
  newId: string;
  createdAt: string;
}

/** ADR 0093: one cleanup record to store. The fields beside the content are checked, never stored. */
export interface CloudTidyPut {
  recordId: string;
  content: string;
  cap: number;
  rowsMax: number;
  named: string[];
  scope: string;
}

/**
 * ADR 0092: one answer record. In the clear: the id, the origin, the pending
 * flag and the time. Everything else is inside the "nka1:" ciphertext.
 * `connector`: a Cloud app's answer waiting for a device. `vault`: the one
 * record holding the device's answered pairs, state and date only. `tidy`:
 * one cleanup change from a Cloud app, waiting for a device (ADR 0093).
 */
export interface SharedAnswer {
  answerId: string;
  /** 'vault', 'connector', 'tidy', or a kind a newer build wrote. */
  origin: string;
  pending: boolean;
  content: string;
  createdAt: string;
}

/** The record kinds that hold what an app reported, as opposed to the device's own `vault` record (ADR 0099). */
export const REPORT_ORIGINS: readonly string[] = ['connector', 'tidy'];

/** The answer id of an account's `vault` record: there is one per account. */
export const VAULT_ANSWERS_ID = 'vault';

/** The base_revision of a document created on the connector, where no base exists (ADR 0063). */
export const BASE_NEW = 'new';

/** One connector-born row for writeConnectorRows: ciphertext only, always origin 'connector' and pending. */
export interface ConnectorRowInsert {
  entryId: string;
  content: string;
  /** A vault entry id, BASE_NEW, or null for a row that is not a project document. */
  baseRevision: string | null;
}

/**
 * What a push claims about the vault it was taken from (ADR 0063 D5). `server`
 * is the first 16 hex of sha256(sync server URL), `version` the sync-server
 * version the device is in sync at. Both null for a client that sends no vault.
 */
export interface VaultOrderClaim {
  server: string | null;
  version: number | null;
  reset: boolean;
}

/** The claim an old client makes: none. Refused once any device recorded a pair. */
export const NO_VAULT_CLAIM: VaultOrderClaim = { server: null, version: null, reset: false };

/** A push older than the last one this account accepted (ADR 0063 D5, HTTP 428). */
export class StalePushError extends Error {
  constructor() {
    super('stale_push');
    this.name = 'StalePushError';
  }
}

/** A content-free record that a scope was unshared (ADR 0019 retention/deletion). */
export interface ScopeTombstone {
  scope: string;
  unsharedAt: string;
}

/**
 * A content-free audit row, mirroring the CallLogEntry shape from
 * packages/mcp-server/src/log.ts. NEVER carries content — only counts and ids.
 */
export interface ConnectorAuditEntry {
  ts: string;
  accountHash: string;
  tool: string;
  params: { query_terms?: number; limit?: number };
  ok: boolean;
  resultCount: number;
  /** The entry ids disclosed by this call — the disclosure ledger, ids only. */
  resultIds: string[];
}

/** One oauth_clients row as stored, for the ADR 0061 secret migration. */
export interface StoredClientRow {
  clientId: string;
  clientJson: string;
  clientSecretHash: string | null;
}

/** Counts from the ADR 0061 cleanup of used and expired OAuth rows. */
export interface OAuthGcResult {
  codes: number;
  tokens: number;
}

export interface ConnectorStorage {
  // --- accounts ---
  /** Idempotently record that an account exists (keyed by sha256(connector_token)). */
  upsertAccount(accountHash: string): Promise<void>;
  /** Read-only: does an account row exist? Never creates one (ADR 0061). */
  hasAccount(accountHash: string): Promise<boolean>;
  /**
   * Stamp a billing grace window (C3): the ms-since-epoch until which this
   * account is entitled, set when the desktop forwards a valid entitlement. Only
   * ever advances (a later push refreshes it); never moves backward.
   */
  setEntitledUntil(accountHash: string, untilMs: number): Promise<void>;
  /** The account's entitled-until stamp (ms since epoch), or null if never set. */
  getEntitledUntil(accountHash: string): Promise<number | null>;
  /**
   * Bind an attestation nonce hash to the first account presenting it (ADR 0081),
   * atomically. True when bound to this account, now or before; false when
   * another account holds it.
   */
  bindEntitlementNonce(nonceHash: string, accountHash: string, expiresAtMs: number, nowMs: number): Promise<boolean>;
  /**
   * Race-safe create of the account's DEK wrap (ADR 0020): a SINGLE statement
   * `SET dek_wrap = COALESCE(dek_wrap, candidate) ... RETURNING dek_wrap`, so two
   * concurrent first-writers converge — whatever comes back IS the account wrap
   * (the loser must unwrap the RETURNED wrap, not its own candidate). The account
   * row must already exist (call after upsertAccount); throws if it does not.
   */
  ensureAccountDekWrap(accountHash: string, candidateWrap: string): Promise<string>;
  /** The account's DEK wrapped under the connector-token KEK, or null if none yet. */
  getAccountDekWrap(accountHash: string): Promise<string | null>;
  /** Swap in a re-locked wrap only if the stored one is still `expectedWrap` (pepper rotation). */
  replaceAccountDekWrap(accountHash: string, expectedWrap: string, newWrap: string): Promise<void>;

  // --- pairing codes (single-use, short TTL) ---
  putPairingCode(codeHash: string, accountHash: string, expiresAt: number, dekWrap: string): Promise<void>;
  /**
   * Atomically consume a pairing code: returns the bound accountHash + the DEK
   * wrap iff the code exists, is unconsumed, and is unexpired — and flips it
   * consumed in the SAME statement (no read-then-write race → no double-spend).
   * Otherwise null.
   */
  consumePairingCode(codeHash: string): Promise<{ accountHash: string; dekWrap: string } | null>;

  // --- OAuth clients (RFC 7591 DCR) ---
  getClient(clientId: string): Promise<OAuthClientInformationFull | undefined>;
  /**
   * Persist a registered client. `clientSecretHash` is sha256 of the SDK-issued
   * secret when the client is confidential (null for public/PKCE clients — the
   * common case for Claude/ChatGPT). See the SDK-gap note in the report re: the
   * full client JSON.
   */
  registerClient(client: OAuthClientInformationFull, clientSecretHash: string | null): Promise<void>;
  /** The stored client JSON (parsed) plus its secret hash column (ADR 0061). */
  getClientRecord(
    clientId: string,
  ): Promise<{ info: OAuthClientInformationFull; clientSecretHash: string | null } | undefined>;
  /** Rows whose JSON mentions client_secret at all (a loose prefilter; the caller parses). */
  listClientSecretCandidates(): Promise<StoredClientRow[]>;
  /**
   * Compare-and-swap one client row: set JSON and hash together only if the
   * JSON is still `oldJson`. Returns whether a row changed.
   */
  casClientRow(clientId: string, oldJson: string, newJson: string, clientSecretHash: string): Promise<boolean>;

  // --- OAuth authorization codes ---
  putCode(codeHash: string, rec: StoredOAuthCode): Promise<void>;
  /** Non-consuming read (unconsumed + unexpired), used for the PKCE challenge lookup. */
  getCode(codeHash: string): Promise<StoredOAuthCode | null>;
  /** Atomic single-use consume at token exchange (unconsumed + unexpired → flip + return). */
  consumeCode(codeHash: string): Promise<StoredOAuthCode | null>;

  // --- OAuth access/refresh tokens ---
  putToken(tokenHash: string, rec: StoredOAuthToken): Promise<void>;
  getToken(tokenHash: string): Promise<StoredOAuthToken | null>;
  deleteToken(tokenHash: string): Promise<void>;
  /**
   * Atomically consume a REFRESH token: a single `DELETE ... WHERE kind='refresh'
   * AND unexpired RETURNING *`. Replaces the get-then-delete rotation flow and
   * closes the pre-existing OAuth 2.1 race where two concurrent refreshes both
   * succeeded — the loser now finds nothing (invalid_grant). Returns the deleted
   * row (incl. its dekWrap) or null.
   */
  consumeToken(tokenHash: string): Promise<StoredOAuthToken | null>;

  // --- shared entries (the opt-in plaintext carve-out) ---
  /** Seed/replace a single shared entry (C1 seeding + the /debug/seed route). */
  putEntry(accountHash: string, entry: SharedEntry): Promise<void>;
  /** Every shared entry for exactly this account — the scope-isolation boundary. */
  listEntries(accountHash: string): Promise<SharedEntry[]>;
  /**
   * C2 "make these scopes match" push: upsert every entry in `entries`, then
   * DELETE any existing row in one of `scopes` whose entryId is not in `entries`.
   * After this call the account's rows for each scope in `scopes` are EXACTLY the
   * provided ones (a forgotten/removed vault entry disappears server-side). A
   * scope in `scopes` with no entries in the payload is cleared entirely. Callers
   * must guarantee every entry.scope ∈ scopes (the server route validates this).
   *
   * ADR 0063: the push first applies `claim` to the account's vault order and
   * throws StalePushError, changing nothing, when the claim is older. Every
   * pushed scope's counter goes up once and every upserted row carries it.
   */
  replaceScopes(accountHash: string, scopes: string[], entries: SharedEntry[], claim?: VaultOrderClaim): Promise<void>;
  /**
   * ADR 0038 addendum: check tombstones, replaceScopes, and conditionally
   * delete tombstones whose unshared_at <= the accepted shared_at, atomically.
   * Throws TombstoneConflictError when any pushed scope is blocked, checked
   * before the vault order, then StalePushError as replaceScopes does.
   */
  replaceScopesAcceptingReshare(
    accountHash: string,
    scopes: string[],
    entries: SharedEntry[],
    sharedAt: Record<string, string | undefined>,
    claim?: VaultOrderClaim,
  ): Promise<void>;
  /** The vault order the account last accepted (ADR 0063 D5). */
  getVaultOrder(accountHash: string): Promise<{ server: string | null; version: number | null }>;
  /**
   * Unshare: delete every row in `scope` for this account and upsert a
   * content-free tombstone (one row per account+scope, latest unshared_at).
   * Returns how many rows were deleted.
   */
  deleteScope(accountHash: string, scope: string): Promise<number>;
  /**
   * ADR 0061 unshare, one statement: delete the scope's rows; write or refresh
   * the tombstone when rows were deleted or one exists; a NEW tombstone for a
   * scope with no rows only when the name is at most 1024 bytes, the account
   * has fewer than 1000, and (paid, or the account was stamped at least once).
   */
  unshareScope(
    accountHash: string,
    scope: string,
    opts: { paid: boolean },
  ): Promise<{ deleted: number; newTombstones: number }>;
  /** The account's unshare tombstones (audit / inspection). */
  listTombstones(accountHash: string): Promise<ScopeTombstone[]>;

  // --- write-back down-sync (C3) ---
  /** A single row by id, or null. memory_forget reads this to decide cancel-vs-enqueue. */
  getEntry(accountHash: string, entryId: string): Promise<SharedEntry | null>;
  /**
   * ADR 0063: the scope's write counter, creating it at 0 if absent. A cloud
   * write reads this BEFORE it reads the rows it decides on.
   */
  readScopeSeq(accountHash: string, scope: string): Promise<number>;
  /**
   * ADR 0063 D2: insert connector-born rows and delete the one pending row they
   * replace, in one statement that first moves the scope counter. With
   * `expectedSeq` set the move is a compare-and-swap: when the counter is no
   * longer `expectedSeq`, nothing is written and the result is null. With null
   * it always moves. Returns the counter value the rows carry.
   */
  writeConnectorRows(
    accountHash: string,
    scope: string,
    write: { expectedSeq: number | null; rows: ConnectorRowInsert[]; replacedId: string | null },
  ): Promise<number | null>;
  /** ADR 0101 W-4: per-page opaque CAS counter, decoupled from scope_seq. */
  readDocSeq(accountHash: string, scope: string, docTag: string): Promise<number>;
  /** ADR 0101 W-4: atomic CAS over (accountHash, scope, docTag) only; decoupled from scope_seq. */
  writeConnectorPageRows(
    accountHash: string,
    scope: string,
    docTag: string,
    write: { expectedSeq: number | null; rows: ConnectorRowInsert[]; replacedId: string | null },
  ): Promise<number | null>;
  /**
   * ADR 0063: delete exactly these rows, and only while they are still
   * pending, moving each touched scope's counter. Returns how many went.
   */
  discardPending(accountHash: string, entryIds: string[]): Promise<number>;
  /** Connector-born rows not yet delivered to the client (origin='connector' AND pending). */
  listPendingEntries(accountHash: string): Promise<SharedEntry[]>;
  /**
   * Queue a forget of an already-delivered entry so the client tombstones it on
   * the next down-sync. Idempotent (re-queuing the same id is a no-op).
   */
  enqueueForget(accountHash: string, entryId: string): Promise<void>;
  /** Entry ids with a queued forget — hidden from retrieve/list, sent on /client/pending. */
  listPendingForgets(accountHash: string): Promise<string[]>;
  /**
   * Ack a delivered connector row: remap its server id → the client's local
   * entry id and clear `pending`. Collision-safe (drops any pre-existing row
   * already under the local id first). No-op if the server id no longer exists,
   * including the drop. The renamed row carries a new scope counter value.
   */
  ackEntry(accountHash: string, serverId: string, localEntryId: string): Promise<void>;
  /** Apply an acked forget: delete BOTH the pending_forgets row and the shared_entries row, moving its scope counter. */
  applyForget(accountHash: string, entryId: string): Promise<void>;
  /**
   * ADR 0085 D4: queue a cloud replace for the user to confirm. Idempotent on
   * replaceId. ackEntry re-points both of its ids; unshareScope drops the
   * scope's entries.
   */
  enqueueReplace(accountHash: string, replace: Omit<PendingReplace, 'createdAt'>): Promise<void>;
  /** Every queued replace for the account, oldest first. The caller decides which are still live. */
  listPendingReplaces(accountHash: string): Promise<PendingReplace[]>;
  /** Delete these queue entries by replaceId (applied, refused or dead). Returns how many went. */
  dropReplaces(accountHash: string, replaceIds: string[]): Promise<number>;
  /**
   * ADR 0095 D4: the user declined a cloud forget. Delete only the queue rows;
   * the shared rows stay and cloud apps see them again. Returns how many went.
   */
  keepForgets(accountHash: string, entryIds: string[]): Promise<number>;

  // --- answers (ADR 0092) ---
  /** Store a Cloud app's answer as pending, in one statement that counts first. False when `cap` already wait. */
  putCloudAnswer(accountHash: string, answerId: string, content: string, cap: number): Promise<boolean>;
  /** Every sealed record, oldest first, with the tombstoned scope names, read as one snapshot (ADR 0099 D6). */
  readReports(accountHash: string): Promise<{ records: SharedAnswer[]; tombstoned: Set<string> }>;
  /** Delete app reports whose id and exact sealed bytes both match, so a newer record under the same id stays. */
  dropReports(accountHash: string, reports: { answerId: string; content: string }[]): Promise<void>;
  /** Replace the account's `vault` record with this sealed set. */
  replaceVaultAnswers(accountHash: string, content: string): Promise<void>;
  /** Delete pending Cloud answers by id, once a device took them in. Returns how many went. */
  dropAnswers(accountHash: string, answerIds: string[]): Promise<number>;
  /**
   * ADR 0093: as putCloudAnswer, for a cleanup record; counted apart from
   * answers. Also false, in the same step, when the waiting records would
   * change more than `rowsMax` memories, when a forget of one in `named` waits,
   * or when `scope` was unshared.
   */
  putCloudTidy(accountHash: string, record: CloudTidyPut): Promise<boolean>;
  /** readReports, after any save already in flight has landed. */
  readReportsSettled(accountHash: string): ReturnType<ConnectorStorage['readReports']>;
  /** Delete cleanup records by id, once a device settled them. Returns how many went. */
  dropTidies(accountHash: string, recordIds: string[]): Promise<number>;

  // --- audit ---
  appendAudit(entry: ConnectorAuditEntry): Promise<void>;

  // --- maintenance (ADR 0061) ---
  /** Delete every shared row isEncryptedRow rejects (content not starting "nkc1:"). */
  purgeLegacyPlaintext(): Promise<number>;
  /** Delete consumed or expired authorization codes and expired tokens. */
  gcOAuth(nowSec: number): Promise<OAuthGcResult>;
}

/** The ADR 0061 tombstone caps. */
export const MAX_TOMBSTONES_PER_ACCOUNT = 1000;
export const MAX_NEW_TOMBSTONE_SCOPE_BYTES = 1024;

interface PairingRow {
  accountHash: string;
  expiresAt: number;
  consumed: boolean;
  dekWrap: string;
}
interface CodeRow extends StoredOAuthCode {
  consumed: boolean;
}
interface ClientRow {
  json: string;
  clientSecretHash: string | null;
}

/**
 * In-memory storage — tests and local/dev runs. Not durable and NOT shared
 * across processes. Two `createConnectorServer()` instances built over the SAME
 * instance of this class share state, which is how the e2e simulates a
 * serverless cold start hitting a warm token.
 */
export class InMemoryConnectorStorage implements ConnectorStorage {
  /** accountHash -> DEK wrap (null until first created). */
  private accounts = new Map<string, string | null>();
  /** accountHash -> entitled-until (ms since epoch). */
  private entitledUntil = new Map<string, number>();
  private pairings = new Map<string, PairingRow>();
  private clients = new Map<string, ClientRow>();
  private codes = new Map<string, CodeRow>();
  private tokens = new Map<string, StoredOAuthToken>();
  /** accountHash -> (entryId -> entry) */
  private entries = new Map<string, Map<string, SharedEntry>>();
  /** accountHash -> tombstones */
  private tombstones = new Map<string, ScopeTombstone[]>();
  /** accountHash -> set of entry ids queued to be forgotten by the client (C3). */
  private pendingForgets = new Map<string, Set<string>>();
  /** accountHash -> (replaceId -> queued replace), ADR 0085 D4. */
  private pendingReplaces = new Map<string, Map<string, PendingReplace>>();
  /** accountHash -> (answerId -> answer record), ADR 0092. */
  private answers = new Map<string, Map<string, SharedAnswer>>();
  /** `${accountHash}\0${scope}` -> write counter (ADR 0063). NUL never reaches storage, so the key is unambiguous. */
  private scopeSeq = new Map<string, number>();
  private docSeq = new Map<string, number>();
  /** accountHash -> the vault order last accepted (ADR 0063 D5). */
  private vaultOrder = new Map<string, { server: string | null; version: number | null }>();
  private audit: ConnectorAuditEntry[] = [];

  private seqKey(accountHash: string, scope: string): string {
    return `${accountHash}\u0000${scope}`;
  }

  /** Move a scope's counter up by one, creating it, and return the new value. */
  private bumpSeq(accountHash: string, scope: string): number {
    const key = this.seqKey(accountHash, scope);
    const next = (this.scopeSeq.get(key) ?? 0) + 1;
    this.scopeSeq.set(key, next);
    return next;
  }

  private docSeqKey(accountHash: string, scope: string, docTag: string): string {
    return `${accountHash}\u0000${scope}\u0000${docTag}`;
  }

  private bumpDocSeq(accountHash: string, scope: string, docTag: string): number {
    const key = this.docSeqKey(accountHash, scope, docTag);
    const next = (this.docSeq.get(key) ?? 0) + 1;
    this.docSeq.set(key, next);
    return next;
  }

  private bumpScopeDocSeqs(accountHash: string, scope: string): void {
    const prefix = `${accountHash}\u0000${scope}\u0000`;
    for (const [k, seq] of [...this.docSeq.entries()]) {
      if (k.startsWith(prefix)) this.docSeq.set(k, seq + 1);
    }
  }

  /** The Neon guard statement, synchronously: record the claim if it is not older, else refuse. */
  private acceptVaultClaim(accountHash: string, claim: VaultOrderClaim): boolean {
    const cur = this.vaultOrder.get(accountHash) ?? { server: null, version: null };
    const accepted =
      claim.reset ||
      (claim.server === null
        ? cur.server === null
        : cur.server === null || cur.server !== claim.server || (cur.version ?? 0) <= (claim.version ?? 0));
    if (accepted) this.vaultOrder.set(accountHash, { server: claim.server, version: claim.version });
    return accepted;
  }

  async upsertAccount(accountHash: string): Promise<void> {
    if (!this.accounts.has(accountHash)) this.accounts.set(accountHash, null);
  }

  async hasAccount(accountHash: string): Promise<boolean> {
    return this.accounts.has(accountHash);
  }

  async ensureAccountDekWrap(accountHash: string, candidateWrap: string): Promise<string> {
    if (!this.accounts.has(accountHash)) {
      throw new Error('ensureAccountDekWrap: unknown account (upsertAccount first)');
    }
    const existing = this.accounts.get(accountHash);
    if (existing) return existing; // COALESCE semantics: first write wins
    this.accounts.set(accountHash, candidateWrap);
    return candidateWrap;
  }

  async getAccountDekWrap(accountHash: string): Promise<string | null> {
    return this.accounts.get(accountHash) ?? null;
  }

  async replaceAccountDekWrap(accountHash: string, expectedWrap: string, newWrap: string): Promise<void> {
    if (this.accounts.get(accountHash) === expectedWrap) this.accounts.set(accountHash, newWrap);
  }

  async setEntitledUntil(accountHash: string, untilMs: number): Promise<void> {
    // Parity with Neon: the stamp is an upsert of the account row.
    if (!this.accounts.has(accountHash)) this.accounts.set(accountHash, null);
    const prev = this.entitledUntil.get(accountHash) ?? 0;
    if (untilMs > prev) this.entitledUntil.set(accountHash, untilMs);
  }

  async getEntitledUntil(accountHash: string): Promise<number | null> {
    return this.entitledUntil.get(accountHash) ?? null;
  }

  private readonly entitlementNonces = new Map<string, { accountHash: string; expiresAt: number }>();

  async bindEntitlementNonce(nonceHash: string, accountHash: string, expiresAtMs: number, nowMs: number): Promise<boolean> {
    const held = this.entitlementNonces.get(nonceHash);
    if (held && held.expiresAt > nowMs) return held.accountHash === accountHash;
    for (const [k, v] of this.entitlementNonces) if (v.expiresAt <= nowMs) this.entitlementNonces.delete(k);
    this.entitlementNonces.set(nonceHash, { accountHash, expiresAt: expiresAtMs });
    return true;
  }

  async putPairingCode(codeHash: string, accountHash: string, expiresAt: number, dekWrap: string): Promise<void> {
    this.pairings.set(codeHash, { accountHash, expiresAt, consumed: false, dekWrap });
  }

  async consumePairingCode(codeHash: string): Promise<{ accountHash: string; dekWrap: string } | null> {
    const now = Date.now();
    const row = this.pairings.get(codeHash);
    // DELETE-on-consume (ADR 0020 crypto review): the row (and its stored KEK
    // wrap) is GONE once used, so a consumed code is no longer a brute-force
    // oracle against the low-entropy pairing code. Opportunistically GC expired
    // codes too — a stale unconsumed code must not linger as an oracle either.
    for (const [k, r] of this.pairings) if (r.expiresAt <= now) this.pairings.delete(k);
    if (!row || row.consumed || row.expiresAt <= now) {
      this.pairings.delete(codeHash);
      return null;
    }
    this.pairings.delete(codeHash);
    return { accountHash: row.accountHash, dekWrap: row.dekWrap };
  }

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const row = this.clients.get(clientId);
    return row ? (JSON.parse(row.json) as OAuthClientInformationFull) : undefined;
  }

  async registerClient(client: OAuthClientInformationFull, clientSecretHash: string | null): Promise<void> {
    this.clients.set(client.client_id, { json: JSON.stringify(client), clientSecretHash });
  }

  async getClientRecord(
    clientId: string,
  ): Promise<{ info: OAuthClientInformationFull; clientSecretHash: string | null } | undefined> {
    const row = this.clients.get(clientId);
    if (!row) return undefined;
    return { info: JSON.parse(row.json) as OAuthClientInformationFull, clientSecretHash: row.clientSecretHash };
  }

  async listClientSecretCandidates(): Promise<StoredClientRow[]> {
    return [...this.clients.entries()]
      .filter(([, r]) => r.json.includes('client_secret'))
      .map(([clientId, r]) => ({ clientId, clientJson: r.json, clientSecretHash: r.clientSecretHash }));
  }

  async casClientRow(clientId: string, oldJson: string, newJson: string, clientSecretHash: string): Promise<boolean> {
    const row = this.clients.get(clientId);
    if (!row || row.json !== oldJson) return false;
    this.clients.set(clientId, { json: newJson, clientSecretHash });
    return true;
  }

  /** Test-only: write a raw client row exactly as a pre-0061 server or a DB writer would. */
  putRawClientRow(clientId: string, json: string, clientSecretHash: string | null): void {
    this.clients.set(clientId, { json, clientSecretHash });
  }

  async putCode(codeHash: string, rec: StoredOAuthCode): Promise<void> {
    this.codes.set(codeHash, { ...rec, consumed: false });
  }

  async getCode(codeHash: string): Promise<StoredOAuthCode | null> {
    const row = this.codes.get(codeHash);
    if (!row || row.consumed || row.expiresAt <= Date.now()) return null;
    const { consumed: _consumed, ...rec } = row;
    return rec;
  }

  async consumeCode(codeHash: string): Promise<StoredOAuthCode | null> {
    const row = this.codes.get(codeHash);
    if (!row || row.consumed || row.expiresAt <= Date.now()) return null;
    row.consumed = true;
    const { consumed: _consumed, ...rec } = row;
    return rec;
  }

  async putToken(tokenHash: string, rec: StoredOAuthToken): Promise<void> {
    this.tokens.set(tokenHash, { ...rec });
  }

  async getToken(tokenHash: string): Promise<StoredOAuthToken | null> {
    const row = this.tokens.get(tokenHash);
    return row ? { ...row } : null;
  }

  async deleteToken(tokenHash: string): Promise<void> {
    this.tokens.delete(tokenHash);
  }

  async consumeToken(tokenHash: string): Promise<StoredOAuthToken | null> {
    const row = this.tokens.get(tokenHash);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!row || row.kind !== 'refresh' || row.expiresAt <= nowSec) return null;
    this.tokens.delete(tokenHash);
    return { ...row };
  }

  async putEntry(accountHash: string, entry: SharedEntry): Promise<void> {
    let byId = this.entries.get(accountHash);
    if (!byId) {
      byId = new Map();
      this.entries.set(accountHash, byId);
    }
    byId.set(entry.entryId, { ...entry, writeSeq: entry.writeSeq ?? 0 });
  }

  async listEntries(accountHash: string): Promise<SharedEntry[]> {
    const byId = this.entries.get(accountHash);
    return byId ? [...byId.values()].map((e) => ({ ...e })) : [];
  }

  async replaceScopes(
    accountHash: string,
    scopes: string[],
    entries: SharedEntry[],
    claim: VaultOrderClaim = NO_VAULT_CLAIM,
  ): Promise<void> {
    if (!this.acceptVaultClaim(accountHash, claim)) throw new StalePushError();
    let byId = this.entries.get(accountHash);
    if (!byId) {
      byId = new Map();
      this.entries.set(accountHash, byId);
    }
    const seqByScope = new Map<string, number>();
    for (const s of new Set(scopes)) {
      seqByScope.set(s, this.bumpSeq(accountHash, s));
      this.bumpScopeDocSeqs(accountHash, s);
    }
    // Upsert everything provided, tracking which ids should survive per scope.
    const keepByScope = new Map<string, Set<string>>();
    for (const s of scopes) keepByScope.set(s, new Set());
    for (const e of entries) {
      const { baseRevision: _base, ...pushed } = e;
      byId.set(e.entryId, { ...pushed, origin: 'vault', pending: false, writeSeq: seqByScope.get(e.scope) ?? 0 });
      keepByScope.get(e.scope)?.add(e.entryId);
    }
    // Delete any pre-existing row in a pushed scope that the payload omitted —
    // EXCEPT an undelivered connector-born row (origin='connector' AND pending).
    // That row is a memory the AI created that the user hasn't pulled yet; a push
    // racing ahead of the down-sync must not destroy it (C3 critical fix).
    for (const [id, e] of [...byId.entries()]) {
      if (e.origin === 'connector' && e.pending === true) continue;
      if (keepByScope.has(e.scope) && !keepByScope.get(e.scope)!.has(id)) {
        byId.delete(id);
      }
    }
  }

  async deleteScope(accountHash: string, scope: string): Promise<number> {
    return (await this.unshareScope(accountHash, scope, { paid: true })).deleted;
  }

  async unshareScope(
    accountHash: string,
    scope: string,
    opts: { paid: boolean },
  ): Promise<{ deleted: number; newTombstones: number }> {
    const byId = this.entries.get(accountHash);
    let n = 0;
    if (byId) {
      for (const [id, e] of [...byId.entries()]) {
        if (e.scope === scope) {
          byId.delete(id);
          n++;
        }
      }
    }
    // ADR 0085 D4: a re-share pushes the same ids back, so the replace must go now, not when its rows vanish.
    const replaces = this.pendingReplaces.get(accountHash);
    for (const [id, r] of [...(replaces?.entries() ?? [])]) if (r.scope === scope) replaces!.delete(id);
    // Moves an existing counter only: a lapsed account's unshare of an unknown
    // name must not create rows (the ADR 0061 caps).
    if (this.scopeSeq.has(this.seqKey(accountHash, scope))) this.bumpSeq(accountHash, scope);
    this.bumpScopeDocSeqs(accountHash, scope);
    const list = this.tombstones.get(accountHash) ?? [];
    const now = new Date().toISOString();
    const existing = list.find((t) => t.scope === scope);
    let newTombstones = 0;
    if (existing) {
      if (!shouldKeepTombstone(existing.unsharedAt, now)) existing.unsharedAt = now;
    } else {
      const allowEmpty =
        Buffer.byteLength(scope, 'utf8') <= MAX_NEW_TOMBSTONE_SCOPE_BYTES &&
        list.length < MAX_TOMBSTONES_PER_ACCOUNT &&
        (opts.paid || this.entitledUntil.has(accountHash));
      if (n > 0 || allowEmpty) {
        list.push({ scope, unsharedAt: now });
        newTombstones = 1;
      }
    }
    this.tombstones.set(accountHash, list);
    // ADR 0099 D4: no other live scope has a row or a counter above 0, so no report is about a shared one.
    const unshared = new Set([scope, ...list.map((t) => t.scope)]);
    const counterStart = this.seqKey(accountHash, '');
    const sharedRow = [...(byId?.values() ?? [])].some((e) => !unshared.has(e.scope));
    const sharedCounter = [...this.scopeSeq].some(
      ([key, seq]) => seq > 0 && key.startsWith(counterStart) && !unshared.has(key.slice(counterStart.length)),
    );
    if (!sharedRow && !sharedCounter) {
      const answers = this.answers.get(accountHash);
      for (const [id, a] of [...(answers?.entries() ?? [])]) if (REPORT_ORIGINS.includes(a.origin)) answers!.delete(id);
    }
    return { deleted: n, newTombstones };
  }

  async replaceScopesAcceptingReshare(
    accountHash: string,
    scopes: string[],
    entries: SharedEntry[],
    sharedAt: Record<string, string | undefined>,
    claim: VaultOrderClaim = NO_VAULT_CLAIM,
  ): Promise<void> {
    const tombs = await this.listTombstones(accountHash);
    const conflicts = findTombstoneConflicts(tombs, scopes, sharedAt);
    if (conflicts.length > 0) throw new TombstoneConflictError(conflicts);
    await this.replaceScopes(accountHash, scopes, entries, claim);
    const list = this.tombstones.get(accountHash) ?? [];
    this.tombstones.set(
      accountHash,
      list.filter((t) => {
        const accepted = sharedAt[t.scope];
        if (accepted === undefined || !scopes.includes(t.scope)) return true;
        return shouldKeepTombstone(t.unsharedAt, accepted);
      }),
    );
  }

  async listTombstones(accountHash: string): Promise<ScopeTombstone[]> {
    return (this.tombstones.get(accountHash) ?? []).map((t) => ({ ...t }));
  }

  async getEntry(accountHash: string, entryId: string): Promise<SharedEntry | null> {
    const e = this.entries.get(accountHash)?.get(entryId);
    return e ? { ...e } : null;
  }

  async getVaultOrder(accountHash: string): Promise<{ server: string | null; version: number | null }> {
    return { ...(this.vaultOrder.get(accountHash) ?? { server: null, version: null }) };
  }

  async readScopeSeq(accountHash: string, scope: string): Promise<number> {
    const key = this.seqKey(accountHash, scope);
    if (!this.scopeSeq.has(key)) this.scopeSeq.set(key, 0);
    return this.scopeSeq.get(key)!;
  }

  async readDocSeq(accountHash: string, scope: string, docTag: string): Promise<number> {
    const key = this.docSeqKey(accountHash, scope, docTag);
    if (!this.docSeq.has(key)) this.docSeq.set(key, 0);
    return this.docSeq.get(key)!;
  }

  async writeConnectorPageRows(
    accountHash: string,
    scope: string,
    docTag: string,
    write: { expectedSeq: number | null; rows: ConnectorRowInsert[]; replacedId: string | null },
  ): Promise<number | null> {
    const key = this.docSeqKey(accountHash, scope, docTag);
    if (write.expectedSeq !== null && (this.docSeq.get(key) ?? null) !== write.expectedSeq) return null;
    const seq = this.bumpDocSeq(accountHash, scope, docTag);
    let byId = this.entries.get(accountHash);
    if (!byId) {
      byId = new Map();
      this.entries.set(accountHash, byId);
    }
    const now = new Date().toISOString();
    for (const r of write.rows) {
      byId.set(r.entryId, {
        entryId: r.entryId,
        scope,
        type: '',
        content: r.content,
        entryHash: '',
        origin: 'connector',
        pending: true,
        ...(r.baseRevision === null ? {} : { baseRevision: r.baseRevision }),
        writeSeq: seq,
        createdAt: now,
      });
    }
    if (write.replacedId !== null && write.rows.length > 0 && byId.get(write.replacedId)?.pending === true) {
      byId.delete(write.replacedId);
    }
    return seq;
  }

  async writeConnectorRows(
    accountHash: string,
    scope: string,
    write: { expectedSeq: number | null; rows: ConnectorRowInsert[]; replacedId: string | null },
  ): Promise<number | null> {
    // No await between the compare and the writes: this is the in-memory
    // twin of the single Neon statement.
    const key = this.seqKey(accountHash, scope);
    if (write.expectedSeq !== null && (this.scopeSeq.get(key) ?? null) !== write.expectedSeq) return null;
    const seq = this.bumpSeq(accountHash, scope);
    let byId = this.entries.get(accountHash);
    if (!byId) {
      byId = new Map();
      this.entries.set(accountHash, byId);
    }
    const now = new Date().toISOString();
    for (const r of write.rows) {
      byId.set(r.entryId, {
        entryId: r.entryId,
        scope,
        type: '',
        content: r.content,
        entryHash: '',
        origin: 'connector',
        pending: true,
        ...(r.baseRevision === null ? {} : { baseRevision: r.baseRevision }),
        writeSeq: seq,
        createdAt: now,
      });
    }
    if (write.replacedId !== null && write.rows.length > 0 && byId.get(write.replacedId)?.pending === true) {
      byId.delete(write.replacedId);
    }
    return seq;
  }

  async discardPending(accountHash: string, entryIds: string[]): Promise<number> {
    const byId = this.entries.get(accountHash);
    if (!byId) return 0;
    const doomed = [...new Set(entryIds)].flatMap((id) => {
      const e = byId.get(id);
      return e?.pending === true ? [e] : [];
    });
    for (const scope of new Set(doomed.map((e) => e.scope))) {
      this.bumpSeq(accountHash, scope);
      this.bumpScopeDocSeqs(accountHash, scope);
    }
    for (const e of doomed) byId.delete(e.entryId);
    return doomed.length;
  }

  async listPendingEntries(accountHash: string): Promise<SharedEntry[]> {
    const byId = this.entries.get(accountHash);
    if (!byId) return [];
    return [...byId.values()].filter((e) => e.origin === 'connector' && e.pending === true).map((e) => ({ ...e }));
  }

  async enqueueForget(accountHash: string, entryId: string): Promise<void> {
    let set = this.pendingForgets.get(accountHash);
    if (!set) {
      set = new Set();
      this.pendingForgets.set(accountHash, set);
    }
    set.add(entryId);
  }

  async listPendingForgets(accountHash: string): Promise<string[]> {
    return [...(this.pendingForgets.get(accountHash) ?? [])];
  }

  async ackEntry(accountHash: string, serverId: string, localEntryId: string): Promise<void> {
    // Re-point any forget queued against the server id onto the vault-local id,
    // so a forget that raced in between the client's fetch and this ack still
    // tombstones the delivered vault entry (never orphaned).
    const forgets = this.pendingForgets.get(accountHash);
    if (forgets?.has(serverId)) {
      forgets.delete(serverId);
      forgets.add(localEntryId);
    }
    // ADR 0085 D4: either side of a queued replace may be an undelivered row.
    for (const r of this.pendingReplaces.get(accountHash)?.values() ?? []) {
      if (r.oldId === serverId) r.oldId = localEntryId;
      if (r.newId === serverId) r.newId = localEntryId;
    }
    const byId = this.entries.get(accountHash);
    const row = byId?.get(serverId);
    if (!byId || !row) return;
    const writeSeq = this.bumpSeq(accountHash, row.scope);
    this.bumpScopeDocSeqs(accountHash, row.scope);
    byId.delete(serverId);
    // Collision-safe: overwrite any row already under the local id (the dedupe path).
    byId.set(localEntryId, { ...row, entryId: localEntryId, pending: false, writeSeq });
  }

  async applyForget(accountHash: string, entryId: string): Promise<void> {
    this.pendingForgets.get(accountHash)?.delete(entryId);
    const row = this.entries.get(accountHash)?.get(entryId);
    if (row) {
      this.bumpSeq(accountHash, row.scope);
      this.bumpScopeDocSeqs(accountHash, row.scope);
    }
    this.entries.get(accountHash)?.delete(entryId);
  }

  async enqueueReplace(accountHash: string, replace: Omit<PendingReplace, 'createdAt'>): Promise<void> {
    let byId = this.pendingReplaces.get(accountHash);
    if (!byId) {
      byId = new Map();
      this.pendingReplaces.set(accountHash, byId);
    }
    if (!byId.has(replace.replaceId)) byId.set(replace.replaceId, { ...replace, createdAt: new Date().toISOString() });
  }

  async listPendingReplaces(accountHash: string): Promise<PendingReplace[]> {
    // A Map keeps insertion order, which is queue order.
    return [...(this.pendingReplaces.get(accountHash)?.values() ?? [])].map((r) => ({ ...r }));
  }

  async dropReplaces(accountHash: string, replaceIds: string[]): Promise<number> {
    const byId = this.pendingReplaces.get(accountHash);
    let n = 0;
    for (const id of new Set(replaceIds)) if (byId?.delete(id)) n++;
    return n;
  }

  async keepForgets(accountHash: string, entryIds: string[]): Promise<number> {
    const queued = this.pendingForgets.get(accountHash);
    let n = 0;
    for (const id of new Set(entryIds)) if (queued?.delete(id)) n++;
    return n;
  }

  async putCloudAnswer(accountHash: string, answerId: string, content: string, cap: number): Promise<boolean> {
    return this.putAnswerRecord('connector', accountHash, answerId, content, cap);
  }

  async putCloudTidy(accountHash: string, record: CloudTidyPut): Promise<boolean> {
    const held = [...(this.answers.get(accountHash)?.values() ?? [])].filter((a) => a.origin === 'tidy');
    const rows = held.reduce((n, a) => n + tidyRecordRows(a.answerId), 0);
    if (rows + tidyRecordRows(record.recordId) > record.rowsMax) return false;
    if (record.named.some((id) => this.pendingForgets.get(accountHash)?.has(id) === true)) return false;
    if ((this.tombstones.get(accountHash) ?? []).some((t) => t.scope === record.scope)) return false;
    return this.putAnswerRecord('tidy', accountHash, record.recordId, record.content, record.cap);
  }

  async readReportsSettled(accountHash: string): ReturnType<ConnectorStorage['readReports']> {
    return this.readReports(accountHash);
  }

  private putAnswerRecord(origin: 'connector' | 'tidy', accountHash: string, answerId: string, content: string, cap: number): boolean {
    let byId = this.answers.get(accountHash);
    if (!byId) {
      byId = new Map();
      this.answers.set(accountHash, byId);
    }
    if ([...byId.values()].filter((a) => a.origin === origin).length >= cap) return false;
    if (origin === 'tidy' && byId.has(answerId)) return false;
    if (!byId.has(answerId)) byId.set(answerId, { answerId, origin, pending: true, content, createdAt: new Date().toISOString() });
    return true;
  }

  async readReports(accountHash: string): Promise<{ records: SharedAnswer[]; tombstoned: Set<string> }> {
    return {
      records: [...(this.answers.get(accountHash)?.values() ?? [])].map((a) => ({ ...a })),
      tombstoned: new Set((this.tombstones.get(accountHash) ?? []).map((t) => t.scope)),
    };
  }

  async dropReports(accountHash: string, reports: { answerId: string; content: string }[]): Promise<void> {
    const byId = this.answers.get(accountHash);
    for (const r of reports) {
      const held = byId?.get(r.answerId);
      if (held && REPORT_ORIGINS.includes(held.origin) && held.content === r.content) byId!.delete(r.answerId);
    }
  }

  async replaceVaultAnswers(accountHash: string, content: string): Promise<void> {
    let byId = this.answers.get(accountHash);
    if (!byId) {
      byId = new Map();
      this.answers.set(accountHash, byId);
    }
    byId.delete(VAULT_ANSWERS_ID);
    byId.set(VAULT_ANSWERS_ID, { answerId: VAULT_ANSWERS_ID, origin: 'vault', pending: false, content, createdAt: new Date().toISOString() });
  }

  async dropAnswers(accountHash: string, answerIds: string[]): Promise<number> {
    return this.dropAnswerRecords('connector', accountHash, answerIds);
  }

  async dropTidies(accountHash: string, recordIds: string[]): Promise<number> {
    return this.dropAnswerRecords('tidy', accountHash, recordIds);
  }

  private dropAnswerRecords(origin: 'connector' | 'tidy', accountHash: string, answerIds: string[]): number {
    const byId = this.answers.get(accountHash);
    let n = 0;
    for (const id of new Set(answerIds)) {
      if (byId?.get(id)?.origin === origin && byId.delete(id)) n++;
    }
    return n;
  }

  async appendAudit(entry: ConnectorAuditEntry): Promise<void> {
    this.audit.push({ ...entry });
  }

  async purgeLegacyPlaintext(): Promise<number> {
    let n = 0;
    for (const byId of this.entries.values()) {
      for (const [id, e] of [...byId.entries()]) {
        if (!e.content.startsWith('nkc1:')) {
          byId.delete(id);
          n++;
        }
      }
    }
    return n;
  }

  async gcOAuth(nowSec: number): Promise<OAuthGcResult> {
    let codes = 0;
    let tokens = 0;
    for (const [k, r] of [...this.codes.entries()]) {
      if (r.consumed || r.expiresAt <= nowSec * 1000) {
        this.codes.delete(k);
        codes++;
      }
    }
    for (const [k, r] of [...this.tokens.entries()]) {
      if (r.expiresAt <= nowSec) {
        this.tokens.delete(k);
        tokens++;
      }
    }
    return { codes, tokens };
  }

  /** Test-only accessor for the audit ledger. */
  auditRows(): ConnectorAuditEntry[] {
    return this.audit.map((e) => ({ ...e }));
  }

  /**
   * Test-only: serialize EVERY value this store holds — accounts, wraps, codes,
   * tokens, entries, tombstones, forgets, audit. The ADR 0020 canary test walks
   * this after every operation to prove no plaintext ever touches storage.
   */
  dumpState(): string {
    return JSON.stringify({
      accounts: [...this.accounts.entries()],
      entitledUntil: [...this.entitledUntil.entries()],
      pairings: [...this.pairings.entries()],
      clients: [...this.clients.entries()],
      codes: [...this.codes.entries()],
      tokens: [...this.tokens.entries()],
      entries: [...this.entries.entries()].map(([a, m]) => [a, [...m.entries()]]),
      tombstones: [...this.tombstones.entries()],
      pendingForgets: [...this.pendingForgets.entries()].map(([a, s]) => [a, [...s]]),
      pendingReplaces: [...this.pendingReplaces.entries()].map(([a, m]) => [a, [...m.values()]]),
      answers: [...this.answers.entries()].map(([a, m]) => [a, [...m.values()]]),
      scopeSeq: [...this.scopeSeq.entries()],
      docSeq: [...this.docSeq.entries()],
      vaultOrder: [...this.vaultOrder.entries()],
      audit: this.audit,
    });
  }
}
