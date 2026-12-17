import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KDF_INTERACTIVE, MEMORY_TYPES, Vault, generateDeviceSecret } from '@northkeep/core';
import { DEMO_PASSPHRASE, demoSeed, seedDemoVault } from '../src/lib/demo-vault.js';

describe('demo vault seed', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('uses only valid memory types and non-empty synthetic content', () => {
    expect(demoSeed().length).toBeGreaterThan(0);
    for (const memory of demoSeed()) {
      expect(MEMORY_TYPES).toContain(memory.type);
      expect(memory.content.trim().length).toBeGreaterThan(0);
      expect(memory.source).toBe('demo');
    }
  });

  it('builds a real, decryptable vault from the seed (same core path as startDemo)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nk-demo-'));
    dirs.push(dir);
    const path = join(dir, 'demo.nkv');
    const secret = generateDeviceSecret();

    const vault = Vault.create({
      path,
      passphrase: DEMO_PASSPHRASE,
      deviceSecret: Buffer.from(secret),
      kdf: KDF_INTERACTIVE,
    });
    seedDemoVault(vault);
    vault.save();
    vault.close();

    const reopened = Vault.open({ path, passphrase: DEMO_PASSPHRASE, deviceSecret: Buffer.from(secret) });
    expect(reopened.list().length).toBe(demoSeed().length);
    reopened.close();
  });
});
