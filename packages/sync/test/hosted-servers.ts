import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Accounts } from '../../../apps/connector-server/src/accounts.js';
import { ClosedAccounts as ClosedCloud } from '../../../apps/connector-server/src/closed-accounts.js';
import { createConnectorServer } from '../../../apps/connector-server/src/create-server.js';
import { NeonConnectorStorage } from '../../../apps/connector-server/src/neon-storage.js';
import { freePort, pgliteAsNeon } from '../../../apps/connector-server/test/adr0061-support.js';
import { ClosedAccounts as ClosedSync } from '../../../apps/sync-server/src/closed-accounts.js';
import { NeonStorage } from '../../../apps/sync-server/src/neon-storage.js';
import { createSyncServer } from '../../../apps/sync-server/src/server.js';
import { asNeon, newDb, type PGlite } from '../../../apps/sync-server/test/pglite-neon.js';

export interface HostedServers {
  cloudUrl: string;
  syncUrl: string;
  cloudDb: PGlite;
  syncDb: PGlite;
  requests: string[];
  down: Set<string>;
  /** Requests that reach the server but whose answer is lost, as `METHOD /path`. Each is used once. */
  lost: Set<string>;
  anHourLater(): Promise<void>;
  close(): Promise<void>;
}

export async function startHostedServers(opts: { swaps?: boolean } = {}): Promise<HostedServers> {
  const saved = { CONNECTOR_KEK_PEPPER: process.env.CONNECTOR_KEK_PEPPER, NORTHKEEP_CONNECTOR_OPEN: process.env.NORTHKEEP_CONNECTOR_OPEN, PUBLIC_URL: process.env.PUBLIC_URL };
  const cloudDb = newDb();
  const syncDb = newDb();

  const port = await freePort();
  process.env.CONNECTOR_KEK_PEPPER = Buffer.alloc(32, 7).toString('base64');
  process.env.NORTHKEEP_CONNECTOR_OPEN = '1';
  const cloudUrl = (process.env.PUBLIC_URL = `http://127.0.0.1:${port}`);
  const cloudSql = pgliteAsNeon(cloudDb);
  const cloudStorage = new NeonConnectorStorage('postgres://unused', cloudSql);
  const app = createConnectorServer(cloudStorage, {
    tombstoneEnforce: true,
    closed: new ClosedCloud(cloudSql, () => cloudStorage.ensureSchema()),
    ...(opts.swaps === undefined ? {} : { accounts: new Accounts(cloudSql, () => cloudStorage.ensureSchema(), opts.swaps) }),
  });
  const cloud = await new Promise<http.Server>((resolve) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
  });

  const syncSql = asNeon(syncDb);
  const syncStorage = new NeonStorage(syncSql);
  const sync = createSyncServer(syncStorage, undefined, new ClosedSync(syncSql, () => syncStorage.ensureSchema()));
  await new Promise<void>((resolve) => sync.listen(0, '127.0.0.1', resolve));
  const syncUrl = `http://127.0.0.1:${(sync.address() as AddressInfo).port}`;

  const routes: Record<string, string> = {
    'https://northkeep-connector-server.vercel.app': cloudUrl,
    'https://northkeep-sync-server.vercel.app': syncUrl,
  };
  const requests: string[] = [];
  const down = new Set<string>();
  const lost = new Set<string>();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(`${init?.method ?? 'GET'} ${url.origin}${url.pathname}${url.search}`);
    if (down.has(url.origin)) throw new TypeError('fetch failed');
    const target = routes[url.origin];
    if (target === undefined && url.hostname !== '127.0.0.1') throw new Error(`A test tried to reach ${url.origin}.`);
    const res = await realFetch(`${target ?? url.origin}${url.pathname}${url.search}`, init);
    if (lost.delete(`${init?.method ?? 'GET'} ${url.pathname}`)) throw new TypeError('fetch failed');
    return res;
  }) as typeof fetch;

  return {
    cloudUrl,
    syncUrl,
    cloudDb,
    syncDb,
    requests,
    down,
    lost,
    anHourLater: async () => {
      for (const db of [cloudDb, syncDb]) await db.query(`UPDATE closed_accounts SET closed_at = closed_at - interval '61 minutes'`);
    },
    close: async () => {
      globalThis.fetch = realFetch;
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      for (const s of [cloud, sync]) await new Promise<void>((resolve) => s.close(() => resolve()));
      await cloudDb.close();
      await syncDb.close();
    },
  };
}
