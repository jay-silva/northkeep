import fs from 'node:fs';
import { timingSafeEqual, randomBytes as nodeRandomBytes, randomUUID } from 'node:crypto';
import {
  listProjectOverview,
  Vault,
  VaultAuthError,
  deriveMasterKey,
  deriveNotesKey,
  deriveSearchKeySecure,
  deriveTeamKey,
  loadDeviceSecret,
  memzero,
  withFileLock,
} from '@northkeep/core';
import { defaultTeamStamps, resolveMasterKey, type TeamStamps } from '@northkeep/mcp-server';
import { AutoSync, ConnectorAutoPush, type AutoSyncEvent } from '@northkeep/sync';

export class UiSession {
  readonly token: string;
  readonly sessionId: string;
  private heldKey: Buffer | null = null;
  private explicitlyLocked = false;
  private lockEpoch = 0;
  readonly vaultPath: string;
  readonly autoSync: AutoSync;
  readonly connectorAutoPush: ConnectorAutoPush;
  private pulls = 0;
  private stamps: TeamStamps | null = null;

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

  isUnlocked(): boolean {
    if (this.heldKey !== null) return true;
    if (this.explicitlyLocked) return false;
    const ambient = resolveMasterKey(this.vaultPath);
    if (ambient !== null) {
      this.heldKey = ambient.key;
      return true;
    }
    return false;
  }

  hasEnvGrant(): boolean {
    return Boolean(process.env.NORTHKEEP_MASTER_KEY || process.env.NORTHKEEP_PASSPHRASE);
  }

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
      if (key) memzero(key);
      throw err;
    } finally {
      memzero(deviceSecret);
    }
    this.explicitlyLocked = false;
    this.heldKey = key;
  }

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
    } catch (err) {
      if (err instanceof VaultAuthError) return false;
      throw err; // a busy or unreadable vault file is not a wrong password
    } finally {
      memzero(deviceSecret);
      if (key) memzero(key);
    }
  }

  keyHex(): string {
    if (this.heldKey === null) throw new Error('locked');
    return this.heldKey.toString('hex');
  }

  /** A copy. The caller wipes it. */
  masterKeyCopy(): Buffer {
    if (!this.isUnlocked()) throw new LockedError();
    return Buffer.from(this.heldKey!);
  }

  notesKey(): Buffer {
    if (!this.isUnlocked()) throw new LockedError();
    return deriveNotesKey(this.heldKey!);
  }

  teamKey(): Buffer {
    if (!this.isUnlocked()) throw new LockedError();
    return deriveTeamKey(this.heldKey!);
  }

  private readonly fromVault = new Map<string, { file: string; value: unknown }>();

  /** Read again only when the vault file has changed, because an open page asks every few seconds. */
  private async untilVaultChanges<T>(what: string, read: (vault: Vault) => T): Promise<T> {
    if (!this.isUnlocked()) throw new LockedError();
    const { ino, size, mtimeNs } = fs.statSync(this.vaultPath, { bigint: true });
    const file = `${ino}:${size}:${mtimeNs}`;
    const held = this.fromVault.get(what);
    if (held?.file === file) return held.value as T;
    const epoch = this.lockEpoch;
    const value = await this.withVault(read);
    if (epoch !== this.lockEpoch) throw new LockedError();
    this.fromVault.set(what, { file, value });
    return value;
  }

  /** Empty when there is no such project. */
  projectLineage(project: string): Promise<string[]> {
    return this.untilVaultChanges(`project ${project}`, (vault) => vault.projectLineage(project));
  }

  /** Every project there is, by title. */
  teamProjects(): Promise<Array<{ project: string; title: string; lineage: string[] }>> {
    return this.untilVaultChanges('projects', (vault) => listProjectOverview(vault)
      .map(({ project, title }) => ({ project, title: title || project, lineage: vault.projectLineage(project) }))
      .filter(({ lineage }) => lineage.length > 0)
      .sort((a, b) => a.title.localeCompare(b.title)));
  }

  get teamStamps(): TeamStamps {
    return this.stamps ?? defaultTeamStamps(this.vaultPath);
  }

  set teamStamps(stamps: TeamStamps) {
    this.stamps = stamps;
  }

  getLockEpoch(): number {
    return this.lockEpoch;
  }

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
    this.explicitlyLocked = true;
    this.fromVault.clear();
  }

  async withVault<T>(fn: (vault: Vault) => Promise<T> | T): Promise<T> {
    if (!this.isUnlocked()) throw new LockedError();
    const keyCopy = Buffer.from(this.heldKey!);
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
