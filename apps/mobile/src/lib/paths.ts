import { File, Paths } from 'expo-file-system';


export const VAULT_FILENAME = 'vault.nkv';

export function vaultPath(): string {
  return new File(Paths.document, VAULT_FILENAME).uri;
}

export const DEMO_VAULT_FILENAME = 'demo.nkv';

export function demoVaultPath(): string {
  return new File(Paths.cache, DEMO_VAULT_FILENAME).uri;
}

export function autoPullBakPath(vaultFileUri: string): string {
  return `${vaultFileUri}.auto-pull.bak`;
}

export function preImportBakPath(vaultFileUri: string): string {
  return `${vaultFileUri}.pre-import.bak`;
}

export function vaultSidecarPaths(vaultFileUri: string): string[] {
  const bases = [
    `${vaultFileUri}.bak`,
    `${vaultFileUri}.tmp`,
    `${vaultFileUri}.pulled.tmp`,
    `${vaultFileUri}.auto-pull.bak`,
    `${vaultFileUri}.conflict.bak`,
    `${vaultFileUri}.pre-import.bak`,
  ];
  const cut = vaultFileUri.lastIndexOf('/');
  const dir = cut >= 0 ? vaultFileUri.slice(0, cut + 1) : '';
  const name = cut >= 0 ? vaultFileUri.slice(cut + 1) : vaultFileUri;
  const searchSidecar =
    name === VAULT_FILENAME
      ? `${dir}index.nkx`
      : name.endsWith('.nkv')
        ? `${dir}${name.slice(0, -4)}.index.nkx`
        : `${vaultFileUri}.index.nkx`;
  return [...bases.flatMap((b) => [b, `${b}.bak`]), searchSidecar, `${searchSidecar}.tmp`];
}

export function pulledTmpPath(): string {
  return new File(Paths.cache, `${VAULT_FILENAME}.pulled.tmp`).uri;
}

export function deleteIfExists(uri: string): void {
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {
  }
}

export function recoverVaultFileIfMissing(): 'tmp' | 'bak' | null {
  const target = new File(vaultPath());
  if (target.exists) return null;
  try {
    const tmp = new File(`${target.uri}.tmp`);
    if (tmp.exists) {
      tmp.moveSync(target);
      return 'tmp';
    }
    const bak = new File(`${target.uri}.bak`);
    if (bak.exists) {
      bak.copySync(target);
      return 'bak';
    }
  } catch {
  }
  return null;
}
