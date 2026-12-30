import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, defaultVaultPath, ensureDeviceSecret } from '@northkeep/core';
import { handleApi } from '../src/api.js';
import { UiSession } from '../src/session.js';

const keys = ['HOME', 'NORTHKEEP_HOME', 'NORTHKEEP_SECRET_BACKEND', 'NORTHKEEP_NO_KEYCHAIN', 'NORTHKEEP_PASSPHRASE', 'NORTHKEEP_MASTER_KEY'] as const;
const prev: Record<string, string | undefined> = {};
let home = '';
let session: UiSession;
const PASS = 'save file test pass';

beforeEach(() => {
  for (const k of keys) prev[k] = process.env[k];
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-save-file-'));
  process.env.HOME = home;
  process.env.NORTHKEEP_HOME = path.join(home, 'nk');
  process.env.NORTHKEEP_SECRET_BACKEND = 'file';
  process.env.NORTHKEEP_NO_KEYCHAIN = '1';
  delete process.env.NORTHKEEP_PASSPHRASE;
  delete process.env.NORTHKEEP_MASTER_KEY;
  fs.mkdirSync(process.env.NORTHKEEP_HOME, { recursive: true });
  const vault = Vault.create({ path: defaultVaultPath(), passphrase: PASS, deviceSecret: ensureDeviceSecret().secret, kdf: KDF_INTERACTIVE });
  vault.close();
  session = new UiSession(defaultVaultPath());
});

afterEach(() => {
  session.autoSync.stop();
  session.connectorAutoPush.stop();
  session.lock();
  for (const k of keys) {
    if (prev[k] === undefined) delete process.env[k];
    else process.env[k] = prev[k];
  }
  fs.rmSync(home, { recursive: true, force: true });
});

const call = (route: string, json: unknown) =>
  handleApi(session, 'POST', route, new URLSearchParams(), Buffer.from(JSON.stringify(json)));

describe('saving a file from the desktop window', () => {
  it('writes a complete, owner-only copy to Downloads and never replaces an earlier one', async () => {
    expect((await call('/api/unlock', { passphrase: PASS })).status).toBe(200);
    expect((await call('/api/memories', { content: 'The lake house key is under the blue pot.', type: 'semantic', scope: 'personal' })).status).toBeLessThan(300);

    const first = await call('/api/save-file', { what: 'memories' });
    const second = await call('/api/save-file', { what: 'memories' });
    expect(first.status).toBe(200);
    const names = [first, second].map((r) => (r.body as { name: string }).name);
    expect(names[0]).toMatch(/^northkeep-memories-\d{4}-\d{2}-\d{2}\.json$/);
    expect(names[1]).toMatch(/-2\.json$/);
    const file = path.join(home, 'Downloads', names[0]!);
    expect(fs.readFileSync(file, 'utf8')).toContain('The lake house key is under the blue pot.');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('refuses while locked, and refuses anything it does not know', async () => {
    const locked = await call('/api/save-file', { what: 'memories' }).then((r) => r.status, () => 'refused');
    expect(locked).not.toBe(200);
    expect((await call('/api/save-file', { what: '../../.ssh/config' })).status).toBe(400);
    expect(fs.existsSync(path.join(home, 'Downloads'))).toBe(false);
  });
});
