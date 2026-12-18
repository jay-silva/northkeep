import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { deriveConnectorToken, deriveSyncCreds, tokenHash } from '@northkeep/sync';
import { allowlistHashFromToken, shareIdFromConnectorToken } from '../src/lib/connect-flow';

describe('allowlist hashes match the server and the desktop CLI', () => {
  const deviceSecret = Buffer.alloc(32, 42);

  it('the SYNC id equals tokenHash of the sync token (NORTHKEEP_SYNC_ALLOWED_TOKEN_HASHES)', () => {
    const { token } = deriveSyncCreds(deviceSecret);
    expect(allowlistHashFromToken(token)).toBe(tokenHash(token));
    expect(allowlistHashFromToken(token)).toBe(createHash('sha256').update(token, 'utf8').digest('hex'));
  });

  it('the CLOUD CONNECT id equals tokenHash of the connector token', () => {
    const connector = deriveConnectorToken(deviceSecret);
    expect(shareIdFromConnectorToken(connector)).toBe(tokenHash(connector));
  });

  it('the sync id is NOT the account id, and not the Cloud Connect id either', () => {
    const { token, accountId } = deriveSyncCreds(deviceSecret);
    const syncId = allowlistHashFromToken(token);
    const connectorId = shareIdFromConnectorToken(deriveConnectorToken(deviceSecret));
    expect(syncId).not.toBe(accountId);
    expect(syncId).not.toBe(connectorId);
    expect(syncId).toMatch(/^[0-9a-f]{64}$/);
  });
});
