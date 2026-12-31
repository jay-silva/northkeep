import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, setPlatform } from '@northkeep/core';
import { nodePlatform } from '@northkeep/platform-node';
import { NORTHKEEP_SERVERS, deriveConnectorToken, deriveConnectorTokenV2, deriveSyncCreds, keyNeedsPassword, loadHostedRecord, saveHostedRecord, setConnectorServer, setSyncServer, startAgainConnector, swapConnector } from '@northkeep/sync';
import { startHostedServers, type HostedServers } from '../../../packages/sync/test/hosted-servers.js';
import { handleApi } from '../src/api.js';
import { UiSession } from '../src/session.js';

/** ADR 0116 on the computer app, against the real server with swaps on. */

const passphrase = 'web 0116 passphrase';
const secret = Buffer.alloc(32, 9);
const OLD = deriveConnectorToken(secret);
const OTHER = `nk2_${'z'.repeat(43)}`;
const [CLOUD, SYNC] = NORTHKEEP_SERVERS.map((s) => s.url) as [string, string];
const prevHome = process.env.NORTHKEEP_HOME;
let dir: string;
let session: UiSession;
let hosted: HostedServers;
let mine: string;

const call = async (method: string, route: string, body?: unknown) => {
  const res = await handleApi(session, method, route, new URLSearchParams(), Buffer.from(body === undefined ? '' : JSON.stringify(body)));
  return { status: res.status, body: res.body as Record<string, any> };
};
const page = async (query = '') => ((await handleApi(session, 'GET', '/api/share/key', new URLSearchParams(query), Buffer.from(''))).body as { page: string | null }).page;
const act = (action: string, more = {}) => call('POST', '/api/share/key', { action, ...more });
const cloud = async (token: string, method: string, route: string, body?: unknown) => {
  const res = await fetch(`${CLOUD}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> };
};
const state = async (token: string) => (await cloud(token, 'GET', '/client/account')).body;
const held = async (token: string): Promise<string[]> => ((await cloud(token, 'GET', '/client/manifest')).body.entries ?? []).map((e: { scope: string }) => e.scope).sort();
/** What every app before this one does: open the account with the recovery key's credential. */
const openAsBefore = async () => {
  expect((await cloud(OLD, 'PUT', '/client/entries', { scopes: ['notes'], entries: [] })).status).toBe(200);
  // Accounts from before the switch have no row of their own.
  await hosted.cloudDb.query('DELETE FROM account_credentials');
};
const auto = () => session.connectorAutoPush;
const accounts = async () => Number((await hosted.cloudDb.query<{ n: number }>('SELECT count(*)::int AS n FROM connector_accounts')).rows[0]!.n);

async function start(swaps: boolean, shared = true): Promise<void> {
  hosted = await startHostedServers({ swaps });
  fs.writeFileSync(path.join(dir, 'device.secret'), `${secret.toString('hex')}\n`, { mode: 0o600 });
  const vaultPath = path.join(dir, 'vault.nkv');
  const v = Vault.create({ path: vaultPath, passphrase, deviceSecret: secret, kdf: KDF_INTERACTIVE });
  v.remember({ content: 'The boat is blue.', type: 'semantic', scope: 'notes' });
  v.remember({ content: 'The dock is long.', type: 'semantic', scope: 'work' });
  if (shared) v.setScopeShared('notes', true);
  v.save();
  v.close();
  setConnectorServer(CLOUD);
  session = new UiSession(vaultPath);
  await session.unlock(passphrase);
  mine = deriveConnectorTokenV2(session.masterKeyCopy());
}

beforeEach(() => {
  setPlatform(nodePlatform());
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-web-0116-'));
  process.env.NORTHKEEP_HOME = dir;
});
afterEach(async () => {
  session.lock();
  await hosted.close();
  if (prevHome === undefined) delete process.env.NORTHKEEP_HOME;
  else process.env.NORTHKEEP_HOME = prevHome;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a server without swaps', () => {
  it('is used as before, and is never sent the new credential', async () => {
    await start(false);
    expect((await call('POST', '/api/share/push', {})).status).toBe(200);
    expect(await page()).toBe(null);
    expect((await act('safer')).body.page).toBe(null);
    expect(await held(OLD)).toEqual(['notes']);
    expect((await hosted.cloudDb.query('SELECT 1 FROM account_credentials')).rows).toEqual([]);
  });
});

describe('the softer words on the recovery key page', () => {
  const soft = async () => (await call('GET', '/api/share/key')).body.needs_password === true;
  const ready = async () => {
    await start(true);
    expect((await call('POST', '/api/share/push', {})).status).toBe(200);
    expect(await soft()).toBe(true);
  };

  it('show only when this server says the password is needed', async () => {
    await ready();
    fs.rmSync(path.join(dir, 'connector.json'));
    expect((await call('GET', '/api/share/key')).body).toEqual({ page: null });
  });

  it('stay away when nothing here is marked shared, because the server is not asked', async () => {
    await start(true, false);
    expect((await call('GET', '/api/share/key')).body).toEqual({ page: null });
  });

  it('stay away while a copy may be open on an earlier server', async () => {
    await ready();
    saveHostedRecord({ ...loadHostedRecord(), moved_from: [{ service: 'cloud', url: 'https://old.example' }] });
    expect(await soft()).toBe(false);
  });

  it('stay away while a copy someone else moved is still open', async () => {
    await start(true);
    await openAsBefore();
    await cloud(OLD, 'POST', '/client/account/swap', { new: OTHER });
    await act('start_again');
    expect(await soft()).toBe(false);
    await act('close_old');
    expect(await soft()).toBe(true);
  });

  it('never show for a self-hosted server, where a copy at NorthKeep may be open too', async () => {
    await start(true);
    const record = { moved_from: [], closed: [] }, at = { kind: 'ready', old_open: false } as const;
    expect(keyNeedsPassword(at, CLOUD, record)).toBe(true);
    expect(keyNeedsPassword(at, 'https://mine.example', record)).toBe(false);
  });
});

describe('a vault that never shared', () => {
  it('opens an account the recovery key alone cannot use', async () => {
    await start(true, false);
    expect((await call('POST', '/api/share/add', { scope: 'work' })).status).toBe(200);
    expect(await held(mine)).toEqual(['work']);
    expect((await cloud(OLD, 'GET', '/client/manifest')).status).toBe(403);
    expect((await cloud(OLD, 'POST', '/pair/start', {})).status).toBe(403);
    expect(await page()).toBe(null);
  });

  it('looking opens nothing', async () => {
    await start(true);
    expect((await call('GET', '/api/share/conflicts')).status).toBe(200);
    expect(await page()).toBe(null);
    expect(await accounts()).toBe(0);
  });
});

describe('an online copy from before', () => {
  beforeEach(async () => {
    await start(true);
    await openAsBefore();
  });

  it('keeps working, asks once, then every action uses the new credential', async () => {
    expect((await call('POST', '/api/share/push', {})).status).toBe(200);
    expect(await held(OLD)).toEqual(['notes']);
    expect((await call('GET', '/api/share/key')).body).toEqual({ page: 'safer', needs_password: false, put_off: false });
    await act('later');
    expect((await call('GET', '/api/share/key')).body).toEqual({ page: 'safer', needs_password: false, put_off: true });
    expect((await act('safer')).body.page).toBe('done');
    expect((await call('GET', '/api/share/key')).body).toEqual({ page: null, needs_password: true, old_open: false });
    expect(await accounts()).toBe(1);
    for (const [m, r, b] of [
      ['POST', '/api/share/push', {}],
      ['POST', '/api/share/add', { scope: 'work' }],
      ['POST', '/api/share/pair', {}],
      ['POST', '/api/share/sync', {}],
      ['POST', '/api/share/sync', { dry_run: false }],
      ['GET', '/api/share/conflicts', undefined],
    ] as const) {
      expect([r, (await call(m, r, b)).status]).toEqual([r, 200]);
    }
    expect(await held(mine)).toEqual(['notes', 'work']);
    expect((await call('POST', '/api/share/remove', { scope: 'work' })).body.unshared).toBe('work');
    expect(await held(mine)).toEqual(['notes']);
    expect((await cloud(OLD, 'GET', '/client/manifest')).body.moved).toBe(true);
  });

  it('the automatic push uses it too', async () => {
    await act('safer');
    await session.withVault((v) => {
      v.setScopeShared('work', true);
      v.save();
    });
    await session.connectorAutoPush.runOnce();
    expect(session.connectorAutoPush.status()).toMatchObject({ phase: 'idle', reason: null });
    expect(await held(mine)).toEqual(['notes', 'work']);
  });

  it('a swap whose answer was lost is finished by asking again', async () => {
    hosted.lost.add('POST /client/account/swap');
    expect((await act('safer')).status).toBe(500);
    expect(await page()).toBe(null);
    expect((await act('safer')).body.page).toBe('done');
    expect((await call('POST', '/api/share/push', {})).status).toBe(200);
  });

  it('a busy server is an error, not an older server', async () => {
    await act('safer');
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: any, init: any) => (String(input).endsWith('/client/account') ? new Response('{}', { status: 503 }) : real(input, init))) as typeof fetch;
    const before = hosted.requests.length;
    expect((await call('POST', '/api/share/push', {})).status).not.toBe(200);
    globalThis.fetch = real;
    expect(hosted.requests.slice(before)).toEqual([]);
  });

  it('moved by someone else: says so, starts again, and can close the one left behind', async () => {
    expect((await cloud(OLD, 'POST', '/client/account/swap', { new: OTHER })).status).toBe(200);
    expect((await call('POST', '/api/share/push', {})).body.code).toBe('moved');
    expect((await call('POST', '/api/share/remove', { scope: 'notes' })).body.code).toBe('moved');
    expect((await act('safer')).body.page).toBe('moved');
    expect(await page()).toBe('moved');
    const again = await act('start_again');
    expect(again.body).toMatchObject({ old_open: true, pushed: 1 });
    expect(await page()).toBe(null);
    expect(await held(mine)).toEqual(['notes']);
    expect((await act('close_old')).status).toBe(200);
    expect((await state(OTHER)).state).not.toBe('open');
    expect((await state(mine)).state).toBe('open');
    expect((await call('POST', '/api/share/push', {})).status).toBe(200);
  });

  it('closed with the found key after a swap: starts again, and the key cannot reach the new one', async () => {
    await act('safer');
    expect((await cloud(OLD, 'DELETE', '/client/account?waiting=any')).status).toBe(200);
    expect((await call('POST', '/api/share/push', {})).body.code).toBe('deleted');
    expect(await page()).toBe('moved');
    expect((await act('start_again')).body).toMatchObject({ old_open: false, pushed: 1 });
    await cloud(OLD, 'DELETE', '/client/account?waiting=any');
    expect((await state(mine)).state).toBe('open');
  });

  it('starting again is finished by asking again when the answer was lost', async () => {
    await cloud(OLD, 'POST', '/client/account/swap', { new: OTHER });
    hosted.lost.add('POST /client/account/create');
    expect((await act('start_again')).status).toBe(500);
    expect((await act('start_again')).body.pushed).toBe(1);
    expect(await accounts()).toBe(2);
  });
});

describe('Delete my online copy', () => {
  const remove = () => call('POST', '/api/hosted/delete', { waiting: 'any' });
  beforeEach(async () => {
    await start(true);
    setSyncServer(SYNC, deriveSyncCreds(secret).accountId);
    await openAsBefore();
  });

  it('closes the account that needs the password, and offers nothing afterwards', async () => {
    await act('safer');
    const res = await remove();
    expect(res.body.done).toBe(true);
    expect((await state(mine)).state).not.toBe('open');
    expect((await call('GET', '/api/hosted/progress')).body.closed).toHaveLength(2);
    setConnectorServer(CLOUD);
    expect(await page()).toBe(null);
    expect((await act('start_again')).body.code).toBe('deleted');
  });

  it('says when another copy made with the key is still open', async () => {
    await cloud(OLD, 'POST', '/client/account/swap', { new: OTHER });
    await act('start_again');
    const res = await remove();
    expect(res.body.done).toBe(true);
    expect(res.body.results[0].other_open).toBe('reachable');
    expect((await state(OTHER)).state).toBe('open');
  });

  it('never closes a copy that was moved elsewhere as if it were ours', async () => {
    await cloud(OLD, 'POST', '/client/account/swap', { new: OTHER });
    const res = await remove();
    expect(res.body.done).toBe(false);
    expect((await state(OTHER)).state).toBe('open');
  });

  it('while locked, progress keeps what was closed', async () => {
    await act('safer');
    await remove();
    session.lock();
    expect((await call('GET', '/api/hosted/progress')).body.closed).toHaveLength(2);
  });
});

describe('what the first review of the app side found', () => {
  const erase = () => hosted.cloudDb.exec('DELETE FROM connector_accounts; DELETE FROM shared_entries;');
  const otherDevice = { server: '', deviceSecret: secret, masterKey: () => session.masterKeyCopy() };

  it('automatic updates carry on after another device starts again', async () => {
    await start(true);
    await openAsBefore();
    await cloud(OLD, 'POST', '/client/account/swap', { new: OTHER });
    await auto().runOnce();
    expect(auto().status()).toMatchObject({ phase: 'paused', reason: 'moved' });
    await startAgainConnector({ ...otherDevice, server: CLOUD });
    expect(await page()).toBe(null);
    await auto().whenIdle();
    expect(auto().status()).toMatchObject({ phase: 'idle', reason: null });
    expect(await held(mine)).toEqual(['notes']);
  });

  it('a swap in the middle of an automatic update is not called a move', async () => {
    await start(true);
    await openAsBefore();
    const real = globalThis.fetch;
    let swapped = false;
    globalThis.fetch = (async (input: any, init: any) => {
      if (!swapped && String(input).endsWith('/client/manifest')) {
        swapped = true;
        expect(await swapConnector({ ...otherDevice, server: CLOUD })).toBe('done');
      }
      return real(input, init);
    }) as typeof fetch;
    await auto().runOnce().finally(() => { globalThis.fetch = real; });
    expect(swapped).toBe(true);
    expect(auto().status()).toMatchObject({ phase: 'idle', reason: null });
    expect(await held(mine)).toEqual(['notes']);
  });

  it('offers a new copy when the old one was closed with the found key, before and after the erase', async () => {
    await start(true);
    await openAsBefore();
    await cloud(OLD, 'DELETE', '/client/account?waiting=any');
    expect(await page()).toBe('moved');
    await erase();
    expect(await page()).toBe('moved');
    expect((await act('start_again')).body.pushed).toBe(1);
    expect(await held(mine)).toEqual(['notes']);
  });

  it('offers it to someone who never shared, once they are refused', async () => {
    await start(true, false);
    await cloud(OLD, 'DELETE', '/client/account?waiting=any');
    const before = hosted.requests.length;
    expect(await page()).toBe(null);
    expect(hosted.requests.length).toBe(before);
    expect((await call('POST', '/api/share/add', { scope: 'notes' })).body.code).toBe('deleted');
    expect(await page('refused=1')).toBe('moved');
    expect((await act('start_again')).status).toBe(200);
    expect((await call('POST', '/api/share/add', { scope: 'notes' })).status).toBe(200);
  });

  it('can close the copy left behind after deleting everything', async () => {
    await start(true);
    setSyncServer(SYNC, deriveSyncCreds(secret).accountId);
    await openAsBefore();
    await cloud(OLD, 'POST', '/client/account/swap', { new: OTHER });
    await act('start_again');
    const left = (await call('POST', '/api/hosted/delete', { waiting: 'any' })).body.results.find((r: any) => r.other_open);
    expect(left.other_open).toBe('reachable');
    expect((await act('close_old', { url: 'https://elsewhere.example' })).status).toBe(404);
    expect((await act('close_old', { url: left.url })).status).toBe(200);
    expect((await state(OTHER)).state).not.toBe('open');
  });

  it('still offers to close it when the answer to starting again was lost', async () => {
    await start(true);
    await openAsBefore();
    await cloud(OLD, 'POST', '/client/account/swap', { new: OTHER });
    hosted.lost.add('POST /client/account/create');
    expect((await act('start_again')).status).toBe(500);
    expect((await act('start_again')).body).toMatchObject({ old_open: true, pushed: 1 });
  });

  it('a new copy whose answer was lost is filled by the next automatic update', async () => {
    await start(true);
    await openAsBefore();
    expect((await call('POST', '/api/share/push', {})).status).toBe(200);
    await cloud(OLD, 'POST', '/client/account/swap', { new: OTHER });
    hosted.lost.add('POST /client/account/create');
    expect((await act('start_again')).status).toBe(500);
    await auto().runOnce();
    expect(await held(mine)).toEqual(['notes']);
  });

  it('a first upload that failed is sent by the next automatic update', async () => {
    await start(true);
    await openAsBefore();
    expect((await call('POST', '/api/share/push', {})).status).toBe(200);
    await cloud(OLD, 'POST', '/client/account/swap', { new: OTHER });
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: any, init: any) => (String(input).endsWith('/client/entries') ? new Response('{}', { status: 503 }) : real(input, init))) as typeof fetch;
    expect((await act('start_again')).body.push_error).toBeTruthy();
    globalThis.fetch = real;
    await auto().runOnce();
    expect(await held(mine)).toEqual(['notes']);
  });

  it('never closes this vault\u2019s own copy as the one left behind', async () => {
    await start(true);
    await openAsBefore();
    await act('close_old');
    expect((await state(OLD)).state).toBe('open');
    await act('safer');
    expect((await act('close_old')).body).toEqual({ closed: false });
    expect((await state(mine)).state).toBe('open');
  });
});
