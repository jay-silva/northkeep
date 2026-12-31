import { describe, expect, it } from 'vitest';
import { isPasswordCredential } from '../../../apps/connector-server/src/accounts.js';
import { deriveConnectorToken, deriveConnectorTokenV2 } from '../src/creds.js';

describe('the Cloud Connect credential that needs the password', () => {
  it('has the shape the server asks for, whatever the key', () => {
    for (let i = 0; i < 256; i += 1) expect(isPasswordCredential(deriveConnectorTokenV2(Buffer.alloc(32, i)))).toBe(true);
  });

  it('is never what the recovery key alone gives', () => {
    const same = Buffer.alloc(32, 7);
    expect(deriveConnectorTokenV2(same)).not.toContain(deriveConnectorToken(same));
    for (let i = 0; i < 256; i += 1) expect(isPasswordCredential(deriveConnectorToken(Buffer.alloc(32, i)))).toBe(false);
  });

  it('never changes: a new value would lock every swapped account', () => {
    expect(deriveConnectorTokenV2(Buffer.alloc(32, 1))).toMatchInlineSnapshot(`"nk2_Wa4z8sakeiriwbVPLAg32sLkPaIntJN0JyUqHd7YRxc"`);
  });
});
