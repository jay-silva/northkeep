import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, generateDeviceSecret } from '@northkeep/core';
import { applyDownSync, pushSharedScopes, resolveConflict } from '../src/connector-client.js';
import { startFakeConnector, type FakeConnector } from './fake-connector.js';

const deviceSecret = generateDeviceSecret();
let home = '';
let fake: FakeConnector;
let vault: Vault;
const priorHome = process.env.NORTHKEEP_HOME;

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-failed-save-'));
  process.env.NORTHKEEP_HOME = home;
  fake = await startFakeConnector();
  vault = Vault.create({ path: path.join(home, 'vault.nkv'), passphrase: 'synthetic passphrase', deviceSecret, kdf: KDF_INTERACTIVE });
});
afterEach(async () => {
  vault.close();
  await fake.close();
  if (priorHome === undefined) delete process.env.NORTHKEEP_HOME;
  else process.env.NORTHKEEP_HOME = priorHome;
  fs.rmSync(home, { recursive: true, force: true });
});

/** A real failed write: the folder refuses new files, as a full disk would. */
async function whileUnwritable(run: () => Promise<unknown>): Promise<void> {
  fs.chmodSync(home, 0o500);
  try {
    await expect(run()).rejects.toThrow(/EACCES|EPERM/);
  } finally {
    fs.chmodSync(home, 0o700);
  }
}
const waiting = () => fake.rows().filter((r) => r.pending).length;
function onDisk(scope: string): string[] {
  const saved = Vault.open({ path: path.join(home, 'vault.nkv'), passphrase: 'synthetic passphrase', deviceSecret });
  try {
    return saved.list({ scope }).map((e) => e.content);
  } finally {
    saved.close();
  }
}

it('a memory from an app stays on the server until it is in the file, however often the save fails', async () => {
  vault.setScopeShared('work', true);
  vault.save();
  fake.cloudRemember('work', 'From the app');
  const down = () => applyDownSync({ server: fake.url(), deviceSecret, vault, additiveOnly: true });

  await whileUnwritable(down);
  await whileUnwritable(down);
  expect(waiting()).toBe(1);

  await down();
  expect(waiting()).toBe(0);
  expect(onDisk('work')).toEqual(['From the app']);
});

it('Keep mine pressed again after a failed save writes the other version before the server drops it', async () => {
  const text = (status: string) => `## What & Why\nDemo.\n\n## Current Status\n${status}\n`;
  const first = vault.updateProject({ project: 'a', expected_revision: null, what_why: 'Demo.', status: 'First.' }, { actor: 'owner' }).revision;
  vault.setScopeShared('project:a', true);
  vault.save();
  await pushSharedScopes({ server: fake.url(), deviceSecret, vault, scopes: vault.sharedScopes() });
  fake.cloudUpdate('project:a', text('Written by the app.'));
  vault.updateProject({ project: 'a', expected_revision: first, status: 'Mine.' }, { actor: 'owner' });
  vault.save();
  const keep = () => resolveConflict({ server: fake.url(), deviceSecret, vault, project: 'a', choice: 'keep-mine' });

  await whileUnwritable(keep);
  await whileUnwritable(keep);
  expect(waiting()).toBe(1);

  await keep();
  expect(waiting()).toBe(0);
  expect(onDisk('project:a').some((c) => c.includes('Written by the app.'))).toBe(true);
});
