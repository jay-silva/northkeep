import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, defaultVaultPath, ensureDeviceSecret } from '@northkeep/core';
import { handleSync } from '../../sync-server/src/handler.js';
import { InMemoryStorage } from '../../sync-server/src/storage.js';
import { handleApi } from '../src/api.js';
import { UiSession } from '../src/session.js';

const keys = ['NORTHKEEP_HOME', 'NORTHKEEP_SECRET_BACKEND', 'NORTHKEEP_NO_KEYCHAIN', 'NORTHKEEP_PASSPHRASE', 'NORTHKEEP_MASTER_KEY'] as const;
const prev: Record<string, string | undefined> = {};
let home = '';
let server: http.Server;
let session: UiSession;

beforeEach(() => {
  for (const k of keys) prev[k] = process.env[k];
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-access-ids-'));
  process.env.NORTHKEEP_HOME = home;
  process.env.NORTHKEEP_SECRET_BACKEND = 'file';
  process.env.NORTHKEEP_NO_KEYCHAIN = '1';
  delete process.env.NORTHKEEP_PASSPHRASE;
  delete process.env.NORTHKEEP_MASTER_KEY;
});

afterEach(() => {
  session.autoSync.stop();
  session.connectorAutoPush.stop();
  session.lock();
  server.close();
  for (const k of keys) {
    if (prev[k] === undefined) delete process.env[k];
    else process.env[k] = prev[k];
  }
  fs.rmSync(home, { recursive: true, force: true });
});

it('the sync id a blocked person is shown is the one that lets them in when the operator lists it', async () => {
  const tokens: string[] = [];
  server = http.createServer((req, res) => {
    tokens.push((req.headers.authorization ?? '').replace('Bearer ', ''));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ active: false, status: null, current_period_end: null }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  Vault.create({ path: defaultVaultPath(), passphrase: 'access id pass', deviceSecret: ensureDeviceSecret().secret, kdf: KDF_INTERACTIVE }).close();
  session = new UiSession(defaultVaultPath());
  const call = (method: string, route: string, json?: unknown) =>
    handleApi(session, method, route, new URLSearchParams(), Buffer.from(json === undefined ? '' : JSON.stringify(json)));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  expect((await call('POST', '/api/sync/config', { server_url: url })).status).toBe(200);

  const body = (await call('GET', '/api/sync/subscription')).body as { active: boolean; access_ids: { sync: string; cloud: string } };
  expect(body.active).toBe(false);
  expect(body.access_ids.cloud).toMatch(/^[0-9a-f]{64}$/);
  expect(body.access_ids.cloud).not.toBe(body.access_ids.sync);

  const status = (allowed: string[]) =>
    handleSync(
      { method: 'GET', path: '/api/status', token: tokens[0]!, baseVersion: null, body: null },
      new InMemoryStorage(),
      { allowedTokenHashes: new Set(allowed), subscriptionActive: async () => false },
    );
  expect((await status([])).status).toBe(402);
  expect((await status([body.access_ids.sync])).status).toBe(404); // let in; no vault stored yet
});
