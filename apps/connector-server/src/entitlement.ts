import { createHmac, timingSafeEqual } from 'node:crypto';


export interface EntitlementClaims {
  active: boolean;
  period_end: number;
  exp: number;
  nonce: string;
}

export const ENTITLEMENT_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export const ENTITLEMENT_NONCE_WINDOW_MS = 24 * 60 * 60 * 1000;

function sign(canonicalJson: string, secret: string): string {
  return createHmac('sha256', secret).update(canonicalJson, 'utf8').digest('hex');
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

export function parseConnectorAllowlist(raw: string | undefined): ReadonlySet<string> | null {
  if (raw === undefined || raw.trim() === '') return null;
  const hashes = raw
    .split(/[,\s]+/)
    .map((h) => h.trim().toLowerCase())
    .filter((h) => /^[0-9a-f]{64}$/.test(h));
  return new Set(hashes);
}

export interface ConnectorGate {
  on: boolean;
  allowlist: ReadonlySet<string> | null;
  entitlementSecret: string | null;
}

export function connectorGateFromEnv(env: NodeJS.ProcessEnv = process.env): ConnectorGate {
  const allowlist = parseConnectorAllowlist(env.NORTHKEEP_CONNECTOR_ALLOWED_TOKEN_HASHES);
  const entitlementSecret =
    env.CONNECTOR_ENTITLEMENT_SECRET && env.CONNECTOR_ENTITLEMENT_SECRET.length > 0
      ? env.CONNECTOR_ENTITLEMENT_SECRET
      : null;
  const configured = allowlist !== null || entitlementSecret !== null;
  const explicitlyOpen = env.NORTHKEEP_CONNECTOR_OPEN === '1';
  return { on: configured || !explicitlyOpen, allowlist, entitlementSecret };
}
