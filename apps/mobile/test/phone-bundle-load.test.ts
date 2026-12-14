import { createRequire } from 'node:module';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Build 31 crashed on launch because a shared package read process.platform at
// module load. This loads every NorthKeep module the phone imports the way the
// phone does: no Node platform, and Node built-ins replaced by the app's shims.

const appDir = join(__dirname, '..');
const requireShim = createRequire(join(appDir, 'metro.config.js'));

// Same map as metro.config.js NODE_SHIMS, minus `buffer` (Node's own is equivalent).
const SHIMS: Record<string, string> = {
  fs: 'node-fs.js',
  os: 'node-os.js',
  path: 'node-path.js',
  crypto: 'node-crypto.js',
  child_process: 'node-child_process.js',
};

// The phone's own package needs React Native itself, which cannot load under Node.
const NATIVE_ONLY = /^@northkeep\/platform-mobile(\/|$)/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(name) ? [full] : [];
  });
}

/** Every @northkeep module the app imports, read from its source so a new import is covered too. */
function phoneImports(): string[] {
  const found = new Set<string>();
  for (const file of [...sourceFiles(join(appDir, 'app')), ...sourceFiles(join(appDir, 'src'))]) {
    for (const m of readFileSync(file, 'utf8').matchAll(/from '(@northkeep\/[^']+)'/g)) {
      if (!NATIVE_ONLY.test(m[1]!)) found.add(m[1]!);
    }
  }
  return [...found].sort();
}

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const realSharedArrayBuffer = Object.getOwnPropertyDescriptor(globalThis, 'SharedArrayBuffer');
const realAtomics = Object.getOwnPropertyDescriptor(globalThis, 'Atomics');
let platform: NodeJS.Platform | undefined;

function loadLikeThePhone(): void {
  platform = undefined;
  Object.defineProperty(process, 'platform', { configurable: true, get: () => platform });
  // Hermes on iOS does not ship SharedArrayBuffer or Atomics; hide both so any
  // top-level access fails at import time instead of only on a physical device.
  Object.defineProperty(globalThis, 'SharedArrayBuffer', { configurable: true, writable: true, value: undefined });
  Object.defineProperty(globalThis, 'Atomics', { configurable: true, writable: true, value: undefined });
  vi.resetModules();
  for (const [name, file] of Object.entries(SHIMS)) {
    const shim = requireShim(`./shims/${file}`) as Record<string, unknown>;
    const factory = () => ({ ...shim, default: shim });
    vi.doMock(name, factory);
    vi.doMock(`node:${name}`, factory);
  }
}

afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform);
  if (realSharedArrayBuffer) Object.defineProperty(globalThis, 'SharedArrayBuffer', realSharedArrayBuffer);
  if (realAtomics) Object.defineProperty(globalThis, 'Atomics', realAtomics);
  for (const name of Object.keys(SHIMS)) {
    vi.doUnmock(name);
    vi.doUnmock(`node:${name}`);
  }
  vi.resetModules();
});

describe('NorthKeep packages load on the phone', () => {
  it('finds the phone imports to check', () => {
    expect(phoneImports()).toEqual(expect.arrayContaining(['@northkeep/core', '@northkeep/sync', '@northkeep/redact/dist/eval.js']));
  });

  it('imports every module the phone uses with no platform and only the phone shims', async () => {
    loadLikeThePhone();
    const os = await import('node:os');
    expect(() => os.homedir()).toThrow(/not available on mobile/);
    const failures: string[] = [];
    for (const spec of phoneImports()) {
      try {
        await import(/* @vite-ignore */ spec);
      } catch (err) {
        failures.push(`${spec}: ${(err as Error).message}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('names the device when a message is built, not when the module loads', async () => {
    loadLikeThePhone();
    const sync = await import('@northkeep/sync');
    expect(sync.connectorAutoPushMessage('behind')).toMatch(/^This device is behind/);
    expect(new sync.ConnectorStalePushError(null).message).toContain('Sync this device first');
    platform = 'darwin';
    expect(sync.connectorAutoPushMessage('behind')).toMatch(/^This Mac is behind/);
  });

  it('runs Delete my hosted data from start to finish', async () => {
    const { blake2b } = await import('@noble/hashes/blake2.js');
    loadLikeThePhone();
    const core = await import('@northkeep/core');
    const sync = await import('@northkeep/sync');
    core.setPlatform({
      crypto: { generichash: (message: Buffer, key?: Buffer) => Buffer.from(blake2b(message, { key, dkLen: 32 })) },
    } as unknown as Parameters<typeof core.setPlatform>[0]);
    const asked: string[] = [];
    const closedHosts = new Set<string>();
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      asked.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
      if (init?.method === 'DELETE') closedHosts.add(new URL(url).host);
      const closed = closedHosts.has(new URL(url).host) ? '2026-12-14T12:00:00.000Z' : null;
      return Response.json({
        state: closed ? 'closing' : 'open', closed_at: closed, deleted_at: null, brains_owned: 0,
        waiting: { entries: 0, page_edits: 0, answers: 0, replaces: 0 },
      });
    });
    let record: Awaited<ReturnType<Parameters<typeof sync.prepareDeletion>[0]['loadRecord']>> = { moved_from: [], closed: [] };
    const off: string[] = [];
    const ports: Parameters<typeof sync.prepareDeletion>[0] = {
      device: 'phone',
      deviceSecret: async () => Buffer.alloc(32, 7),
      saved: async () => ({ cloud: sync.NORTHKEEP_SERVERS[0]!.url, sync: sync.NORTHKEEP_SERVERS[1]!.url }),
      loadRecord: async () => record,
      saveRecord: async (next) => { record = next; },
      takeIn: async () => 'done',
      behind: async () => false,
      turnOff: async (services) => { off.push(...services); return true; },
    };
    try {
      const { waiting } = await sync.prepareDeletion(ports);
      expect((await sync.runDeletion(ports, waiting)).done).toBe(true);
      expect((await sync.deletionProgress(ports)).done).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(asked.filter((a) => a.startsWith('DELETE'))).toEqual(['DELETE /client/account', 'DELETE /api/account']);
    expect(off).toEqual(expect.arrayContaining(['cloud', 'sync']));
    expect(record.account).toMatch(/^[0-9a-f]{16}$/);
  });
});
