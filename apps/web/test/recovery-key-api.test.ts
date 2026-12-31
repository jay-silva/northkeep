import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, defaultVaultPath, ensureDeviceSecret, withFileLock } from '@northkeep/core';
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

  it('opens the memories on a second computer when a printed key is typed back in as printed', async () => {
    const s = open();
    await call(s, '/api/unlock', { passphrase: PASS });
    const { key } = (await call(s, '/api/recovery-key', { passphrase: PASS, what: 'print' })).body as { key: string };
    const other = path.join(home, 'other-computer');
    fs.mkdirSync(other);
    fs.copyFileSync(defaultVaultPath(), path.join(other, 'vault.nkv'));
    fs.writeFileSync(path.join(other, 'device.secret'), key.match(/.{1,4}/g)!.join(' ').replace(/^(.{40})/, '$1\n') + '\n');
    process.env.NORTHKEEP_HOME = other;
    expect((await call(open(), '/api/unlock', { passphrase: PASS })).status).toBe(200);
  }, 60_000);

  it('gives nothing when the vault locks while the password is being checked', async () => {
    for (const what of ['save', 'print']) {
      const s = open();
      await call(s, '/api/unlock', { passphrase: PASS });
      const check = s.verifyPassphrase.bind(s);
      s.verifyPassphrase = async (p) => { const right = await check(p); s.lock(); return right; };
      const res = await call(s, '/api/recovery-key', { passphrase: PASS, what });
      expect(res).toMatchObject({ status: 423, body: { error: 'Vault is locked.' } });
    }
    expect(fs.existsSync(downloads())).toBe(false);
  }, 60_000);

  it('does not call the right password wrong when another app is using the vault file', async () => {
    const s = open();
    await call(s, '/api/unlock', { passphrase: PASS });
    let release = () => {};
    let held = () => {};
    const holding = new Promise<void>((r) => { held = r; });
    const lock = withFileLock(defaultVaultPath(), () => { held(); return new Promise<void>((r) => { release = r; }); });
    await holding;
    const res = await call(s, '/api/recovery-key', { passphrase: PASS, what: 'save' });
    release();
    await lock;
    expect(res).toMatchObject({ status: 503, body: { error: 'Another app is using your memories right now. Try again in a moment.' } });
    expect(fs.existsSync(downloads())).toBe(false);
  }, 60_000);

  it('says plainly when the key file is damaged or Downloads cannot be written', async () => {
    const s = open();
    await call(s, '/api/unlock', { passphrase: PASS });
    fs.writeFileSync(downloads(), 'not a folder');
    expect((await call(s, '/api/recovery-key', { passphrase: PASS, what: 'save' })).body).toEqual({ error: 'We couldn\u2019t save to your Downloads folder. Try again, or print the key.' });
    fs.writeFileSync(path.join(process.env.NORTHKEEP_HOME!, 'device.secret'), 'damaged');
    expect((await call(s, '/api/recovery-key', { passphrase: PASS, what: 'print' })).body).toEqual({ error: 'Your recovery key file is missing or damaged. Put your saved device.secret back in the .northkeep folder.' });
  }, 60_000);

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
