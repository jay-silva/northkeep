/**
 * User-facing sync error mapping (Phase A of phone-first onboarding, WS4).
 * Pure TypeScript with NO React Native, Expo, or @northkeep imports, so it is
 * unit-tested under Node (apps/mobile/test/sync-errors.test.ts).
 *
 * WHY THIS EXISTS: the shared @northkeep/sync transport throws
 * SubscriptionRequiredError on HTTP 402, and that error's MESSAGE is written
 * for the desktop CLI ("... Run 'northkeep sync subscribe'.", with a price).
 * On mobile that copy must never reach the user: App Store steering rules
 * forbid the app from selling, linking to a purchase, or naming a price or
 * website for purchasing. Every screen that surfaces a sync failure routes the
 * raw error through classifySyncError() so the CLI string is replaced with the
 * neutral activation copy below.
 *
 * Detection is by error NAME and message shape rather than instanceof, so this
 * module stays import-free and testable, and so a 402 survives any re-wrapping
 * that loses the prototype chain.
 */

/** Machine-readable category for a sync failure (drives distinct UI states). */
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
  /** Safe to show verbatim. Never contains the server's CLI-flavored copy. */
  message: string;
}

/** States the requirement. The subscription screen does the selling (ADR 0110). */
export const SUBSCRIPTION_REQUIRED_MESSAGE = 'Sync requires a NorthKeep subscription.';

/** Activation guidance shown with the message above. No link, no price, no purchase verb. */
export const SUBSCRIPTION_ACTIVATION_HINT =
  'Already subscribed? Sync activates automatically once your subscription is active. Pull to refresh to check again.';

/** HTTP 403 from the sync server: the account is not on the private-beta allowlist. */
export const PRIVATE_BETA_MESSAGE =
  "This sync server is in private beta. Your account isn't enabled yet.";

/** HTTP 426 from the sync server: the account uses v2 op-log delta sync. */
export const UPGRADE_REQUIRED_MESSAGE =
  'This account now uses Delta Sync (v2). Update NorthKeep on this phone to continue syncing. Your local vault remains safe on this device.';

/** Transport-level failure (offline, DNS, timeout). Always retryable. */
export const NETWORK_FAILURE_MESSAGE =
  'Could not reach the sync server. Check your connection and try again.';

/**
 * The sync transport sets `redirect: 'error'` so a redirect can never re-send
 * the bearer token to whatever an attacker put in `Location`. When that fires,
 * the address did not lead where it claimed — which is a different situation
 * from a dropped connection and must not be reported as one. Common innocent
 * cause: a captive portal (hotel/airport wifi) intercepting the request.
 */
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

/** Acknowledge the user's position: safe locally, nothing lost. */
export const SYNC_LOCAL_SAFE_REASSURANCE =
  'Your vault is already safe on this phone. Sync is the one paid piece, and nothing you saved is lost.';

/** This server only takes accounts its owner has added. */
export const SYNC_MANAGED_OUTSIDE_APP =
  'This server only takes accounts its owner has turned on, so it cannot be turned on from here.';

/** The real next step both outcomes offer: send the account id to support. */
export const SYNC_SUPPORT_NEXT_STEP =
  'To get sync activated, send your account id to support. It is safe to share and reveals nothing about your vault.';

/** Reaffirm that turning sync on is optional and local use is unchanged. */
export const SYNC_TURN_ON_LATER =
  'You can turn this on later. Your local vault keeps working exactly as it does now.';

/**
 * Re-check hint for the sync-setup SCREEN specifically. SUBSCRIPTION_ACTIVATION_HINT
 * ends with "Pull to refresh to re-check", which is true on the memories screen
 * (it has a RefreshControl) but NOT on sync-setup, which re-checks by tapping
 * "Turn on sync" again. This variant names the affordance that actually exists
 * there, keeping the copy honest.
 */
export const SYNC_SUBSCRIPTION_RECHECK =
  'Already subscribed? Sync activates automatically once your subscription is active. Tap "Turn on sync" again to check.';

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * True for the shared transport's 402 error in every form it can arrive:
 * by name (SubscriptionRequiredError), by its CLI message (in case a wrapper
 * re-threw it as a plain Error), or by a raw "HTTP 402" transport message.
 *
 * The CONNECTOR client (@northkeep/sync connector-client.ts, Phase B Cloud
 * Connect) throws plain Errors, not SubscriptionRequiredError. Most of its 402s
 * read "Connector server returned HTTP 402 on <op>." (caught by the HTTP 402
 * form), but applyDownSync's is "The connector server requires an active
 * subscription (402) to down-sync." with no "HTTP 402" token, so the
 * "requires an active subscription" shape is matched explicitly.
 */
function isSubscriptionRequired(err: unknown): boolean {
  if (err instanceof Error && err.name === 'SubscriptionRequiredError') return true;
  const msg = messageOf(err);
  if (/northkeep sync subscribe/i.test(msg)) return true;
  if (/\$\s*\d+.*subscription/i.test(msg)) return true;
  if (/requires an active subscription/i.test(msg)) return true;
  return /\bHTTP 402\b/.test(msg);
}

/**
 * True only for a REAL transport failure, matched on error name or message
 * shape — never on error CLASS.
 *
 * This used to include `err instanceof TypeError`, and that clause cost real
 * debugging time: a Hermes-only TypeError thrown in sync.ts's local-vault check
 * (before any socket was opened) was reported to the user as "could not reach
 * the sync server", so a code bug looked like bad wifi. Nothing else can produce
 * that message, so anything landing here that is NOT listed below is a bug we
 * want to SEE, not to disguise as a connectivity problem — it falls through to
 * kind 'other', which shows the real message.
 *
 * The strings come from expo/fetch (SDK 55), which wraps native failures as
 * FetchError with name 'Error' — so matching TypeError never caught the genuine
 * offline case anyway. React Native's global fetch phrasing is kept too, since
 * either transport may be in play.
 */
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

/**
 * Map any error thrown by the sync paths (push, pull, first push during
 * enable-sync) to copy that is safe to show a mobile user. Non-sync errors
 * pass through with their original message; the messages written in
 * src/lib/sync.ts are already user-facing.
 */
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
  // Its own message says what happened, and names this phone.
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

/** Convenience for catch blocks that only need the display string. */
export function userFacingSyncError(err: unknown): string {
  return classifySyncError(err).message;
}
