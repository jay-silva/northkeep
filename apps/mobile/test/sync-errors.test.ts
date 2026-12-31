import { describe, expect, it } from 'vitest';
import { HostedDataDeletedError } from '@northkeep/sync';
import {
  NETWORK_FAILURE_MESSAGE,
  PRIVATE_BETA_MESSAGE,
  SUBSCRIPTION_ACTIVATION_HINT,
  SUBSCRIPTION_REQUIRED_MESSAGE,
  SYNC_LOCAL_SAFE_REASSURANCE,
  SYNC_MANAGED_OUTSIDE_APP,
  SYNC_SUBSCRIPTION_RECHECK,
  SYNC_SUPPORT_NEXT_STEP,
  SYNC_TURN_ON_LATER,
  classifySyncError,
  userFacingSyncError,
} from '../src/lib/sync-errors.js';

const CLI_402_MESSAGE =
  'This sync server requires a $10/month subscription. Run "northkeep sync subscribe".';

function subscriptionError(): Error {
  const err = new Error(CLI_402_MESSAGE);
  err.name = 'SubscriptionRequiredError';
  return err;
}

function expectSteeringClean(text: string) {
  expect(text).not.toContain('northkeep sync subscribe');
  expect(text).not.toMatch(/\$\s*\d/);
  expect(text).not.toMatch(/https?:|www\./i);
  expect(text).not.toMatch(/subscribe\b/i);
  expect(text).not.toMatch(/[—–]/);
}

describe('classifySyncError: subscription-required (HTTP 402)', () => {
  it('replaces SubscriptionRequiredError (matched by name) with the neutral copy', () => {
    const result = classifySyncError(subscriptionError());
    expect(result.kind).toBe('subscription-required');
    expect(result.message).toContain(SUBSCRIPTION_REQUIRED_MESSAGE);
    expect(result.message).toContain(SUBSCRIPTION_ACTIVATION_HINT);
    expectSteeringClean(result.message);
  });

  it('catches the CLI string even when re-wrapping lost the error name', () => {
    const result = classifySyncError(new Error(CLI_402_MESSAGE));
    expect(result.kind).toBe('subscription-required');
    expectSteeringClean(result.message);
  });

  it('catches a raw HTTP 402 transport message', () => {
    const result = classifySyncError(new Error('Sync server returned HTTP 402 on push.'));
    expect(result.kind).toBe('subscription-required');
    expectSteeringClean(result.message);
  });

  it('catches the connector client 402 shapes (Phase B: plain Errors, no error name)', () => {
    for (const msg of [
      'Connector server returned HTTP 402 on push.',
      'Connector server returned HTTP 402 on pairing.',
      'The connector server requires an active subscription (402) to down-sync.',
    ]) {
      const result = classifySyncError(new Error(msg));
      expect(result.kind).toBe('subscription-required');
      expectSteeringClean(result.message);
    }
  });

  it('userFacingSyncError never emits the CLI copy for any 402 shape', () => {
    for (const err of [
      subscriptionError(),
      new Error(CLI_402_MESSAGE),
      CLI_402_MESSAGE,
    ]) {
      expectSteeringClean(userFacingSyncError(err));
    }
  });
});

describe('classifySyncError: other kinds', () => {
  it('says a deleted account was deleted, not that the server is private', () => {
    const friendly = classifySyncError(new HostedDataDeletedError());
    expect(friendly.kind).toBe('deleted');
    expect(friendly.message).toContain('Your hosted data was deleted');
  });

  it('maps HTTP 403 to the private-beta state', () => {
    for (const msg of [
      'Sync server returned HTTP 403 on push.',
      'Sync server returned HTTP 403 on pull.',
    ]) {
      const result = classifySyncError(new Error(msg));
      expect(result.kind).toBe('not-enabled');
      expect(result.message).toBe(PRIVATE_BETA_MESSAGE);
    }
  });

  it('maps transport failures to the retryable network message', () => {
    expect(classifySyncError(new TypeError('Network request failed'))).toEqual({
      kind: 'network',
      message: NETWORK_FAILURE_MESSAGE,
    });
    const abort = new Error('Aborted');
    abort.name = 'AbortError';
    expect(classifySyncError(abort).kind).toBe('network');
  });

  // expo/fetch (SDK 55) wraps every native failure as FetchError with
  // name 'Error' — none of these are TypeErrors, so classification has to work
  // off the message shape. These are the real strings the phone can produce.
  it('recognizes the expo/fetch transport failures verbatim', () => {
    for (const message of [
      'fetch failed: The Internet connection appears to be offline.',
      'fetch failed: A server with the specified hostname could not be found.',
      'Fetch request has been canceled',
    ]) {
      expect(classifySyncError(new Error(message))).toEqual({
        kind: 'network',
        message: NETWORK_FAILURE_MESSAGE,
      });
    }
  });

  // The transport sets redirect:'error' so a redirect cannot re-send the bearer
  // token to an attacker's Location. expo wraps that refusal as
  // "fetch failed: Redirect is not allowed…", which the generic transport match
  // would otherwise swallow — reporting a security refusal as flaky wifi.
  it('reports a refused redirect as itself, not as a connection failure', () => {
    for (const message of [
      "Redirect is not allowed when redirect mode is 'error'",
      "fetch failed: Redirect is not allowed when redirect mode is 'error'",
    ]) {
      const result = classifySyncError(new Error(message));
      expect(result.kind).toBe('redirect-refused');
      expect(result.message).not.toBe(NETWORK_FAILURE_MESSAGE);
      expect(result.message).toMatch(/sent NorthKeep to a different address/i);
    }
  });

  it('does not disguise a non-transport TypeError as a connection failure', () => {
    const bug = new TypeError('blob.subarray(...).equals is not a function');
    const result = classifySyncError(bug);
    expect(result.kind).toBe('other');
    expect(result.message).toBe('blob.subarray(...).equals is not a function');
    expect(result.message).not.toBe(NETWORK_FAILURE_MESSAGE);
  });

  it('passes other user-facing sync messages through unchanged', () => {
    const message =
      'Vault is 5.0 MB, over the 4 MB sync limit.';
    expect(classifySyncError(new Error(message))).toEqual({ kind: 'other', message });
  });

  it('says what happened when a copy cannot be read or the server fails', () => {
    for (const m of ['Snapshot decryption failed.', 'Downloaded snapshot SHA-256 mismatch.', 'Invalid NKV2 snapshot magic header.', 'Missing scope key for scope abc epoch 2.']) {
      expect(classifySyncError(new Error(m)).message).toMatch(/Update NorthKeep on each of your devices/);
    }
    expect(classifySyncError(new Error('Sync server returned HTTP 503 on push.')).message).toMatch(/^Our server is having trouble/);
    expect(classifySyncError(new Error('Sync server returned HTTP 402 on push.')).kind).toBe('subscription-required');
    const advice = 'Only the Shared Brain owner can approve members.';
    expect(classifySyncError(new Error(advice)).message).toBe(advice);
  });

  it('stringifies non-Error throwables', () => {
    expect(classifySyncError('boom')).toEqual({ kind: 'other', message: 'boom' });
  });
});

describe('the neutral copy itself stays steering-clean', () => {
  it('contains no price, link, purchase verb, or em dash', () => {
    for (const s of [
      SUBSCRIPTION_REQUIRED_MESSAGE,
      SUBSCRIPTION_ACTIVATION_HINT,
      PRIVATE_BETA_MESSAGE,
      NETWORK_FAILURE_MESSAGE,
      SYNC_LOCAL_SAFE_REASSURANCE,
      SYNC_MANAGED_OUTSIDE_APP,
      SYNC_SUBSCRIPTION_RECHECK,
      SYNC_SUPPORT_NEXT_STEP,
      SYNC_TURN_ON_LATER,
    ]) {
      expectSteeringClean(s);
    }
  });
});
