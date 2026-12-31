import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setPlatform } from '@northkeep/core';
import { nodePlatform } from '@northkeep/platform-node';
import {
  NORTHKEEP_SERVERS,
  closeHosted,
  closedLine,
  deletionNotice,
  deletionProgress,
  deriveConnectorToken,
  fetchPending,
  forgetServer,
  hostedDone,
  hostedStatus,
  loadHostedRecord,
  parseHostedRecord,
  previewClose,
  recordFor,
  recordResults,
  refreshClosed,
  rememberMove,
  prepareDeletion,
  runDeletion,
  serverName,
  serversToClose,
  setConnectorServer,
  setSyncServer,
  subscriptionStatus,
  syncState,
  tokenHash,
  type DeletionPorts,
  type HostedRecord,
} from '../src/index.js';
import { startHostedServers, type HostedServers } from './hosted-servers.js';

const secret = Buffer.alloc(32, 9);
const [CLOUD, SYNC] = NORTHKEEP_SERVERS as [(typeof NORTHKEEP_SERVERS)[0], (typeof NORTHKEEP_SERVERS)[0]];
const none: HostedRecord = { moved_from: [], closed: [] };
const prevHome = process.env.NORTHKEEP_HOME;
let home: string;
let hosted: HostedServers;

beforeEach(async () => {
  setPlatform(nodePlatform());
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-hosted-'));
  process.env.NORTHKEEP_HOME = home;
  hosted = await startHostedServers();
});
afterEach(async () => {
  await hosted.close();
  if (prevHome === undefined) delete process.env.NORTHKEEP_HOME;
  else process.env.NORTHKEEP_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
});

const saveWaiting = async (id: string, base: string | null = null) => {
  const me = tokenHash(deriveConnectorToken(secret));
  await hostedStatus(CLOUD, secret);
  await hosted.cloudDb.query(
    `INSERT INTO shared_entries (account_hash, entry_id, scope, type, content, origin, pending, base_revision) VALUES ($1, $2, 'notes', '', 'nkc1:x', 'connector', true, $3)`,
    [me, id, base],
  );
};

describe('closing', () => {
  it('closes Cloud Connect first, then sync, and follows both to deleted', async () => {
    const results = await closeHosted({ servers: serversToClose({ cloud: null, sync: null }), deviceSecret: secret, shown: 0 });
    expect(results.map((r) => [r.service, r.outcome])).toEqual([['cloud', 'closed'], ['sync', 'closed']]);
    expect(hosted.requests).toEqual([
      'GET https://northkeep-connector-server.vercel.app/client/account',
      'DELETE https://northkeep-connector-server.vercel.app/client/account?waiting=0',
      'DELETE https://northkeep-sync-server.vercel.app/api/account',
    ]);
    const record = recordResults(none, results);
    expect(hostedDone(record)).toBe(true);
    expect((await refreshClosed(record, secret)).record.closed.map((c) => c.deleted_at)).toEqual([null, null]);
    await hosted.anHourLater();
    const later = (await refreshClosed(record, secret)).record.closed;
    expect(later.every((c) => c.deleted_at !== null)).toBe(true);
  });

  it('stops before anything closes when more is waiting than was shown, and goes ahead when told to', async () => {
    await saveWaiting('e1');
    await saveWaiting('e2', 'r1');
    const servers = serversToClose({ cloud: null, sync: null });
    expect((await previewClose(servers, secret)).waiting).toEqual({ entries: 1, page_edits: 1, answers: 0, replaces: 0 });
    const asked = await closeHosted({ servers, deviceSecret: secret, shown: 1 });
    expect(asked).toEqual([{ ...CLOUD, outcome: 'waiting', waiting: { entries: 1, page_edits: 1, answers: 0, replaces: 0 } }]);
    expect((await hostedStatus(CLOUD, secret))!.state).toBe('open');
    expect((await hostedStatus(SYNC, secret))!.state).toBe('open');
    const sure = await closeHosted({ servers, deviceSecret: secret, shown: 'any' });
    expect(sure.map((r) => r.outcome)).toEqual(['closed', 'closed']);
  });

  it('says which service failed, closes the other, and a second try finishes', async () => {
    hosted.down.add(CLOUD.url);
    const servers = serversToClose({ cloud: null, sync: null });
    const first = await closeHosted({ servers, deviceSecret: secret, shown: 0 });
    expect(first.map((r) => r.outcome)).toEqual(['failed', 'closed']);
    expect(first[0]).toMatchObject({ reason: 'unreachable' });
    const half = recordResults(none, first);
    expect(hostedDone(half)).toBe(false);
    hosted.down.clear();
    expect(hostedDone(recordResults(half, await closeHosted({ servers, deviceSecret: secret, shown: 0 })))).toBe(true);
  });

  it('holds each server to the count the person saw for that server', async () => {
    await saveWaiting('e1');
    const servers = serversToClose({ cloud: 'https://mine.example', sync: null });
    const asked = await closeHosted({ servers, deviceSecret: secret, shown: 3, countedAt: { service: 'cloud', url: 'https://mine.example' } });
    expect(asked).toMatchObject([{ ...CLOUD, outcome: 'waiting' }]);
  });

  it('a slow look at the progress never undoes a deletion that finished meanwhile', async () => {
    const [first] = await closeHosted({ servers: [CLOUD], deviceSecret: secret, shown: 0 });
    let record = recordFor(recordResults(none, []), secret);
    record = recordResults(record, [first!]);
    let off = 0;
    const ports: DeletionPorts = {
      device: 'computer',
      deviceSecret: async () => secret,
      cloudToken: async () => null,
      saved: async () => (off > 0 ? { cloud: null, sync: null } : { cloud: CLOUD.url, sync: SYNC.url }),
      loadRecord: async () => record,
      saveRecord: async (next) => void (record = next),
      takeIn: async () => 'done',
      behind: async () => false,
      turnOff: async () => (off++, true),
    };
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const real = globalThis.fetch;
    globalThis.fetch = async (...args) => {
      const res = await real(...args);
      await held;
      return res;
    };
    const slow = deletionProgress(ports);
    await new Promise((r) => setTimeout(r, 50));
    globalThis.fetch = real;
    expect((await runDeletion(ports, 0)).done).toBe(true);
    release();
    expect((await slow).done).toBe(true);
    expect(record.closed.map((c) => c.service).sort()).toEqual(['cloud', 'sync']);
    expect(record.turning_off).toBeUndefined();
  });

  it('asks and closes the default Cloud Connect with no saved address, and leaves sharing set up afterwards alone', async () => {
    await saveWaiting('w1');
    let record: HostedRecord = none;
    let shares = true;
    const off: string[][] = [];
    const ports: DeletionPorts = {
      device: 'phone',
      deviceSecret: async () => secret,
      cloudToken: async () => null,
      saved: async () => ({ cloud: null, sync: null }),
      usesDefaultCloud: async () => shares,
      loadRecord: async () => record,
      saveRecord: async (next) => void (record = next),
      takeIn: async () => 'failed',
      behind: async () => false,
      turnOff: async (services) => (off.push([...services]), (shares = false), true),
    };
    expect((await prepareDeletion(ports)).waiting).toBe(1);
    expect((await runDeletion(ports, 1)).done).toBe(true);
    expect(off).toEqual([['cloud', 'sync']]);
    shares = true;
    expect((await deletionProgress(ports)).done).toBe(true);
    expect(off).toHaveLength(1);
    record = { ...record, turning_off: true };
    await deletionProgress(ports);
    expect([off[1], shares]).toEqual([['cloud', 'sync'], false]);
  });

  it('does not report a close from a server that has no such route', async () => {
    const other = { service: 'cloud' as const, url: hosted.syncUrl };
    expect(await closeHosted({ servers: [other], deviceSecret: secret, shown: 0 })).toMatchObject([{ outcome: 'failed', reason: 'unsupported' }]);
  });
});

describe('other devices', () => {
  it('are told the data was deleted, by both services, and can still see the subscription', async () => {
    setSyncServer(SYNC.url, 'acct');
    await closeHosted({ servers: serversToClose({ cloud: null, sync: null }), deviceSecret: secret, shown: 0 });
    const vaultPath = path.join(home, 'vault.nkv');
    fs.writeFileSync(vaultPath, 'x');
    await expect(syncState({ vaultPath, deviceSecret: secret })).rejects.toThrow(/hosted data was deleted/);
    await expect(fetchPending({ server: CLOUD.url, deviceSecret: secret })).rejects.toThrow(/hosted data was deleted/);
    expect(await subscriptionStatus({ deviceSecret: secret, serverUrl: SYNC.url })).toMatchObject({ active: false });
  });
});

describe('servers the device moved away from', () => {
  it('are remembered by both settings, except NorthKeep\'s own under any name', () => {
    setSyncServer('https://old-sync.example', 'acct');
    setSyncServer('https://sync.northkeep.ai', 'acct');
    setSyncServer(SYNC.url, 'acct');
    setConnectorServer('https://old-cloud.example/nk/');
    setConnectorServer('https://old-cloud.example/nk');
    setConnectorServer('https://mcp.northkeep.ai');
    setConnectorServer('https://another.example');
    expect(loadHostedRecord().moved_from).toEqual([
      { service: 'sync', url: 'https://old-sync.example' },
      { service: 'cloud', url: 'https://old-cloud.example/nk' },
    ]);
    expect(forgetServer(loadHostedRecord(), { service: 'sync', url: 'https://old-sync.example/' }).moved_from).toHaveLength(1);
  });

  it('are not contacted by the main close, which adds only the address saved now', () => {
    expect(serversToClose({ cloud: 'https://mcp.northkeep.ai/', sync: 'https://mine.example' }).map(serverName)).toEqual([
      'NorthKeep Cloud Connect',
      'NorthKeep sync',
      'Sync on mine.example',
    ]);
  });

  it('survive a damaged record as an empty one', () => {
    expect(parseHostedRecord('{"closed":[{"service":"sync"}],"moved_from":7}')).toEqual(none);
    expect(parseHostedRecord('{nope')).toEqual(none);
    expect(rememberMove(none, { service: 'sync', url: 'https://a.example' }, 'https://a.example/')).toBe(none);
  });
});

describe('what the person reads', () => {
  const preview = { servers: serversToClose({ cloud: null, sync: null }), brains_owned: 0, waiting: { entries: 0, page_edits: 0, answers: 0, replaces: 0 } };
  const text = (p: Partial<typeof preview> & { brains_owned?: number | null; waiting?: unknown }, o: object = {}) =>
    deletionNotice({ ...preview, ...p } as never, { device: 'phone', tookIn: 'done', behind: false, ...o }).warnings.join('\n');

  it('counts what would be lost and says how to keep it', () => {
    const some = { entries: 0, page_edits: 1, answers: 0, replaces: 0 };
    expect(text({ waiting: some })).toMatch(/^1 page edit your AI apps saved has not reached this .* and will be erased\. To keep it, open NorthKeep on your computer first/);
    expect(text({ waiting: some }, { device: 'computer' })).toContain('choose Sync now, and review it first');
    expect(text({ waiting: { ...some, entries: 2 } }, { tookIn: 'lapsed' })).toContain('2 memories and 1 page edit your AI apps saved have not reached');
    expect(text({})).not.toContain('your AI apps saved');
  });

  it('says so when it could not check, instead of staying quiet', () => {
    const t = text({ waiting: null, brains_owned: null }, { behind: null });
    expect(t).toContain('We couldn’t check for new notes from your AI apps');
    expect(t).toContain('We couldn’t check whether you share brains with people');
    expect(t).toContain('has your newest memories');
  });

  it('warns about a new vault only on a computer, where it keeps the same identity', () => {
    expect(text({}, { device: 'computer' })).toContain('even if you start over');
    expect(text({})).not.toContain('even if you start over');
    expect(text({})).toMatch(/We keep a scrambled ID and a date, so this copy stays closed\.$/);
    expect(text({ brains_owned: 2 })).toContain('You own 2 shared brains. They will end for everyone in them.');
  });

  it('shows progress with the day when it did not start today', () => {
    const closed = { ...SYNC, closed_at: '2026-12-14T19:10:00Z', deleted_at: null };
    expect(closedLine(closed, new Date('2026-12-14T19:20:00Z'))).toMatch(/^Deleting\. Started \d{1,2}:10/);
    expect(closedLine(closed, new Date('2026-12-16T19:20:00Z'))).toMatch(/December/);
    expect(closedLine({ ...closed, deleted_at: '2026-12-14T20:15:00Z' })).toMatch(/^Deleted on .*14/);
  });
});
