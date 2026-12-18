import { setPlatform } from '@northkeep/core';
import { mobilePlatformReady } from '@northkeep/platform-mobile';

let initPromise: Promise<string | null> | null = null;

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
