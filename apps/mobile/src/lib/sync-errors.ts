export type SyncErrorKind =
  | 'subscription-required'
  | 'upgrade-required'
  | 'not-enabled'
  | 'deleted'
  | 'network'
  | 'redirect-refused'
  | 'other';

export interface UserFacingSyncError {
  kind: SyncErrorKind;
  message: string;
}

export const SUBSCRIPTION_REQUIRED_MESSAGE = 'Sync requires a NorthKeep subscription.';

/** Activation guidance shown with the message above. No link, no price, no purchase verb. */
export const SUBSCRIPTION_ACTIVATION_HINT =
  'Already subscribed? Sync activates automatically once your subscription is active. Pull to refresh to check again.';

export const PRIVATE_BETA_MESSAGE =
  "This sync server is in private beta. Your account isn't enabled yet.";

export const UPGRADE_REQUIRED_MESSAGE =
  'This account now uses Delta Sync (v2). Update NorthKeep on this phone to continue syncing. Your local vault remains safe on this device.';

export const NETWORK_FAILURE_MESSAGE =
  'Could not reach the sync server. Check your connection and try again.';

export const REDIRECT_REFUSED_MESSAGE =
  'The sync server address redirected somewhere else, so NorthKeep stopped rather than send your credentials on. ' +
  'If you are on shared wifi, sign in to that network and try again; otherwise check the server address.';

/**
 * Dignified sync-paywall copy (Wave 2). Shown on the subscription-required and
 * private-beta outcomes so the moment has a next step instead of a dead end.
 * No price, no link and no website: the price is only ever shown as the App
 * Store reports it, on the subscription screen. These live here (RN-free) so
 * the sync-errors test covers them verbatim.
 */

export const SYNC_OFF_DELETED = 'Sync is off, because you deleted your hosted data.';
export const SYNC_NO_SECRET = 'Saved on this phone, but not sent to your other devices: this phone could not read its recovery secret.';

export const SYNC_LOCAL_SAFE_REASSURANCE =
  'Your vault is already safe on this phone. Sync is the one paid piece, and nothing you saved is lost.';

export const SYNC_MANAGED_OUTSIDE_APP =
  'This server only takes accounts its owner has turned on, so it cannot be turned on from here.';

export const SYNC_SUPPORT_NEXT_STEP =
  'To get sync activated, send your account id to support. It is safe to share and reveals nothing about your vault.';

export const SYNC_TURN_ON_LATER =
  'You can turn this on later. Your local vault keeps working exactly as it does now.';

export const SYNC_SUBSCRIPTION_RECHECK =
  'Already subscribed? Sync activates automatically once your subscription is active. Tap "Turn on sync" again to check.';

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function isSubscriptionRequired(err: unknown): boolean {
  if (err instanceof Error && err.name === 'SubscriptionRequiredError') return true;
  const msg = messageOf(err);
  if (/northkeep sync subscribe/i.test(msg)) return true;
  if (/\$\s*\d+.*subscription/i.test(msg)) return true;
  if (/requires an active subscription/i.test(msg)) return true;
  return /\bHTTP 402\b/.test(msg);
}

function isTransportFailure(err: unknown, msg: string): boolean {
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) return true;
  return (
    // expo/fetch: "fetch failed: The Internet connection appears to be offline."
    /\bfetch failed\b/i.test(msg) ||
    /the internet connection appears to be offline/i.test(msg) ||
    /fetch request has been canceled/i.test(msg) ||
    // RN global fetch / WinterCG phrasings.
    /network request failed|failed to fetch|network error/i.test(msg)
  );
}

export function classifySyncError(err: unknown): UserFacingSyncError {
  if (isSubscriptionRequired(err)) {
    return {
      kind: 'subscription-required',
      message: `${SUBSCRIPTION_REQUIRED_MESSAGE} ${SUBSCRIPTION_ACTIVATION_HINT}`,
    };
  }
  const msg = messageOf(err);
  if (
    (err instanceof Error && err.name === 'UpgradeRequiredError') ||
    /\bHTTP 426\b/.test(msg) ||
    /migrated to v2/i.test(msg)
  ) {
    return { kind: 'upgrade-required', message: UPGRADE_REQUIRED_MESSAGE };
  }
  if (err instanceof Error && err.name === 'HostedDataDeletedError') return { kind: 'deleted', message: msg };
  if (/\bHTTP 403\b/.test(msg)) {
    return { kind: 'not-enabled', message: PRIVATE_BETA_MESSAGE };
  }
  // BEFORE the transport check: expo wraps this as "fetch failed: Redirect is
  // not allowed…", so the generic "fetch failed" match would otherwise swallow
  // it and report a security refusal as a flaky connection.
  if (/redirect is not allowed/i.test(msg)) {
    return { kind: 'redirect-refused', message: REDIRECT_REFUSED_MESSAGE };
  }
  if (isTransportFailure(err, msg)) {
    return { kind: 'network', message: NETWORK_FAILURE_MESSAGE };
  }
  return { kind: 'other', message: msg };
}

export function userFacingSyncError(err: unknown): string {
  return classifySyncError(err).message;
}
