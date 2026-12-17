import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';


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

const files = new Map<string, Buffer>();
const DOCUMENT_DIR = '/doc';
const CACHE_DIR = '/cache';

vi.mock('expo-file-system', () => {
  class File {
    uri: string;
    constructor(a: string | { toString(): string }, b?: string) {
      this.uri = b === undefined ? String(a) : `${String(a)}/${b}`;
    }
    get exists(): boolean {
      return files.has(this.uri);
    }
    async bytes(): Promise<Uint8Array> {
      return new Uint8Array(files.get(this.uri) ?? Buffer.alloc(0));
    }
    delete(): void {
      files.delete(this.uri);
    }
  }
  return { File, Paths: { document: DOCUMENT_DIR, cache: CACHE_DIR } };
});

let picked: { canceled: boolean; assets: { uri: string }[] } = { canceled: true, assets: [] };
vi.mock('expo-document-picker', () => ({
  getDocumentAsync: async () => picked,
}));

const calls: string[] = [];
let wroteUnderGate: boolean | null = null;

vi.mock('@northkeep/core', () => ({
  devicePhrase: (platform: string) =>
    platform === 'darwin' ? 'this Mac' : platform === 'linux' ? 'this Linux computer' : platform === 'win32' ? 'this Windows PC' : 'this computer',
  getPlatform: () => ({
    storage: {
      exists: (path: string) => files.has(path),
      readBytes: (path: string) => files.get(path)!,
      writeAtomic: (path: string, bytes: Buffer) => {
        const existing = files.get(path);
        if (existing) files.set(`${path}.bak`, existing);
        files.set(path, Buffer.from(bytes));
        calls.push(`write:${path}`);
        wroteUnderGate = vaultGate.held;
      },
    },
  }),
}));

const { importVaultFile } = await import('../src/lib/import-vault.js');
const { loadLocalDirty, loadSyncBaseline, saveLocalDirty, saveSyncBaseline } = await import(
  '../src/lib/secure-store.js'
);
const { vaultGate } = await import('../src/lib/vault-gate.js');
const { decideWakeAction, vaultUnchangedSinceSync } = await import('../src/lib/sync-flow.js');
type WakeInput = Parameters<typeof decideWakeAction>[0];

const VAULT_PATH = `${DOCUMENT_DIR}/vault.nkv`;
const PICKED_URI = `${CACHE_DIR}/AirDropped.nkv`;

function nkv(tag: string, size = 128): Buffer {
  const blob = Buffer.alloc(size, 0);
  blob.write('NKV1', 0, 'ascii');
  blob.write(tag, 8, 'ascii');
  return blob;
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

beforeEach(() => {
  keychain.clear();
  files.clear();
  calls.length = 0;
  wroteUnderGate = null;
  picked = { canceled: true, assets: [] };
});

async function gatherWakeInput(remoteVersion: number | null): Promise<WakeInput> {
  const baseline = await loadSyncBaseline();
  const lastSha = baseline?.sha ?? null;
  const currentSha = files.has(VAULT_PATH) ? sha256Hex(files.get(VAULT_PATH)!) : null;
  return {
    unlocked: true,
    configured: true,
    status: 'idle',
    localDirty: await loadLocalDirty(),
    localChanged: !vaultUnchangedSinceSync(lastSha, currentSha),
    baselineKnown: lastSha !== null,
    lastSyncedVersion: baseline?.version ?? 0,
    remoteVersion,
  };
}

describe('an import is a user write: the next wake PUSHES it', () => {
  it('phone with a synced vault: import then wake decides retry-push, never repair or pull', async () => {
    const synced = nkv('synced');
    files.set(VAULT_PATH, synced);
    await saveSyncBaseline({ version: 7, sha: sha256Hex(synced), generation: 3, pendingStampSha: null });
    await saveLocalDirty(false);
    expect(decideWakeAction(await gatherWakeInput(7))).toBe('none');

    files.set(PICKED_URI, nkv('imported'));
    picked = { canceled: false, assets: [{ uri: PICKED_URI }] };
    expect(await importVaultFile()).toEqual({ ok: true, bytes: 128, keptCopyAt: `${VAULT_PATH}.pre-import.bak` });

    const action = decideWakeAction(await gatherWakeInput(7));
    expect(action).toBe('retry-push');
    expect(action).not.toBe('repair');
    expect(action).not.toBe('pull');
  });

  it('still pushes when the server has moved ahead (a pull would bury the import)', async () => {
    const synced = nkv('synced');
    files.set(VAULT_PATH, synced);
    await saveSyncBaseline({ version: 7, sha: sha256Hex(synced), generation: 3, pendingStampSha: null });
    files.set(PICKED_URI, nkv('imported'));
    picked = { canceled: false, assets: [{ uri: PICKED_URI }] };
    await importVaultFile();

    expect(decideWakeAction(await gatherWakeInput(9))).toBe('retry-push');
  });

  it('fresh phone (no vault, no baseline): the first wake pushes rather than pulls', async () => {
    files.set(PICKED_URI, nkv('imported'));
    picked = { canceled: false, assets: [{ uri: PICKED_URI }] };
    await importVaultFile();

    const input = await gatherWakeInput(null);
    expect(input.baselineKnown).toBe(false);
    expect(decideWakeAction(input)).toBe('retry-push');
    expect(decideWakeAction({ ...input, remoteVersion: 4 })).toBe('retry-push');
  });

  it('the baseline is left intact, so the push extends the right version and stamps above it', async () => {
    const synced = nkv('synced');
    files.set(VAULT_PATH, synced);
    await saveSyncBaseline({ version: 7, sha: sha256Hex(synced), generation: 3, pendingStampSha: null });
    files.set(PICKED_URI, nkv('imported'));
    picked = { canceled: false, assets: [{ uri: PICKED_URI }] };
    await importVaultFile();

    const baseline = await loadSyncBaseline();
    expect(baseline?.version).toBe(7);
    expect(baseline?.generation).toBe(3);
    expect(baseline?.sha).toBe(sha256Hex(synced));
  });

  it('REGRESSION: the pre-fix import (bytes, no dirty flag) is what decided repair', async () => {
    const synced = nkv('synced');
    files.set(VAULT_PATH, synced);
    await saveSyncBaseline({ version: 7, sha: sha256Hex(synced), generation: 3, pendingStampSha: null });
    await saveLocalDirty(false);
    files.set(VAULT_PATH, nkv('imported'));

    expect(decideWakeAction(await gatherWakeInput(7))).toBe('repair');
  });

  it('an import whose bytes the server already holds pushes nothing (clear-dirty)', async () => {
    const same = nkv('same');
    files.set(VAULT_PATH, same);
    await saveSyncBaseline({ version: 7, sha: sha256Hex(same), generation: 3, pendingStampSha: null });
    files.set(PICKED_URI, same);
    picked = { canceled: false, assets: [{ uri: PICKED_URI }] };
    await importVaultFile();

    expect(decideWakeAction(await gatherWakeInput(7))).toBe('clear-dirty');
  });
});

describe('importVaultFile, through the real secure-store', () => {
  it('sets the dirty flag, and sets it BEFORE the bytes land', async () => {
    files.set(PICKED_URI, nkv('imported'));
    picked = { canceled: false, assets: [{ uri: PICKED_URI }] };

    expect(await loadLocalDirty()).toBe(false);
    await importVaultFile();

    expect(await loadLocalDirty()).toBe(true);
    expect(calls).toEqual([`write:${VAULT_PATH}`]);
    expect(keychain.get('nk.sync_local_dirty')).toBe('1');
  });

  it('writes the vault file with the vault gate HELD', async () => {
    files.set(VAULT_PATH, nkv('old'));
    files.set(PICKED_URI, nkv('imported'));
    picked = { canceled: false, assets: [{ uri: PICKED_URI }] };
    await importVaultFile();

    expect(wroteUnderGate).toBe(true);
    expect(vaultGate.held).toBe(false);
    expect(files.get(VAULT_PATH)!.subarray(8, 16).toString('ascii').replace(/\0+$/, '')).toBe('imported');
    expect(files.get(`${VAULT_PATH}.bak`)!.subarray(8, 16).toString('ascii').replace(/\0+$/, '')).toBe('old');
  });

  it('runs afterInstall inside the same gated section, after the write', async () => {
    files.set(PICKED_URI, nkv('imported'));
    picked = { canceled: false, assets: [{ uri: PICKED_URI }] };
    let heldDuringAfterInstall: boolean | null = null;
    let sawInstalledBytes = false;
    await importVaultFile({
      afterInstall: () => {
        heldDuringAfterInstall = vaultGate.held;
        sawInstalledBytes = files.has(VAULT_PATH);
      },
    });
    expect(heldDuringAfterInstall).toBe(true);
    expect(sawInstalledBytes).toBe(true);
  });

  it('a canceled pick and a non-vault file touch neither the flag nor the file', async () => {
    picked = { canceled: true, assets: [] };
    expect(await importVaultFile()).toEqual({ ok: false, reason: 'canceled' });

    files.set(PICKED_URI, Buffer.from('not a vault at all, but long enough', 'ascii'));
    picked = { canceled: false, assets: [{ uri: PICKED_URI }] };
    expect(await importVaultFile()).toEqual({ ok: false, reason: 'not-a-vault' });

    expect(await loadLocalDirty()).toBe(false);
    expect(files.has(VAULT_PATH)).toBe(false);
    expect(calls).toEqual([]);
  });
});
describe('the import keeps the replaced vault at its own path (tenth review)', () => {
  it('writes vault.nkv.pre-import.bak with the previous bytes, and a later rolling .bak rewrite leaves it alone', async () => {
    files.set(VAULT_PATH, nkv('OLD-VAULT'));
    files.set(PICKED_URI, nkv('IMPORTED'));
    picked = { canceled: false, assets: [{ uri: PICKED_URI }] };
    const result = await importVaultFile();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.keptCopyAt).toBe(`${VAULT_PATH}.pre-import.bak`);
    expect(files.get(`${VAULT_PATH}.pre-import.bak`)!.equals(nkv('OLD-VAULT'))).toBe(true);
    const platform = (await import('@northkeep/core')).getPlatform();
    platform.storage.writeAtomic(VAULT_PATH, nkv('IMPORTED-STAMPED'));
    expect(files.get(`${VAULT_PATH}.bak`)!.equals(nkv('IMPORTED'))).toBe(true);
    expect(files.get(`${VAULT_PATH}.pre-import.bak`)!.equals(nkv('OLD-VAULT'))).toBe(true);
  });

  it('a second import replaces the copy without leaving a rolling .bak beside it', async () => {
    files.set(VAULT_PATH, nkv('ORIGINAL'));
    files.set(PICKED_URI, nkv('IMPORT-ONE'));
    picked = { canceled: false, assets: [{ uri: PICKED_URI }] };
    expect((await importVaultFile()).ok).toBe(true);
    files.set(PICKED_URI, nkv('IMPORT-TWO'));
    picked = { canceled: false, assets: [{ uri: PICKED_URI }] };
    expect((await importVaultFile()).ok).toBe(true);
    expect(files.get(`${VAULT_PATH}.pre-import.bak`)!.equals(nkv('IMPORT-ONE'))).toBe(true);
    expect(files.has(`${VAULT_PATH}.pre-import.bak.bak`)).toBe(false);
  });

  it('keeps nothing on a phone that had no vault, and says so', async () => {
    files.set(PICKED_URI, nkv('FRESH'));
    picked = { canceled: false, assets: [{ uri: PICKED_URI }] };
    const result = await importVaultFile();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.keptCopyAt).toBeNull();
    expect(files.has(`${VAULT_PATH}.pre-import.bak`)).toBe(false);
  });
});
