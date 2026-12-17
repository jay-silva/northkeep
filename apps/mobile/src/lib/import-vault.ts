import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { getPlatform } from '@northkeep/core';
import { deleteIfExists, preImportBakPath, vaultPath } from './paths';
import { saveLocalDirty } from './secure-store';
import { vaultGate } from './vault-gate';


export type ImportResult =
  | { ok: true; bytes: number; keptCopyAt: string | null }
  | { ok: false; reason: 'canceled' | 'not-a-vault' };

const NKV_MAGIC = [0x4e, 0x4b, 0x56, 0x31];

export interface ImportVaultOptions {
  afterInstall?: () => Promise<void> | void;
}

export async function importVaultFile(options: ImportVaultOptions = {}): Promise<ImportResult> {
  const picked = await DocumentPicker.getDocumentAsync({
    copyToCacheDirectory: true,
    multiple: false,
  });
  if (picked.canceled || picked.assets.length === 0) return { ok: false, reason: 'canceled' };
  const asset = picked.assets[0]!;
  const bytes = Buffer.from(await new File(asset.uri).bytes());
  const looksLikeVault =
    bytes.length > NKV_MAGIC.length && NKV_MAGIC.every((b, i) => bytes[i] === b);
  if (!looksLikeVault) return { ok: false, reason: 'not-a-vault' };

  let kept: string | null = null;
  await vaultGate.run(async () => {
    await saveLocalDirty(true);
    const storage = getPlatform().storage;
    const target = vaultPath();
    let keptCopyAt: string | null = null;
    if (storage.exists(target)) {
      keptCopyAt = preImportBakPath(target);
      deleteIfExists(keptCopyAt);
      deleteIfExists(`${keptCopyAt}.bak`);
      storage.writeAtomic(keptCopyAt, storage.readBytes(target));
    }
    storage.writeAtomic(target, bytes);
    kept = keptCopyAt;
    await options.afterInstall?.();
  });
  return { ok: true, bytes: bytes.length, keptCopyAt: kept };
}
