import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { KDF_INTERACTIVE, generateDeviceSecret } from '../src/crypto.js';
import { getPlatform, type Platform } from '../src/platform-context.js';
import { Vault } from '../src/vault.js';

describe('Vault.create failure cleanup', () => {
  it('zeroizes the derived master key and closes the db when save() throws', () => {
    const base = getPlatform();




    let derivedKey: Uint8Array | undefined;
    const generichashSecure = (a: Buffer, b: Buffer): Buffer => {
      const k = base.crypto.generichashSecure(a, b);
      derivedKey = k;
      return k;
    };
    const secureZero = vi.fn((buf: Uint8Array) => base.crypto.secureZero(buf));


    let dbClose: ReturnType<typeof vi.fn> | undefined;

    const platform: Platform = {
      crypto: { ...base.crypto, generichashSecure, secureZero },
      sqlite: {
        ...base.sqlite,
        createEmpty: () => {
          const db = base.sqlite.createEmpty();
          const realClose = db.close.bind(db);
          dbClose = vi.fn(() => realClose());
          db.close = dbClose;
          return db;
        },
      },

      storage: {
        ...base.storage,
        writeAtomic: () => {
          throw new Error('disk full (injected)');
        },
      },
    };

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'northkeep-create-fail-'));
    const vaultPath = path.join(dir, 'vault.nkv');
    const deviceSecret = generateDeviceSecret();
    try {
      expect(() =>
        Vault.create({
          path: vaultPath,
          passphrase: 'a strong test passphrase',
          deviceSecret,
          kdf: KDF_INTERACTIVE,
          platform,
        }),
      ).toThrow(/disk full/);


      expect(dbClose).toHaveBeenCalledTimes(1);

      expect(derivedKey).toBeDefined();
      expect(secureZero.mock.calls.some(([buf]) => buf === derivedKey)).toBe(true);

      expect(fs.existsSync(vaultPath)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
