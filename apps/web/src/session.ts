import { timingSafeEqual, randomBytes as nodeRandomBytes, randomUUID } from 'node:crypto';
import {
  Vault,
  deriveMasterKey,
  deriveNotesKey,
  deriveSearchKeySecure,
  loadDeviceSecret,
  memzero,
  withFileLock,
} from '@northkeep/core';
import { resolveMasterKey } from '@northkeep/mcp-server';
import { AutoSync, ConnectorAutoPush, type AutoSyncEvent } from '@northkeep/sync';

/**
 * In-memory UI session: the auth token and (once unlocked) the vault master
 * key. Nothing here ever touches disk; locking zeroes the key.
 */
export class UiSession {
  readonly token: string;
  /** Identifies this app process as the writer of a project save (ADR 0052
   * Decision 2). Minted once so every write in one run shares an id; it is
   * never accepted from a request, so a browser cannot forge attribution. */
  readonly sessionId: string;
  private heldKey: Buffer | null = null;
  /** True after an explicit lock, until the next explicit unlock — suppresses
   * ambient (Keychain/env) re-caching so "Lock" isn't a no-op when a key
   * source is present in the environment. */
  private explicitlyLocked = false;
  /** Monotonic counter bumped on every lock() so in-flight background search backfills abort before writing. */
  private lockEpoch = 0;
  readonly vaultPath: string;
  /**
   * The automatic sync engine for this vault (ADR 0044). Owned by the session
   * because the engine needs the held key: it gets a COPY while unlocked and
   * null while locked, which is how "nothing runs while locked" is enforced.
   * server.ts wires the save hook and the lifecycle (wake at start, flush at
   * close); api.ts drives it from the routes.
   */
  readonly autoSync: AutoSync;
  /**
   * ADR 0063 D5: keeps Cloud Connect current after AutoSync makes this vault
   * current (a push, a pull, or a wake that finds it in sync). Same key rule
   * as AutoSync: a copy while unlocked, null while locked.
   */
  readonly connectorAutoPush: ConnectorAutoPush;
  /** Count of fast-forward pulls the engine has completed; routes diff it to say "pulled". */
  private pulls = 0;

  constructor(vaultPath: string) {
    this.vaultPath = vaultPath;
    this.token = nodeRandomBytes(32).toString('hex');
    this.sessionId = randomUUID();
    const getMasterKey = () => (this.isUnlocked() ? Buffer.from(this.heldKey!) : null);
    this.connectorAutoPush = new ConnectorAutoPush({
      vaultPath,
      getMasterKey,
      autoSyncStatus: () => this.autoSync.status(),
    });
    this.autoSync = new AutoSync({
      vaultPath,
      getMasterKey,
      onEvent: (event: AutoSyncEvent) => {
        if (event.type === 'pulled') this.pulls += 1;
        if (event.type === 'pushed' || event.type === 'pulled' || event.type === 'in-sync') this.connectorAutoPush.onVaultCurrent();
      },
    });
  }

  /** How many automatic pulls have landed so far (monotonic). */
  pullCount(): number {
    return this.pulls;
  }

  checkToken(candidate: string | undefined): boolean {
    if (!candidate) return false;
    // Compare as UTF-8 BYTES. Guarding on the UTF-16 string .length let a
    // candidate with the same code-unit count but a different UTF-8 byte length
    // through to timingSafeEqual, which throws RangeError on mismatched buffer
    // lengths — an uncaught throw that api.ts turns into a 500 where a 401
    // belongs. ('é'.repeat(64) has .length 64 and 128 bytes.) A byte-length
    // difference is not secret, so returning false on it leaks nothing beyond
    // length, which the constant-time compare never protected anyway.
    const a = Buffer.from(candidate, 'utf8');
    const b = Buffer.from(this.token, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  /** Unlocked when we hold a key, or an ambient source (Keychain/env) provides one. */
  isUnlocked(): boolean {
    if (this.heldKey !== null) return true;
    if (this.explicitlyLocked) return false;
    const ambient = resolveMasterKey(this.vaultPath);
    if (ambient !== null) {
      this.heldKey = ambient.key; // cache; ambient sources are stable for the session
      return true;
    }
    return false;
  }

  /** Whether an env var (not the Keychain) grants access — the one thing the
   * in-app lock cannot revoke. Surfaced to the user, mirroring the CLI. */
  hasEnvGrant(): boolean {
    return Boolean(process.env.NORTHKEEP_MASTER_KEY || process.env.NORTHKEEP_PASSPHRASE);
  }

  /** Derives, verifies against the vault, and holds the key. Throws VaultAuthError on a bad passphrase. */
  async unlock(passphrase: string): Promise<void> {
    const header = Vault.readHeader(this.vaultPath);
    const deviceSecret = loadDeviceSecret();
    let key: Buffer | null = null;
    try {
      key = deriveMasterKey(passphrase, deviceSecret, header.salt, header.kdf);
      await withFileLock(this.vaultPath, () => {
        Vault.openWithKey(this.vaultPath, Buffer.from(key!)).close();
      });
    } catch (err) {
      if (key) memzero(key); // bad passphrase — don't leave the derived key for GC
      throw err;
    } finally {
      memzero(deviceSecret);
    }
    this.explicitlyLocked = false;
    this.heldKey = key;
  }

  /**
   * Prove the caller knows the passphrase, WITHOUT changing any session state
   * (ADR 0034 Decision 2). Re-authenticating must be a way to prove, never a
   * way to unlock: folding this into unlock() would make a re-auth prompt an
   * unlock path, and a route that asks for proof would quietly grant access.
   *
   * Derives and opens exactly as unlock() does, then zeroes the key. The
   * Argon2id cost is a feature here — it is what makes guessing impractical on
   * a route an automated caller would want to hammer.
   */
  async verifyPassphrase(passphrase: string): Promise<boolean> {
    const header = Vault.readHeader(this.vaultPath);
    const deviceSecret = loadDeviceSecret();
    let key: Buffer | null = null;
    try {
      key = deriveMasterKey(passphrase, deviceSecret, header.salt, header.kdf);
      await withFileLock(this.vaultPath, () => {
        Vault.openWithKey(this.vaultPath, Buffer.from(key!)).close();
      });
      return true;
    } catch {
      return false;
    } finally {
      memzero(deviceSecret);
      if (key) memzero(key);
    }
  }

  keyHex(): string {
    if (this.heldKey === null) throw new Error('locked');
    return this.heldKey.toString('hex');
  }

  /** The notes-file key (ADR 0072 D1), derived without the vault lock so a panel read never holds it. The caller wipes it with memzero. */
  notesKey(): Buffer {
    if (!this.isUnlocked()) throw new LockedError();
    return deriveNotesKey(this.heldKey!);
  }

  /** Monotonic lock epoch (ADR 0102): increments on every lock() so in-flight backfills abort cleanly. */
  getLockEpoch(): number {
    return this.lockEpoch;
  }

  /** Guarded search-sidecar key (ADR 0102): caller wipes with memzero when finished. */
  searchKey(): Buffer {
    if (!this.isUnlocked()) throw new LockedError();
    return deriveSearchKeySecure(this.heldKey!);
  }

  lock(): void {
    this.lockEpoch += 1;
    if (this.heldKey !== null) {
      this.heldKey.fill(0);
      this.heldKey = null;
    }
    // An env-var grant survives this (isUnlocked would re-cache it); the flag
    // stops that, so lock actually locks. hasEnvGrant() still warns the user.
    this.explicitlyLocked = true;
  }

  /** Opens the vault under the file lock, runs fn, closes. */
  async withVault<T>(fn: (vault: Vault) => Promise<T> | T): Promise<T> {
    if (!this.isUnlocked()) throw new LockedError();
    const keyCopy = Buffer.from(this.heldKey!); // openWithKey consumes its buffer
    // await fn BEFORE close: an async callback (e.g. semantic retrieval awaiting
    // the local embedder) must complete while the vault is still open. withFileLock
    // holds the lock across the await, and sync callbacks behave identically.
    return withFileLock(this.vaultPath, async () => {
      const vault = Vault.openWithKey(this.vaultPath, keyCopy);
      try {
        return await fn(vault);
      } finally {
        vault.close();
      }
    });
  }
}

export class LockedError extends Error {
  constructor() {
    super('Vault is locked.');
    this.name = 'LockedError';
  }
}
