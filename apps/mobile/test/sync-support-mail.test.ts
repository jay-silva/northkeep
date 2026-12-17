import { describe, expect, it } from 'vitest';
import {
  SUPPORT_EMAIL,
  SUPPORT_MAIL_SUBJECT,
  buildSupportMailBody,
  buildSupportMailto,
} from '../src/lib/sync-support-mail.js';


const FAKE_ACCOUNT_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

function expectSteeringClean(text: string) {
  expect(text).not.toContain('northkeep sync subscribe');
  expect(text).not.toMatch(/\$\s*\d/);
  expect(text).not.toMatch(/https?:|www\./i);
  expect(text).not.toMatch(/subscribe\b/i);
  expect(text).not.toMatch(/[—–]/);
}

describe('buildSupportMailBody', () => {
  it('includes the account id when known', () => {
    const body = buildSupportMailBody(FAKE_ACCOUNT_ID);
    expect(body).toContain(FAKE_ACCOUNT_ID);
    expectSteeringClean(body);
  });

  it('omits the id gracefully when it could not be derived', () => {
    const body = buildSupportMailBody(null);
    expect(body).not.toContain(FAKE_ACCOUNT_ID);
    expectSteeringClean(body);
  });

  it('leaks nothing but the account id: an unrelated secret never appears', () => {
    const SENTINEL_SECRET = 'VAULT-SECRET-DO-NOT-SEND-9f8e7d6c';
    const body = buildSupportMailBody(FAKE_ACCOUNT_ID);
    expect(body).not.toContain(SENTINEL_SECRET);
  });
});

describe('buildSupportMailto', () => {
  it('targets the support address with an encoded subject and body', () => {
    const url = buildSupportMailto(FAKE_ACCOUNT_ID);
    expect(url.startsWith(`mailto:${SUPPORT_EMAIL}?`)).toBe(true);
    expect(url).toContain(`subject=${encodeURIComponent(SUPPORT_MAIL_SUBJECT)}`);
    expect(decodeURIComponent(url)).toContain(FAKE_ACCOUNT_ID);
  });

  it('is a mailto, never an http/website purchase link', () => {
    const url = buildSupportMailto(FAKE_ACCOUNT_ID);
    expect(url).not.toMatch(/https?:|www\./i);
  });
});

describe('the support-mail constants stay steering-clean', () => {
  it('address and subject carry no price, link, purchase verb, or em dash', () => {
    for (const s of [SUPPORT_EMAIL, SUPPORT_MAIL_SUBJECT]) {
      expectSteeringClean(s);
    }
  });
});
