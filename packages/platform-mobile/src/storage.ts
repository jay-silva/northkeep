import { Directory, File, Paths } from 'expo-file-system';
import type { VaultStorage } from '@northkeep/core';

export function defaultVaultUri(): string {
  return new File(Paths.document, 'vault.nkv').uri;
}

function parentDirectoryUri(uri: string): string {
  const cut = uri.lastIndexOf('/');
  if (cut <= 0) throw new Error(`Cannot determine parent directory of "${uri}"`);
  return uri.slice(0, cut);
}

export function mobileVaultStorage(): VaultStorage {
  return {
    exists(path: string): boolean {
      return new File(path).exists;
    },

    readBytes(path: string): Buffer {
      const file = new File(path);
      if (!file.exists) throw new Error(`No file at ${path}`);
      let bytes: Uint8Array;
      try {
        bytes = file.bytesSync();
      } catch (err) {
        throw new Error(`readBytes[bytesSync] at ${path}: ${err instanceof Error ? err.message : String(err)}`);
      }
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    },

    writeAtomic(path: string, bytes: Uint8Array): void {
      const plain = new Uint8Array(bytes);
      const step = <T>(name: string, fn: () => T): T => {
        try {
          return fn();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`writeAtomic[${name}] at ${path}: ${msg}`);
        }
      };

      const target = new File(path);
      const tmp = new File(`${path}.tmp`);
      const bak = new File(`${path}.bak`);
      const dir = new Directory(parentDirectoryUri(path));
      if (!step('dir.exists', () => dir.exists)) {
        step('dir.create', () => dir.create({ intermediates: true }));
      }

      if (step('tmp.exists', () => tmp.exists)) step('tmp.delete', () => tmp.delete());
      step('tmp.create', () => tmp.create());
      step('tmp.write', () => tmp.write(plain));

      if (step('target.exists', () => target.exists)) {
        if (step('bak.exists', () => bak.exists)) step('bak.delete', () => bak.delete());
        // copySync/moveSync: since SDK 57 copy() and move() return a Promise, and the next read raced the unfinished move.
        step('target.copySync(bak)', () => target.copySync(bak));
        step('target.delete', () => target.delete());
      }
      step('tmp.moveSync(target)', () => tmp.moveSync(target));
    },

    writeAtomicNoBak(path: string, bytes: Uint8Array): void {
      const plain = new Uint8Array(bytes);
      const target = new File(path);
      const tmp = new File(`${path}.tmp`);
      const dir = new Directory(parentDirectoryUri(path));
      if (!dir.exists) dir.create({ intermediates: true });
      if (tmp.exists) tmp.delete();
      tmp.create();
      tmp.write(plain);
      if (target.exists) target.delete();
      tmp.moveSync(target);
    },

    unlink(path: string): void {
      for (const candidate of [path, `${path}.tmp`]) {
        const f = new File(candidate);
        if (f.exists) f.delete();
      }
    },
  };
}
