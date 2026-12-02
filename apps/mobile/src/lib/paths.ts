import { File, Paths } from 'expo-file-system';

/**
 * Where the encrypted vault lives on the phone. The .nkv file is ciphertext
 * (whole-file XChaCha20-Poly1305, ADR 0001), so the app documents directory
 * is acceptable at rest; the secrets that unlock it live in SecureStore, not
 * on the filesystem.
 *
 * TODO(platform-mobile integration): confirm the path convention the
 * @northkeep/platform-mobile VaultStorage adapter expects (file:// URI vs
 * plain path) and align here; this module is the only place the app builds
 * vault paths.
 *
 * NEEDS ON-DEVICE VALIDATION: expo-file-system's File/Paths API (SDK 54+
 * surface) has not been executed from this environment.
 */

export const VAULT_FILENAME = 'vault.nkv';

export function vaultPath(): string {
  return new File(Paths.document, VAULT_FILENAME).uri;
}

/**
 * The demo vault (M6-2b "Try a demo"). Deliberately isolated from the real
 * vault: it lives in the CACHE directory (never the document directory where the
 * real vault.nkv lives), holds only synthetic memories, is opened with an
 * ephemeral device secret that is NEVER written to SecureStore, and is never
 * synced. The cache location also lets the OS purge it, reinforcing that it is
 * throwaway and can never be mistaken for the user's real vault.
 */
export const DEMO_VAULT_FILENAME = 'demo.nkv';

export function demoVaultPath(): string {
  return new File(Paths.cache, DEMO_VAULT_FILENAME).uri;
}

/**
 * The durable copy an AUTOMATIC pull keeps of the vault it displaced (ADR 0044,
 * seventh review flesh wound; the desktop already keeps one).
 *
 * The storage seam's rolling `${path}.bak` is not that copy: it is rewritten by
 * the very next save, so a wake pull that installed the wrong thing left the
 * user nothing to go back to a minute later. This path is written only by an
 * automatic install (the wake's pull and repair branches) and by nothing else,
 * so it survives every later save.
 *
 * Manual pull-to-refresh keeps today's behaviour: the user asked for the
 * replacement, was warned when anything was unpushed, and the rolling `.bak`
 * is still there.
 */
export function autoPullBakPath(vaultFileUri: string): string {
  return `${vaultFileUri}.auto-pull.bak`;
}

/**
 * Where an import keeps the vault it replaced. Separate from the rolling
 * `.bak`, which the next automatic wake rewrites when it stamps the import's
 * sync generation (tenth review): this copy is written only by imports and
 * only overwritten by the next import.
 */
export function preImportBakPath(vaultFileUri: string): string {
  return `${vaultFileUri}.pre-import.bak`;
}

/**
 * Every file that can sit beside the vault: the rolling `.bak`, the write
 * temp, the pull temp, the automatic-pull copy, the conflict stash and the
 * pre-import copy, each with the rolling `.bak` writeAtomic may leave beside
 * it. "Sign out and wipe" deletes all of them (eleventh review: the
 * pre-import and auto-pull copies used to survive the wipe).
 */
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

/** Scratch path used by the pull flow for verify-before-replace. */
export function pulledTmpPath(): string {
  return new File(Paths.cache, `${VAULT_FILENAME}.pulled.tmp`).uri;
}

/** Best-effort delete of a scratch file; never throws. */
export function deleteIfExists(uri: string): void {
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {
    // Scratch cleanup is best-effort; a leftover tmp file in the cache
    // directory is ciphertext and the OS may purge it at will.
  }
}

/**
 * Crash-recovery for the non-atomic mobile writeAtomic window (ADR 0023 item 3,
 * a prerequisite for M6-2 writes). The mobile storage adapter writes `.tmp`,
 * copies the live vault to `.bak`, DELETES the target, then moves `.tmp` into
 * place; a crash between the delete and the move leaves NO file at the canonical
 * path, with the new image at `.tmp` and the previous at `.bak` (both complete,
 * never torn). core does not read either, so recover here BEFORE opening:
 * prefer `.tmp` (the newer, in-flight write), else fall back to `.bak`.
 *
 * A no-op when the vault file already exists (the common case). Returns which
 * source it recovered from, or null if nothing was needed/available.
 *
 * NEEDS ON-DEVICE VALIDATION: the expo-file-system File move/copy/exists calls
 * here have never executed off a device, and the crash window itself can only be
 * reproduced on hardware. This is reviewable recovery LOGIC, not proven behavior.
 */
export function recoverVaultFileIfMissing(): 'tmp' | 'bak' | null {
  const target = new File(vaultPath());
  if (target.exists) return null;
  try {
    const tmp = new File(`${target.uri}.tmp`);
    if (tmp.exists) {
      tmp.moveSync(target); // move() is async since SDK 57; the caller opens the file next
      return 'tmp';
    }
    const bak = new File(`${target.uri}.bak`);
    if (bak.exists) {
      bak.copySync(target); // keep .bak in place as a second copy until the next save
      return 'bak';
    }
  } catch {
    // If recovery itself fails, fall through: the caller will report "no vault"
    // rather than crash, and the .tmp/.bak files remain for manual recovery.
  }
  return null;
}
