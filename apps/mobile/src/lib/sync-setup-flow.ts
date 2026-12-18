import type { SyncEvent } from './sync-flow';
import {
  PRIVATE_BETA_MESSAGE,
  SUBSCRIPTION_ACTIVATION_HINT,
  SUBSCRIPTION_REQUIRED_MESSAGE,
  classifySyncError,
} from './sync-errors';

export const DEFAULT_SYNC_SERVER_URL = 'https://northkeep-sync-server.vercel.app';

export type EnableSyncOutcome =
  | { kind: 'enabled'; version: number; recoveredConflict: boolean }
  /** HTTP 402: neutral activation state (App Store steering: no selling, no links). */
  | { kind: 'subscription-required'; message: string; hint: string }
  | { kind: 'private-beta'; message: string }
  | { kind: 'failed'; message: string; retryable: true };

export interface EnableSyncPorts {
  saveServerUrl(url: string): Promise<void>;
  runFirstPush(): Promise<SyncEvent>;
}

export async function runEnableSync(
  ports: EnableSyncPorts,
  normalizedUrl: string,
): Promise<EnableSyncOutcome> {
  await ports.saveServerUrl(normalizedUrl);
  let event: SyncEvent;
  try {
    event = await ports.runFirstPush();
  } catch (err) {
    const friendly = classifySyncError(err);
    if (friendly.kind === 'subscription-required') {
      return {
        kind: 'subscription-required',
        message: SUBSCRIPTION_REQUIRED_MESSAGE,
        hint: SUBSCRIPTION_ACTIVATION_HINT,
      };
    }
    if (friendly.kind === 'not-enabled') {
      return { kind: 'private-beta', message: PRIVATE_BETA_MESSAGE };
    }
    return { kind: 'failed', message: friendly.message, retryable: true };
  }
  switch (event.type) {
    case 'synced':
      return { kind: 'enabled', version: event.version, recoveredConflict: false };
    case 'conflict-recovered':
      return { kind: 'enabled', version: event.version, recoveredConflict: true };
    case 'error':
      return { kind: 'failed', message: event.message, retryable: true };
    default:
      return { kind: 'failed', message: 'Sync did not finish. Try again.', retryable: true };
  }
}
