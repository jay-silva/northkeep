import { setPlatform } from '@northkeep/core';
import { mobilePlatformReady } from '@northkeep/platform-mobile';


let initPromise: Promise<string | null> | null = null;

/**
 * Register the mobile platform adapters. Idempotent. Resolves to null on
 * success, or a human-readable error string so the UI can show a loud
 * degradation banner instead of crashing (invariant #6: degrade loudly).
 */
export function initMobilePlatform(): Promise<string | null> {
  if (!initPromise) {
    initPromise = mobilePlatformReady()
      .then((platform) => {
        setPlatform(platform);
        return null;
      })
      .catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
  }
  return initPromise;
}
