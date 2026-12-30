import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, defaultVaultPath, ensureDeviceSecret } from '@northkeep/core';
import { decodeDeviceSecret } from '../../mobile/src/lib/link-url.js';
import { handleApi } from '../src/api.js';
import { UiSession } from '../src/session.js';

const keys = ['HOME', 'NORTHKEEP_HOME', 'NORTHKEEP_SECRET_BACKEND', 'NORTHKEEP_NO_KEYCHAIN', 'NORTHKEEP_PASSPHRASE', 'NORTHKEEP_MASTER_KEY'] as const;
const prev: Record<string, string | undefined> = {};
const PASS = 'recovery key test pass';
let home = '';
let sessions: UiSession[] = [];

const open = () => {
  const s = new UiSession(defaultVaultPath());
  sessions.push(s);
  return s;
};
const call = (s: UiSession, route: string, json: unknown) =>
  handleApi(s, 'POST', route, new URLSearchParams(), Buffer.from(JSON.stringify(json)));

beforeEach(() => {
  for (const k of keys) prev[k] = process.env[k];
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-recovery-key-'));
  process.env.HOME = home;
  process.env.NORTHKEEP_HOME = path.join(home, 'nk');
  process.env.NORTHKEEP_SECRET_BACKEND = 'file';
  process.env.NORTHKEEP_NO_KEYCHAIN = '1';
  delete process.env.NORTHKEEP_PASSPHRASE;
  delete process.env.NORTHKEEP_MASTER_KEY;
  fs.mkdirSync(process.env.NORTHKEEP_HOME, { recursive: true });
  Vault.create({ path: defaultVaultPath(), passphrase: PASS, deviceSecret: ensureDeviceSecret().secret, kdf: KDF_INTERACTIVE }).close();
});

afterEach(() => {
  for (const s of sessions) {
    s.autoSync.stop();
    s.connectorAutoPush.stop();
    s.lock();
  }
  sessions = [];
  for (const k of keys) {
    if (prev[k] === undefined) delete process.env[k];
    else process.env[k] = prev[k];
  }
  fs.rmSync(home, { recursive: true, force: true });
});

describe('saving or printing the recovery key (ADR 0114 D5)', () => {
  const downloads = () => path.join(home, 'Downloads');

  it('saves a file that opens the memories on a second computer, and never replaces an earlier one', async () => {
    const s = open();
    expect((await call(s, '/api/unlock', { passphrase: PASS })).status).toBe(200);
    expect((await call(s, '/api/memories', { content: 'The canoe is in the blue shed.', type: 'semantic', scope: 'personal' })).status).toBeLessThan(300);

    const first = await call(s, '/api/recovery-key', { passphrase: PASS, what: 'save' });
    const second = await call(s, '/api/recovery-key', { passphrase: PASS, what: 'save' });
    expect(first).toMatchObject({ status: 200, body: { folder: 'NorthKeep recovery key' } });
    expect(second).toMatchObject({ status: 200, body: { folder: 'NorthKeep recovery key 2' } });
    const file = path.join(downloads(), 'NorthKeep recovery key', 'device.secret');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);

    const other = path.join(home, 'other-computer');
    fs.mkdirSync(other);
    fs.copyFileSync(defaultVaultPath(), path.join(other, 'vault.nkv'));
    fs.copyFileSync(file, path.join(other, 'device.secret'));
    process.env.NORTHKEEP_HOME = other;
    const there = open();
    expect((await call(there, '/api/unlock', { passphrase: PASS })).status).toBe(200);
    const list = await handleApi(there, 'GET', '/api/memories', new URLSearchParams(), Buffer.alloc(0));
    expect(JSON.stringify(list.body)).toContain('The canoe is in the blue shed.');
  }, 60_000);

  it('gives a key to print that the iPhone accepts, with the spaces the page adds', async () => {
    const s = open();
    await call(s, '/api/unlock', { passphrase: PASS });
    const res = await call(s, '/api/recovery-key', { passphrase: PASS, what: 'print' });
    expect(res.status).toBe(200);
    const key = (res.body as { key: string }).key;
    expect(key).toBe(ensureDeviceSecret().secret.toString('hex'));
    expect(decodeDeviceSecret(key.match(/.{1,4}/g)!.join(' '))).toBe(decodeDeviceSecret(key));
    expect(fs.existsSync(downloads())).toBe(false);
  });

  it('refuses while locked, with a wrong or missing password, or for anything else, and writes nothing', async () => {
    const s = open();
    expect((await call(s, '/api/recovery-key', { passphrase: PASS, what: 'save' })).status).toBe(423);
    expect(s.isUnlocked()).toBe(false);
    await call(s, '/api/unlock', { passphrase: PASS });
    for (const [json, status] of [
      [{ passphrase: 'not the password', what: 'save' }, 401],
      [{ passphrase: 'not the password', what: 'print' }, 401],
      [{ what: 'print' }, 400],
      [{ passphrase: PASS }, 400],
      [{ passphrase: PASS, what: '../elsewhere' }, 400],
    ] as const) {
      const res = await call(s, '/api/recovery-key', json);
      expect(res.status).toBe(status);
      expect(Object.keys(res.body as object)).toEqual(['error']);
    }
    expect(fs.existsSync(downloads())).toBe(false);
  });
});
