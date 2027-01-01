import type { Vault } from '@northkeep/core';
import { settleVersionsInVault, settledVersions, type PendingSnapshot, type SettledVersions } from '@northkeep/sync';
import { settledInBoth, type VersionPorts } from './version-flow';

/** What the phone's open session lends to a version choice. */
export interface VersionVault {
  run<T>(section: () => Promise<T> | T): Promise<T>;
  vault(): Vault;
  replaceVault(next: Vault): void;
  /** Opens the saved file again, apart from the open vault. */
  openFile(): Vault;
  /** The file would not open: lock the app. */
  onUnreadable(): void;
  loadDirty(): Promise<boolean>;
  saveDirty(dirty: boolean): Promise<void>;
  clientLabel(): Promise<string>;
  hasSyncServer(): Promise<boolean>;
  merges(): boolean;
  /** Merging sync: catch up and send. The version it reached, or null. */
  syncMerging(): Promise<number | null>;
  remoteStatus(): Promise<{ version: number; sha256: string } | null>;
  hashFile(): Promise<string | null>;
}

export function versionVaultPorts(v: VersionVault): Pick<VersionPorts, 'settle' | 'looksSettled' | 'provenSettled'> {
  const settledInFile = (pending: PendingSnapshot): SettledVersions => {
    const file = v.openFile();
    try {
      return settledVersions(file, pending);
    } finally {
      file.close();
    }
  };
  /** Drops a choice the file never got. */
  const reopen = (): void => {
    let next: Vault;
    try {
      next = v.openFile();
    } catch (err) {
      v.onUnreadable();
      throw err;
    }
    v.vault().close();
    v.replaceVault(next);
  };
  return {
    settle: async (pending, project, shownHash, choice) => {
      const clientLabel = await v.clientLabel();
      return v.run(async () => {
        const vault = v.vault();
        const unsaved = vault.lastSaveFailed;
        const wasDirty = (await v.loadDirty()) || unsaved;
        await v.saveDirty(true);
        if (unsaved) {
          // An earlier change is still unsaved: reopening would drop it, so refuse instead.
          try {
            vault.save();
          } catch {
            return 'not-saved';
          }
        }
        try {
          const out = settleVersionsInVault({ vault, pending, project, shownHash, choice, clientLabel });
          if (out !== 'done') await v.saveDirty(wasDirty);
          return out;
        } catch {
          reopen();
          return 'not-saved';
        }
      });
    },
    looksSettled: (pending) => v.run(() => settledVersions(v.vault(), pending)),
    provenSettled: async (pending) => {
      if (!(await v.hasSyncServer())) return { settled: await v.run(() => settledInFile(pending)), vaultVersion: null };
      if (v.merges()) {
        const before = await v.run(() => settledInFile(pending));
        const version = await v.syncMerging();
        if (version === null) return null;
        return { settled: settledInBoth(before, await v.run(() => settledInFile(pending))), vaultVersion: version };
      }
      const remote = await v.remoteStatus();
      if (remote === null) return null;
      return v.run(async () => ((await v.hashFile()) === remote.sha256 ? { settled: settledInFile(pending), vaultVersion: remote.version } : null));
    },
  };
}
