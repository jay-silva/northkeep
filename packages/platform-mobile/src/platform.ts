import type { Platform } from '@northkeep/core';
import { mobileCryptoProvider, mobileCryptoReady } from './native.js';
import { mobileSqliteDriver } from './sqlite.js';
import { mobileVaultStorage } from './storage.js';

/**
 * The mobile platform: react-native-libsodium
 * crypto, expo-sqlite driver, expo-file-system atomic storage, bundled as one
 * Platform — the exact mirror of platform-node's nodePlatform(). The apps/
 * mobile entry point calls setPlatform(mobilePlatform()) once at startup
 * (after awaiting mobilePlatformReady()).
 *
 * Constructing the crypto provider asserts the linked libsodium's AEAD
 * constants still match the literals core inlines (sodium-api.ts), the mobile
 * analog of platform-node's assertLibsodiumConstants. mobileCryptoReady also
 * derives a known key before anything opens a vault (ADR 0108).
 */
export function mobilePlatform(): Platform {
  return {
    crypto: mobileCryptoProvider(),
    sqlite: mobileSqliteDriver(),
    storage: mobileVaultStorage(),
    // ADR 0097 D4: off on the phone until the save check is tested on a device.
    checkFileBeforeSave: false,
    // ADR 0092: the Mac makes the 0.5 step; the phone only reads it.
    makeSchemaSteps: false,
  };
}

/** Await the sodium ready promise, then build the platform. Convenience for
 * app startup: `setPlatform(await mobilePlatformReady())`. */
export async function mobilePlatformReady(): Promise<Platform> {
  await mobileCryptoReady();
  return mobilePlatform();
}
