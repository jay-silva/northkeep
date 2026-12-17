import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const ENTITLEMENT_TTL_SEC = 60 * 60;

export interface EntitlementClaims {

  active: boolean;

  period_end: number;

  exp: number;

  nonce: string;
}

function canonical(claims: EntitlementClaims): string {
  return JSON.stringify({
    active: claims.active,
    period_end: claims.period_end,
    exp: claims.exp,
    nonce: claims.nonce,
  });
}

function sign(canonicalJson: string, secret: string): string {
  return createHmac('sha256', secret).update(canonicalJson, 'utf8').digest('hex');
}

export function signEntitlement(
  secret: string,
  input: { active: boolean; periodEnd: number; nonce?: string },
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const claims: EntitlementClaims = {
    active: input.active,
    period_end: input.active ? input.periodEnd : 0,
    exp: nowSec + ENTITLEMENT_TTL_SEC,
    nonce: input.nonce ?? randomBytes(12).toString('hex'),
  };
  const body = canonical(claims);
  return `${Buffer.from(body, 'utf8').toString('base64url')}.${sign(body, secret)}`;
}

export const ENTITLEMENT_NONCE_WINDOW_SEC = 24 * 60 * 60;

export function entitlementNonce(nonceKey: string, tokenHash: string, nowSec: number): string {
  const window = Math.floor(nowSec / ENTITLEMENT_NONCE_WINDOW_SEC);
  return createHmac('sha256', nonceKey)
    .update(`northkeep-entitlement-nonce\n${tokenHash}\n${window}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
}

export function entitlementNonceKeyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  sharedSecret: string | null = entitlementSecretFromEnv(env),
): string | null {
  const key = env.NORTHKEEP_ENTITLEMENT_NONCE_KEY?.trim();
  if (!key || key.replace(/\s/g, '').length < 32) return null;
  if (sharedSecret && (key.includes(sharedSecret.trim()) || sharedSecret.includes(key))) return null;
  return key;
}

export function entitlementSecretFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = env.CONNECTOR_ENTITLEMENT_SECRET;
  return secret && secret.length > 0 ? secret : null;
}

export function verifyEntitlement(
  secret: string,
  token: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): EntitlementClaims | null {
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const bodyB64 = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  let body: string;
  try {
    body = Buffer.from(bodyB64, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const expected = sign(body, secret);
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let claims: EntitlementClaims;
  try {
    claims = JSON.parse(body) as EntitlementClaims;
  } catch {
    return null;
  }
  if (typeof claims.exp !== 'number' || claims.exp <= nowSec) return null;
  if (claims.active !== true) return null;
  return claims;
}
