export interface VaultStorage {
  /** True if a file exists at `path` (create() uses this to refuse overwrites). */
  exists(path: string): boolean;
  /** Read the whole file. Throws if it does not exist. */
  readBytes(path: string): Buffer;
  /**
   * Atomically replace the file at `path` with `bytes`: write to a temp file,
   * fsync, keep the previous contents as `${path}.bak`, then rename into place
   * (and fsync the directory) so a crash never leaves a torn vault.
   */
  writeAtomic(path: string, bytes: Uint8Array): void;
  /**
   * Atomically replace `path` WITHOUT keeping a `.bak` copy (for disposable
   * sidecars like `index.nkx` where deleted plaintext tokens must not linger).
   */
  writeAtomicNoBak?(path: string, bytes: Uint8Array): void;
  /** Remove `path` and any leftover temporary files (`${path}.tmp*`). */
  unlink?(path: string): void;
  /** Optional: the first `length` bytes only, so a save can check the header without reading the whole vault. */
  readHead?(path: string, length: number): Buffer;
}
