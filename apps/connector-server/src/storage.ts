import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { tidyRecordRows } from './tidy.js';
import { findTombstoneConflicts, shouldKeepTombstone, TombstoneConflictError } from './tombstones.js';
import type { LivingPageMeta } from './generated/living-page-doc.js';

export interface StoredOAuthCode {
  clientId: string;
  accountHash: string;
  pkceChallenge: string;
  redirectUri: string;
  /** RFC 8707 resource this code is bound to (always <PUBLIC_URL>/mcp). */
  audience: string;
  expiresAt: number;
  dekWrap: string;
  /** The account's swap count when this sign-in started (ADR 0116). Missing means 0. */
  swaps?: number;
}

/** An access- or refresh-token record. `expiresAt` is SECONDS since epoch (matches AuthInfo). */
export interface StoredOAuthToken {
  clientId: string;
  accountHash: string;
  audience: string;
  expiresAt: number;
  kind: 'access' | 'refresh';
  dekWrap: string;
  swaps?: number;
}

export interface SharedEntry {
  entryId: string;
  scope: string;
  type: string;
  content: string;
  entryHash?: string;
  origin?: 'vault' | 'connector';
  pending?: boolean;
  baseRevision?: string;
  writeSeq?: number;
  createdAt: string;
  confirmed?: boolean;
  archive?: boolean;
  chat?: { app: string; at: string };
  page?: LivingPageMeta;
}

export interface PendingReplace {
  replaceId: string;
  scope: string;
  oldId: string;
  newId: string;
  createdAt: string;
}

export interface CloudTidyPut {
  recordId: string;
  content: string;
  cap: number;
  rowsMax: number;
  named: string[];
  scope: string;
}

export interface SharedAnswer {
  answerId: string;
  origin: string;
  pending: boolean;
  content: string;
  createdAt: string;
}

export const REPORT_ORIGINS: readonly string[] = ['connector', 'tidy'];

export const VAULT_ANSWERS_ID = 'vault';

export const BASE_NEW = 'new';

export interface ConnectorRowInsert {
  entryId: string;
  content: string;
  baseRevision: string | null;
}

export interface VaultOrderClaim {
  server: string | null;
  version: number | null;
  reset: boolean;
}

export const NO_VAULT_CLAIM: VaultOrderClaim = { server: null, version: null, reset: false };

export class StalePushError extends Error {
  constructor() {
    super('stale_push');
    this.name = 'StalePushError';
  }
}

export interface ScopeTombstone {
  scope: string;
  unsharedAt: string;
}

export interface ConnectorAuditEntry {
  ts: string;
  accountHash: string;
  tool: string;
  params: { query_terms?: number; limit?: number };
  ok: boolean;
  resultCount: number;
  resultIds: string[];
}

export interface StoredClientRow {
  clientId: string;
  clientJson: string;
  clientSecretHash: string | null;
}

export interface OAuthGcResult {
  codes: number;
  tokens: number;
}

export interface ConnectorStorage {
  upsertAccount(accountHash: string): Promise<void>;
  hasAccount(accountHash: string): Promise<boolean>;
  setEntitledUntil(accountHash: string, untilMs: number): Promise<void>;
  getEntitledUntil(accountHash: string): Promise<number | null>;
  bindEntitlementNonce(nonceHash: string, accountHash: string, expiresAtMs: number, nowMs: number): Promise<boolean>;
  ensureAccountDekWrap(accountHash: string, candidateWrap: string): Promise<string>;
  getAccountDekWrap(accountHash: string): Promise<string | null>;
  replaceAccountDekWrap(accountHash: string, expectedWrap: string, newWrap: string): Promise<void>;

  /** The three puts below save nothing and answer false when the account's credential was swapped since. */
  putPairingCode(codeHash: string, accountHash: string, expiresAt: number, dekWrap: string, swaps?: number): Promise<boolean>;
  consumePairingCode(codeHash: string): Promise<{ accountHash: string; dekWrap: string; swaps?: number } | null>;

  getClient(clientId: string): Promise<OAuthClientInformationFull | undefined>;
  registerClient(client: OAuthClientInformationFull, clientSecretHash: string | null): Promise<void>;
  getClientRecord(
    clientId: string,
  ): Promise<{ info: OAuthClientInformationFull; clientSecretHash: string | null } | undefined>;
  listClientSecretCandidates(): Promise<StoredClientRow[]>;
  casClientRow(clientId: string, oldJson: string, newJson: string, clientSecretHash: string): Promise<boolean>;

  putCode(codeHash: string, rec: StoredOAuthCode): Promise<boolean>;
  getCode(codeHash: string): Promise<StoredOAuthCode | null>;
  consumeCode(codeHash: string): Promise<StoredOAuthCode | null>;

  putToken(tokenHash: string, rec: StoredOAuthToken): Promise<boolean>;
  getToken(tokenHash: string): Promise<StoredOAuthToken | null>;
  deleteToken(tokenHash: string): Promise<void>;
  consumeToken(tokenHash: string): Promise<StoredOAuthToken | null>;

  putEntry(accountHash: string, entry: SharedEntry): Promise<void>;
  listEntries(accountHash: string): Promise<SharedEntry[]>;
  replaceScopes(accountHash: string, scopes: string[], entries: SharedEntry[], claim?: VaultOrderClaim): Promise<void>;
  replaceScopesAcceptingReshare(
    accountHash: string,
    scopes: string[],
    entries: SharedEntry[],
    sharedAt: Record<string, string | undefined>,
    claim?: VaultOrderClaim,
  ): Promise<void>;
  getVaultOrder(accountHash: string): Promise<{ server: string | null; version: number | null }>;
  deleteScope(accountHash: string, scope: string): Promise<number>;
  unshareScope(
    accountHash: string,
    scope: string,
    opts: { paid: boolean },
  ): Promise<{ deleted: number; newTombstones: number }>;
  listTombstones(accountHash: string): Promise<ScopeTombstone[]>;

  getEntry(accountHash: string, entryId: string): Promise<SharedEntry | null>;
  readScopeSeq(accountHash: string, scope: string): Promise<number>;
  writeConnectorRows(
    accountHash: string,
    scope: string,
    write: { expectedSeq: number | null; rows: ConnectorRowInsert[]; replacedId: string | null },
  ): Promise<number | null>;
  readDocSeq(accountHash: string, scope: string, docTag: string): Promise<number>;
  writeConnectorPageRows(
    accountHash: string,
    scope: string,
    docTag: string,
    write: { expectedSeq: number | null; rows: ConnectorRowInsert[]; replacedId: string | null },
  ): Promise<number | null>;
  discardPending(accountHash: string, entryIds: string[]): Promise<number>;
  listPendingEntries(accountHash: string): Promise<SharedEntry[]>;
  enqueueForget(accountHash: string, entryId: string): Promise<void>;
  listPendingForgets(accountHash: string): Promise<string[]>;
  ackEntry(accountHash: string, serverId: string, localEntryId: string): Promise<void>;
  applyForget(accountHash: string, entryId: string): Promise<void>;
  enqueueReplace(accountHash: string, replace: Omit<PendingReplace, 'createdAt'>): Promise<void>;
  listPendingReplaces(accountHash: string): Promise<PendingReplace[]>;
  dropReplaces(accountHash: string, replaceIds: string[]): Promise<number>;
  keepForgets(accountHash: string, entryIds: string[]): Promise<number>;

  putCloudAnswer(accountHash: string, answerId: string, content: string, cap: number): Promise<boolean>;
  readReports(accountHash: string): Promise<{ records: SharedAnswer[]; tombstoned: Set<string> }>;
  dropReports(accountHash: string, reports: { answerId: string; content: string }[]): Promise<void>;
  replaceVaultAnswers(accountHash: string, content: string): Promise<void>;
  dropAnswers(accountHash: string, answerIds: string[]): Promise<number>;
  putCloudTidy(accountHash: string, record: CloudTidyPut): Promise<boolean>;
  readReportsSettled(accountHash: string): ReturnType<ConnectorStorage['readReports']>;
  dropTidies(accountHash: string, recordIds: string[]): Promise<number>;

  appendAudit(entry: ConnectorAuditEntry): Promise<void>;

  purgeLegacyPlaintext(): Promise<number>;
  gcOAuth(nowSec: number): Promise<OAuthGcResult>;
}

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

export class InMemoryConnectorStorage implements ConnectorStorage {
  private accounts = new Map<string, string | null>();
  private entitledUntil = new Map<string, number>();
  private pairings = new Map<string, PairingRow>();
  private clients = new Map<string, ClientRow>();
  private codes = new Map<string, CodeRow>();
  private tokens = new Map<string, StoredOAuthToken>();
  private entries = new Map<string, Map<string, SharedEntry>>();
  private tombstones = new Map<string, ScopeTombstone[]>();
  private pendingForgets = new Map<string, Set<string>>();
  private pendingReplaces = new Map<string, Map<string, PendingReplace>>();
  private answers = new Map<string, Map<string, SharedAnswer>>();
  private scopeSeq = new Map<string, number>();
  private docSeq = new Map<string, number>();
  private vaultOrder = new Map<string, { server: string | null; version: number | null }>();
  private audit: ConnectorAuditEntry[] = [];

  private seqKey(accountHash: string, scope: string): string {
    return `${accountHash}\u0000${scope}`;
  }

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
    if (existing) return existing;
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

  async putPairingCode(codeHash: string, accountHash: string, expiresAt: number, dekWrap: string): Promise<boolean> {
    this.pairings.set(codeHash, { accountHash, expiresAt, consumed: false, dekWrap });
    return true;
  }

  async consumePairingCode(codeHash: string): Promise<{ accountHash: string; dekWrap: string } | null> {
    const now = Date.now();
    const row = this.pairings.get(codeHash);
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

  putRawClientRow(clientId: string, json: string, clientSecretHash: string | null): void {
    this.clients.set(clientId, { json, clientSecretHash });
  }

  async putCode(codeHash: string, rec: StoredOAuthCode): Promise<boolean> {
    this.codes.set(codeHash, { ...rec, consumed: false });
    return true;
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

  async putToken(tokenHash: string, rec: StoredOAuthToken): Promise<boolean> {
    this.tokens.set(tokenHash, { ...rec });
    return true;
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
    const keepByScope = new Map<string, Set<string>>();
    for (const s of scopes) keepByScope.set(s, new Set());
    for (const e of entries) {
      const { baseRevision: _base, ...pushed } = e;
      byId.set(e.entryId, { ...pushed, origin: 'vault', pending: false, writeSeq: seqByScope.get(e.scope) ?? 0 });
      keepByScope.get(e.scope)?.add(e.entryId);
    }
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
    const replaces = this.pendingReplaces.get(accountHash);
    for (const [id, r] of [...(replaces?.entries() ?? [])]) if (r.scope === scope) replaces!.delete(id);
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
    const forgets = this.pendingForgets.get(accountHash);
    if (forgets?.has(serverId)) {
      forgets.delete(serverId);
      forgets.add(localEntryId);
    }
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

  auditRows(): ConnectorAuditEntry[] {
    return this.audit.map((e) => ({ ...e }));
  }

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
