import type { Response } from 'express';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import {
  InvalidGrantError,
  InvalidTokenError,
  InvalidTargetError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { ConnectorStorage, StoredOAuthCode, StoredOAuthToken } from './storage.js';
import { ClientSecretBinder, clientSecretState, scrubForStorage, secretMatchesHash } from './client-secrets.js';
import { CONSENT_PAGE_HEADERS, renderConsentPage } from './consent.js';
import { sha256hex, randomToken } from './hash.js';
import { resolveCimdClient, type CimdLookup } from './cimd.js';
import { tameAppName } from './generated/text-safe.js';
import {
  ConnectorCryptoError,
  KEK_LABEL_AUTH_CODE,
  KEK_LABEL_TOKEN,
  deriveKek,
  unwrapDekRotating,
  wrapDek,
} from './crypto.js';

const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TTL_SEC = 60 * 60;
const REFRESH_TTL_SEC = 30 * 24 * 60 * 60;

export type ClientSecretCheck =
  | { kind: 'pass' }
  | { kind: 'replace'; value: string }
  | { kind: 'reject' };

class ConnectorClientsStore implements OAuthRegisteredClientsStore {
  constructor(
    private storage: ConnectorStorage,
    private binder: ClientSecretBinder,
    private cimd: CimdLookup,
  ) {}

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const rec = await this.storage.getClientRecord(clientId);
    if (rec) return this.binder.present(rec.info, rec.clientSecretHash);
    return this.cimd(clientId);
  }

  // RFC 7591 DCR. The SDK echoes the returned client (secret included) once;
  // storage gets the sentinel JSON and the hash only.
  async registerClient(client: OAuthClientInformationFull): Promise<OAuthClientInformationFull> {
    const { client_name: rawName, ...rest } = client;
    const name = tameAppName(rawName);
    const tamed: OAuthClientInformationFull = name === undefined ? rest : { ...rest, client_name: name };
    const { stored, hash } = await scrubForStorage(tamed);
    await this.storage.registerClient(stored, hash);
    return tamed;
  }

  async checkSecret(clientId: string, presented: unknown): Promise<ClientSecretCheck> {
    const rec = await this.storage.getClientRecord(clientId);
    if (!rec) return { kind: 'pass' };
    const state = clientSecretState(rec.info, rec.clientSecretHash);
    if (state.kind === 'public') return { kind: 'pass' };
    if (state.kind === 'unusable') return { kind: 'reject' };
    if (presented === undefined) return { kind: 'pass' };
    if (typeof presented !== 'string') return { kind: 'reject' };
    if (!(await secretMatchesHash(presented, state.hash))) return { kind: 'reject' };
    return { kind: 'replace', value: await this.binder.bound(state.hash) };
  }
}

export class ConnectorOAuthProvider implements OAuthServerProvider {
  private _clientsStore: ConnectorClientsStore;
  private acceptedResources: Set<string>;

  constructor(
    private storage: ConnectorStorage,
    private mcpResourceUrl: string,
    private kekPepper: Uint8Array,
    binder: ClientSecretBinder = new ClientSecretBinder(),
    acceptedResourceUrls?: readonly string[],
    cimd?: CimdLookup,
    private previousKekPepper: Uint8Array | null = null,
    private isClosed: (accountHash: string) => Promise<boolean> = async () => false,
  ) {
    this.acceptedResources = new Set(
      (acceptedResourceUrls && acceptedResourceUrls.length > 0 ? acceptedResourceUrls : [mcpResourceUrl]).map((url) =>
        url.replace(/\/+$/, ''),
      ),
    );
    this.acceptedResources.add(mcpResourceUrl.replace(/\/+$/, ''));
    this._clientsStore = new ConnectorClientsStore(storage, binder, cimd ?? ((clientId) => resolveCimdClient(clientId)));
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return this._clientsStore;
  }

  checkClientSecret(clientId: string, presented: unknown): Promise<ClientSecretCheck> {
    return this._clientsStore.checkSecret(clientId, presented);
  }

  /**
   * RFC 8707 audience match. Exact string equality except a single optional
   * trailing slash is ignored — a spec-compliant client echoes `prm.resource`
   * verbatim (already an exact match), and this only softens the one benign
   * divergence (a client that normalizes with a trailing slash) that would
   * otherwise 401 real traffic after everything looked green. Still fail-closed
   * against a genuinely different origin/path.
   */
  private canonicalResource(resourceHref: string): string | null {
    const stripped = resourceHref.replace(/\/+$/, '');
    return this.acceptedResources.has(stripped) ? stripped : null;
  }

  private matchesAudience(resourceHref: string): boolean {
    return this.canonicalResource(resourceHref) !== null;
  }

  // Unlike C0 (auto-approve), a human must enter their pairing code. We can't
  // mint a code here because the SDK doesn't hand us the pairing code (it's not
  // an OAuth param). So we render an HTML form carrying every OAuth param as a
  // hidden field plus a pairing-code input; it POSTs to /consent, which does
  // the account binding + code minting. Fail-closed: no pairing code, no grant.
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    res.set(CONSENT_PAGE_HEADERS).type('html').send(
      renderConsentPage({
        clientId: client.client_id,
        clientName: tameAppName(client.client_name),
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        state: params.state,
        scope: (params.scopes ?? []).join(' '),
        resource: params.resource?.href ?? this.mcpResourceUrl,
      }),
    );
  }

  async mintAuthorizationCode(args: {
    clientId: string;
    accountHash: string;
    codeChallenge: string;
    redirectUri: string;
    resource: string;
    dek: Uint8Array;
    swaps?: number;
  }): Promise<string> {
    const audience = this.canonicalResource(args.resource);
    if (!audience) {
      throw new InvalidTargetError('Resource does not match this connector (RFC 8707)');
    }
    const code = randomToken();
    const codeKek = await deriveKek(KEK_LABEL_AUTH_CODE, code, this.kekPepper);
    const saved = await this.storage.putCode(sha256hex(code), {
      clientId: args.clientId,
      accountHash: args.accountHash,
      pkceChallenge: args.codeChallenge,
      redirectUri: args.redirectUri,
      audience,
      expiresAt: Date.now() + CODE_TTL_MS,
      dekWrap: await wrapDek(args.dek, codeKek),
      swaps: args.swaps ?? 0,
    });
    if (!saved) throw new InvalidGrantError('This account changed while signing in');
    return code;
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const rec = await this.storage.getCode(sha256hex(authorizationCode));
    if (!rec || rec.clientId !== client.client_id || (await this.isClosed(rec.accountHash))) {
      throw new InvalidGrantError('Invalid or expired authorization code');
    }
    return rec.pkceChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    _redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const rec = await this.storage.consumeCode(sha256hex(authorizationCode));
    if (!rec || rec.clientId !== client.client_id || (await this.isClosed(rec.accountHash))) {
      throw new InvalidGrantError('Invalid or expired authorization code');
    }
    // RFC 8707: if the token request names a resource, it must be the audience
    // this code was issued for, not merely some other host we also serve.
    if (resource && this.canonicalResource(resource.href) !== rec.audience.replace(/\/+$/, '')) {
      throw new InvalidTargetError('Resource does not match this connector (RFC 8707)');
    }
    let dek: Uint8Array;
    try {
      ({ dek } = await unwrapDekRotating(
        rec.dekWrap, KEK_LABEL_AUTH_CODE, authorizationCode, this.kekPepper, this.previousKekPepper,
      ));
    } catch (err) {
      if (err instanceof ConnectorCryptoError) {
        throw new InvalidGrantError('Invalid or expired authorization code');
      }
      throw err;
    }
    return this.issueTokenPair(client.client_id, rec, dek);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const rec = await this.storage.consumeToken(sha256hex(refreshToken));
    if (!rec || rec.clientId !== client.client_id || (await this.isClosed(rec.accountHash))) {
      throw new InvalidGrantError('Invalid or expired refresh token');
    }
    if (resource && this.canonicalResource(resource.href) !== rec.audience.replace(/\/+$/, '')) {
      throw new InvalidTargetError('Resource does not match this connector (RFC 8707)');
    }
    let dek: Uint8Array;
    try {
      ({ dek } = await unwrapDekRotating(
        rec.dekWrap, KEK_LABEL_TOKEN, refreshToken, this.kekPepper, this.previousKekPepper,
      ));
    } catch (err) {
      if (err instanceof ConnectorCryptoError) {
        throw new InvalidGrantError('Invalid or expired refresh token');
      }
      throw err;
    }
    return this.issueTokenPair(client.client_id, rec, dek);
  }

  private async issueTokenPair(clientId: string, from: StoredOAuthCode | StoredOAuthToken, dek: Uint8Array): Promise<OAuthTokens> {
    const nowSec = Math.floor(Date.now() / 1000);
    const accessToken = randomToken();
    const refreshToken = randomToken();
    const accessWrap = await wrapDek(dek, await deriveKek(KEK_LABEL_TOKEN, accessToken, this.kekPepper));
    const refreshWrap = await wrapDek(dek, await deriveKek(KEK_LABEL_TOKEN, refreshToken, this.kekPepper));
    const { accountHash, swaps } = from;
    const tokenAudience = this.canonicalResource(from.audience) ?? from.audience.replace(/\/+$/, '');
    const access = await this.storage.putToken(sha256hex(accessToken), {
      clientId,
      accountHash,
      audience: tokenAudience,
      kind: 'access',
      expiresAt: nowSec + ACCESS_TTL_SEC,
      dekWrap: accessWrap,
      swaps,
    });
    const refresh = await this.storage.putToken(sha256hex(refreshToken), {
      clientId,
      accountHash,
      audience: tokenAudience,
      kind: 'refresh',
      expiresAt: nowSec + REFRESH_TTL_SEC,
      dekWrap: refreshWrap,
      swaps,
    });
    if (!access || !refresh) throw new InvalidGrantError('This account changed while signing in');
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_SEC,
      refresh_token: refreshToken,
      scope: 'mcp',
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const rec = await this.storage.getToken(sha256hex(token));
    if (!rec || rec.kind !== 'access' || (await this.isClosed(rec.accountHash))) {
      throw new InvalidTokenError('Unknown or revoked access token');
    }
    if (!this.matchesAudience(rec.audience)) {
      throw new InvalidTokenError('Token audience does not match this resource');
    }
    return {
      token,
      clientId: rec.clientId,
      scopes: ['mcp'],
      expiresAt: rec.expiresAt,
      resource: new URL(rec.audience),
      extra: { accountHash: rec.accountHash, dekWrap: rec.dekWrap },
    };
  }

  // Enabling revoke makes the SDK advertise /revoke in AS metadata.
  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    if (request?.token) await this.storage.deleteToken(sha256hex(request.token));
  }
}
