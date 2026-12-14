/**
 * createConnectorServer(storage) -> an Express app (call `.listen(PORT)`).
 *
 * Everything the OAuth authorization server issues is persisted through
 * `storage`, so the app is stateless across instances: this same factory built
 * a second time over the SAME storage serves tokens minted by the first (the
 * C0 → C1 fix). No side effects here; index.ts wires storage + listens.
 *
 * Route surface (ADR 0016 enumerates this):
 *   SDK mcpAuthRouter (mounted at root):
 *     GET/POST /authorize        (PKCE S256; our provider RENDERS the consent page)
 *     POST     /token            (auth-code + refresh grants, PKCE-verified)
 *     POST     /register         (RFC 7591 DCR)
 *     POST     /revoke
 *     GET /.well-known/oauth-authorization-server        (RFC 8414 AS metadata)
 *     GET /.well-known/oauth-protected-resource/mcp      (RFC 9728 PRM)
 *   (C4) CORS is added for the browser-side ChatGPT connect flow: the /.well-known
 *   discovery docs are readable by any origin; DCR/token/revoke are reflected only
 *   for the ChatGPT web origins. No credentials mode; bearer routes are excluded.
 *   Ours:
 *     POST   /pair/start         (Bearer connector_token -> single-use pairing code)
 *     POST   /consent            (pairing code -> account binding -> auth code)
 *     POST   /mcp                (bearer-protected, stateless MCP; account-scoped tools:
 *                                 memory_retrieve/list/remember/forget + search/fetch
 *                                 + project_list/get/create/update)
 *     GET    /mcp                (405 — stateless, no server-initiated stream)
 *     GET    /client/manifest    (Bearer connector_token -> [{entry_id,entry_hash,scope,pending}])
 *     PUT    /client/entries     (Bearer; "make these scopes match" batch push)
 *     DELETE /client/scope/:scope (Bearer; unshare -> delete rows + tombstone)
 *     GET    /client/pending     (Bearer; connector-born rows to down-sync; ?v=2 adds ADR 0063 fields; ?v=3 adds ADR 0085 replaces; ?v=4 adds ADR 0092 answers; ?v=5 adds ADR 0093 cleanups)
 *     POST   /client/ack         (Bearer; applied rows -> vault ids, applied or dead replaces)
 *     POST   /client/discard     (Bearer; delete named pending rows, ADR 0063)
 *     POST /debug/seed           (test-only, env-gated; seed shared rows)
 *     GET  /.well-known/oauth-protected-resource   (PRM root, compat)
 *     GET  /                     (health page)
 */

import { OLD_PROBE_TOKEN, waitingTotal, type ClosedAccounts } from './closed-accounts.js';
import express, { type Request, type Response, type NextFunction } from 'express';
import { createOAuthMetadata, mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { redirectUriMatches } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { OAuthError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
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

const PAIRING_TTL_MS = 10 * 60 * 1000; // 10 minutes
const RATE_LIMIT_DEFAULT = 120;
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const IP_LIMIT_MULTIPLIER = 4;
// ADR 0061 F1: our own /token and /revoke limiter, the SDK's numbers, keyed
// like the SDK: req.ip (the proxy-appended hop under `trust proxy 1`), with
// IPv6 grouped to its /56 (ip-key.ts).
const CLIENT_AUTH_PATHS = ['/token', '/revoke'];
const CLIENT_AUTH_LIMIT = 50;
const CLIENT_AUTH_WINDOW_MS = 15 * 60 * 1000;
// Operator reviewer seed: a few tries an hour per IP, so the secret cannot be guessed online.
const REVIEWER_SEED_LIMIT = 5;
const REVIEWER_SEED_WINDOW_MS = 60 * 60 * 1000;
/** Paths that must be throttled (before body read / storage / Stripe). */
const THROTTLED_PREFIXES = ['/mcp', '/pair', '/consent', '/client', '/debug'];

// ---- CORS for ChatGPT's browser-side connect flow (C4) -------------------
// When a user adds this connector inside ChatGPT (web), the chatgpt.com page
// fetch()es our OAuth discovery + DCR from the browser, so those cross-origin
// responses need CORS headers or the browser drops them. We do NOT use cookies
// or `Access-Control-Allow-Credentials`, so this is not a CSRF/credential
// surface. Origins: chatgpt.com is the current ChatGPT web origin; chat.openai.com
// is its legacy origin (still in redirects). Nothing else is allowed.
const CHATGPT_WEB_ORIGINS = new Set(['https://chatgpt.com', 'https://chat.openai.com']);
// OAuth endpoints a browser MIGHT call with fetch() during connect: DCR + the
// token/revoke exchanges. ChatGPT may do these server-side instead (no CORS
// needed then) — allowlisting is harmless either way and covers both. The
// /.well-known/* discovery docs are handled separately (public, any origin).
const OAUTH_BROWSER_PREFIXES = ['/register', '/token', '/revoke'];

// Per-account sharing caps (ADR 0019). Enforced on the push payload; a precise
// per-account TOTAL across not-pushed scopes would need an extra read (noted).
const MAX_SHARED_ENTRIES = 5000; // per-account row cap, mirrors create-server.ts push cap
const MAX_CONTENT_BYTES = SHARED_ENTRY_CAP_BYTES; // 8 KB per ordinary entry
const MAX_PROJECT_DOC_BYTES = SHARED_PROJECT_ENTRY_CAP_BYTES; // 64 KB: every row in a valid project scope (ADR 0045 addendum)
const MAX_TOTAL_CONTENT_BYTES = 4 * 1024 * 1024; // ~4 MB of content per push
const PER_ENTRY_CAP_MESSAGE =
  `A memory exceeds the per-entry content cap (${MAX_CONTENT_BYTES} bytes ordinarily, ` +
  `${MAX_PROJECT_DOC_BYTES} bytes for a row in a project scope).`;
// Body parser ceiling for the push: above the 4 MB content cap so a legitimate
// max payload (JSON key/id/hash overhead per row) is measured by the real cap
// in-handler, not silently 413'd by the parser.
const CLIENT_BODY_LIMIT = '8mb';

/** ADR 0063 D5: the refusal of a push older than the last one accepted. */
const STALE_PUSH_MESSAGE =
  'Cloud Connect already has a copy from a newer version of your vault. Sync this device first. ' +
  'If your sync account was recreated, push once with northkeep share push --reset-order.';

/**
 * The push body's ADR 0063 D5 claim: `vault: { server, version }` and an
 * optional `reset: true`. No `vault` is an old client's push. Anything else
 * malformed is null, and the route answers 400.
 */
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
  /**
   * Override CONNECTOR_TOMBSTONE_ENFORCE (tests). Production omits this so
   * the route reads the env at request time. Default remains off.
   */
  tombstoneEnforce?: boolean;
  /**
   * Test seam: awaited between the pending-rows read and the tombstone read in
   * GET /client/pending, so a test can interleave real route calls and prove the
   * order (ADR 0050 Decision 3). Production omits it.
   */
  betweenPendingReads?: () => Promise<void>;
  /** Override the ADR 0061 maintenance flags (tests). Production reads the env. */
  maintenance?: MaintenanceConfig;
  /** Where the maintenance line goes (tests). Default console.log. */
  maintenanceLog?: (line: string) => void;
  /** Fix the client-secret binding key (tests simulating two processes). */
  clientSecretBinder?: ClientSecretBinder;
  /** Accounts whose hosted data was deleted (ADR 0107). Absent with in-memory storage. */
  closed?: ClosedAccounts;
  /** Override Client ID Metadata Document lookup (tests). Production fetches. */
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

  // ---- KEK pepper (ADR 0020 crypto review) -------------------------------
  // Every KEK folds in a secret held OUTSIDE the database, so no key is
  // derivable from DB state alone (this is what defends the ~40-bit pairing
  // code). FAIL CLOSED in production: a real (Neon) database with no configured
  // pepper refuses to start. InMemory storage (dev/test) falls back to the
  // fixed, non-secret DEV pepper so local runs need no config.
  const { current: kekPepper, previous: previousKekPepper } = resolveKekPeppers(storage);

  // Legacy plaintext passthrough (rows without the nkc1: envelope) is
  // self-host-only: without this explicit opt-in, a non-encrypted row is never
  // served or synced (belt-and-suspenders against a DB-writer injecting chosen
  // plaintext "memories"). The hosted deploy does NOT set this.
  const allowLegacyPlaintext = process.env.NORTHKEEP_CONNECTOR_ALLOW_LEGACY_PLAINTEXT === '1';

  /** CONNECTOR_TOMBSTONE_ENFORCE, parsed at request time (tests may override). */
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

  // ---- billing gate (C3) -------------------------------------------------
  // Gate OFF only with NORTHKEEP_CONNECTOR_OPEN=1 and no gate env (self-host,
  // tests). Gate ON ⇒ allow an allowlisted account free, or one carrying a live
  // entitlement grace window; otherwise 402 on the gated routes.
  const gate = connectorGateFromEnv(process.env);

  /** Stamp a grace window when the desktop forwards a valid X-NB-Entitlement. */
  async function stampEntitlement(req: Request, accountHash: string): Promise<void> {
    if (!gate.entitlementSecret) return;
    const raw = req.headers['x-nb-entitlement'];
    const token = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw[0] : null;
    if (!token) return;
    const claims = verifyEntitlement(gate.entitlementSecret, token);
    if (!claims || typeof claims.nonce !== 'string' || claims.nonce.length === 0) return;
    const now = Date.now();
    try {
      // ADR 0081: an attestation entitles only the first account presenting it.
      const expiresAt = claims.exp * 1000 + ENTITLEMENT_NONCE_WINDOW_MS;
      if (!(await storage.bindEntitlementNonce(sha256hex(claims.nonce), accountHash, expiresAt, now))) return;
      await storage.setEntitledUntil(accountHash, now + ENTITLEMENT_GRACE_MS);
    } catch {
      // A fault in the nonce table must not fail the push: fall through to the
      // account's existing grace window.
      return;
    }
  }

  /** True if the account may use the gated routes. */
  async function isEntitled(accountHash: string): Promise<boolean> {
    if (!gate.on) return true;
    if (gate.allowlist?.has(accountHash)) return true;
    if (gate.entitlementSecret) {
      const until = await storage.getEntitledUntil(accountHash);
      if (until !== null && until > Date.now()) return true;
    }
    return false;
  }

  function deny402(res: Response): void {
    res.status(402).json({
      error: 'An active NorthKeep subscription is required to use the connector.',
      subscribe: true,
    });
  }

  // ---- ADR 0020: per-account DEK, resolved from the connector token ------
  /**
   * The account's DEK, unwrapped with a KEK derived from the PRESENTED
   * connector token (which the server holds only for this request). First use
   * creates the DEK: generate → wrap → race-safe COALESCE write — and then
   * unwrap whatever the storage RETURNED, because a concurrent first-writer may
   * have won and its wrap (made from the same token, so the same KEK) is the
   * truth. Throws ConnectorCryptoError if a stored wrap will not open.
   */
  async function resolveAccountDek(accountHash: string, connToken: string): Promise<Uint8Array> {
    const connKek = await deriveKek(KEK_LABEL_CONNECTOR_TOKEN, connToken, kekPepper);
    const existing = await storage.getAccountDekWrap(accountHash);
    if (existing) {
      const { dek, usedPrevious } = await unwrapDekRotating(
        existing, KEK_LABEL_CONNECTOR_TOKEN, connToken, kekPepper, previousKekPepper,
      );
      // Re-lock under the current pepper so the previous one can be retired.
      if (usedPrevious) await storage.replaceAccountDekWrap(accountHash, existing, await wrapDek(dek, connKek));
      return dek;
    }
    const candidate = await wrapDek(await generateDek(), connKek);
    const winner = await storage.ensureAccountDekWrap(accountHash, candidate);
    // During a rolling deploy an instance still on the previous pepper may win the race.
    return (await unwrapDekRotating(winner, KEK_LABEL_CONNECTOR_TOKEN, connToken, kekPepper, previousKekPepper)).dek;
  }

  /**
   * The server cannot unwrap this account's key material with the presented
   * credential. The desktop client heals this by re-pushing the shared scopes
   * (the vault is the source of truth); see connector-client.ts.
   */
  function deny409(res: Response): void {
    res.status(409).json({
      error: 'reencrypt_required',
      message: 'Stored data cannot be decrypted for this account. Re-push your shared scopes from NorthKeep.',
    });
  }

  const app = express();
  app.disable('x-powered-by');

  // ---- ADR 0061 maintenance: once per process, only on explicit flags ----
  // Awaited before the first request is handled; a failure is logged and
  // retried on the next request, never surfaced to the caller.
  const maintenanceCfg = opts.maintenance ?? maintenanceConfigFromEnv(process.env);
  let maintenanceDone: Promise<void> | null = null;
  app.use(async (req: Request, _res: Response, next: NextFunction) => {
    // The health page stays storage-free (ADR 0063 rollout step 3 curls it);
    // maintenance runs on the next real request instead.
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

  // ---- rate limiting (headers/IP only; NEVER reads the body) -------------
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

  // ---- ADR 0107: deleted accounts ----------------------------------------
  // Erase what is due, then refuse a closed account before anything else reads
  // or writes for it. An AI app's token is checked by the provider instead. A
  // check that cannot run goes to the error handler, so the request is refused.
  const { closed } = opts;
  if (closed) {
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method === 'GET' && req.path === '/') return next();
      void (async () => {
        await closed.look();
        const accountHash = bearerAccount(req);
        if (accountHash && !/^\/(mcp|client\/account)\/?$/i.test(req.path) && (await closed.isClosed(accountHash))) {
          res.status(403).json({ error: 'The shared data for this vault was deleted.', deleted: true });
          return;
        }
        next();
      })().catch(next);
    });

    app.get('/client/account', asyncRoute(async (req: Request, res: Response) => {
      const accountHash = bearerAccount(req);
      if (!accountHash) {
        res.status(401).json({ error: 'Missing or malformed bearer connector token.' });
        return;
      }
      res.set('Cache-Control', 'no-store').json(await closed.status(accountHash));
    }));

    // ?waiting=<n> is the number of undelivered saves the person was shown, and
    // ?waiting=any means erase whatever is there. So a save that lands while
    // they read can ask one more question and can never block the deletion.
    app.delete('/client/account', asyncRoute(async (req: Request, res: Response) => {
      const token = bearerToken(req);
      if (!token) {
        res.status(401).json({ error: 'Missing or malformed bearer connector token.' });
        return;
      }
      if (token === OLD_PROBE_TOKEN) {
        res.status(403).json({ error: 'This account cannot be closed.' });
        return;
      }
      const accountHash = sha256hex(token);
      const before = await closed.status(accountHash);
      const shown = typeof req.query.waiting === 'string' && /^\d{1,9}$/.test(req.query.waiting) ? Number(req.query.waiting) : 0;
      if (before.state === 'open' && req.query.waiting !== 'any' && waitingTotal(before.waiting) > shown) {
        res.status(409).json({ error: 'More saves are waiting than were shown.', waiting: before.waiting });
        return;
      }
      await closed.close(accountHash);
      res.set('Cache-Control', 'no-store').json(await closed.status(accountHash));
    }));
  }

  // ---- CORS for the ChatGPT connect flow (C4) ---------------------------
  // Runs before the SDK router so a preflight to /register|/token|/revoke and a
  // browser GET of the discovery docs get the right headers (and OPTIONS is
  // answered here, not 404'd by a route that only handles GET/POST).
  //  - /.well-known/* : public, unauthenticated RFC 8414/9728 discovery docs.
  //    They carry no secrets and are meant to be world-readable, so any origin
  //    may read them (Access-Control-Allow-Origin: *).
  //  - /register,/token,/revoke : reflected ONLY for the known ChatGPT web
  //    origins; unknown origins get no ACAO and the browser blocks the response.
  // No Allow-Credentials anywhere. Bearer routes (/mcp, /client/*) are NOT here:
  // /mcp keeps its own permissive reflect (below) because CORS never guards a
  // bearer endpoint — whoever holds the token already wins — and /client/* is a
  // desktop-to-server call with no browser origin to satisfy.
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

  // ---- ADR 0061: /token and /revoke limiter, then our client-secret check --
  // Both run after CORS (a ChatGPT origin can read our 400/429) and before the
  // SDK router. The limiter comes first so no storage read is unthrottled.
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

  // Discovery follows the request host when it is an accepted origin, so
  // mcp.northkeep.ai and the legacy Vercel host each advertise themselves.
  // These routes are registered before the SDK router, which would otherwise
  // answer with the single PUBLIC_URL issuer.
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

  // ---- SDK OAuth authorization server (mounted at root) ------------------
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

  // ---- pairing bridge: POST /pair/start ---------------------------------
  // Bearer connector_token -> account -> single-use pairing code (10-min TTL,
  // stored hashed). The desktop calls this; the code is shown to the user.
  app.post('/pair/start', express.json({ limit: '4kb' }), asyncRoute(async (req: Request, res: Response) => {
    const auth = req.headers['authorization'];
    const token = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (!token || token.length < 16) {
      res.status(401).json({ error: 'Missing or malformed bearer connector token.' });
      return;
    }
    const accountHash = sha256hex(token);
    await stampEntitlement(req, accountHash);
    if (!(await isEntitled(accountHash))) {
      deny402(res);
      return;
    }
    // After the gate (ADR 0061): a 402'd request never creates an account row.
    await storage.upsertAccount(accountHash);
    // ADR 0020 chain of custody: unwrap (or first-create) the account DEK with
    // the connector-token KEK, then re-wrap it under a KEK derived from the
    // pairing code so /consent can carry custody forward. The DB row gets only
    // the wrap; the code itself is stored sha256-only as before.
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
    await storage.putPairingCode(sha256hex(code), accountHash, expiresAt, pairWrap);
    res.status(200).json({
      pairing_code: code,
      expires_in: Math.floor(PAIRING_TTL_MS / 1000),
      expires_at: new Date(expiresAt).toISOString(),
    });
  }));

  // ---- operator-only reviewer seed: POST /operator/reviewer-seed ----------
  // Runs the reviewer seed here because only this deployment holds the KEK
  // pepper. The route exists only while NORTHKEEP_REVIEWER_SEED_SECRET is set;
  // unset means 404. The seed itself refuses any account holding real rows.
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

  // ---- consent submission: POST /consent --------------------------------
  // Re-validate the client + redirect_uri (an unregistered redirect_uri here
  // would be an open redirect), verify the pairing code (single-use, unexpired),
  // then mint the account-bound authorization code and redirect to the client.
  app.post('/consent', express.urlencoded({ extended: false, limit: '8kb' }), asyncRoute(async (req: Request, res: Response) => {
    const body = req.body as Record<string, string | undefined>;
    // Every field this route reads must be one plain string with no control
    // character, checked before any storage call, so a NUL cannot 500 after
    // the pairing code is spent (ADR 0061 code recheck note 4).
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
      rerenderError('That does not look like a valid pairing code. Enter the 8-character code from NorthKeep.');
      return;
    }
    const consumed = await storage.consumePairingCode(sha256hex(pairingCode));
    if (!consumed || (await closed?.isClosed(consumed.accountHash))) {
      rerenderError('That pairing code is wrong, already used, or expired. Generate a fresh one in NorthKeep.');
      return;
    }
    const accountHash = consumed.accountHash;
    // Custody hand-off (ADR 0020): the pairing-code KEK unwraps the DEK the
    // /pair/start leg wrapped; mintAuthorizationCode re-wraps it for the code.
    let dek: Uint8Array;
    try {
      ({ dek } = await unwrapDekRotating(
        consumed.dekWrap, KEK_LABEL_PAIRING_CODE, pairingCode, kekPepper, previousKekPepper,
      ));
    } catch (err) {
      if (err instanceof ConnectorCryptoError) {
        rerenderError('That pairing code could not unlock this account. Generate a fresh one in NorthKeep.');
        return;
      }
      throw err;
    }

    let code: string;
    try {
      code = await provider.mintAuthorizationCode({ clientId, accountHash, codeChallenge, redirectUri, resource, dek });
    } catch (err) {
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

  // ---- MCP endpoint: bearer-protected, stateless streamable HTTP ---------
  const bearer: express.RequestHandler = (req, res, next) => {
    const metadataUrl = getOAuthProtectedResourceMetadataUrl(new URL(resourceForOrigin(originFor(req))));
    return requireBearerAuth({ verifier: provider, requiredScopes: ['mcp'], resourceMetadataUrl: metadataUrl })(req, res, next);
  };

  // Minimal CORS so browser-based clients (ChatGPT web, C4) can read the 401
  // challenge and call /mcp. No dependency — set the headers directly.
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
    if (!(await isEntitled(accountHash))) {
      res.status(402).json({
        jsonrpc: '2.0',
        error: { code: -32002, message: 'An active NorthKeep subscription is required to use the connector.' },
        id: null,
      });
      return;
    }
    // ADR 0020: unwrap the account DEK with a KEK derived from the PRESENTED
    // access token (surfaced by verifyAccessToken alongside the row's wrap —
    // no second read). A token row without a working wrap (pre-0020, or state
    // restored across a key wipe) cannot decrypt anything: fail closed with 401
    // so the client re-authorizes and picks up a fresh custody chain.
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
    // ADR 0085 D1: looked up only when a save is stamped. A client registered
    // by metadata URL may be fetched again on a cold instance (cached 10 minutes).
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
      // Log only the message, never the raw error object: this is the one hot
      // path that touches memory content, and content-free logs are a hard
      // guarantee (invariant #5 / ADR 0019).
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

  // ---- client push endpoints (C2) ---------------------------------------
  // Bearer connector_token -> sha256 -> account_hash (upsert), exactly like
  // /pair/start. The desktop pushes ONLY the scopes the user marked Shared.

  // GET /client/manifest -> [{ entry_id, entry_hash, scope, pending }] so the
  // client can diff. Content-free (no `content`, no `type`), still
  // account-scoped. `pending` (ADR 0063 D5) marks an undelivered cloud write,
  // which a push never removes, so automatic push can compare the rest.
  app.get('/client/manifest', asyncRoute(async (req: Request, res: Response) => {
    const accountHash = bearerAccount(req);
    if (!accountHash) {
      res.status(401).json({ error: 'Missing or malformed bearer connector token.' });
      return;
    }
    await stampEntitlement(req, accountHash);
    if (!(await isEntitled(accountHash))) {
      deny402(res);
      return;
    }
    await storage.upsertAccount(accountHash);
    const entries = await storage.listEntries(accountHash);
    res.status(200).json({
      entries: entries.map((e) => ({ entry_id: e.entryId, entry_hash: e.entryHash ?? '', scope: e.scope, pending: e.pending === true })),
      // ADR 0063 D5: automatic push stays paused unless unshares are enforced.
      tombstone_enforce: tombstoneEnforce(),
    });
  }));

  // PUT /client/entries -> "make these scopes match". Body:
  //   { scopes: string[], entries: [{ entry_id, entry_hash, scope, type, content }] }
  // Upserts the provided rows and deletes any server row in `scopes` not present,
  // so a forgotten/removed vault entry disappears server-side.
  app.put('/client/entries', express.json({ limit: CLIENT_BODY_LIMIT }), asyncRoute(async (req: Request, res: Response) => {
    const connToken = bearerToken(req);
    const accountHash = connToken ? sha256hex(connToken) : null;
    if (!connToken || !accountHash) {
      res.status(401).json({ error: 'Missing or malformed bearer connector token.' });
      return;
    }
    if (putBodyHasNul(req.body)) {
      res.status(400).json({ error: 'A name or id contains a character the connector cannot store (U+0000).' });
      return;
    }
    await stampEntitlement(req, accountHash);
    if (!(await isEntitled(accountHash))) {
      deny402(res);
      return;
    }
    await storage.upsertAccount(accountHash);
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
    // ADR 0092: a push without `answers` changes nothing, so an older Mac cannot wipe the set.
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
      // Project scopes and Living Pages share the 64 KB per-entry document cap (ADR 0101 KS-1).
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
    // ADR 0020: every row lands as ciphertext.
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
      // The flags ride inside the ciphertext only (ADR 0084 D6 / ADR 0101), never as stored columns.
      entries.map(async ({ confirmed, archive, chat, page, ...e }) => ({
        ...e,
        type: '',
        content: await encryptRow({ accountHash, type: e.type, content: e.content, confirmed, archive, chat, page }, dek),
      })),
    );
    // ADR 0099 D3: before this push can clear a tombstone, so a re-share never brings an old report back.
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
    // ADR 0050 Decision 3: always attempt the accepting path so a deliberate
    // re-share clears the tombstone in both flag states. Only the 412 refusal
    // is behind the flag; with it off a conflict falls back to a plain replace
    // and leaves the tombstone standing. ADR 0063 D5: both paths apply the
    // vault-order guard first and refuse an older push with 428.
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

  // DELETE /client/scope/:scope -> unshare. Gate: bearer ownership of the
  // connector token only, never the entitlement (ADR 0061 Decision 1): it only
  // deletes the caller's rows, records that deletion, and returns a count.
  app.delete('/client/scope/:scope', asyncRoute(async (req: Request, res: Response) => {
    const accountHash = bearerAccount(req);
    if (!accountHash) {
      res.status(401).json({ error: 'Missing or malformed bearer connector token.' });
      return;
    }
    const scope = req.params.scope ?? '';
    if (!scope) {
      res.status(400).json({ error: 'Provide a scope to unshare.' });
      return;
    }
    // Refused before any storage call, paid or lapsed (ADR 0061 F2).
    if (hasNul(scope)) {
      res.status(400).json({ error: 'A name or id contains a character the connector cannot store (U+0000).' });
      return;
    }
    await stampEntitlement(req, accountHash);
    const paid = await isEntitled(accountHash);
    if (paid) {
      await storage.upsertAccount(accountHash);
    } else if (!(await storage.hasAccount(accountHash))) {
      // Unknown token: nothing of theirs is stored, and nothing is written.
      res.status(200).json({ ok: true, scope, deleted: 0 });
      return;
    }
    const { deleted, newTombstones } = await storage.unshareScope(accountHash, scope, { paid });
    // Lapsed path: audit only real changes, so a repeated no-op adds no row.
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

  // ---- write-back down-sync (C3) ----------------------------------------
  // GET /client/pending -> the connector-born memories not yet pulled into the
  // vault, plus the queued forgets. Content-bearing but account-scoped; the
  // desktop applies these to the OPEN vault then acks.
  //
  // ADR 0063: a client that does not send ?v=2 (0.22.x desktop, phone builds
  // before the guardrails) applies a project document blind, so it never gets
  // one: pending working rows in project scopes are withheld from it. With
  // ?v=2 every entry carries base_revision (absent for a legacy row) and
  // stale, which is true for a project document D2 would not serve.
  // ADR 0085 D4: ?v=3 is v2 plus `replaces`, the queued cloud replaces. Only a
  // client that confirms them asks for v3, so the phone and older builds never
  // see, apply or ack one.
  app.get('/client/pending', asyncRoute(async (req: Request, res: Response) => {
    const connToken = bearerToken(req);
    const accountHash = connToken ? sha256hex(connToken) : null;
    if (!connToken || !accountHash) {
      res.status(401).json({ error: 'Missing or malformed bearer connector token.' });
      return;
    }
    const version = typeof req.query.v === 'string' && /^[0-9]{1,3}$/.test(req.query.v) ? Number(req.query.v) : 1;
    const v2 = version >= 2;
    await stampEntitlement(req, accountHash);
    if (!(await isEntitled(accountHash))) {
      deny402(res);
      return;
    }
    await storage.upsertAccount(accountHash);
    // Order is load-bearing (ADR 0050 Decision 3). A re-share deletes the
    // tombstone before the app can write, so a tombstone read that FOLLOWS the
    // pending read can never name a row written after that re-share.
    // Sequential awaits, never Promise.all.
    const pending = await storage.listPendingEntries(accountHash);
    await opts.betweenPendingReads?.();
    const tombstonedScopes = new Set((await storage.listTombstones(accountHash)).map((t) => t.scope));
    const forgets = await storage.listPendingForgets(accountHash);
    const queuedReplaces = version >= 3 ? await storage.listPendingReplaces(accountHash) : [];
    // Unshare deletes every row in the scope, so a pending row still sitting in
    // a tombstoned one was written after the revoke: withhold it and drain it.
    const purged = pending.filter((e) => tombstonedScopes.has(e.scope));
    if (purged.length > 0) await storage.discardPending(accountHash, purged.map((e) => e.entryId));
    const live = pending.filter((e) => !tombstonedScopes.has(e.scope));
    // A pending row that already has a queued forget must NEVER be delivered as a
    // fresh entry — otherwise a forgotten-before-delivery memory would land in the
    // vault. It still rides in `forgets` so the server row is drained.
    const forgottenSet = new Set(forgets);
    // Legacy gate (ADR 0020 crypto review): a non-encrypted row is served/synced
    // ONLY when self-host opted in. On the hosted deploy it is silently dropped,
    // so a DB-writer cannot inject a chosen-plaintext memory into a vault.
    const openable = (e: SharedEntry): boolean => isEncryptedRow(e.content) || allowLegacyPlaintext;
    const deliverable = live.filter((e) => !forgottenSet.has(e.entryId) && openable(e));
    // ADR 0020: decrypt each connector-born row for the desktop with the DEK
    // resolved from the presented connector token. A row that will not open is
    // a 409 — the client tells the user to re-push (vault is the source of truth).
    const isDocument = (e: SharedEntry): boolean => e.type === 'working' && (parseProjectSlug(e.scope) !== null || e.page !== undefined);
    let entriesOut: Array<Record<string, unknown>>;
    try {
      let dek: Promise<Uint8Array> | null = null;
      const open = async (e: SharedEntry): Promise<SharedEntry & { app?: string }> => {
        if (!isEncryptedRow(e.content)) return e; // only reached when allowLegacyPlaintext is on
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
      // ADR 0101 §6.1: pre-v6 clients (older Macs, additive phones) must never pull Living Pages as plain memories.
      if (version < 6) {
        opened = opened.filter((e) => e.page === undefined);
      }
      // ADR 0093: a device that takes no cleanups in would fold a save into the old memory a cleanup takes away, so the Mac takes it.
      if (version < 5 && opened.length > 0) {
        const scopes = new Set(opened.map((e) => e.scope));
        const others = (await storage.listEntries(accountHash)).filter((e) => e.pending !== true && scopes.has(e.scope) && openable(e));
        const answers = (await storage.readReports(accountHash)).records.filter((a) => a.origin === 'tidy');
        dek ??= answers.length > 0 ? resolveAccountDek(accountHash, connToken) : null;
        const key = dek === null ? null : await dek;
        const records = key === null ? [] : await openTidies(answers, (content) => decryptAnswer(content, accountHash, key));
        // A pushed row that will not open matches no save; it must not stop the pull.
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
    // ADR 0092: ?v=4 adds the Cloud answers waiting for a device. Only a device that takes them in asks for v4.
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
            // The device compares these with its own words for the two ids.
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
    // ADR 0093: ?v=5 adds the cleanups waiting for a Mac; dropped only by an ack or when dead.
    let tidiesOut: Array<Record<string, unknown>> | null = null;
    if (version >= 5) {
      tidiesOut = [];
      const dead: { answerId: string; content: string }[] = [];
      for (const { id, plain, content } of waitingTidies) {
        // A forget asked since ends the cleanup, as Cloud apps were already shown.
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
    // Last, because an unshare takes its replaces out of the queue: one that lands during any read above is seen when the queue is read again here.
    let replacesOut: Array<{ replace_id: string; scope: string; old_id: string; new_id: string }> | null = null;
    if (version >= 3) {
      // ADR 0085 D4: an entry whose old or new memory is gone (edited or
      // forgotten on a device, then pushed; or discarded) is dropped, and the
      // new memory stays an ordinary addition. One that waits on a forget is
      // kept but not sent, since the user may still decline the forget.
      const rowScopes = new Map((await storage.listEntries(accountHash)).map((e) => [e.entryId, e.scope]));
      // Tombstones are read after the queue (ADR 0050 Decision 3's rule): tombstonedScopes is older and can name a collection re-shared before the replace was queued.
      const unshared = new Set((await storage.listTombstones(accountHash)).map((t) => t.scope));
      const alive = (id: string, scope: string): boolean => rowScopes.get(id) === scope && !unshared.has(scope);
      // Another device's ack can rename ids between these reads; an entry whose ids moved is left for the next read, never dropped.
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

  // POST /client/ack -> the desktop reports what it applied. Body:
  //   { acked: [{ server_id, local_entry_id }], forgets: [entry_id], replaces: [replace_id], keep_forgets: [entry_id] }
  // Per acked: remap the connector row's id -> the vault-local id and clear
  // pending (so the next push rehashes it as a normal row). Per forget: delete
  // the queue row AND the shared_entries row. Per keep_forgets (ADR 0095 D4):
  // delete only the queue row, so the memory shows to cloud apps again.
  app.post('/client/ack', express.json({ limit: CLIENT_BODY_LIMIT }), asyncRoute(async (req: Request, res: Response) => {
    const accountHash = bearerAccount(req);
    if (!accountHash) {
      res.status(401).json({ error: 'Missing or malformed bearer connector token.' });
      return;
    }
    if (ackBodyHasNul(req.body)) {
      res.status(400).json({ error: 'A name or id contains a character the connector cannot store (U+0000).' });
      return;
    }
    await stampEntitlement(req, accountHash);
    if (!(await isEntitled(accountHash))) {
      deny402(res);
      return;
    }
    await storage.upsertAccount(accountHash);
    const body = req.body as { acked?: unknown; forgets?: unknown; replaces?: unknown; keep_forgets?: unknown; answers?: unknown; tidies?: unknown };
    const acked = Array.isArray(body.acked) ? body.acked : [];
    // ADR 0092: Cloud answers a v4 device took into its vault, by answer_id.
    const answerAcks = Array.isArray(body.answers) ? body.answers.filter((r): r is string => typeof r === 'string') : [];
    // ADR 0093: cleanups a v5 Mac settled, by record_id.
    const tidyAcks = Array.isArray(body.tidies) ? body.tidies.filter((r): r is string => typeof r === 'string') : [];
    const forgets = Array.isArray(body.forgets) ? body.forgets : [];
    // ADR 0085 D4: queue entries a v3 device applied or found dead, by replace_id.
    const replaceAcks = Array.isArray(body.replaces) ? body.replaces.filter((r): r is string => typeof r === 'string') : [];
    const keepForgets = Array.isArray(body.keep_forgets) ? body.keep_forgets.filter((r): r is string => typeof r === 'string') : [];
    // One id cannot be both forgotten and kept: refuse rather than let the order decide.
    if (keepForgets.some((id) => forgets.includes(id))) {
      res.status(400).json({ error: 'The same id is in forgets and keep_forgets.' });
      return;
    }
    // Cap the batch: each item is a multi-statement Neon transaction run in a
    // sequential loop, so an unbounded array would amplify one authed request
    // into tens of thousands of serial round-trips (pool exhaustion / timeout).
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
    // After the renames above, which never touch replace_id.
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
    // `kept` is how a device knows this connector understands keep_forgets: an older one omits it.
    res.status(200).json({ ok: true, acked: ackedCount, forgotten: forgottenCount, replaces: replacedCount, kept: keptCount, answers: answeredCount, tidies: tidiedCount });
  }));

  // POST /client/discard -> ADR 0063: delete exactly these pending rows by id
  // (keep mine, and the dedupe of a stale or legacy row whose text the device
  // already has). Body: { server_ids: string[] }. Gate: the connector token's
  // account and the entitlement, like /client/ack; it can only delete the
  // caller's own pending rows, never a pushed one.
  app.post('/client/discard', express.json({ limit: CLIENT_BODY_LIMIT }), asyncRoute(async (req: Request, res: Response) => {
    const accountHash = bearerAccount(req);
    if (!accountHash) {
      res.status(401).json({ error: 'Missing or malformed bearer connector token.' });
      return;
    }
    const raw = (req.body as { server_ids?: unknown } | undefined)?.server_ids;
    if (!Array.isArray(raw) || !raw.every((id) => typeof id === 'string')) {
      res.status(400).json({ error: 'Provide a server_ids array of strings.' });
      return;
    }
    if (raw.some(hasNul)) {
      res.status(400).json({ error: 'A name or id contains a character the connector cannot store (U+0000).' });
      return;
    }
    await stampEntitlement(req, accountHash);
    if (!(await isEntitled(accountHash))) {
      deny402(res);
      return;
    }
    await storage.upsertAccount(accountHash);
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

  // (Removed: the env-gated POST /debug/seed test helper. It trusted a
  // caller-supplied account_hash from the body with no OAuth or entitlement
  // check — a latent cross-account memory-poisoning write if the env flag were
  // ever set in production. Real seeding goes through the authenticated C2 push
  // (PUT /client/entries); the e2e seeds via the storage method directly.)

  // ---- health page ------------------------------------------------------
  // Reads no storage: the tombstone line reports the parsed flag (ADR 0063
  // rollout step 3), so a variable set to 0 shows "off".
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

  // Last stop for any route error (ADR 0061 F2): a status, never a stack, and
  // a log line with the message only (a driver error can carry query params,
  // which include the account hash).
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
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

/**
 * Resolve the KEK pepper at construction (ADR 0020). Fail CLOSED by ALLOWLIST:
 * ONLY the in-memory dev/test store may run without a real pepper. Every other
 * storage (Neon today, or any future real DB or proxy wrapper) MUST supply a
 * valid CONNECTOR_KEK_PEPPER held outside the DB, or the server refuses to boot,
 * so nobody can quietly wire a new backend that silently falls back to the
 * public DEV pepper and re-opens the DB-alone break. InMemory uses the
 * configured pepper if present, else the fixed non-secret DEV pepper.
 * `parseKekPepper` throws if the env value is present but out of range.
 */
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

/**
 * Pepper rotation: when CONNECTOR_KEK_PEPPER_NEXT is set it becomes the
 * current pepper and CONNECTOR_KEK_PEPPER the previous one, so an operator
 * only adds a variable and never has to read the old, unreadable value.
 * A malformed NEXT refuses to boot, like a malformed current pepper.
 */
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

/**
 * The raw Bearer connector token for a /client/* or /pair request, or null for
 * a missing/too-short token. Content routes need the PLAINTEXT token to derive
 * the connector-token KEK (ADR 0020); it is never stored, only hashed.
 */
function bearerToken(req: Request): string | null {
  const auth = req.headers['authorization'];
  const token = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token || token.length < 16) return null;
  return token;
}

/**
 * The account hash for a /client/* request: sha256 of the Bearer connector
 * token, mirroring /pair/start. Returns null for a missing/too-short token.
 */
function bearerAccount(req: Request): string | null {
  const token = bearerToken(req);
  return token ? sha256hex(token) : null;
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

/** Any scope, id or hash in a push body that storage could not hold. */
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

/** Any id in an ack body that storage could not hold. */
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
