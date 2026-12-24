import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(repoRoot, 'packages', 'cli', 'dist', 'index.js');
const serverLib = path.join(repoRoot, 'apps', 'sync-server', 'dist', 'lib.js');
const PASSPHRASE = 'm5 sync acceptance passphrase';

let homeA: string;
let homeB: string;
let server: import('node:http').Server;
let storage: { get(h: string): Promise<{ blob: Buffer } | null> };
let serverUrl: string;

function cli(home: string, args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [cliPath, ...args],
      {
        env: {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? '',
          NORTHKEEP_HOME: home,
          NORTHKEEP_PASSPHRASE: PASSPHRASE,
          NORTHKEEP_NO_KEYCHAIN: '1',
        },
        encoding: 'utf8',
      },
      (err, stdout, stderr) =>
        resolve({ stdout, stderr, code: err ? ((err as { code?: number }).code ?? 1) : 0 }),
    );
  });
}

beforeAll(async () => {
  expect(fs.existsSync(cliPath), 'run pnpm build first').toBe(true);
  expect(fs.existsSync(serverLib), 'run pnpm build first').toBe(true);
  homeA = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-m5A-'));
  homeB = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-m5B-'));

  const { createSyncServer, InMemoryStorage } = await import(serverLib);
  const store = new InMemoryStorage();
  storage = store;
  server = createSyncServer(store);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(homeA, { recursive: true, force: true });
  fs.rmSync(homeB, { recursive: true, force: true });
});

describe('M5 acceptance — sync', () => {
  it('machine A creates a vault and pushes it', async () => {
    await cli(homeA, ['init']);
    await cli(homeA, ['remember', 'The user keeps a sailboat named Windfall in Dartmouth.', '--type', 'semantic']);
    const cfg = await cli(homeA, ['sync', 'config', '--server', serverUrl]);
    expect(cfg.stdout).toContain('Your sync id:');
    const push = await cli(homeA, ['sync', 'push']);
    expect(push.stdout).toContain('version 1');
    expect(push.stdout).toMatch(/Vault size: \d+ KB of the 32 MB sync limit \(0%\)\./);
    expect(push.stdout).not.toContain('Warning');
    const status = await cli(homeA, ['sync', 'status']);
    expect(status.stdout).toMatch(/Vault size: \d+ KB of the 32 MB sync limit \(0%\)\./);
  });

  it('the server stored CIPHERTEXT only — NKV1 blob, no plaintext', async () => {
    const rows: Array<{ blob: Buffer }> = [];
    const token = deriveTokenFor(homeA);
    const res = await fetch(`${serverUrl}/api/blob`, { headers: { authorization: `Bearer ${token}` } });
    const blob = Buffer.from(await res.arrayBuffer());
    rows.push({ blob });
    expect(blob.subarray(0, 4).toString('ascii')).toBe('NKV1');
    expect(blob.toString('latin1')).not.toContain('Windfall');
    expect(blob.toString('latin1')).not.toContain('Dartmouth');
    expect(blob.toString('latin1')).not.toContain('sailboat');
  });

  it('machine B (same device.secret, fresh home) pulls and opens the vault', async () => {
    fs.copyFileSync(path.join(homeA, 'device.secret'), path.join(homeB, 'device.secret'));
    await cli(homeB, ['sync', 'config', '--server', serverUrl]);
    expect(fs.existsSync(path.join(homeB, 'vault.nkv'))).toBe(false);
    const pull = await cli(homeB, ['sync', 'pull']);
    expect(pull.stdout).toContain('Pulled version 1');
    const list = await cli(homeB, ['list']);
    expect(list.stdout).toContain('sailboat named Windfall');
  });

  it('optimistic concurrency: a stale push conflicts, pull-then-push resolves', async () => {
    const bRemember = await cli(homeB, ['remember', 'The user is planning a refit for the boat.', '--type', 'semantic']);
    expect(bRemember.code).toBe(0);
    expect(bRemember.stderr).toContain('synced (version 2)');
    const bPush = await cli(homeB, ['sync', 'push']);
    expect(bPush.stdout).toContain('version 3');

    const aConflict = await cli(homeA, ['sync', 'push']);
    expect(aConflict.code).not.toBe(0);
    expect(aConflict.stderr + aConflict.stdout).toMatch(/[Cc]onflict/);

    const aPull = await cli(homeA, ['sync', 'pull']);
    expect(aPull.stdout).toContain('Pulled version 3');
    const aList = await cli(homeA, ['list']);
    expect(aList.stdout).toContain('refit');
    const aRemember = await cli(homeA, ['remember', 'The user hired a rigger.', '--type', 'semantic']);
    expect(aRemember.stderr).toContain('synced (version 4)');
    const aPush = await cli(homeA, ['sync', 'push']);
    expect(aPush.stdout).toContain('version 5');
  });

  it('a write on a stale machine is not pushed over the other device (ADR 0044: automation reports, never resolves)', async () => {
    const bRemember = await cli(homeB, ['remember', 'The user repainted the hull.', '--type', 'semantic']);
    expect(bRemember.code).toBe(0);
    expect(bRemember.stderr).toMatch(/both changed/);
    const status = await fetch(`${serverUrl}/api/status`, { headers: { authorization: `Bearer ${deriveTokenFor(homeA)}` } });
    expect(((await status.json()) as { version: number }).version).toBe(5);
    const bAsk = await cli(homeB, ['sync', 'pull']);
    expect(bAsk.code).not.toBe(0);
    expect(bAsk.stdout).toContain('personal: "The user repainted the hull."');
    expect((await cli(homeB, ['list'])).stdout).toContain('repainted the hull');
    const bPull = await cli(homeB, ['sync', 'pull', '--yes']);
    expect(bPull.stdout).toContain('Pulled version 5');
    expect(fs.existsSync(path.join(homeB, 'vault.nkv.bak'))).toBe(true);
  });
});

function deriveTokenFor(home: string): string {
  const hex = fs.readFileSync(path.join(home, 'device.secret'), 'utf8').trim();
  const deviceSecret = Buffer.from(hex, 'hex');
  const sodium = require('sodium-native');
  const out = Buffer.alloc(32);
  sodium.crypto_generichash(out, Buffer.from('nk-sync-token-v1', 'utf8'), deviceSecret);
  return out.toString('hex');
}
