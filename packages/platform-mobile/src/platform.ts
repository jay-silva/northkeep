import type { Platform } from '@northkeep/core';
import { mobileCryptoProvider, mobileCryptoReady } from './native.js';
import { mobileSqliteDriver } from './sqlite.js';
import { mobileVaultStorage } from './storage.js';

export function mobilePlatform(): Platform {
  return {
    crypto: mobileCryptoProvider(),
    sqlite: mobileSqliteDriver(),
    storage: mobileVaultStorage(),
    checkFileBeforeSave: false,
    makeSchemaSteps: false,
  };
}

export async function mobilePlatformReady(): Promise<Platform> {
  await mobileCryptoReady();
  return mobilePlatform();
}
