import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';


const files = new Map<string, Buffer>();
const DOCUMENT_DIR = '/doc';
const CACHE_DIR = '/cache';
const VAULT_PATH = `${DOCUMENT_DIR}/vault.nkv`;

vi.mock('expo-file-system', () => {
  class File {
    uri: string;
    constructor(a: string | { toString(): string }, b?: string) {
      this.uri = b === undefined ? String(a) : `${String(a)}/${b}`;
    }
    get exists(): boolean {
      return files.has(this.uri);
    }
    delete(): void {
      files.delete(this.uri);
    }
  }
  return { File, Paths: { document: DOCUMENT_DIR, cache: CACHE_DIR } };
});

const keychain = new Map<string, string>();
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'when-unlocked-this-device-only',
  setItemAsync: async (key: string, value: string) => {
    keychain.set(key, value);
  },
  getItemAsync: async (key: string) => keychain.get(key) ?? null,
  deleteItemAsync: async (key: string) => {
    keychain.delete(key);
  },
}));

vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digest: async (_algorithm: string, data: Uint8Array) =>
    new Uint8Array(createHash('sha256').update(data).digest()).buffer,
}));

let remoteBlob: Buffer = Buffer.alloc(0);
let remoteVersion = 1;
vi.mock('expo/fetch', () => ({
  fetch: async (url: string) => {
    if (!url.endsWith('/api/blob')) throw new Error(`unexpected request: ${url}`);
    return {
      status: 200,
      ok: true,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'x-version'
            ? String(remoteVersion)
            : name.toLowerCase() === 'x-sha256'
              ? sha256Hex(remoteBlob)
              : null,
      },
      arrayBuffer: async () => new Uint8Array(remoteBlob).buffer,
    };
  },
}));

vi.mock('@northkeep/sync', () => ({
  throwIfDeleted: async () => {},
  MAX_BLOB_BYTES: 50 * 1024 * 1024,
  SINGLE_REQUEST_MAX: 4 * 1024 * 1024,
  deriveSyncCreds: () => ({ token: 'test-token' }),
  SubscriptionRequiredError: class SubscriptionRequiredError extends Error {},
}));

vi.mock('@northkeep/core', () => ({
  VaultAuthError: class VaultAuthError extends Error {},
  VaultSyncGenerationError: class VaultSyncGenerationError extends Error {},
  Vault: {
    openWithKey: () => ({ getSyncGeneration: () => 5, close: () => {} }),
  },
  getPlatform: () => ({
    storage: {
      exists: (path: string) => files.has(path),
      readBytes: (path: string) => files.get(path)!,
      writeAtomic: (path: string, bytes: Buffer | Uint8Array) => {
        const existing = files.get(path);
        if (existing) files.set(`${path}.bak`, existing);
        files.set(path, Buffer.from(bytes));
      },
    },
  }),
}));

const { pullVaultMobile } = await import('../src/lib/sync.js');
const { autoPullBakPath } = await import('../src/lib/paths.js');
const { saveSyncBaseline, loadSyncBaseline, loadLocalDirty, saveLocalDirty } = await import(
  '../src/lib/secure-store.js'
);

function nkv(tag: string, size = 128): Buffer {
  const blob = Buffer.alloc(size, 0);
  blob.write('NKV1', 0, 'ascii');
  blob.write(tag, 8, 'ascii');
  return blob;
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const AUTO_PULL_BAK = `${VAULT_PATH}.auto-pull.bak`;

async function install(keepDisplacedCopy?: boolean) {
  return pullVaultMobile({
    serverUrl: 'https://sync.example.test',
    deviceSecretHex: '00'.repeat(32),
    vaultPath: VAULT_PATH,
    masterKey: Buffer.alloc(32),
    keepDisplacedCopy,
  });
}

beforeEach(async () => {
  files.clear();
  keychain.clear();
  remoteBlob = nkv('server', 200);
  remoteVersion = 4;
});

describe('autoPullBakPath', () => {
  it('is the vault path plus .auto-pull.bak', () => {
    expect(autoPullBakPath(VAULT_PATH)).toBe(`${DOCUMENT_DIR}/vault.nkv.auto-pull.bak`);
  });
});

describe('an automatic pull keeps a durable copy of what it displaced', () => {
  it('the copy holds the PRE-install bytes, and a later save leaves it intact', async () => {
    const before = nkv('local', 160);
    files.set(VAULT_PATH, before);
    await saveSyncBaseline({ version: 3, sha: sha256Hex(before), generation: 2, pendingStampSha: null });

    const result = await install(true);
    expect(result).toMatchObject({ ok: true, version: 4, wroteVault: true });

    expect(files.get(VAULT_PATH)!.equals(remoteBlob)).toBe(true);
    expect(files.get(AUTO_PULL_BAK)!.equals(before)).toBe(true);
    expect(files.get(`${VAULT_PATH}.bak`)!.equals(before)).toBe(true);

    const afterSave = nkv('edited', 176);
    const { getPlatform } = await import('@northkeep/core');
    getPlatform().storage.writeAtomic(VAULT_PATH, afterSave);
    expect(files.get(`${VAULT_PATH}.bak`)!.equals(remoteBlob)).toBe(true);
    expect(files.get(AUTO_PULL_BAK)!.equals(before)).toBe(true);
  });

  it('the manual pull keeps today behaviour: no durable copy', async () => {
    const before = nkv('local', 160);
    files.set(VAULT_PATH, before);
    await saveSyncBaseline({ version: 3, sha: sha256Hex(before), generation: 2, pendingStampSha: null });

    await install();

    expect(files.has(AUTO_PULL_BAK)).toBe(false);
    expect(files.get(`${VAULT_PATH}.bak`)!.equals(before)).toBe(true);
  });

  it('a fresh phone has nothing to copy, and no empty .auto-pull.bak is created', async () => {
    const result = await install(true);
    expect(result).toMatchObject({ ok: true, wroteVault: true });
    expect(files.has(AUTO_PULL_BAK)).toBe(false);
  });

  it('the copy is made only on the success path: a moved file aborts before it', async () => {
    const before = nkv('local', 160);
    files.set(VAULT_PATH, before);
    await saveSyncBaseline({ version: 3, sha: sha256Hex(before), generation: 2, pendingStampSha: null });
    await saveLocalDirty(true);

    await expect(
      pullVaultMobile({
        serverUrl: 'https://sync.example.test',
        deviceSecretHex: '00'.repeat(32),
        vaultPath: VAULT_PATH,
        masterKey: Buffer.alloc(32),
        expectLocalSha: sha256Hex(nkv('stale', 160)),
        keepDisplacedCopy: true,
      }),
    ).rejects.toThrow(/changed while the download ran/);

    expect(files.get(VAULT_PATH)!.equals(before)).toBe(true);
    expect(files.has(AUTO_PULL_BAK)).toBe(false);
    expect(await loadLocalDirty()).toBe(true);
    expect((await loadSyncBaseline())?.version).toBe(3);
  });
});
