export type SyncErrorKind =
  | 'subscription-required'
  | 'upgrade-required'
  | 'not-enabled'
  | 'deleted'
  | 'moved'
  | 'network'
  | 'redirect-refused'
  | 'other';

export interface UserFacingSyncError {
  kind: SyncErrorKind;
  message: string;
}

export const SUBSCRIPTION_REQUIRED_MESSAGE = 'Matching your devices is part of the NorthKeep subscription.';

/** Activation guidance shown with the message above. No link, no price, no purchase verb. */
export const SUBSCRIPTION_ACTIVATION_HINT =
  'Already subscribed? It turns on by itself once your subscription is active. Pull down on Memories to check again.';

export const PRIVATE_BETA_MESSAGE =
  "This server only takes accounts its owner has turned on, and yours isn't one yet.";

export const UPGRADE_REQUIRED_MESSAGE =
  'Update NorthKeep on this phone to keep your devices the same. Your memories here are safe.';

export const NETWORK_FAILURE_MESSAGE =
  'We couldn’t reach our server. Check your connection and try again.';

export const REDIRECT_REFUSED_MESSAGE =
  'Something on this network sent NorthKeep to a different address, so it stopped. ' +
  'On shared Wi-Fi, sign in to that network and try again. Otherwise check the server address in Advanced.';

export const UNREADABLE_COPY_MESSAGE =
  'Everything here is safe. Update NorthKeep on each of your devices.';

export const SERVER_TROUBLE_MESSAGE =
  'Our server is having trouble. Try again in a few minutes.';

/** Failures to open a downloaded copy. Matched by words, because other VaultAuthErrors carry advice worth showing. */
const UNREADABLE_COPY =
  /^(snapshot (decryption|kdf|sha-256)|invalid nk\S+ snapshot|downloaded snapshot|unexpected snapshot payload|missing (scope|epoch|active epoch|local epoch|unwrapped scope) |unable to decrypt pending op)/i;

/**
 * Dignified sync-paywall copy (Wave 2). Shown on the subscription-required and
 * private-beta outcomes so the moment has a next step instead of a dead end.
 * No price, no link and no website: the price is only ever shown as the App
 * Store reports it, on the subscription screen. These live here (RN-free) so
 * the sync-errors test covers them verbatim.
 */

export const SYNC_OFF_DELETED = 'Off for good, because you deleted your online copy.';
export const SYNC_NO_SECRET = 'Saved here, but not sent to your other devices. This phone couldn’t read its recovery key.';

export const SYNC_LOCAL_SAFE_REASSURANCE =
  'Everything you saved is still on this phone.';

export const SYNC_MANAGED_OUTSIDE_APP =
  'Only its owner can turn yours on.';

export const SYNC_SUPPORT_NEXT_STEP =
  'Send your help code to support and we’ll turn it on.';

export const SYNC_TURN_ON_LATER =
  'You can do this later. This phone keeps working as it does now.';

export const SYNC_SUBSCRIPTION_RECHECK =
  'Already subscribed? Tap Turn on again to check.';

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
  if (err instanceof Error && err.name === 'ConnectorMovedError') return { kind: 'moved', message: msg };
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
  if (UNREADABLE_COPY.test(msg)) return { kind: 'other', message: UNREADABLE_COPY_MESSAGE };
  if (/\bHTTP (5\d\d|429)\b/.test(msg)) return { kind: 'other', message: SERVER_TROUBLE_MESSAGE };
  return { kind: 'other', message: msg };
}

export function userFacingSyncError(err: unknown): string {
  return classifySyncError(err).message;
}
