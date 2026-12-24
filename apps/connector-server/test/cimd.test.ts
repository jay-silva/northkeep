import { describe, expect, it, beforeEach } from 'vitest';
import {
  clearCimdCache,
  fetchClientMetadataDocument,
  isBlockedAddress,
  isCimdClientId,
  type CimdDeps,
} from '../src/cimd.js';

const CLIENT = 'https://reviewer.example/oauth.json';

function deps(partial: Partial<CimdDeps> & Pick<CimdDeps, 'fetch'>): CimdDeps {
  return {
    lookupHost: async () => ['1.1.1.1'],
    now: () => 1_000,
    ...partial,
  };
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

const validDoc = {
  client_id: CLIENT,
  client_name: 'Directory Reviewer',
  redirect_uris: ['https://claude.ai/api/mcp/auth_callback', 'http://127.0.0.1:9/callback'],
  token_endpoint_auth_method: 'none',
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
};

describe('client metadata URL checks', () => {
  beforeEach(() => clearCimdCache());

  it('refuses the URLs that must never be fetched', () => {
    const refused = [
      'not a url',
      'http://reviewer.example/oauth.json',
      'https://user:pass@reviewer.example/oauth.json',
      'https://reviewer.example/oauth.json#frag',
      'https://reviewer.example:8443/oauth.json',
      'https://127.0.0.1/oauth.json',
      'https://localhost/oauth.json',
      'https://10.1.2.3/oauth.json',
      'https://169.254.169.254/latest/meta-data',
      'https://192.168.1.1/oauth.json',
      'https://[::1]/oauth.json',
      'https://intranet/oauth.json',
      'https://printer.local/oauth.json',
      'https://metadata.google.internal/oauth.json',
      'file:///etc/passwd',
    ];
    for (const id of refused) expect(isCimdClientId(id), id).toBe(false);
    expect(isCimdClientId(CLIENT)).toBe(true);
  });

  it('treats private, loopback, link-local, and mapped addresses as blocked', () => {
    for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.0.1', '169.254.1.1', '100.64.0.1', '0.0.0.1', '224.0.0.1', '::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1']) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    expect(isBlockedAddress('1.1.1.1')).toBe(false);
    expect(isBlockedAddress('8.8.8.8')).toBe(false);
  });

  it('accepts a public document and does not follow a redirect', async () => {
    let calls = 0;
    const client = await fetchClientMetadataDocument(
      CLIENT,
      deps({
        fetch: async (input, init) => {
          calls += 1;
          expect(String(input)).toBe(CLIENT);
          expect(init?.redirect).toBe('error');
          return jsonResponse(validDoc);
        },
      }),
    );
    expect(client.client_name).toBe('Directory Reviewer');
    expect(client.token_endpoint_auth_method).toBe('none');
    expect(client.client_secret).toBeUndefined();
    const again = await fetchClientMetadataDocument(CLIENT, deps({ fetch: async () => { calls += 1; return jsonResponse(validDoc); } }));
    expect(again.client_id).toBe(CLIENT);
    expect(calls).toBe(1);
  });

  it('accepts Claude\'s published document and keeps only the grants this server supports', async () => {
    const claudeId = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
    // Copied from that URL on 2026-10-15.
    const claudeDoc = {
      client_id: claudeId,
      client_name: 'Claude',
      client_uri: 'https://claude.ai',
      redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
    const client = await fetchClientMetadataDocument(claudeId, deps({ fetch: async () => jsonResponse(claudeDoc) }));
    expect(client.client_name).toBe('Claude');
    expect(client.redirect_uris).toEqual(['https://claude.ai/api/mcp/auth_callback']);
    expect(client.grant_types).toEqual(['authorization_code', 'refresh_token']);
  });

  // Copied from chatgpt.com on 2026-12-19: the fixed document, and the shape it serves per callback id.
  const chatgptCommon = {
    client_uri: 'https://chatgpt.com/',
    client_ip_ranges_uri: 'https://openai.com/chatgpt-connectors-oauth.json',
    client_name: 'ChatGPT',
    logo_uri: 'https://persistent.oaistatic.com/sonic/misc/openai-logo.png',
    token_endpoint_auth_method: 'private_key_jwt',
    token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
    response_types: ['code'],
    token_endpoint_auth_signing_alg: 'RS256',
    jwks_uri: 'https://chatgpt.com/oauth/jwks.json',
  };

  it.each([
    {
      ...chatgptCommon,
      client_id: 'https://chatgpt.com/oauth/client.json',
      redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
      grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
    },
    {
      ...chatgptCommon,
      client_id: 'https://chatgpt.com/oauth/probe123/client.json',
      redirect_uris: ['https://chatgpt.com/connector/oauth/probe123'],
      grant_types: ['authorization_code', 'refresh_token'],
    },
  ])('accepts ChatGPT\'s published document $client_id as a public client', async (doc) => {
    const client = await fetchClientMetadataDocument(doc.client_id, deps({ fetch: async () => jsonResponse(doc) }));
    expect(client).toEqual({
      client_id: doc.client_id,
      client_name: 'ChatGPT',
      redirect_uris: doc.redirect_uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  });

  it.each([
    ['a list without none', { token_endpoint_auth_methods_supported: ['private_key_jwt'] }],
    ['a list without none, even when the single method is none', { token_endpoint_auth_method: 'none', token_endpoint_auth_methods_supported: ['private_key_jwt'] }],
    ['an empty list', { token_endpoint_auth_methods_supported: [] }],
    ['a string instead of a list', { token_endpoint_auth_methods_supported: 'none' }],
    ['null instead of a list', { token_endpoint_auth_methods_supported: null }],
    ['a list holding a non-string', { token_endpoint_auth_methods_supported: ['none', 7] }],
    ['an oversized list', { token_endpoint_auth_methods_supported: Array(17).fill('none') }],
    ['private_key_jwt with no list', { token_endpoint_auth_method: 'private_key_jwt' }],
  ])('refuses a document whose sign-in methods are %s', async (_label, fields) => {
    await expect(fetchClientMetadataDocument(CLIENT, deps({
      fetch: async () => jsonResponse({ ...validDoc, ...fields }),
    }))).rejects.toThrow(/token_endpoint_auth_method/);
  });

  it('refuses a document that cannot use the authorization code grant', async () => {
    await expect(fetchClientMetadataDocument(CLIENT, deps({
      fetch: async () => jsonResponse({ ...validDoc, grant_types: ['urn:ietf:params:oauth:grant-type:jwt-bearer'] }),
    }))).rejects.toThrow(/grant_types/);
    clearCimdCache();
    await expect(fetchClientMetadataDocument(CLIENT, deps({
      fetch: async () => jsonResponse({ ...validDoc, grant_types: ['authorization_code', 7] }),
    }))).rejects.toThrow(/grant_types/);
  });

  it('refuses a private DNS answer, a mismatch, a secret, a redirect status, and a huge body', async () => {
    await expect(fetchClientMetadataDocument(CLIENT, deps({
      lookupHost: async () => ['127.0.0.1'],
      fetch: async () => { throw new Error('fetch should not run'); },
    }))).rejects.toThrow(/refused address/);

    clearCimdCache();
    await expect(fetchClientMetadataDocument(CLIENT, deps({
      fetch: async () => jsonResponse({ ...validDoc, client_id: 'https://other.example/oauth.json' }),
    }))).rejects.toThrow(/does not match/);

    clearCimdCache();
    await expect(fetchClientMetadataDocument(CLIENT, deps({
      fetch: async () => jsonResponse({ ...validDoc, client_secret: 'nope' }),
    }))).rejects.toThrow(/secret/);

    clearCimdCache();
    await expect(fetchClientMetadataDocument(CLIENT, deps({
      fetch: async () => jsonResponse({ ...validDoc, client_name: 'Claude\u202e' }),
    }))).rejects.toThrow(/client_name/);

    clearCimdCache();
    await expect(fetchClientMetadataDocument(CLIENT, deps({
      fetch: async () => jsonResponse(validDoc, 302),
    }))).rejects.toThrow(/not available/);

    clearCimdCache();
    await expect(fetchClientMetadataDocument(CLIENT, deps({
      fetch: async () => new Response('x'.repeat(20_000), { status: 200 }),
    }))).rejects.toThrow(/too large/);

    await expect(fetchClientMetadataDocument('https://127.0.0.1/oauth.json', deps({
      fetch: async () => { throw new Error('fetch should not run'); },
    }))).rejects.toThrow(/not a client metadata URL/);
  });
});
