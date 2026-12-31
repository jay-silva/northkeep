import { createHash } from 'node:crypto';
import { getPlatform } from '@northkeep/core';

const ACCOUNT_LABEL = Buffer.from('nk-sync-account-v1', 'utf8');
const TOKEN_LABEL = Buffer.from('nk-sync-token-v1', 'utf8');
const CONNECTOR_TOKEN_LABEL = Buffer.from('nk-connector-token-v1', 'utf8');
const CONNECTOR_TOKEN_V2_LABEL = Buffer.from('nk-connector-token-v2', 'utf8');
const HOSTED_RECORD_LABEL = Buffer.from('nk-hosted-record-v1', 'utf8');

export interface SyncCreds {
  /** Public lookup id the server keys storage on. */
  accountId: string;
  /** Bearer secret sent in Authorization; the server stores only its hash. */
  token: string;
}

export function deriveSyncCreds(deviceSecret: Buffer): SyncCreds {
  if (deviceSecret.length !== 32) {
    throw new Error('device secret must be 32 bytes');
  }
  return {
    accountId: keyedHash(ACCOUNT_LABEL, deviceSecret),
    token: keyedHash(TOKEN_LABEL, deviceSecret),
  };
}

export function deriveConnectorToken(deviceSecret: Buffer): string {
  if (deviceSecret.length !== 32) {
    throw new Error('device secret must be 32 bytes');
  }
  return keyedHash(CONNECTOR_TOKEN_LABEL, deviceSecret);
}

/**
 * ADR 0116: needs the password as well as the recovery key, because the master key does.
 * The server takes only the `nk2_` shape as one of these.
 */
export function deriveConnectorTokenV2(masterKey: Buffer): string {
  if (masterKey.length !== 32) {
    throw new Error('master key must be 32 bytes');
  }
  // base64url by hand: the phone's Buffer does not know that name.
  const hash = getPlatform().crypto.generichash(CONNECTOR_TOKEN_V2_LABEL, masterKey).toString('base64');
  return `nk2_${hash.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

/** Says which identity a device's deletion record belongs to. Kept on the device, never sent. */
export function hostedRecordMark(deviceSecret: Buffer): string {
  return keyedHash(HOSTED_RECORD_LABEL, deviceSecret).slice(0, 16);
}

export function tokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function keyedHash(message: Buffer, key: Buffer): string {
  return getPlatform().crypto.generichash(message, key).toString('hex');
}
