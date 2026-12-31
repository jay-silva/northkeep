import { MovedError, isPasswordCredential, type AccountRef, type Accounts } from './accounts.js';
import { OLD_PROBE_TOKEN, waitingTotal, type ClosedAccounts } from './closed-accounts.js';
import express, { type Request, type Response, type NextFunction } from 'express';
import { createOAuthMetadata, mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { redirectUriMatches } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { InvalidGrantError, OAuthError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { parseProjectSlug } from './generated/project-doc.js';
import { livingPageCompoundKey, parseLivingPageMeta, type LivingPageMeta } from './generated/living-page-doc.js';
import { SHARED_ENTRY_CAP_BYTES, SHARED_PROJECT_ENTRY_CAP_BYTES } from './generated/agent-write-limits.js';
import type { ConnectorStorage, SharedEntry, VaultOrderClaim } from './storage.js';
import { InMemoryConnectorStorage, StalePushError } from './storage.js';
import { projectScopeView, workingDocKey } from './project-head.js';
import {
  isTombstoneEnforceOn,
  parseSharedAtMap,
  TOMBSTONE_USER_MESSAGE,
  TombstoneConflictError,
} from './tombstones.js';
import { ConnectorOAuthProvider } from './provider.js';
import type { CimdLookup } from './cimd.js';
import { acceptedConnectorOrigins, originOf, resourceForOrigin, selectRequestOrigin } from './public-origin.js';
import type { ClientSecretBinder } from './client-secrets.js';
import { maintenanceConfigFromEnv, runMaintenance, type MaintenanceConfig } from './maintenance.js';
import { ipRateLimitKey } from './generated/ip-key.js';
import { createMcpServer } from './mcp.js';
import { parsePushedAnswers, type VaultAnswerState } from './answers.js';
import { namedBy, openTidies, textsTakenAway } from './tidy.js';
import { tameAppName } from './generated/text-safe.js';
import { sweepReports, type SweptReports } from './reports.js';
import { CONSENT_PAGE_HEADERS, renderConsentPage } from './consent.js';
import { createRateLimiter, rateLimitFromEnv, type RateLimiter } from './rate-limit.js';
import { sha256hex, generatePairingCode } from './hash.js';
import { operatorBearerMatches, reviewerSeedSecretFromEnv, seedReviewerAccount } from './reviewer-seed.js';
import {
  connectorGateFromEnv,
  verifyEntitlement,
  ENTITLEMENT_GRACE_MS,
  ENTITLEMENT_NONCE_WINDOW_MS,
} from './entitlement.js';
import {
  ConnectorCryptoError,
  DEV_KEK_PEPPER,
  KEK_LABEL_CONNECTOR_TOKEN,
  KEK_LABEL_PAIRING_CODE,
  KEK_LABEL_TOKEN,
  chatMark,
  deriveKek,
  decryptAnswer,
  decryptRow,
  encryptAnswer,
  encryptRow,
  generateDek,
  isEncryptedRow,
  parseKekPepper,
  unwrapDek,
  unwrapDekRotating,
  wrapDek,
} from './crypto.js';

const MIN_CREDENTIAL_LENGTH = 16;
const PAIRING_TTL_MS = 10 * 60 * 1000;
const RATE_LIMIT_DEFAULT = 120;
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const IP_LIMIT_MULTIPLIER = 4;
const CLIENT_AUTH_PATHS = ['/token', '/revoke'];
const CLIENT_AUTH_LIMIT = 50;
const CLIENT_AUTH_WINDOW_MS = 15 * 60 * 1000;
const REVIEWER_SEED_LIMIT = 5;
const REVIEWER_SEED_WINDOW_MS = 60 * 60 * 1000;
const THROTTLED_PREFIXES = ['/mcp', '/pair', '/consent', '/client', '/debug'];

const CHATGPT_WEB_ORIGINS = new Set(['https://chatgpt.com', 'https://chat.openai.com']);
const OAUTH_BROWSER_PREFIXES = ['/register', '/token', '/revoke'];

const MAX_SHARED_ENTRIES = 5000;
const MAX_CONTENT_BYTES = SHARED_ENTRY_CAP_BYTES;
const MAX_PROJECT_DOC_BYTES = SHARED_PROJECT_ENTRY_CAP_BYTES;
const MAX_TOTAL_CONTENT_BYTES = 4 * 1024 * 1024;
const PER_ENTRY_CAP_MESSAGE =
  `A memory exceeds the per-entry content cap (${MAX_CONTENT_BYTES} bytes ordinarily, ` +
  `${MAX_PROJECT_DOC_BYTES} bytes for a row in a project scope).`;
const CLIENT_BODY_LIMIT = '8mb';

const STALE_PUSH_MESSAGE =
  'Cloud Connect already has a copy from a newer version of your vault. Sync this device first. ' +
  'If your sync account was recreated, push once with northkeep share push --reset-order.';

export function parseVaultClaim(vault: unknown, reset: unknown): VaultOrderClaim | null {
  if (reset !== undefined && typeof reset !== 'boolean') return null;
  const r = reset === true;
  if (vault === undefined || vault === null) return { server: null, version: null, reset: r };
  if (typeof vault !== 'object' || Array.isArray(vault)) return null;
  const v = vault as { server?: unknown; version?: unknown };
  if (typeof v.server !== 'string' || !/^[0-9a-f]{16}$/.test(v.server)) return null;
  if (typeof v.version !== 'number' || !Number.isSafeInteger(v.version) || v.version < 0) return null;
  return { server: v.server, version: v.version, reset: r };
}

export type ConnectorServerOptions = {
  tombstoneEnforce?: boolean;
  betweenPendingReads?: () => Promise<void>;
  maintenance?: MaintenanceConfig;
  maintenanceLog?: (line: string) => void;
  clientSecretBinder?: ClientSecretBinder;
  closed?: ClosedAccounts;
  /** ADR 0116. Without it, an account is its credential's hash, as before. */
  accounts?: Accounts;
  cimd?: CimdLookup;
};

export function createConnectorServer(
  storage: ConnectorStorage,
  opts: ConnectorServerOptions = {},
): express.Express {
  const publicUrl = (process.env.PUBLIC_URL || 'http://localhost:3000').replace(/\/$/, '');
  const issuerUrl = new URL(publicUrl);
  const mcpResourceUrl = `${publicUrl}/mcp`;
  const resourceServerUrl = new URL(mcpResourceUrl);
  const fallbackOrigin = originOf(publicUrl);
  const acceptedOrigins = acceptedConnectorOrigins(publicUrl, process.env.PUBLIC_URL_ALIASES);
  const acceptedResources = acceptedOrigins.map((origin) => resourceForOrigin(origin));

  const originFor = (req: Request): string =>
    selectRequestOrigin({ host: req.get('host'), protocol: req.protocol }, acceptedOrigins, fallbackOrigin);

  const { current: kekPepper, previous: previousKekPepper } = resolveKekPeppers(storage);

  const allowLegacyPlaintext = process.env.NORTHKEEP_CONNECTOR_ALLOW_LEGACY_PLAINTEXT === '1';

  const tombstoneEnforce = (): boolean => opts.tombstoneEnforce ?? isTombstoneEnforceOn();

  const provider = new ConnectorOAuthProvider(
    storage,
    mcpResourceUrl,
    kekPepper,
    opts.clientSecretBinder,
    acceptedResources,
    opts.cimd,
    previousKekPepper,
    async (accountHash) => (await opts.closed?.isClosed(accountHash)) ?? false,
  );

  const gate = connectorGateFromEnv(process.env);

  /** True when this request carries a live pass this account may use. Bound to the origin, so accounts from one key share it. */
  async function holdsPass(req: Request, origin: string): Promise<boolean> {
    if (!gate.entitlementSecret) return false;
    const raw = req.headers['x-nb-entitlement'];
    const token = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw[0] : null;
    if (!token) return false;
    const claims = verifyEntitlement(gate.entitlementSecret, token);
    if (!claims || typeof claims.nonce !== 'string' || claims.nonce.length === 0) return false;
    const now = Date.now();
    try {
      const expiresAt = claims.exp * 1000 + ENTITLEMENT_NONCE_WINDOW_MS;
      if (await storage.bindEntitlementNonce(sha256hex(claims.nonce), origin, expiresAt, now)) return true;
      return (await opts.accounts?.heldPass(origin)) ?? false;
    } catch {
      return false;
    }
  }

  async function isEntitled(accountHash: string, origin: string): Promise<boolean> {
    if (!gate.on) return true;
    if (gate.allowlist?.has(origin)) return true;
    if (gate.entitlementSecret) {
      const until = await storage.getEntitledUntil(accountHash);
      if (until !== null && until > Date.now()) return true;
    }
    return false;
  }

  /** The subscription check, then the account opened if it is new. False means nothing was written. */
  async function admit(req: Request, device: Device): Promise<boolean> {
    const pass = await holdsPass(req, device.origin);
    if (!pass && !(await isEntitled(device.id, device.origin))) return false;
    if (!opts.accounts) await storage.upsertAccount(device.id);
    else if (!device.known) await opts.accounts.openFirst(device.id);
    if (pass) await stamp(device.id, device.origin);
    return true;
  }

  async function stamp(accountHash: string, origin: string): Promise<void> {
    await storage.setEntitledUntil(accountHash, Date.now() + ENTITLEMENT_GRACE_MS);
    await opts.accounts?.recordPass(origin);
  }

  function deny402(res: Response): void {
    res.status(402).json({
      error: 'An active NorthKeep subscription is required to use the connector.',
      subscribe: true,
    });
  }

  async function resolveAccountDek(accountHash: string, connToken: string): Promise<Uint8Array> {
    const connKek = await deriveKek(KEK_LABEL_CONNECTOR_TOKEN, connToken, kekPepper);
    const existing = await storage.getAccountDekWrap(accountHash);
    if (existing) {
      const { dek, usedPrevious } = await unwrapDekRotating(
        existing, KEK_LABEL_CONNECTOR_TOKEN, connToken, kekPepper, previousKekPepper,
      );
      if (usedPrevious) await storage.replaceAccountDekWrap(accountHash, existing, await wrapDek(dek, connKek));
      return dek;
    }
    const candidate = await wrapDek(await generateDek(), connKek);
    const winner = await storage.ensureAccountDekWrap(accountHash, candidate);
    return (await unwrapDekRotating(winner, KEK_LABEL_CONNECTOR_TOKEN, connToken, kekPepper, previousKekPepper)).dek;
  }

  function denyMoved(res: Response): void {
    res.status(403).json({ error: 'This online copy was moved to a newer sign-in. Update NorthKeep on this device.', moved: true });
  }

  function deny409(res: Response): void {
    res.status(409).json({
      error: 'reencrypt_required',
      message: 'Stored data cannot be decrypted for this account. Re-push your shared scopes from NorthKeep.',
    });
  }

  const app = express();
  app.disable('x-powered-by');

  const maintenanceCfg = opts.maintenance ?? maintenanceConfigFromEnv(process.env);
  let maintenanceDone: Promise<void> | null = null;
  app.use(async (req: Request, _res: Response, next: NextFunction) => {
    if (req.method === 'GET' && req.path === '/') return next();
    if (!maintenanceDone) {
      const attempt = runMaintenance(storage, maintenanceCfg, opts.maintenanceLog)
        .then((r) => {
          if (r && r.failures.length > 0) throw new Error('maintenance incomplete');
        });
      maintenanceDone = attempt;
      attempt.catch(() => {
        if (maintenanceDone === attempt) maintenanceDone = null;
      });
    }
    try {
      await maintenanceDone;
    } catch {
      // Logged by runMaintenance; readers already cope with un-migrated state.
    }
    next();
  });
  // Vercel is a single proxy hop in front of the function. Trust exactly one hop
  // so express (and the SDK's internal express-rate-limit) reads the real client
  // IP from x-forwarded-for without the "trust all → trivially bypassable"
  // posture that `true` warns about.
  app.set('trust proxy', 1);

  const rateLimit = rateLimitFromEnv(process.env.NORTHKEEP_CONNECTOR_RATE_LIMIT, RATE_LIMIT_DEFAULT);
  const limiter: RateLimiter | null =
    rateLimit === null ? null : createRateLimiter({ limit: rateLimit, windowMs: RATE_LIMIT_WINDOW_MS });
  const ipLimiter: RateLimiter | null =
    rateLimit === null
      ? null
      : createRateLimiter({ limit: rateLimit * IP_LIMIT_MULTIPLIER, windowMs: RATE_LIMIT_WINDOW_MS });

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!limiter || !ipLimiter) return next();
    // The router ignores capitals in a path, so this must too.
    const path = req.path.toLowerCase();
    if (!THROTTLED_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))) return next();
    const auth = req.headers['authorization'];
    const token = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : null;
    let retryAfter = ipLimiter.check(`ip:${ipRateLimitKey(req.ip)}`);
    if (retryAfter === null && token) retryAfter = limiter.check(`tok:${sha256hex(token)}`);
    if (retryAfter !== null) {
      res.set('retry-after', String(retryAfter));
      res.status(429).json({ error: 'Too many requests. Slow down and retry.' });
      return;
    }
    next();
  });

  const { closed, accounts } = opts;
  if (closed) {
    app.use((req: Request, _res: Response, next: NextFunction) => {
      if (req.method === 'GET' && req.path === '/') return next();
      closed.look().then(() => next(), next);
    });
  }

  // The one place a device's credential becomes an account (ADR 0116). A route reads the answer with deviceOf.
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!/^\/(client|pair)(\/|$)/i.test(req.path)) return next();
    void (async () => {
      const token = bearerToken(req);
      if (!token) return next();
      const hash = sha256hex(token);
      const ref = accounts ? await accounts.resolve(hash) : { id: hash, role: 'full' as const, known: true, origin: hash, swaps: 0 };
      devices.set(req, { ...ref, token, hash });
      if (/^\/client\/account(\/(create|swap))?\/?$/i.test(req.path)) return next();
      if (await closed?.isClosed(ref.id)) {
        res.status(403).json({ error: 'The shared data for this vault was deleted.', deleted: true });
        return;
      }
      if (ref.role !== 'full') return denyMoved(res);
      // Only create and swap make an account for one of these. Opened on first use, its origin would be wrong.
      if (!ref.known && isPasswordCredential(token)) {
        res.status(404).json({ error: 'There is no online copy for this vault yet.', known: false });
        return;
      }
      next();
    })().catch(next);
  });

  if (closed) {
    const state = async (d: Device): Promise<Record<string, unknown>> => ({
      ...(await closed.status(d.id)),
      // Left out until swaps are on, which is how an app knows to stay with the old credential.
      ...(accounts && (accounts.on || d.id !== d.hash || d.role === 'close') ? { known: d.known, role: d.role } : {}),
      // Only the holder of the password's credential is told about another account.
      ...(accounts && d.known && isPasswordCredential(d.token) ? { left_open: await accounts.leftOpen(d) } : {}),
    });

    app.get('/client/account', asyncRoute(async (req: Request, res: Response) => {
      const device = deviceOf(req, res);
      if (!device) return;
      res.set('Cache-Control', 'no-store').json(await state(device));
    }));

    app.delete('/client/account', asyncRoute(async (req: Request, res: Response) => {
      const device = deviceOf(req, res);
      if (!device) return;
      if (device.token === OLD_PROBE_TOKEN) {
        res.status(403).json({ error: 'This account cannot be closed.' });
        return;
      }
      const before = await closed.status(device.id);
      const shown = typeof req.query.waiting === 'string' && /^\d{1,9}$/.test(req.query.waiting) ? Number(req.query.waiting) : 0;
      if (before.state === 'open' && req.query.waiting !== 'any' && waitingTotal(before.waiting) > shown) {
        res.status(409).json({ error: 'More saves are waiting than were shown.', waiting: before.waiting });
        return;
      }
      await closed.close(device.id);
      res.set('Cache-Control', 'no-store');
      // Older apps then show that deletion did not finish. It did not: another copy is open.
      if (device.hash === device.origin && (await accounts?.otherOpen(device.id, device.origin))) {
        res.status(409).json({ ...(await state(device)), error: 'Another online copy made with this recovery key is still open.', other_account_open: true, own_closed: true });
        return;
      }
      res.json(await state(device));
    }));
  }

  if (closed && accounts?.on) {
    /** The second credential in the body, or null after answering. */
    const other = (req: Request, res: Response, field: 'old' | 'new', device: Device): string | null => {
      const value = ((req.body ?? {}) as Record<string, unknown>)[field];
      if (typeof value !== 'string' || value.length < MIN_CREDENTIAL_LENGTH || value.length > 512 || value === OLD_PROBE_TOKEN || device.token === OLD_PROBE_TOKEN || isPasswordCredential(value) !== (field === 'new') || isPasswordCredential(device.token) !== (field === 'old')) {
        res.status(400).json({ error: `Provide the ${field} credential.` });
        return null;
      }
      return value;
    };

    app.post('/client/account/create', express.json({ limit: '4kb' }), asyncRoute(async (req: Request, res: Response) => {
      const device = deviceOf(req, res);
      if (!device) return;
      const old = other(req, res, 'old', device);
      if (old === null) return;
      if (device.role !== 'full') return denyMoved(res);
      const oldHash = sha256hex(old);
      const pass = await holdsPass(req, oldHash);
      if (!pass && !(await isEntitled(device.id, oldHash))) return deny402(res);
      const made = await accounts.create(device.hash, oldHash, (req.body as { confirmed?: unknown }).confirmed === true);
      if (made.answer === 'swap_instead') {
        res.status(409).json({ error: 'This recovery key already has an online copy. Swap its sign-in instead.', swap_instead: true });
        return;
      }
      if (made.answer === 'deleted') {
        res.status(409).json({ error: 'The online copy was deleted. Confirm to start a new one.', deleted: true });
        return;
      }
      if (pass) await stamp(made.id, await accounts.originOf(made.id));
      res.set('Cache-Control', 'no-store').status(200).json({ ok: true, created: made.answer === 'created' });
    }));

    app.post('/client/account/swap', express.json({ limit: '4kb' }), asyncRoute(async (req: Request, res: Response) => {
      const device = deviceOf(req, res);
      if (!device) return;
      const next = other(req, res, 'new', device);
      if (next === null) return;
      const wraps = async (): Promise<{ expectedWrap: string; newWrap: string }> => {
        const dek = await resolveAccountDek(device.id, device.token);
        const newWrap = await wrapDek(dek, await deriveKek(KEK_LABEL_CONNECTOR_TOKEN, next, kekPepper));
        return { expectedWrap: (await storage.getAccountDekWrap(device.id)) ?? '', newWrap };
      };
      let answer;
      try {
        answer = await accounts.swap(device.hash, sha256hex(next), wraps);
      } catch (err) {
        if (!(err instanceof ConnectorCryptoError)) throw err;
        // A swap that finished meanwhile re-locked the key.
        const now = await accounts.resolve(device.hash);
        if (now.role === 'full') return deny409(res);
        answer = await accounts.swap(device.hash, sha256hex(next), wraps);
      }
      res.set('Cache-Control', 'no-store');
      switch (answer) {
        case 'swapped':
        case 'again':
          res.json({ ok: true });
          return;
        case 'deleted':
          res.status(403).json({ error: 'The shared data for this vault was deleted.', deleted: true });
          return;
        case 'unknown':
          res.status(404).json({ error: 'There is no online copy to move.', known: false });
          return;
        case 'changed':
          res.status(503).json({ error: 'The online copy changed at the same moment. Try again.' });
          return;
        case 'moved_elsewhere':
        case 'new_in_use':
          res.status(409).json({ error: 'The online copy was moved from another vault.', moved_elsewhere: true });
      }
    }));
  }

  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    const path = req.path;
    const isMetadata = path.startsWith('/.well-known/');
    const isOAuthBrowser = OAUTH_BROWSER_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));
    if (!isMetadata && !isOAuthBrowser) return next();

    if (origin && CHATGPT_WEB_ORIGINS.has(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Vary', 'Origin');
    } else if (isMetadata) {
      res.set('Access-Control-Allow-Origin', '*');
    }
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Protocol-Version');
    res.set('Access-Control-Max-Age', '600');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  const clientAuthLimiter = createRateLimiter({ limit: CLIENT_AUTH_LIMIT, windowMs: CLIENT_AUTH_WINDOW_MS });
  const clientAuthBody = express.urlencoded({ extended: false });
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'POST' || !isClientAuthPath(req.path)) return next();
    const retryAfter = clientAuthLimiter.check(`ip:${ipRateLimitKey(req.ip)}`);
    if (retryAfter !== null) {
      res.set('retry-after', String(retryAfter));
      res.status(429).json({
        error: 'too_many_requests',
        error_description: 'You have exceeded the rate limit for token requests',
      });
      return;
    }
    next();
  });
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'POST' || !isClientAuthPath(req.path)) return next();
    clientAuthBody(req, res, (err?: unknown) => {
      if (err) return next(err);
      void (async () => {
        const body = (req.body ?? {}) as Record<string, unknown>;
        if (typeof body.client_id !== 'string') return next();
        if (hasNul(body.client_id)) {
          res.status(400).json({ error: 'invalid_request', error_description: 'Invalid client_id' });
          return;
        }
        const verdict = await provider.checkClientSecret(body.client_id, body.client_secret);
        if (verdict.kind === 'reject') {
          res.status(400).json({ error: 'invalid_client', error_description: 'Invalid client_secret' });
          return;
        }
        if (verdict.kind === 'replace') body.client_secret = verdict.value;
        next();
      })().catch(next);
    });
  });

  const authorizationMetadata = (req: Request, res: Response): void => {
    const origin = originFor(req);
    const issuer = new URL(origin);
    const metadata = createOAuthMetadata({
      provider,
      issuerUrl: issuer,
      baseUrl: issuer,
      scopesSupported: ['mcp'],
    });
    res.json({ ...metadata, client_id_metadata_document_supported: true });
  };
  const protectedResourceMetadata = (req: Request, res: Response): void => {
    const origin = originFor(req);
    const issuer = new URL(origin);
    const metadata = createOAuthMetadata({
      provider,
      issuerUrl: issuer,
      baseUrl: issuer,
      scopesSupported: ['mcp'],
    });
    res.json({
      resource: resourceForOrigin(origin),
      authorization_servers: [metadata.issuer],
      scopes_supported: ['mcp'],
      resource_name: 'NorthKeep Connector',
    });
  };
  app.get('/.well-known/oauth-authorization-server', authorizationMetadata);
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResourceMetadata);
  app.get('/.well-known/oauth-protected-resource', protectedResourceMetadata);

  // No global body parser before this: each SDK sub-route parses its own body
  // (on /token and /revoke ours ran first; body-parser 2 keeps that req.body).
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl,
      baseUrl: issuerUrl,
      resourceServerUrl,
      resourceName: 'NorthKeep Connector',
      scopesSupported: ['mcp'],
    }),
  );

  app.post('/pair/start', express.json({ limit: '4kb' }), asyncRoute(async (req: Request, res: Response) => {
    const device = deviceOf(req, res);
    if (!device) return;
    const { id: accountHash, token } = device;
    if (!(await admit(req, device))) return deny402(res);
    let dek: Uint8Array;
    try {
      dek = await resolveAccountDek(accountHash, token);
    } catch (err) {
      if (err instanceof ConnectorCryptoError) {
        deny409(res);
        return;
      }
      throw err;
    }
    const code = generatePairingCode();
    const expiresAt = Date.now() + PAIRING_TTL_MS;
    const pairWrap = await wrapDek(dek, await deriveKek(KEK_LABEL_PAIRING_CODE, code, kekPepper));
    if (!(await storage.putPairingCode(sha256hex(code), accountHash, expiresAt, pairWrap, device.swaps))) return denyMoved(res);
    res.status(200).json({
      pairing_code: code,
      expires_in: Math.floor(PAIRING_TTL_MS / 1000),
      expires_at: new Date(expiresAt).toISOString(),
    });
  }));

  const reviewerSeedSecret = reviewerSeedSecretFromEnv(process.env);
  if (reviewerSeedSecret) {
    const seedLimiter = createRateLimiter({ limit: REVIEWER_SEED_LIMIT, windowMs: REVIEWER_SEED_WINDOW_MS });
    app.post('/operator/reviewer-seed', express.json({ limit: '1kb' }), asyncRoute(async (req: Request, res: Response) => {
      res.set('Cache-Control', 'no-store');
      const retryAfter = seedLimiter.check(`ip:${ipRateLimitKey(req.ip)}`);
      if (retryAfter !== null) {
        res.set('retry-after', String(retryAfter));
        res.status(429).json({ error: 'Too many requests. Slow down and retry.' });
        return;
      }
      if (!operatorBearerMatches(req.headers['authorization'], reviewerSeedSecret)) {
        res.status(401).json({ error: 'Missing or wrong operator secret.' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const connectorToken = typeof body.connectorToken === 'string' ? body.connectorToken : '';
      if (connectorToken.trim().length < 16) {
        res.status(400).json({ error: 'connectorToken must be at least 16 characters. Nothing was written.' });
        return;
      }
      if (await closed?.isClosed(sha256hex(connectorToken))) {
        res.status(409).json({ error: 'This account was deleted. Nothing was written.' });
        return;
      }
      if (accounts) {
        const hash = sha256hex(connectorToken);
        const ref = await accounts.resolve(hash);
        if (ref.id !== hash || ref.role !== 'full') {
          res.status(409).json({ error: 'This account was moved to another sign-in. Nothing was written.' });
          return;
        }
        if (!ref.known) await accounts.openFirst(hash);
      }
      let seeded;
      try {
        seeded = await seedReviewerAccount(storage, connectorToken, kekPepper, Date.now(), previousKekPepper);
      } catch (err) {
        if (err instanceof ConnectorCryptoError || (err instanceof Error && err.message.endsWith('Nothing was changed.'))) {
          res.status(409).json({ error: 'This account already holds rows the seed did not write, or a different key. Nothing was changed.' });
          return;
        }
        throw err;
      }
      res.status(201).json({
        rows_written: seeded.rowsWritten,
        pairing_code: seeded.pairingCode,
        expires_at: new Date(seeded.pairingExpiresAt).toISOString(),
      });
    }));
  }

  app.post('/consent', express.urlencoded({ extended: false, limit: '8kb' }), asyncRoute(async (req: Request, res: Response) => {
    const body = req.body as Record<string, string | undefined>;
    for (const f of CONSENT_FIELDS) {
      const v: unknown = body[f];
      if (v !== undefined && (typeof v !== 'string' || hasControlChar(v))) {
        res.status(400).json({ error: 'invalid_request', error_description: `Invalid ${f}.` });
        return;
      }
    }
    const clientId = body.client_id ?? '';
    const redirectUri = body.redirect_uri ?? '';
    const codeChallenge = body.code_challenge ?? '';
    const state = body.state;
    const scope = body.scope ?? 'mcp';
    const resource = body.resource ?? mcpResourceUrl;
    const pairingCode = (body.pairing_code ?? '').trim().toUpperCase();

    const client = await provider.clientsStore.getClient(clientId);
    if (!client || !codeChallenge) {
      res.status(400).json({ error: 'invalid_request', error_description: 'Unknown client or missing PKCE challenge.' });
      return;
    }
    if (!client.redirect_uris.some((r) => redirectUriMatches(redirectUri, r))) {
      res.status(400).json({ error: 'invalid_request', error_description: 'Unregistered redirect_uri.' });
      return;
    }

    const rerenderError = (msg: string): void => {
      res.status(200).set(CONSENT_PAGE_HEADERS).type('html').send(
        renderConsentPage(
          { clientId, clientName: tameAppName(client.client_name), redirectUri, codeChallenge, state, scope, resource },
          { error: msg },
        ),
      );
    };

    if (!/^[A-Z2-9]{8}$/.test(pairingCode)) {
      rerenderError('That code does not look right. It has 8 letters and numbers.');
      return;
    }
    const consumed = await storage.consumePairingCode(sha256hex(pairingCode));
    if (!consumed || (await closed?.isClosed(consumed.accountHash))) {
      rerenderError('That code is wrong, used, or expired. Get a new one in NorthKeep.');
      return;
    }
    const accountHash = consumed.accountHash;
    let dek: Uint8Array;
    try {
      ({ dek } = await unwrapDekRotating(
        consumed.dekWrap, KEK_LABEL_PAIRING_CODE, pairingCode, kekPepper, previousKekPepper,
      ));
    } catch (err) {
      if (err instanceof ConnectorCryptoError) {
        rerenderError('That code did not open your account. Get a new one in NorthKeep.');
        return;
      }
      throw err;
    }

    let code: string;
    try {
      code = await provider.mintAuthorizationCode({ clientId, accountHash, codeChallenge, redirectUri, resource, dek, swaps: consumed.swaps });
    } catch (err) {
      if (err instanceof InvalidGrantError) {
        rerenderError('That code is wrong, used, or expired. Get a new one in NorthKeep.');
        return;
      }
      if (err instanceof OAuthError) {
        rerenderError('This app requested an unexpected resource and was refused.');
        return;
      }
      throw err;
    }

    const redirect = new URL(redirectUri);
    redirect.searchParams.set('code', code);
    if (state !== undefined) redirect.searchParams.set('state', state);
    res.redirect(302, redirect.href);
  }));

  const bearer: express.RequestHandler = (req, res, next) => {
    const metadataUrl = getOAuthProtectedResourceMetadataUrl(new URL(resourceForOrigin(originFor(req))));
    return requireBearerAuth({ verifier: provider, requiredScopes: ['mcp'], resourceMetadataUrl: metadataUrl })(req, res, next);
  };

  app.use('/mcp', (req: Request, res: Response, next: NextFunction) => {
    res.set('Access-Control-Allow-Origin', req.headers.origin ?? '*');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Accept');
    res.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.set('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.post('/mcp', bearer, express.json({ limit: '1mb' }), asyncRoute(async (req: Request, res: Response) => {
    const extra = req.auth?.extra as { accountHash?: string; dekWrap?: string } | undefined;
    const accountHash = extra?.accountHash;
    if (!accountHash) {
      res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Token not bound to an account' }, id: null });
      return;
    }
    if (!(await isEntitled(accountHash, (await accounts?.originOf(accountHash)) ?? accountHash))) {
      res.status(402).json({
        jsonrpc: '2.0',
        error: { code: -32002, message: 'An active NorthKeep subscription is required to use the connector.' },
        id: null,
      });
      return;
    }
    let dek: Uint8Array | null = null;
    if (extra?.dekWrap) {
      try {
        ({ dek } = await unwrapDekRotating(
          extra.dekWrap, KEK_LABEL_TOKEN, req.auth!.token, kekPepper, previousKekPepper,
        ));
      } catch (err) {
        if (!(err instanceof ConnectorCryptoError)) throw err;
      }
    }
    if (!dek) {
      res.status(401).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Token cannot unlock this account. Reconnect NorthKeep in this app.' },
        id: null,
      });
      return;
    }
    const clientId = req.auth?.clientId ?? '';
    const appName = async (): Promise<string | undefined> =>
      clientId ? tameAppName((await provider.clientsStore.getClient(clientId))?.client_name) : undefined;
    const server = createMcpServer(storage, accountHash, dek, allowLegacyPlaintext, { appName });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('POST /mcp error:', err instanceof Error ? err.message : 'mcp error');
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      }
    }
  }));

  app.get('/mcp', bearer, (_req: Request, res: Response) => {
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed. Use POST for stateless MCP.' }, id: null });
  });

  app.get('/client/manifest', asyncRoute(async (req: Request, res: Response) => {
    const device = deviceOf(req, res);
    if (!device) return;
    const accountHash = device.id;
    if (!(await admit(req, device))) return deny402(res);
    const entries = await storage.listEntries(accountHash);
    res.status(200).json({
      entries: entries.map((e) => ({ entry_id: e.entryId, entry_hash: e.entryHash ?? '', scope: e.scope, pending: e.pending === true })),
      tombstone_enforce: tombstoneEnforce(),
    });
  }));

  app.put('/client/entries', express.json({ limit: CLIENT_BODY_LIMIT }), asyncRoute(async (req: Request, res: Response) => {
    const device = deviceOf(req, res);
    if (!device) return;
    const { id: accountHash, token: connToken } = device;
    if (putBodyHasNul(req.body)) {
      res.status(400).json({ error: 'A name or id contains a character the connector cannot store (U+0000).' });
      return;
    }
    if (!(await admit(req, device))) return deny402(res);
    const body = req.body as { scopes?: unknown; entries?: unknown; shared_at?: unknown };
    if (!Array.isArray(body.scopes) || !Array.isArray(body.entries)) {
      res.status(400).json({ error: 'Provide a scopes[] array and an entries[] array.' });
      return;
    }
    const claim = parseVaultClaim((req.body as { vault?: unknown }).vault, (req.body as { reset?: unknown }).reset);
    if (claim === null) {
      res.status(400).json({
        error: 'vault must be { server: 16 lowercase hex characters, version: a whole number of 0 or more }, and reset must be true or false.',
      });
      return;
    }
    const scopes = body.scopes.filter((s): s is string => typeof s === 'string');
    const rawAnswers = (req.body as { answers?: unknown }).answers;
    const pushedAnswers: VaultAnswerState[] | null = rawAnswers === undefined ? null : parsePushedAnswers(rawAnswers);
    if (rawAnswers !== undefined && pushedAnswers === null) {
      res.status(400).json({ error: 'answers must be a list of { pair_key, state, at }.' });
      return;
    }
    if (body.entries.length > MAX_SHARED_ENTRIES) {
      res.status(413).json({ error: `Too many shared memories (${body.entries.length}). The cap is ${MAX_SHARED_ENTRIES} per account.` });
      return;
    }
    const entries: Array<SharedEntry & { page?: LivingPageMeta }> = [];
    let totalBytes = 0;
    const now = new Date().toISOString();
    for (const raw of body.entries) {
      const e = raw as Record<string, unknown>;
      if (
        typeof e.entry_id !== 'string' ||
        typeof e.scope !== 'string' ||
        typeof e.type !== 'string' ||
        typeof e.content !== 'string'
      ) {
        res.status(400).json({ error: 'Each entry needs string entry_id, scope, type, and content.' });
        return;
      }
      if (!scopes.includes(e.scope)) {
        res.status(400).json({ error: `Entry scope "${e.scope}" is not in the pushed scopes list.` });
        return;
      }
      const pageMeta = e.page !== undefined ? parseLivingPageMeta(e.page) : null;
      if (e.page !== undefined && (e.type !== 'working' || parseProjectSlug(e.scope) !== null || pageMeta === null)) {
        res.status(400).json({ error: 'Entry page metadata requires working type inside a collection scope with valid Living Page fields.' });
        return;
      }
      const bytes = Buffer.byteLength(e.content, 'utf8');
      const perEntryCap = parseProjectSlug(e.scope) !== null || pageMeta !== null ? MAX_PROJECT_DOC_BYTES : MAX_CONTENT_BYTES;
      if (bytes > perEntryCap) {
        res.status(413).json({ error: PER_ENTRY_CAP_MESSAGE });
        return;
      }
      totalBytes += bytes;
      if (totalBytes > MAX_TOTAL_CONTENT_BYTES) {
        res.status(413).json({ error: `The push exceeds the ${MAX_TOTAL_CONTENT_BYTES / 1024 / 1024} MB total content cap.` });
        return;
      }
      entries.push({
        entryId: e.entry_id,
        scope: e.scope,
        type: e.type,
        content: e.content,
        entryHash: typeof e.entry_hash === 'string' ? e.entry_hash : '',
        createdAt: now,
        ...(e.confirmed === true ? { confirmed: true } : {}),
        ...(e.archive === true ? { archive: true } : {}),
        ...(chatMark(e.chat) ? { chat: chatMark(e.chat)! } : {}),
        ...(pageMeta ? { page: pageMeta } : {}),
      });
    }
    let dek: Uint8Array;
    try {
      dek = await resolveAccountDek(accountHash, connToken);
    } catch (err) {
      if (err instanceof ConnectorCryptoError) {
        deny409(res);
        return;
      }
      throw err;
    }
    const encrypted: SharedEntry[] = await Promise.all(
      entries.map(async ({ confirmed, archive, chat, page, ...e }) => ({
        ...e,
        type: '',
        content: await encryptRow({ accountHash, type: e.type, content: e.content, confirmed, archive, chat, page }, dek),
      })),
    );
    await sweepReports(storage, accountHash, { open: () => resolveAccountDek(accountHash, connToken) });
    const sharedAt = parseSharedAtMap(body.shared_at);
    const enforce = tombstoneEnforce();
    const refuseStale = async (): Promise<void> => {
      res.status(428).json({
        error: STALE_PUSH_MESSAGE,
        code: 'stale_push',
        vault_version: (await storage.getVaultOrder(accountHash)).version,
      });
    };
    try {
      await storage.replaceScopesAcceptingReshare(accountHash, scopes, encrypted, sharedAt, claim);
    } catch (err) {
      if (err instanceof StalePushError) {
        await refuseStale();
        return;
      }
      if (err instanceof TombstoneConflictError) {
        if (enforce) {
          res.status(412).json({
            error: TOMBSTONE_USER_MESSAGE,
            scopes: err.conflicts,
          });
          return;
        }
        try {
          await storage.replaceScopes(accountHash, scopes, encrypted, claim);
        } catch (fallbackErr) {
          if (!(fallbackErr instanceof StalePushError)) throw fallbackErr;
          await refuseStale();
          return;
        }
      } else {
        res.status(503).json({
          error: 'Could not check share tombstones. Nothing was changed.',
        });
        return;
      }
    }
    if (pushedAnswers !== null) {
      await storage.replaceVaultAnswers(accountHash, await encryptAnswer(accountHash, { pairs: pushedAnswers }, dek));
    }
    await storage.appendAudit({
      ts: now,
      accountHash,
      tool: 'client_push',
      params: { limit: scopes.length },
      ok: true,
      resultCount: entries.length,
      resultIds: [],
    });
    res.status(200).json({ ok: true, scopes, upserted: entries.length });
  }));

  app.delete('/client/scope/:scope', asyncRoute(async (req: Request, res: Response) => {
    const device = deviceOf(req, res);
    if (!device) return;
    const accountHash = device.id;
    const scope = req.params.scope ?? '';
    if (!scope) {
      res.status(400).json({ error: 'Provide a scope to unshare.' });
      return;
    }
    if (hasNul(scope)) {
      res.status(400).json({ error: 'A name or id contains a character the connector cannot store (U+0000).' });
      return;
    }
    const paid = await admit(req, device);
    if (!paid && !(await storage.hasAccount(accountHash))) {
      res.status(200).json({ ok: true, scope, deleted: 0 });
      return;
    }
    const { deleted, newTombstones } = await storage.unshareScope(accountHash, scope, { paid });
    if (paid || deleted > 0 || newTombstones > 0) {
      await storage.appendAudit({
        ts: new Date().toISOString(),
        accountHash,
        tool: 'client_unshare',
        params: { limit: 1 },
        ok: true,
        resultCount: deleted,
        resultIds: [],
      });
    }
    res.status(200).json({ ok: true, scope, deleted });
  }));

  app.get('/client/pending', asyncRoute(async (req: Request, res: Response) => {
    const device = deviceOf(req, res);
    if (!device) return;
    const { id: accountHash, token: connToken } = device;
    const version = typeof req.query.v === 'string' && /^[0-9]{1,3}$/.test(req.query.v) ? Number(req.query.v) : 1;
    const v2 = version >= 2;
    if (!(await admit(req, device))) return deny402(res);
    const pending = await storage.listPendingEntries(accountHash);
    await opts.betweenPendingReads?.();
    const tombstonedScopes = new Set((await storage.listTombstones(accountHash)).map((t) => t.scope));
    const forgets = await storage.listPendingForgets(accountHash);
    const queuedReplaces = version >= 3 ? await storage.listPendingReplaces(accountHash) : [];
    const purged = pending.filter((e) => tombstonedScopes.has(e.scope));
    if (purged.length > 0) await storage.discardPending(accountHash, purged.map((e) => e.entryId));
    const live = pending.filter((e) => !tombstonedScopes.has(e.scope));
    const forgottenSet = new Set(forgets);
    const openable = (e: SharedEntry): boolean => isEncryptedRow(e.content) || allowLegacyPlaintext;
    const deliverable = live.filter((e) => !forgottenSet.has(e.entryId) && openable(e));
    const isDocument = (e: SharedEntry): boolean => e.type === 'working' && (parseProjectSlug(e.scope) !== null || e.page !== undefined);
    let entriesOut: Array<Record<string, unknown>>;
    try {
      let dek: Promise<Uint8Array> | null = null;
      const open = async (e: SharedEntry): Promise<SharedEntry & { app?: string }> => {
        if (!isEncryptedRow(e.content)) return e;
        dek ??= resolveAccountDek(accountHash, connToken);
        const plain = await decryptRow(e.content, accountHash, await dek);
        return {
          ...e,
          type: plain.type,
          content: plain.content,
          ...(plain.app ? { app: plain.app } : {}),
          ...(plain.archive === true ? { archive: true } : {}),
          ...(plain.page ? { page: plain.page } : {}),
        };
      };
      const appField = (e: SharedEntry & { app?: string }) => (e.app ? { app: e.app } : {});
      let opened = await Promise.all(deliverable.map(open));
      if (version < 6) {
        opened = opened.filter((e) => e.page === undefined);
      }
      if (version < 5 && opened.length > 0) {
        const scopes = new Set(opened.map((e) => e.scope));
        const others = (await storage.listEntries(accountHash)).filter((e) => e.pending !== true && scopes.has(e.scope) && openable(e));
        const answers = (await storage.readReports(accountHash)).records.filter((a) => a.origin === 'tidy');
        dek ??= answers.length > 0 ? resolveAccountDek(accountHash, connToken) : null;
        const key = dek === null ? null : await dek;
        const records = key === null ? [] : await openTidies(answers, (content) => decryptAnswer(content, accountHash, key));
        const readable = (await Promise.all(others.map((e) => open(e).catch((err) => {
          if (err instanceof ConnectorCryptoError) return null;
          throw err;
        })))).filter((e) => e !== null);
        const taken = await textsTakenAway(readable, records);
        const keep = await Promise.all(opened.map(async (e) => isDocument(e) || !(await taken(e))));
        opened = opened.filter((_, i) => keep[i]);
      }
      if (!v2) {
        entriesOut = opened
          .filter((e) => !isDocument(e))
          .map((e) => ({ server_id: e.entryId, scope: e.scope, type: e.type, content: e.content, ...appField(e) }));
      } else {
        const compoundOf = (e: SharedEntry): string | null => {
          const dk = workingDocKey(e);
          return dk === null ? null : livingPageCompoundKey(e.scope, dk);
        };
        const docCompounds = new Set(opened.filter(isDocument).map(compoundOf).filter((k): k is string => k !== null));
        const docScopes = new Set(opened.filter(isDocument).map((e) => e.scope));
        const headByDocKey = new Map<string, string | null>();
        if (docScopes.size > 0) {
          const snapshot = (await storage.listEntries(accountHash)).filter(
            (e) => docScopes.has(e.scope) && !forgottenSet.has(e.entryId) && openable(e),
          );
          const openedSnapshot = await Promise.all(snapshot.map(open));
          const grouped = new Map<string, SharedEntry[]>();
          for (const row of openedSnapshot) {
            const c = compoundOf(row);
            if (!c || !docCompounds.has(c)) continue;
            const list = grouped.get(c);
            if (list) list.push(row);
            else grouped.set(c, [row]);
          }
          for (const [c, group] of grouped) {
            const view = projectScopeView(group);
            headByDocKey.set(c, view.head.kind === 'head' ? view.head.row.entryId : null);
          }
        }
        entriesOut = opened.map((e) => {
          const c = isDocument(e) ? compoundOf(e) : null;
          return {
            server_id: e.entryId,
            scope: e.scope,
            type: e.type,
            content: e.content,
            ...(e.baseRevision === undefined ? {} : { base_revision: e.baseRevision }),
            stale: c !== null && headByDocKey.get(c) !== e.entryId,
            ...(e.page ? { page: e.page } : {}),
            ...appField(e),
          };
        });
      }
    } catch (err) {
      if (err instanceof ConnectorCryptoError) {
        deny409(res);
        return;
      }
      throw err;
    }
    let answersOut: Array<Record<string, unknown>> | null = null;
    let waitingTidies: SweptReports['tidies'] = [];
    if (version >= 4) {
      answersOut = [];
      try {
        const live = await sweepReports(storage, accountHash, { open: () => resolveAccountDek(accountHash, connToken) });
        waitingTidies = live.tidies;
        for (const { answerId, plain } of live.answers) {
          answersOut.push({
            answer_id: answerId,
            scope: plain.scope,
            first_id: plain.first_id,
            second_id: plain.second_id,
            answer: plain.answer,
            said: plain.said,
            correct: plain.correct,
            correct_id: plain.correct_id,
            app: plain.app,
            at: plain.at,
            pair_key: plain.pair_key,
            pick: plain.pick,
          });
        }
      } catch (err) {
        if (err instanceof ConnectorCryptoError) {
          deny409(res);
          return;
        }
        throw err;
      }
    }
    let tidiesOut: Array<Record<string, unknown>> | null = null;
    if (version >= 5) {
      tidiesOut = [];
      const dead: { answerId: string; content: string }[] = [];
      for (const { id, plain, content } of waitingTidies) {
        if (plain.kind === 'apply' && namedBy(plain).some((named) => forgottenSet.has(named))) {
          dead.push({ answerId: id, content });
          continue;
        }
        tidiesOut.push(
          plain.kind === 'undo'
            ? { record_id: id, kind: 'undo', of: plain.of, scope: plain.scope, app: plain.app, said: plain.said, at: plain.at }
            : { record_id: id, kind: 'apply', scope: plain.scope, item: plain.item, hashes: plain.hashes, app: plain.app, said: plain.said, alone: plain.alone, at: plain.at },
        );
      }
      if (dead.length > 0) await storage.dropReports(accountHash, dead);
    }
    let replacesOut: Array<{ replace_id: string; scope: string; old_id: string; new_id: string }> | null = null;
    if (version >= 3) {
      const rowScopes = new Map((await storage.listEntries(accountHash)).map((e) => [e.entryId, e.scope]));
      const unshared = new Set((await storage.listTombstones(accountHash)).map((t) => t.scope));
      const alive = (id: string, scope: string): boolean => rowScopes.get(id) === scope && !unshared.has(scope);
      const after = new Map((await storage.listPendingReplaces(accountHash)).map((r) => [r.replaceId, r]));
      const settledIds = queuedReplaces.filter((r) => after.get(r.replaceId)?.oldId === r.oldId && after.get(r.replaceId)?.newId === r.newId);
      const dead = settledIds.filter((r) => !alive(r.oldId, r.scope) || !alive(r.newId, r.scope));
      if (dead.length > 0) await storage.dropReplaces(accountHash, dead.map((r) => r.replaceId));
      replacesOut = settledIds
        .filter((r) => !dead.includes(r) && !forgottenSet.has(r.oldId) && !forgottenSet.has(r.newId))
        .map((r) => ({ replace_id: r.replaceId, scope: r.scope, old_id: r.oldId, new_id: r.newId }));
    }
    res.status(200).json({
      entries: entriesOut,
      forgets: forgets.map((entry_id) => ({ entry_id })),
      ...(replacesOut !== null ? { replaces: replacesOut } : {}),
      ...(answersOut !== null ? { answers: answersOut } : {}),
      ...(tidiesOut !== null ? { tidies: tidiesOut } : {}),
    });
  }));

  app.post('/client/ack', express.json({ limit: CLIENT_BODY_LIMIT }), asyncRoute(async (req: Request, res: Response) => {
    const device = deviceOf(req, res);
    if (!device) return;
    const accountHash = device.id;
    if (ackBodyHasNul(req.body)) {
      res.status(400).json({ error: 'A name or id contains a character the connector cannot store (U+0000).' });
      return;
    }
    if (!(await admit(req, device))) return deny402(res);
    const body = req.body as { acked?: unknown; forgets?: unknown; replaces?: unknown; keep_forgets?: unknown; answers?: unknown; tidies?: unknown };
    const acked = Array.isArray(body.acked) ? body.acked : [];
    const answerAcks = Array.isArray(body.answers) ? body.answers.filter((r): r is string => typeof r === 'string') : [];
    const tidyAcks = Array.isArray(body.tidies) ? body.tidies.filter((r): r is string => typeof r === 'string') : [];
    const forgets = Array.isArray(body.forgets) ? body.forgets : [];
    const replaceAcks = Array.isArray(body.replaces) ? body.replaces.filter((r): r is string => typeof r === 'string') : [];
    const keepForgets = Array.isArray(body.keep_forgets) ? body.keep_forgets.filter((r): r is string => typeof r === 'string') : [];
    if (keepForgets.some((id) => forgets.includes(id))) {
      res.status(400).json({ error: 'The same id is in forgets and keep_forgets.' });
      return;
    }
    const items = acked.length + forgets.length + replaceAcks.length + keepForgets.length + answerAcks.length + tidyAcks.length;
    if (items > MAX_SHARED_ENTRIES) {
      res.status(413).json({
        error: `Too many items in one ack (${items}). The cap is ${MAX_SHARED_ENTRIES}.`,
      });
      return;
    }
    let ackedCount = 0;
    for (const raw of acked) {
      const a = raw as Record<string, unknown>;
      if (typeof a.server_id !== 'string' || typeof a.local_entry_id !== 'string') continue;
      await storage.ackEntry(accountHash, a.server_id, a.local_entry_id);
      ackedCount++;
    }
    let forgottenCount = 0;
    for (const raw of forgets) {
      if (typeof raw !== 'string') continue;
      await storage.applyForget(accountHash, raw);
      forgottenCount++;
    }
    const replacedCount = await storage.dropReplaces(accountHash, replaceAcks);
    const keptCount = await storage.keepForgets(accountHash, keepForgets);
    const answeredCount = await storage.dropAnswers(accountHash, answerAcks);
    const tidiedCount = await storage.dropTidies(accountHash, tidyAcks);
    const total = ackedCount + forgottenCount + replacedCount + keptCount + answeredCount + tidiedCount;
    await storage.appendAudit({
      ts: new Date().toISOString(),
      accountHash,
      tool: 'client_ack',
      params: { limit: total },
      ok: true,
      resultCount: total,
      resultIds: [],
    });
    res.status(200).json({ ok: true, acked: ackedCount, forgotten: forgottenCount, replaces: replacedCount, kept: keptCount, answers: answeredCount, tidies: tidiedCount });
  }));

  app.post('/client/discard', express.json({ limit: CLIENT_BODY_LIMIT }), asyncRoute(async (req: Request, res: Response) => {
    const device = deviceOf(req, res);
    if (!device) return;
    const accountHash = device.id;
    const raw = (req.body as { server_ids?: unknown } | undefined)?.server_ids;
    if (!Array.isArray(raw) || !raw.every((id) => typeof id === 'string')) {
      res.status(400).json({ error: 'Provide a server_ids array of strings.' });
      return;
    }
    if (raw.some(hasNul)) {
      res.status(400).json({ error: 'A name or id contains a character the connector cannot store (U+0000).' });
      return;
    }
    if (!(await admit(req, device))) return deny402(res);
    if (raw.length > MAX_SHARED_ENTRIES) {
      res.status(413).json({ error: `Too many ids in one discard (${raw.length}). The cap is ${MAX_SHARED_ENTRIES}.` });
      return;
    }
    const discarded = await storage.discardPending(accountHash, raw as string[]);
    await storage.appendAudit({
      ts: new Date().toISOString(),
      accountHash,
      tool: 'client_discard',
      params: { limit: raw.length },
      ok: true,
      resultCount: discarded,
      resultIds: [],
    });
    res.status(200).json({ ok: true, discarded });
  }));

  app.get('/', (_req: Request, res: Response) => {
    res.type('html').send(`<!doctype html><meta charset="utf-8">
<title>NorthKeep Connector</title>
<h1>NorthKeep hosted shareable-scope connector</h1>
<p>Public origin: <code>${publicUrl}</code></p>
<p>Also answers for <code>https://mcp.northkeep.ai</code> and <code>https://northkeep-connector-server.vercel.app</code> when the request host is one of those. Any other host is ignored.</p>
<p>OAuth 2.1 authorization server + MCP resource server. Serves ONLY scopes the user marked Shared.</p>
<p>Tombstone enforcement: ${tombstoneEnforce() ? 'on' : 'off'}</p>
<ul>
  <li><code>POST /mcp</code>: MCP streamable HTTP (bearer-protected, stateless). Tools: <code>memory_retrieve</code>, <code>memory_list</code>, <code>memory_remember</code>, <code>memory_forget</code>, <code>project_list</code>, <code>project_get</code>, <code>project_create</code>, <code>project_update</code>, and ChatGPT's <code>search</code> + <code>fetch</code></li>
  <li><code>POST /pair/start</code>: pairing code from a connector token</li>
  <li><code>GET /client/manifest</code>, <code>PUT /client/entries</code>, <code>DELETE /client/scope/:scope</code>: desktop push of shared scopes</li>
  <li><code>GET /client/pending</code>, <code>POST /client/ack</code>, <code>POST /client/discard</code>: desktop down-sync of what connected apps wrote, and the replacements waiting for confirmation</li>
  <li><code>GET /.well-known/oauth-authorization-server</code>: RFC 8414 AS metadata</li>
  <li><code>GET /.well-known/oauth-protected-resource/mcp</code>: RFC 9728 PRM</li>
</ul>`);
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof MovedError && !res.headersSent) return denyMoved(res);
    const e = err as { status?: unknown; statusCode?: unknown; message?: unknown };
    const raw = typeof e?.status === 'number' ? e.status : typeof e?.statusCode === 'number' ? e.statusCode : 500;
    const status = raw >= 400 && raw < 600 ? raw : 500;
    if (status >= 500) {
      // eslint-disable-next-line no-console
      console.error('connector route error:', typeof e?.message === 'string' ? e.message : 'error');
    }
    if (res.headersSent) return;
    res.status(status).json({ error: status >= 500 ? 'Internal server error.' : 'Bad request.' });
  });

  return app;
}

function resolveKekPepper(storage: ConnectorStorage): Uint8Array {
  const configured = parseKekPepper(process.env.CONNECTOR_KEK_PEPPER);
  if (!(storage instanceof InMemoryConnectorStorage)) {
    if (!configured) {
      throw new Error(
        'CONNECTOR_KEK_PEPPER is required for any connector store other than the in-memory dev store. ' +
          'Set it to a 32-64 byte secret (base64), held OUTSIDE the database. ' +
          'Refusing to start without it (ADR 0020).',
      );
    }
    return configured;
  }
  return configured ?? DEV_KEK_PEPPER;
}

function resolveKekPeppers(storage: ConnectorStorage): { current: Uint8Array; previous: Uint8Array | null } {
  const existing = resolveKekPepper(storage);
  let next: Uint8Array | null;
  try {
    next = parseKekPepper(process.env.CONNECTOR_KEK_PEPPER_NEXT);
  } catch (err) {
    throw new Error(`CONNECTOR_KEK_PEPPER_NEXT is malformed: ${err instanceof Error ? err.message : 'unreadable'}`);
  }
  if (!next) return { current: existing, previous: null };
  const same = next.length === existing.length && next.every((b, i) => b === existing[i]);
  return { current: next, previous: same ? null : existing };
}

function bearerToken(req: Request): string | null {
  const auth = req.headers['authorization'];
  const token = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token || token.length < MIN_CREDENTIAL_LENGTH) return null;
  return token;
}

/** The account a device's credential opens, and the credential itself for unlocking its data key. */
interface Device extends AccountRef {
  token: string;
  hash: string;
}

const devices = new WeakMap<Request, Device>();

/** Null after answering 401. */
function deviceOf(req: Request, res: Response): Device | null {
  const device = devices.get(req);
  if (device) return device;
  res.status(401).json({ error: 'Missing or malformed bearer connector token.' });
  return null;
}

type AsyncHandler = (req: Request, res: Response) => Promise<void>;

/**
 * Express 4 does not catch a rejected async handler; one unhandled rejection
 * (a NUL reaching Postgres, for one) took the process down (ADR 0061 code
 * review F2). Route every rejection to the error handler instead.
 */
function asyncRoute(fn: AsyncHandler): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    fn(req, res).catch(next);
  };
}

/** Postgres text cannot hold U+0000; such a value must be refused before storage (ADR 0061). */
export function hasNul(value: unknown): boolean {
  return typeof value === 'string' && value.includes('\u0000');
}

const CONSENT_FIELDS = ['client_id', 'redirect_uri', 'code_challenge', 'state', 'scope', 'resource', 'pairing_code'] as const;

/** C0 controls and DEL: never valid in an OAuth parameter, and NUL cannot be stored. */
function hasControlChar(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function putBodyHasNul(body: unknown): boolean {
  const b = (body ?? {}) as { scopes?: unknown; entries?: unknown; shared_at?: unknown };
  if (Array.isArray(b.scopes) && b.scopes.some(hasNul)) return true;
  if (Array.isArray(b.entries)) {
    for (const raw of b.entries) {
      const e = (raw ?? {}) as Record<string, unknown>;
      if ([e.entry_id, e.scope, e.entry_hash].some(hasNul)) return true;
      const chat = (e.chat ?? {}) as Record<string, unknown>;
      if (hasNul(chat.app) || hasNul(chat.at)) return true;
    }
  }
  if (b.shared_at && typeof b.shared_at === 'object') {
    for (const [k, v] of Object.entries(b.shared_at as Record<string, unknown>)) if (hasNul(k) || hasNul(v)) return true;
  }
  return false;
}

function ackBodyHasNul(body: unknown): boolean {
  const b = (body ?? {}) as { acked?: unknown; forgets?: unknown; replaces?: unknown; keep_forgets?: unknown; answers?: unknown; tidies?: unknown };
  if (Array.isArray(b.tidies) && b.tidies.some(hasNul)) return true;
  if (Array.isArray(b.forgets) && b.forgets.some(hasNul)) return true;
  if (Array.isArray(b.answers) && b.answers.some(hasNul)) return true;
  if (Array.isArray(b.keep_forgets) && b.keep_forgets.some(hasNul)) return true;
  if (Array.isArray(b.replaces) && b.replaces.some(hasNul)) return true;
  if (Array.isArray(b.acked)) {
    for (const raw of b.acked) {
      const a = (raw ?? {}) as Record<string, unknown>;
      if (hasNul(a.server_id) || hasNul(a.local_entry_id)) return true;
    }
  }
  return false;
}

/** POST /token or /revoke in any case, with any trailing slashes or sub-path the SDK router would also run on. */
function isClientAuthPath(path: string): boolean {
  const p = path.toLowerCase().replace(/\/+$/, '') || '/';
  return CLIENT_AUTH_PATHS.some((c) => p === c || p.startsWith(`${c}/`));
}
