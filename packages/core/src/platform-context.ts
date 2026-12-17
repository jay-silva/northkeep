import type { CryptoProvider } from './crypto-provider.js';
import type { SqliteDriver } from './sqlite-driver.js';
import type { VaultStorage } from './vault-storage.js';

export interface Platform {
  crypto: CryptoProvider;
  sqlite: SqliteDriver;
  storage: VaultStorage;
  /**
   * ADR 0097 D3: `false` turns off the check that the vault file is unchanged
   * before a save. On unless a platform opts out; only the phone does, where
   * every vault action already waits in one line.
   */
  checkFileBeforeSave?: boolean;
  /**
   * ADR 0092: the phone opens a 0.5 vault but never makes the 0.4 to 0.5 step
   * itself, so a phone updated first cannot lock out a Mac not yet updated.
   */
  makeSchemaSteps?: boolean;
}

let defaultPlatform: Platform | null = null;

/** Register the platform adapters. Call once at application startup. */
export function setPlatform(platform: Platform): void {
  defaultPlatform = platform;
}

/** The registered platform. Throws if setPlatform() was never called. */
export function getPlatform(): Platform {
  if (!defaultPlatform) {
    throw new Error(
      'NorthKeep platform not configured: call setPlatform(nodePlatform()) at startup ' +
        '(from @northkeep/platform-node), or register a platform in your test setup.',
    );
  }
  return defaultPlatform;
}
