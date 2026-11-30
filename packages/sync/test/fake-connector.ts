import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';

/**
 * A protocol fake of the ADR 0063 connector, written from
 * docs/design/sync-guardrails.md (sections 2, D1, D2, D5), for client tests.
 * It is not the connector: apps/connector-server is built on another branch,
 * and the merged branches must run the same scenarios against it. One account;
 * rows are plaintext because nothing here tests encryption.
 */

export interface FakeRow {
  entry_id: string;
  scope: string;
  type: string;
  content: string;
  /** The pushed vault entry_hash; '' for a cloud write, kept through an ack, as on the real connector. */
  entry_hash?: string;
  pending: boolean;
  /** A vault id, 'new', or null for a legacy row. */
  base_revision: string | null;
  write_seq: number;
  /** ADR 0085 D1: the writing app's name, as the real connector carries it inside the ciphertext. */
  app?: string;
}

export interface FakeConnector {
  url: () => string;
  close: () => Promise<void>;
  rows: () => FakeRow[];
  /** D2: the document hosted project_get would serve, or null. */
  head: (scope: string) => FakeRow | null;
  /** Hosted project_update over the served head (base = P, or the current pending row's base). */
  cloudUpdate: (scope: string, content: string) => string;
  /** Hosted project_create: base 'new'. */
  cloudCreate: (scope: string, content: string) => string;
  /** A row as a pre-ADR connector wrote it: no base. */
  seedLegacy: (scope: string, content: string, type?: string) => string;
  /** Hosted memory_remember: a non-working pending row, stamped with the app's name when given. */
  cloudRemember: (scope: string, content: string, type?: string, app?: string) => string;
  /** Hosted memory_forget of a pushed entry. */
  cloudForget: (entryId: string) => void;
  /** ADR 0085 D4: hosted memory_remember with `replaces`: a pending row plus a queued replace. Returns both ids. */
  cloudReplace: (scope: string, content: string, oldId: string, type?: string) => { newId: string; replaceId: string };
  /** Entry ids with a forget request still queued. */
  forgetQueue: () => string[];
  /** Called as each `/client/ack` arrives, before it is applied, so a test can see what else was true at that moment. */
  onAck: (fn: ((body: Record<string, unknown>) => void) | null) => void;
  /** Every `/client/ack` body received, in order. */
  acks: () => Array<Record<string, unknown>>;
  /** ADR 0093: cleanup records as `?v=5` delivers them; an ack removes one. */
  tidyQueue: () => Array<Record<string, unknown>>;
  /** The queued replaces, as the connector holds them. */
  replaceQueue: () => Array<{ replace_id: string; scope: string; old_id: string; new_id: string }>;
  vaultPair: () => { server: string; version: number } | null;
  pushes: () => Array<{ scopes: string[]; vault?: { server: string; version: number }; reset?: boolean; status: number }>;
  requests: () => string[];
  setTombstoneEnforce: (on: boolean) => void;
  /** Answer the next request to this path with this status. */
  failNext: (path: string, status: number, body?: unknown) => void;
}

export async function startFakeConnector(options: { tombstoneEnforce?: boolean; requireEntitlement?: string; olderThanKeepForgets?: boolean } = {}): Promise<FakeConnector> {
  const ackBodies: Array<Record<string, unknown>> = [];
  let ackObserver: ((body: Record<string, unknown>) => void) | null = null;
  const rows = new Map<string, FakeRow>();
  const scopeSeq = new Map<string, number>();
  const forgetQueue: string[] = [];
  const replaceQueue: Array<{ replace_id: string; scope: string; old_id: string; new_id: string }> = [];
  const tidyQueue: Array<Record<string, unknown>> = [];
  const tombstones = new Set<string>();
  let enforce = options.tombstoneEnforce ?? true;
  let pair: { server: string; version: number } | null = null;
  const pushLog: Array<{ scopes: string[]; vault?: { server: string; version: number }; reset?: boolean; status: number }> = [];
  const requestLog: string[] = [];
  const failures = new Map<string, { status: number; body?: unknown }>();

  const bump = (scope: string) => {
    const next = (scopeSeq.get(scope) ?? 0) + 1;
    scopeSeq.set(scope, next);
    return next;
  };
  const inScope = (scope: string) => [...rows.values()].filter((r) => r.scope === scope);
  const pushedHead = (scope: string): FakeRow | null =>
    inScope(scope)
      .filter((r) => !r.pending && r.type === 'working')
      .sort((a, b) => b.write_seq - a.write_seq)[0] ?? null;
  const isCurrent = (row: FakeRow): boolean => {
    if (!row.pending || row.type !== 'working' || row.base_revision === null) return false;
    const p = pushedHead(row.scope);
    return p ? row.base_revision === p.entry_id : row.base_revision === 'new';
  };
  const head = (scope: string): FakeRow | null =>
    inScope(scope).find((r) => r.pending && isCurrent(r)) ?? pushedHead(scope);
  const addPending = (scope: string, content: string, type: string, base: string | null): string => {
    const id = `conn_${randomUUID()}`;
    rows.set(id, { entry_id: id, scope, type, content, pending: true, base_revision: base, write_seq: bump(scope) });
    return id;
  };

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      requestLog.push(`${req.method} ${url.pathname}${url.search}`);
      const send = (status: number, body?: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(body === undefined ? '{}' : JSON.stringify(body));
      };
      // The hosted billing gate: every /client call carries the attestation or gets 402.
      if (options.requireEntitlement !== undefined && url.pathname.startsWith('/client/') && req.headers['x-nb-entitlement'] !== options.requireEntitlement) {
        send(402, { error: 'subscription_required' });
        return;
      }
      const failure = failures.get(url.pathname);
      if (failure) {
        failures.delete(url.pathname);
        send(failure.status, failure.body);
        return;
      }
      const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};

      if (req.method === 'GET' && url.pathname === '/client/pending') {
        const version = Number(url.searchParams.get('v') ?? '1');
        const v2 = version >= 2;
        const entries = [...rows.values()]
          .filter((r) => r.pending)
          .filter((r) => v2 || !(r.type === 'working' && r.scope.startsWith('project:')))
          .map((r) => ({
            server_id: r.entry_id,
            scope: r.scope,
            type: r.type,
            content: r.content,
            ...(v2 && r.base_revision !== null ? { base_revision: r.base_revision } : {}),
            ...(v2 ? { stale: r.type === 'working' && r.scope.startsWith('project:') && !isCurrent(r) } : {}),
            ...(r.app !== undefined ? { app: r.app } : {}),
          }));
        send(200, {
          entries,
          forgets: forgetQueue.map((entry_id) => ({ entry_id })),
          ...(version >= 3 ? { replaces: replaceQueue.filter((r) => rows.has(r.old_id) && rows.has(r.new_id)) } : {}),
          ...(version >= 5 ? { answers: [], tidies: tidyQueue } : {}),
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/client/ack') {
        for (const a of (body.acked as Array<{ server_id: string; local_entry_id: string }>) ?? []) {
          const row = rows.get(a.server_id);
          if (!row || !row.pending) continue;
          rows.delete(a.server_id);
          rows.set(a.local_entry_id, { ...row, entry_id: a.local_entry_id, pending: false, write_seq: bump(row.scope) });
          for (const r of replaceQueue) {
            if (r.old_id === a.server_id) r.old_id = a.local_entry_id;
            if (r.new_id === a.server_id) r.new_id = a.local_entry_id;
          }
        }
        ackBodies.push(body);
        ackObserver?.(body);
        let replaced = 0;
        for (const id of (body.replaces as string[]) ?? []) {
          const i = replaceQueue.findIndex((r) => r.replace_id === id);
          if (i >= 0) {
            replaceQueue.splice(i, 1);
            replaced++;
          }
        }
        for (const id of (body.forgets as string[]) ?? []) {
          const i = forgetQueue.indexOf(id);
          if (i >= 0) forgetQueue.splice(i, 1);
          const row = rows.get(id);
          if (row) {
            rows.delete(id);
            bump(row.scope);
          }
        }
        // ADR 0095 D4: drop only the request. A connector from before it ignores the field and answers no `kept`.
        let kept = 0;
        if (options.olderThanKeepForgets !== true) {
          for (const id of (body.keep_forgets as string[]) ?? []) {
            const i = forgetQueue.indexOf(id);
            if (i >= 0) {
              forgetQueue.splice(i, 1);
              kept++;
            }
          }
        }
        let tidied = 0;
        for (const id of (body.tidies as string[]) ?? []) {
          const i = tidyQueue.findIndex((r) => r.record_id === id);
          if (i >= 0) {
            tidyQueue.splice(i, 1);
            tidied++;
          }
        }
        send(200, { ok: true, replaces: replaced, tidies: tidied, ...(options.olderThanKeepForgets === true ? {} : { kept }) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/client/discard') {
        let discarded = 0;
        for (const id of (body.server_ids as string[]) ?? []) {
          const row = rows.get(id);
          if (row?.pending) {
            rows.delete(id);
            bump(row.scope);
            discarded++;
          }
        }
        send(200, { ok: true, discarded });
        return;
      }
      if (req.method === 'PUT' && url.pathname === '/client/entries') {
        const scopes = (body.scopes as string[]) ?? [];
        const vault = body.vault as { server: string; version: number } | undefined;
        const reset = body.reset === true;
        const log = (status: number) => pushLog.push({ scopes, ...(vault ? { vault } : {}), ...(reset ? { reset } : {}), status });
        if (pair !== null && !reset) {
          if (!vault || (vault.server === pair.server && vault.version < pair.version)) {
            log(428);
            send(428, { code: 'stale_push', vault_version: pair.version });
            return;
          }
        }
        const blocked = scopes.filter((s) => tombstones.has(s));
        if (enforce && blocked.length > 0) {
          log(412);
          send(412, { scopes: blocked });
          return;
        }
        if (vault) pair = { server: vault.server, version: vault.version };
        for (const scope of scopes) {
          const seq = bump(scope);
          for (const r of inScope(scope)) if (!r.pending) rows.delete(r.entry_id);
          for (const e of (body.entries as Array<{ entry_id: string; entry_hash?: string; scope: string; type: string; content: string }>) ?? []) {
            if (e.scope !== scope) continue;
            rows.set(e.entry_id, { entry_id: e.entry_id, entry_hash: e.entry_hash ?? '', scope, type: e.type, content: e.content, pending: false, base_revision: null, write_seq: seq });
          }
        }
        log(200);
        send(200, { ok: true });
        return;
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/client/scope/')) {
        const scope = decodeURIComponent(url.pathname.slice('/client/scope/'.length));
        const doomed = inScope(scope);
        for (const r of doomed) rows.delete(r.entry_id);
        tombstones.add(scope);
        bump(scope);
        send(200, { deleted: doomed.length });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/client/manifest') {
        send(200, {
          entries: [...rows.values()].map((r) => ({ entry_id: r.entry_id, entry_hash: r.entry_hash ?? '', scope: r.scope, pending: r.pending })),
          tombstone_enforce: enforce,
        });
        return;
      }
      send(404, { error: 'not_found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));

  return {
    url: () => `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    close: () => new Promise((r) => server.close(() => r())),
    rows: () => [...rows.values()],
    head,
    cloudUpdate: (scope, content) => {
      const served = head(scope);
      if (!served) throw new Error('no project to update');
      const base = served.pending ? served.base_revision : served.entry_id;
      if (served.pending) rows.delete(served.entry_id);
      return addPending(scope, content, 'working', base);
    },
    cloudCreate: (scope, content) => addPending(scope, content, 'working', 'new'),
    seedLegacy: (scope, content, type = 'working') => addPending(scope, content, type, null),
    cloudRemember: (scope, content, type = 'semantic', app) => {
      const id = addPending(scope, content, type, null);
      if (app !== undefined) rows.set(id, { ...rows.get(id)!, app });
      return id;
    },
    cloudForget: (entryId) => {
      forgetQueue.push(entryId);
    },
    cloudReplace: (scope, content, oldId, type = 'semantic') => {
      const newId = addPending(scope, content, type, null);
      const replaceId = `rep_${randomUUID()}`;
      replaceQueue.push({ replace_id: replaceId, scope, old_id: oldId, new_id: newId });
      return { newId, replaceId };
    },
    tidyQueue: () => tidyQueue,
    replaceQueue: () => replaceQueue.map((r) => ({ ...r })),
    forgetQueue: () => [...forgetQueue],
    acks: () => ackBodies.map((b) => ({ ...b })),
    onAck: (fn) => {
      ackObserver = fn;
    },
    vaultPair: () => pair,
    pushes: () => pushLog,
    requests: () => requestLog,
    setTombstoneEnforce: (on) => {
      enforce = on;
    },
    failNext: (path, status, body) => {
      failures.set(path, { status, body });
    },
  };
}
