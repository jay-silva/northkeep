#!/usr/bin/env node
import { createHash } from 'node:crypto';
import http from 'node:http';
import { handleSync, parseAllowlist, type SyncRequest } from './handler.js';
import { ipRateLimitKey } from './generated/ip-key.js';
import { capFromEnv, SINGLE_REQUEST_MAX } from './parts.js';
import { createRateLimiter, rateLimitFromEnv, type RateLimiter } from './rate-limit.js';
import { AppleSignatureError, type AppleBilling } from './apple-billing.js';
import {
  AlreadySubscribedError,
  createCheckout,
  WebhookSignatureError,
  createPortal,
  handleWebhook,
  stripeMayBill,
  stripePaid,
  subscriptionActive,
  type BillingDeps,
} from './billing.js';
import {
  entitlementNonce,
  entitlementNonceKeyFromEnv,
  entitlementSecretFromEnv,
  signEntitlement,
} from './entitlement.js';
import { OLD_PROBE_TOKEN, type ClosedAccounts } from './closed-accounts.js';
import type { Storage } from './storage.js';

/**
 * A plain node:http wrapper around the sync + billing handlers — used for
 * self-hosting, local dev, and the e2e harness (which injects InMemoryStorage
 * and a fake Stripe gateway). Production on Vercel uses the same code via the
 * listening entry in `index.ts`. No web framework (repo convention).
 *
 * `billing` is null when Stripe isn't configured (self-host); then the billing
 * routes are absent and only the allowlist gates, or NORTHKEEP_SYNC_OPEN=1.
 */

/** Per-account request cap per 5-minute window (per warm instance). A 32 MiB
 * push every 30 s is 130 requests (ADR 0078 D2). */
const RATE_LIMIT_DEFAULT = 300;
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
/** The per-IP ceiling is a multiple of the account cap (several accounts can
 * legitimately share a NAT), but it must exist: keying by token alone is
 * bypassable by rotating random bearer tokens, one per request. */
const IP_LIMIT_MULTIPLIER = 4;

export function createSyncServer(
  storage: Storage,
  billing: BillingDeps | null = null,
  closed: ClosedAccounts | null = null,
): http.Server {
  const parsedAllowlist = parseAllowlist(process.env.NORTHKEEP_SYNC_ALLOWED_TOKEN_HASHES);
  // No allowlist and no billing is an open server only when the operator says so;
  // otherwise a dropped env var would make paid sync free (review F2). Empty set ⇒ 403.
  const explicitlyOpen = process.env.NORTHKEEP_SYNC_OPEN === '1';
  const allowedTokenHashes =
    parsedAllowlist ?? (billing === null && !explicitlyOpen ? new Set<string>() : null);
  // The connector entitlement bridge (ADR 0019 C3): when this secret is set, the
  // sync server will mint anonymous "active subscriber" attestations the desktop
  // forwards to the connector. Unset ⇒ the endpoint 404s (self-host / no bridge).
  const entitlementSecret = entitlementSecretFromEnv();
  const entitlementNonceKey = entitlementNonceKeyFromEnv(process.env, entitlementSecret);
  const capBytes = capFromEnv(process.env.NORTHKEEP_SYNC_MAX_BYTES);
  const rateLimit = rateLimitFromEnv(process.env.NORTHKEEP_SYNC_RATE_LIMIT, RATE_LIMIT_DEFAULT);
  const limiter: RateLimiter | null =
    rateLimit === null ? null : createRateLimiter({ limit: rateLimit, windowMs: RATE_LIMIT_WINDOW_MS });
  const ipLimiter: RateLimiter | null =
    rateLimit === null
      ? null
      : createRateLimiter({ limit: rateLimit * IP_LIMIT_MULTIPLIER, windowMs: RATE_LIMIT_WINDOW_MS });
  return http.createServer((req, res) => {
    void handle(req, res).catch(() => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal error' }));
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    const auth = req.headers['authorization'];
    const token = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : null;

    // Throttle EVERY path before reading the body or touching storage/Stripe.
    // Two gates: a per-IP ceiling (rotating random tokens can't mint fresh
    // keys past it, and it caps an unauthenticated webhook flood), plus the
    // tighter per-account window when a token is presented. No path carve-out:
    // scoping this to /api/ left non-API paths as an unthrottled bypass
    // (adversarial review H1).
    if (limiter && ipLimiter) {
      let retryAfter = ipLimiter.check(`ip:${ipRateLimitKey(clientIp(req))}`);
      if (retryAfter === null && token) {
        const accountKey = createHash('sha256').update(token, 'utf8').digest('hex');
        retryAfter = limiter.check(accountKey);
      }
      if (retryAfter !== null) {
        // 'connection: close' makes Node drop the socket after the response
        // flushes, so a PUT body still streaming in is discarded, not read.
        res.writeHead(429, {
          'content-type': 'application/json',
          'retry-after': String(retryAfter),
          'cache-control': 'no-store',
          connection: 'close',
        });
        res.end(JSON.stringify({ error: 'Too many requests. Slow down and retry.' }));
        return;
      }
    }

    // ADR 0107: erase what is due, then refuse a closed account before anything
    // else reads or writes for it. A check that cannot run throws, which is a 500.
    if (closed) {
      await closed.look();
      if (token && token.length >= 16) {
        const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex');
        if (url.pathname === '/api/account' && (method === 'GET' || method === 'DELETE')) {
          const allowed = method === 'GET' || token !== OLD_PROBE_TOKEN;
          if (method === 'DELETE' && allowed) await closed.close(tokenHash);
          res.writeHead(allowed ? 200 : 403, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          res.end(JSON.stringify(allowed ? await closed.status(tokenHash) : { error: 'This account cannot be closed.' }));
          return;
        }
        const billingRoute =
          (method === 'GET' && url.pathname === '/api/subscription') || (method === 'POST' && url.pathname === '/api/portal');
        if (!billingRoute && (await closed.isClosed(tokenHash))) {
          res.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
          res.end(JSON.stringify({ error: 'The hosted data for this vault was deleted.', deleted: true }));
          return;
        }
      }
    }

    const body = method === 'PUT' || method === 'POST' ? await readBody(req) : null;

    // Static Checkout redirect pages (Stripe returns the browser here).
    if (method === 'GET' && (url.pathname === '/billing/success' || url.pathname === '/billing/cancel')) {
      const ok = url.pathname === '/billing/success';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(
        `<!doctype html><meta charset=utf-8><title>NorthKeep</title>` +
          `<body style="font-family:system-ui;max-width:32rem;margin:15vh auto;padding:0 1.5rem;text-align:center;color:#24221c;background:#f6f4ef">` +
          `<h1 style="font-weight:600">${ok ? 'You’re subscribed.' : 'Checkout canceled.'}</h1>` +
          `<p style="color:#8a8477">${ok ? 'Your vault can now sync. Return to NorthKeep and push.' : 'No charge was made. You can subscribe anytime from the Sync tab.'}</p>` +
          `<p style="color:#8a8477">You can close this tab.</p></body>`,
      );
      return;
    }

    if (method === 'GET' && url.pathname === '/billing/apple') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(
        `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><title>NorthKeep</title>` +
          `<body style="font-family:system-ui;max-width:32rem;margin:15vh auto;padding:0 1.5rem;text-align:center;color:#24221c;background:#f6f4ef">` +
          `<h1 style="font-weight:600">Apple bills this subscription.</h1>` +
          `<p style="color:#5f5a50">To change or cancel it, open Settings on your iPhone, tap your name, then Subscriptions, then NorthKeep.</p>` +
          `<p style="color:#5f5a50">You can close this tab.</p></body>`,
      );
      return;
    }

    // Connector entitlement: mint a short-lived, anonymous "active subscriber"
    // attestation for the desktop to forward to the connector. Independent of
    // Stripe billing config (active is simply false when no subscription exists).
    if (method === 'POST' && url.pathname === '/api/entitlement') {
      const send = (status: number, obj: Record<string, unknown>): void => {
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(obj));
      };
      if (!entitlementSecret) {
        send(404, { error: 'Entitlement bridge is not configured on this server.' });
        return;
      }
      // Random nonces would let one subscriber mint attestations for any number
      // of accounts (ADR 0081), so a missing nonce key refuses to mint.
      if (!entitlementNonceKey) {
        send(503, { error: 'Entitlement bridge is misconfigured on this server.' });
        return;
      }
      if (!token || token.length < 16) {
        send(401, { error: 'Missing or malformed bearer token.' });
        return;
      }
      const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex');
      const sub = await storage.getSubscription(tokenHash);
      const apple = (await billing?.apple?.status(tokenHash)) ?? null;
      const active = stripePaid(sub) || (apple?.paid ?? false);
      const nowSec = Math.floor(Date.now() / 1000);
      const entitlement = signEntitlement(
        entitlementSecret,
        {
          active,
          periodEnd: Math.max(sub?.currentPeriodEnd ?? 0, Math.floor((apple?.endsAt ?? 0) / 1000)),
          nonce: entitlementNonce(entitlementNonceKey, tokenHash, nowSec),
        },
        nowSec,
      );
      send(200, { entitlement, active });
      return;
    }

    // App Store purchases (ADR 0110): 404 unless configured.
    if (url.pathname.startsWith('/api/apple/')) {
      await handleAppleRoute(res, method, url.pathname, token, body, storage, billing?.apple ?? null);
      return;
    }

    // Billing API (only when Stripe is configured).
    if (billing && url.pathname.startsWith('/api/') && isBillingRoute(method, url.pathname)) {
      await handleBillingRoute(req, res, method, url.pathname, token, body, storage, billing, allowedTokenHashes);
      return;
    }

    // Sync (blob) API — gated by allowlist OR subscription.
    const baseHeader = req.headers['x-base-version'];
    const baseVersion = typeof baseHeader === 'string' ? Number(baseHeader) : null;
    const request: SyncRequest = {
      method,
      path: url.pathname,
      query: url.search,
      token,
      baseVersion: baseVersion === null || Number.isNaN(baseVersion) ? null : baseVersion,
      body: method === 'PUT' || method === 'POST' ? body : null,
    };
    const result = await handleSync(request, storage, {
      allowedTokenHashes,
      subscriptionActive: billing ? (h) => subscriptionActive(h, storage, Date.now(), billing.apple) : undefined,
      isClosed: closed ? (h) => closed.isClosed(h) : undefined,
      capBytes,
    });
    const isBuffer = result.body instanceof Buffer;
    res.writeHead(result.status, {
      'cache-control': 'no-store',
      ...(result.headers ?? {}),
      ...(!isBuffer && result.body !== undefined ? { 'content-type': 'application/json' } : {}),
    });
    if (isBuffer) res.end(result.body as Buffer);
    else if (result.body !== undefined) res.end(JSON.stringify(result.body));
    else res.end();
  }
}

function isBillingRoute(method: string, path: string): boolean {
  return (
    (method === 'POST' && (path === '/api/checkout' || path === '/api/webhook' || path === '/api/portal')) ||
    (method === 'GET' && path === '/api/subscription')
  );
}

async function handleBillingRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
  path: string,
  token: string | null,
  body: Buffer | null,
  storage: Storage,
  billing: BillingDeps,
  allowedTokenHashes: ReadonlySet<string> | null,
): Promise<void> {
  const sendJson = (status: number, obj: Record<string, unknown>): void => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(obj));
  };

  // Webhook is authenticated by Stripe's signature, not a bearer token.
  if (path === '/api/webhook') {
    const signature = req.headers['stripe-signature'];
    if (typeof signature !== 'string' || !body) {
      sendJson(400, { error: 'Missing signature or body.' });
      return;
    }
    try {
      await handleWebhook(body, signature, billing.gateway, storage);
      sendJson(200, { received: true });
    } catch (err) {
      // Never echo internals. A 500 makes Stripe retry; a forged event gets 400.
      if (err instanceof WebhookSignatureError) sendJson(400, { error: 'Invalid webhook signature.' });
      else sendJson(500, { error: 'Webhook processing failed; Stripe will retry.' });
    }
    return;
  }

  // The rest require the account's bearer token.
  if (!token || token.length < 16) {
    sendJson(401, { error: 'Missing or malformed bearer token.' });
    return;
  }
  const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex');

  if (method === 'GET' && path === '/api/subscription') {
    const sub = await storage.getSubscription(tokenHash);
    const apple = (await billing.apple?.status(tokenHash)) ?? null;
    // A free account that never subscribed has no billing: clients read 404 as
    // billing off and hide the subscribe button, so nobody pays by mistake.
    if (!sub && !apple?.endsAt && allowedTokenHashes?.has(tokenHash)) {
      sendJson(404, { error: 'This account has no billing.' });
      return;
    }
    const web = { paid: stripePaid(sub), may_bill: stripeMayBill(sub) };
    // Installed Mac apps read only the first three fields, so Apple's answer takes
    // their place when the web seller has nothing live to say.
    const speaksForApple = apple !== null && !web.may_bill && (apple.paid || apple.mayBill);
    sendJson(200, {
      active: web.paid || (apple?.paid ?? false),
      status: speaksForApple ? (apple.paid ? 'active' : 'past_due') : (sub?.status ?? null),
      current_period_end: speaksForApple
        ? Math.floor((apple.endsAt ?? 0) / 1000)
        : (sub?.currentPeriodEnd ?? null),
      ...(billing.apple
        ? {
            web,
            apple: {
              paid: apple?.paid ?? false,
              may_bill: apple?.mayBill ?? false,
              ends_at: apple?.endsAt ?? null,
              renews: apple?.renews ?? null,
              refunded: apple?.refunded ?? false,
            },
          }
        : {}),
    });
    return;
  }
  if (method === 'POST' && path === '/api/checkout') {
    try {
      const { url } = await createCheckout(tokenHash, storage, billing.gateway, billing.config, billing.apple);
      sendJson(200, { url });
    } catch (err) {
      if (!(err instanceof AlreadySubscribedError)) throw err;
      sendJson(409, { error: err.message });
    }
    return;
  }
  if (method === 'POST' && path === '/api/portal') {
    const portal = await createPortal(tokenHash, storage, billing.gateway, billing.config, billing.apple);
    if (!portal) {
      sendJson(404, { error: 'No subscription to manage yet.' });
      return;
    }
    sendJson(200, { url: portal.url });
    return;
  }
  sendJson(404, { error: 'Not found.' });
}

/**
 * Gates: notifications need Apple's signature, checked before any read or
 * write. The other two need the account's bearer token, and a purchase needs
 * Apple's signature as well.
 */
async function handleAppleRoute(
  res: http.ServerResponse,
  method: string,
  path: string,
  token: string | null,
  body: Buffer | null,
  storage: Storage,
  apple: AppleBilling | null,
): Promise<void> {
  const sendJson = (status: number, obj: Record<string, unknown>): void => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(obj));
  };
  const known = ['/api/apple/purchase-id', '/api/apple/transaction', '/api/apple/notifications'].includes(path);
  if (!apple || method !== 'POST' || !known) {
    sendJson(404, { error: 'Not found.' });
    return;
  }
  const input = parseObject(body);

  if (path === '/api/apple/notifications') {
    if (typeof input?.signedPayload !== 'string') {
      sendJson(400, { error: 'Missing signedPayload.' });
      return;
    }
    try {
      await apple.handleNotification(input.signedPayload);
      sendJson(200, {});
    } catch (err) {
      if (err instanceof AppleSignatureError) sendJson(400, { error: 'Invalid signature.' });
      else sendJson(500, { error: 'Could not store this; Apple will retry.' });
    }
    return;
  }

  if (!token || token.length < 16) {
    sendJson(401, { error: 'Missing or malformed bearer token.' });
    return;
  }
  const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex');

  if (path === '/api/apple/purchase-id') {
    const web = stripeMayBill(await storage.getSubscription(tokenHash));
    if (web || (await apple.status(tokenHash)).mayBill) {
      sendJson(409, { error: 'This vault already has a subscription.', seller: web ? 'web' : 'apple' });
      return;
    }
    sendJson(200, { purchase_id: await apple.purchaseId(tokenHash) });
    return;
  }

  if (typeof input?.signed_transaction !== 'string') {
    sendJson(400, { error: 'Missing signed_transaction.' });
    return;
  }
  try {
    const result = await apple.recordPurchase(tokenHash, input.signed_transaction, input.move === true);
    const refused = result.state === 'elsewhere' || result.state === 'moved-recently';
    sendJson(refused ? 409 : 200, {
      state: result.state,
      // Stored is not the same as paying: the month may be over, or a test purchase past its days.
      paid: !refused && (await apple.status(tokenHash)).paid,
      ...(result.state === 'moved-recently' ? { retry_at: result.retryAt } : {}),
    });
  } catch (err) {
    if (!(err instanceof AppleSignatureError)) throw err;
    sendJson(400, { error: err.message });
  }
}

function parseObject(body: Buffer | null): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(body?.toString('utf8') ?? '');
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Client IP: the LAST x-forwarded-for hop, the one our proxy appended (Vercel
 * sends one value). Earlier hops are client-chosen and spoofable (review F3).
 */
function clientIp(req: http.IncomingMessage): string {
  const fwd = req.headers['x-forwarded-for'];
  const last = (Array.isArray(fwd) ? fwd[fwd.length - 1] : fwd)?.split(',').pop()?.trim();
  return last || req.socket.remoteAddress || 'unknown';
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > SINGLE_REQUEST_MAX + 1024) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
