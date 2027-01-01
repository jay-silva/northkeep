import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { KDF_INTERACTIVE, Vault, deriveMasterKey, generateDeviceSecret, getPlatform, setPlatform } from '@northkeep/core';
import { deriveSyncCreds, fetchPending, pushSharedScopes } from '@northkeep/sync';

/** ADR 0117 through the phone's real session provider. React and the phone's own modules are stand-ins. */

const phone = vi.hoisted(() => ({ kept: new Map<string, string>(), home: '', refuses: '' }));
vi.mock('../../mobile/node_modules/react', () => import('./mini-react.js'));
vi.mock('../../mobile/node_modules/react/jsx-runtime', () => import('./mini-react.js'));
vi.mock('../../mobile/node_modules/react/jsx-dev-runtime', () => import('./mini-react.js'));
vi.mock('../../mobile/node_modules/react-native', () => ({ AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) } }));
vi.mock('../../mobile/node_modules/expo/fetch', () => ({ fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args) }));
vi.mock('../../mobile/node_modules/expo', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('../../mobile/node_modules/expo-crypto', async () => {
  const c = await import('node:crypto');
  return {
    randomUUID: () => c.randomUUID(),
    CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
    digest: async (_: string, bytes: Uint8Array) => new Uint8Array(c.createHash('sha256').update(bytes).digest()).buffer,
  };
});
vi.mock('../../mobile/node_modules/expo-local-authentication', () => ({ hasHardwareAsync: async () => false, isEnrolledAsync: async () => false }));
vi.mock('../../mobile/node_modules/expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 2,
  getItemAsync: async (k: string) => phone.kept.get(k) ?? null,
  setItemAsync: async (k: string, v: string) => {
    if (phone.refuses !== '' && k.includes(phone.refuses)) throw new Error('storage is locked');
    phone.kept.set(k, v);
  },
  deleteItemAsync: async (k: string) => void phone.kept.delete(k),
}));
vi.mock('../../mobile/node_modules/expo-file-system', async () => {
  const f = await import('node:fs');
  const p = await import('node:path');
  class File {
    uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = p.join(...parts.map((x) => (typeof x === 'string' ? x : x.uri)));
    }
    get exists() { return f.existsSync(this.uri); }
    delete() { f.rmSync(this.uri); }
    create() { f.writeFileSync(this.uri, ''); }
    write(data: string | Uint8Array) { f.writeFileSync(this.uri, data); }
    textSync() { return f.readFileSync(this.uri, 'utf8'); }
    copySync(to: File) { f.copyFileSync(this.uri, to.uri); }
    moveSync(to: File) { f.renameSync(this.uri, to.uri); }
  }
  return { File, Paths: { get document() { return phone.home; }, get cache() { return phone.home; } } };
});

import { VaultSessionProvider } from '../../mobile/src/lib/vault-session.js';
import { loadPushHeld, saveConnectorServerUrl, saveDeviceSecretHex, savePushHeld, saveSyncServerUrl } from '../../mobile/src/lib/secure-store.js';
import { fetchRemoteStatus, pullVaultMobile } from '../../mobile/src/lib/sync.js';
import { createSyncServer } from '../../sync-server/src/server.js';
import { InMemoryStorage } from '../../sync-server/src/storage.js';
import { createConnectorServer } from '../src/create-server.js';
import { InMemoryConnectorStorage } from '../src/storage.js';
import { startServer } from './adr0061-support.js';
import { connectAiApp, mcpToolCall } from './helpers.js';
import { mount } from './mini-react.js';

const PASS = 'synthetic passphrase';
const priorHome = process.env.NORTHKEEP_HOME;
const priorPlatform = getPlatform();
let session: ReturnType<typeof mount>;
let secret: Buffer;
let cloud = '';
let syncUrl = '';
let closers: Array<() => Promise<void>> = [];
let app: (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;

const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true), { timeout: 8000, interval: 10 });
const idle = () => until(() => session.value.syncState.status !== 'syncing');
const file = () => path.join(phone.home, 'vault.nkv');
const waiting = async () => (await fetchPending({ server: cloud, deviceSecret: secret })).entries.length;
const served = async () => (await app('project_get', { project: 'a' })).text;
async function sendToApps() {
  const vault = Vault.open({ path: file(), passphrase: PASS, deviceSecret: secret });
  await pushSharedScopes({ server: cloud, deviceSecret: secret, vault, scopes: vault.sharedScopes() });
  vault.close();
}
function openKey(): Buffer {
  const { salt, kdf } = Vault.readHeader(file());
  return deriveMasterKey(PASS, secret, salt, kdf, getPlatform().crypto);
}
async function unlock() {
  await until(() => session.value.status === 'locked');
  await session.value.unlockWithPassphrase(PASS);
  await until(() => session.value.status === 'unlocked');
  await idle();
}
async function twoVersions() {
  const revision = /Revision: (\S+)/.exec(await served())![1];
  expect((await app('project_update', { project: 'a', expected_revision: revision, status: 'CLOUD-1', log_entry: 'x' })).isError).toBe(false);
  const mine = session.value.entries.find((e: { scope: string; type: string }) => e.scope === 'project:a' && e.type === 'working');
  await session.value.updateProject({ slug: 'a', revision: mine.id, status: 'MINE-2' });
  await idle();
  await sendToApps();
  await session.value.review.refresh();
  expect(session.value.waitingVersions).toHaveLength(1);
}

beforeEach(async () => {
  phone.kept.clear();
  phone.refuses = '';
  phone.home = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-adr0117s-'));
  process.env.NORTHKEEP_HOME = phone.home;
  setPlatform({ ...priorPlatform, checkFileBeforeSave: false } as Parameters<typeof setPlatform>[0]);
  secret = generateDeviceSecret();
  const connector = await startServer(() => createConnectorServer(new InMemoryConnectorStorage()));
  const sync = await startServer(() => createSyncServer(new InMemoryStorage(), null) as never);
  cloud = connector.base;
  syncUrl = sync.base;
  closers = [connector.close, sync.close];
  const vault = Vault.create({ path: file(), passphrase: PASS, deviceSecret: secret, kdf: KDF_INTERACTIVE });
  vault.updateProject({ project: 'a', expected_revision: null, what_why: 'Demo.', status: 'MINE-1' }, { actor: 'owner' });
  vault.setScopeShared('project:a', true);
  vault.save();
  vault.close();
  await saveDeviceSecretHex(secret.toString('hex'));
  await saveSyncServerUrl(sync.base);
  await saveConnectorServerUrl(cloud);
  await sendToApps();
  const token = await connectAiApp(cloud, secret);
  app = (name, args) => mcpToolCall(cloud, token, name, args);
  session = mount(VaultSessionProvider);
  await unlock();
});
afterEach(async () => {
  await idle();
  session.unmount();
  for (const close of closers) await close();
  setPlatform(priorPlatform);
  if (priorHome === undefined) delete process.env.NORTHKEEP_HOME;
  else process.env.NORTHKEEP_HOME = priorHome;
  fs.rmSync(phone.home, { recursive: true, force: true });
});

it('leaving the app and coming back still asks', async () => {
  await twoVersions();
  await session.value.lock();
  await unlock();
  await until(() => session.value.waitingVersions.length === 1);
});

it('a refresh finishes clearing what a press could not', async () => {
  await twoVersions();
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(url).includes('discard')) throw new TypeError('offline');
    return real(url, init);
  }) as typeof fetch;
  try {
    const result = await session.value.review.settleVersions(session.value.waitingVersions[0], { kind: 'keep' });
    expect([result.kind, typeof result.note, await waiting()]).toEqual(['done', 'string', 1]);
  } finally {
    globalThis.fetch = real;
  }
  await session.value.review.refresh();
  expect([await waiting(), (await served()).includes('MINE-2')]).toEqual([0, true]);
});

async function edit(status: string) {
  const mine = session.value.entries.find((e: { scope: string; type: string }) => e.scope === 'project:a' && e.type === 'working');
  await session.value.updateProject({ slug: 'a', revision: mine.id, status });
  await idle();
}
/** Another device takes the synced copy, adds a memory and sends it back. */
async function macSends(content: string) {
  const macFile = path.join(phone.home, 'mac.nkv');
  const remote = await fetchRemoteStatus({ serverUrl: syncUrl, deviceSecretHex: secret.toString('hex') });
  const mac = Vault.open({ path: file(), passphrase: PASS, deviceSecret: secret });
  mac.remember({ content, type: 'semantic', scope: 'personal', source: 'test' });
  mac.setSyncGeneration(mac.getSyncGeneration() + 1);
  fs.copyFileSync(file(), `${file()}.keep`);
  mac.save();
  mac.close();
  fs.copyFileSync(file(), macFile);
  fs.renameSync(`${file()}.keep`, file());
  const upload = await fetch(`${syncUrl}/api/blob`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${deriveSyncCreds(secret).token}`, 'content-type': 'application/octet-stream', 'x-base-version': String(remote!.version) },
    body: fs.readFileSync(macFile),
  });
  expect(upload.ok).toBe(true);
}

it('remembers that a save replaced another device’s copy, until the next clean one', async () => {
  await edit('MINE-2');
  await macSends('From the Mac.');
  await edit('MINE-3');
  expect(await loadPushHeld()).toBe(true);
  await edit('MINE-4');
  expect(await loadPushHeld()).toBe(false);
});

it('the hold ends when another device’s copy arrives, not when this phone gets its own back', async () => {
  await edit('MINE-2');
  await macSends('From the Mac.');
  await edit('MINE-3');
  const pull = () => pullVaultMobile({ serverUrl: syncUrl, deviceSecretHex: secret.toString('hex'), vaultPath: file(), masterKey: openKey() });
  expect([(await pull()).ok, await loadPushHeld()]).toEqual([true, true]);
  await macSends('From the Mac again.');
  expect([(await pull()).ok, await loadPushHeld()]).toEqual([true, false]);
});

it('replaces no other device’s copy when it cannot first remember that it did', async () => {
  await edit('MINE-2');
  await macSends('From the Mac.');
  const before = await fetchRemoteStatus({ serverUrl: syncUrl, deviceSecretHex: secret.toString('hex') });
  phone.refuses = 'push_replaced';
  await edit('MINE-3').catch(() => undefined);
  expect(await fetchRemoteStatus({ serverUrl: syncUrl, deviceSecretHex: secret.toString('hex') })).toEqual(before);
  phone.refuses = '';
  await edit('MINE-4');
  expect([await loadPushHeld(), session.value.syncState.status]).toEqual([true, 'conflict-recovered']);
});

it('merging sync ends the hold', async () => {
  await savePushHeld(true);
  await session.value.upgradeToV2Sync();
  await idle();
  const mine = session.value.entries.find((e: { scope: string; type: string }) => e.scope === 'project:a' && e.type === 'working');
  await session.value.updateProject({ slug: 'a', revision: mine.id, status: 'MINE-3' });
  await idle();
  expect(await loadPushHeld()).toBe(false);
});
