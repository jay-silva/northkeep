import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, setPlatform } from '@northkeep/core';
import { nodePlatform } from '@northkeep/platform-node';
import {
  NORTHKEEP_SERVERS,
  deriveConnectorToken,
  deriveSyncCreds,
  loadConnectorConfig,
  loadHostedRecord,
  loadSyncConfig,
  saveHostedRecord,
  setConnectorServer,
  setSyncServer,
  tokenHash,
} from '@northkeep/sync';
import { startHostedServers, type HostedServers } from '../../../packages/sync/test/hosted-servers.js';
import { handleApi } from '../src/api.js';
import { UiSession } from '../src/session.js';

/** ADR 0107 on the Mac: the page's routes against both real servers. Temp home only. */

const passphrase = 'web 0107 passphrase';
const secret = Buffer.alloc(32, 6);
const [CLOUD, SYNC] = NORTHKEEP_SERVERS.map((s) => s.url) as [string, string];
const me = tokenHash(deriveConnectorToken(secret));
const prevHome = process.env.NORTHKEEP_HOME;
let dir: string;
let vaultPath: string;
let session: UiSession;
let hosted: HostedServers;

const call = async (method: string, route: string, body?: unknown) => {
  const res = await handleApi(session, method, route, new URLSearchParams(), Buffer.from(body === undefined ? '' : JSON.stringify(body)));
  return { status: res.status, body: res.body as Record<string, any> };
};
const saveWaiting = (id: string) =>
  hosted.cloudDb.query(
    `INSERT INTO shared_entries (account_hash, entry_id, scope, type, content, origin, pending, base_revision) VALUES ($1, $2, 'notes', '', 'nkc1:x', 'connector', true, 'r1')`,
    [me, id],
  );

beforeEach(async () => {
  setPlatform(nodePlatform());
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-web-0107-'));
  process.env.NORTHKEEP_HOME = dir;
  hosted = await startHostedServers();
  fs.writeFileSync(path.join(dir, 'device.secret'), `${secret.toString('hex')}\n`, { mode: 0o600 });
  vaultPath = path.join(dir, 'vault.nkv');
  const v = Vault.create({ path: vaultPath, passphrase, deviceSecret: secret, kdf: KDF_INTERACTIVE });
  v.remember({ content: 'Kept on this device.', type: 'semantic', scope: 'notes' });
  v.setScopeShared('notes', true);
  v.save();
  v.close();
  setSyncServer('https://old.example', deriveSyncCreds(secret).accountId);
  setSyncServer(SYNC, deriveSyncCreds(secret).accountId);
  setConnectorServer(CLOUD);
  session = new UiSession(vaultPath);
  await session.unlock(passphrase);
});
afterEach(async () => {
  session.autoSync.stop();
  session.connectorAutoPush.stop?.();
  await hosted.close();
  if (prevHome === undefined) delete process.env.NORTHKEEP_HOME;
  else process.env.NORTHKEEP_HOME = prevHome;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('Delete my hosted data on the Mac', () => {
  it('closes both services, turns sync and sharing off, keeps the vault, and follows the erase to the end', async () => {
    const prompt = await call('POST', '/api/hosted/prepare');
    expect(prompt.status).toBe(200);
    expect(prompt.body.notice.closes).toEqual(['NorthKeep Cloud Connect', 'NorthKeep sync']);
    expect(prompt.body.waiting).toBe(0);

    const run = await call('POST', '/api/hosted/delete', { waiting: 0 });
    expect(run.body).toMatchObject({ done: true, results: [{ outcome: 'closed' }, { outcome: 'closed' }] });
    expect(loadSyncConfig()).toBeNull();
    expect(loadConnectorConfig()).toBeNull();
    await session.withVault((vault) => {
      expect(vault.sharedScopes()).toEqual([]);
      expect(vault.list().map((e) => e.content)).toEqual(['Kept on this device.']);
    });

    const during = (await call('GET', '/api/hosted/progress')).body;
    expect(during.done).toBe(true);
    expect(during.closed.map((c: { line: string }) => c.line)).toEqual([expect.stringMatching(/^Deleting\. Started/), expect.stringMatching(/^Deleting\. Started/)]);
    expect(during.remembered).toEqual([{ service: 'sync', url: 'https://old.example', name: 'Sync on old.example' }]);
    expect(during.may_bill).toBe(false);
    await hosted.anHourLater();
    const after = (await call('GET', '/api/hosted/progress')).body;
    expect(after.closed.map((c: { line: string }) => c.line)).toEqual([expect.stringMatching(/^Deleted on/), expect.stringMatching(/^Deleted on/)]);
  });

  it('asks again when more arrived, having closed nothing', async () => {
    const prompt = await call('POST', '/api/hosted/prepare');
    await saveWaiting('e9');
    const run = await call('POST', '/api/hosted/delete', { waiting: prompt.body.waiting });
    expect(run.body).toMatchObject({ done: false, results: [{ outcome: 'waiting', line: expect.stringContaining('1 page edit') }] });
    expect(loadSyncConfig()).not.toBeNull();
    expect(loadHostedRecord().closed).toEqual([]);
    expect((await call('POST', '/api/hosted/delete', { waiting: 'any' })).body.done).toBe(true);
  });

  it('keeps sync set up when one service could not be reached, and finishes on a second try', async () => {
    hosted.down.add(SYNC);
    const first = await call('POST', '/api/hosted/delete', { waiting: 'any' });
    expect(first.body).toMatchObject({ done: false, results: [{ outcome: 'closed' }, { name: 'NorthKeep sync', outcome: 'failed' }] });
    expect(loadSyncConfig()).not.toBeNull();
    hosted.down.clear();
    expect((await call('POST', '/api/hosted/delete', { waiting: 'any' })).body.done).toBe(true);
    expect(loadSyncConfig()).toBeNull();
  });

  it('needs the vault unlocked, and contacts a remembered server only when it is on the list and chosen', async () => {
    await call('POST', '/api/hosted/delete', { waiting: 'any' });
    expect(hosted.requests.some((r) => r.includes('old.example'))).toBe(false);
    expect((await call('POST', '/api/hosted/other', { service: 'sync', url: 'https://evil.example', action: 'delete', waiting: 0 })).status).toBe(404);
    hosted.down.add('https://old.example');
    const tried = await call('POST', '/api/hosted/other', { service: 'sync', url: 'https://old.example', action: 'delete', waiting: 0 });
    expect(tried.body).toMatchObject({ outcome: 'failed', name: 'Sync on old.example' });
    expect(hosted.requests.at(-1)).toBe('DELETE https://old.example/api/account');
    await call('POST', '/api/hosted/other', { service: 'sync', url: 'https://old.example', action: 'remove' });
    expect((await call('GET', '/api/hosted/progress')).body.remembered).toEqual([]);
    session.lock();
    expect((await call('POST', '/api/hosted/prepare')).status).toBe(423);
    expect((await call('POST', '/api/hosted/delete', { waiting: 'any' })).status).toBe(423);
  });

  it("keeps the person's own sync server when an address they deleted from is saved again", async () => {
    await call('POST', '/api/hosted/delete', { waiting: 'any' });
    setSyncServer('https://mine.example', deriveSyncCreds(secret).accountId);
    setConnectorServer(CLOUD);
    expect((await call('GET', '/api/hosted/progress')).body.done).toBe(true);
    expect(loadSyncConfig()?.serverUrl).toBe('https://mine.example');
    expect(loadConnectorConfig()).toBeNull();
  });

  it('never shows one vault as deleted because another one was', async () => {
    await call('POST', '/api/hosted/delete', { waiting: 'any' });
    fs.writeFileSync(path.join(dir, 'device.secret'), `${Buffer.alloc(32, 7).toString('hex')}\n`, { mode: 0o600 });
    hosted.down.add(SYNC);
    expect((await call('GET', '/api/hosted/progress')).body).toMatchObject({ done: false, closed: [], remembered: [] });
    const run = await call('POST', '/api/hosted/delete', { waiting: 'any' });
    expect(run.body).toMatchObject({ done: false, results: [{ outcome: 'closed' }, { name: 'NorthKeep sync', outcome: 'failed' }] });
    expect(loadHostedRecord().closed.map((c) => c.service)).toEqual(['cloud']);
  });

  it('contacts only the servers in use before the person confirms', async () => {
    setSyncServer('https://mine.example', deriveSyncCreds(secret).accountId);
    fs.rmSync(path.join(dir, 'connector.json'), { force: true });
    expect(loadConnectorConfig()).toBeNull();
    hosted.down.add('https://mine.example');
    hosted.requests.length = 0;
    const { body } = await call('POST', '/api/hosted/prepare');
    expect(hosted.requests.filter((r) => !r.includes('mine.example'))).toEqual([]);
    expect(body.notice.closes).toEqual(['NorthKeep Cloud Connect', 'NorthKeep sync', 'Sync on mine.example']);
    expect(body.notice.warnings.join(' ')).toContain('does not use NorthKeep Cloud Connect and NorthKeep sync now');
  });

  it('stops advising Sync now once Cloud Connect is closed', async () => {
    await saveWaiting('e9').catch(async () => {
      await call('POST', '/api/hosted/prepare'); // makes the tables
      await saveWaiting('e9');
    });
    hosted.down.add(SYNC);
    expect((await call('POST', '/api/hosted/prepare')).body.notice.warnings.join(' ')).toContain('choose Sync now');
    await call('POST', '/api/hosted/delete', { waiting: 'any' });
    const again = (await call('POST', '/api/hosted/prepare')).body;
    expect(again.notice.warnings.join(' ')).not.toContain('choose Sync now');
    expect(again.notice.closes).toEqual(['NorthKeep sync']);
  });

  it('finishes turning off once unlocked when it was cut short', async () => {
    await call('POST', '/api/hosted/delete', { waiting: 'any' });
    await session.withVault((vault) => {
      vault.setScopeShared('notes', true);
      vault.save();
    });
    setConnectorServer(CLOUD);
    saveHostedRecord({ ...loadHostedRecord(), turning_off: true });
    session.lock();
    await call('GET', '/api/hosted/progress');
    expect(loadConnectorConfig()).not.toBeNull();
    await session.unlock(passphrase);
    await call('GET', '/api/hosted/progress');
    expect(loadConnectorConfig()).toBeNull();
    expect(loadHostedRecord().turning_off).toBeUndefined();
    await session.withVault((vault) => expect(vault.sharedScopes()).toEqual([]));
  });

  it('tells another device its data was deleted, and that device keeps everything', async () => {
    await call('POST', '/api/hosted/delete', { waiting: 'any' });
    setSyncServer(SYNC, deriveSyncCreds(secret).accountId); // as on a device that has not heard
    const status = await call('GET', '/api/sync/status');
    expect(status).toMatchObject({ status: 403, body: { code: 'deleted', error: expect.stringContaining('Your hosted data was deleted') } });
    expect(await call('POST', '/api/sync/push')).toMatchObject({ status: 403, body: { code: 'deleted' } });
    await session.withVault((vault) => expect(vault.list()).toHaveLength(1));
  });
});
