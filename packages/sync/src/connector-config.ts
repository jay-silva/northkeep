import fs from 'node:fs';
import path from 'node:path';
import { northkeepHome, type Vault } from '@northkeep/core';
import { rememberServerMove } from './hosted-record.js';

/**
 * Connector config sidecar (`~/.northkeep/connector.json`, 0600 like
 * sync.json). Holds only WHERE the connector server is — never a secret (the
 * connector token is re-derived from `device.secret` on demand, ADR 0019).
 *
 * The shared-scope list used to live here too (C2). ADR 0038 moved it into the
 * encrypted vault's `scopes` table so the marks travel with the vault through
 * sync and every device answers "what is shared?" identically. The server URL
 * stays in the sidecar because it is genuinely per-device configuration (a
 * self-hoster may point one machine at a different connector).
 * `foldSidecarScopesIntoVault` migrates a pre-0038 sidecar's list into the
 * vault once, then strips it from the file.
 */

export interface ConnectorConfig {
  /** Connector server base URL (https, or loopback for tests). */
  server: string;
  /**
   * ISO-8601 time of the last successful pairing start with `server` (ADR
   * 0050). Device-local, not vault state, and not a secret: it only says this
   * device has an account on that server, which is what lets a sync fold from
   * an empty shared list without creating one.
   */
  paired_at?: string;
}

export function connectorConfigPath(): string {
  return path.join(northkeepHome(), 'connector.json');
}

export function loadConnectorConfig(): ConnectorConfig | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(connectorConfigPath(), 'utf8')) as {
      server?: unknown;
      paired_at?: unknown;
    };
    if (typeof parsed.server !== 'string') return null;
    const config: ConnectorConfig = { server: parsed.server };
    if (typeof parsed.paired_at === 'string') config.paired_at = parsed.paired_at;
    return config;
  } catch {
    return null;
  }
}

export function saveConnectorConfig(config: ConnectorConfig): void {
  const target = connectorConfigPath();
  // null, not absent: an absent key means a file written before paired_at
  // existed, which connectorPaired() counts as paired.
  const body: Record<string, unknown> = { server: config.server, paired_at: config.paired_at ?? null };
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.writeFileSync(target, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Record that this device paired with the configured server (ADR 0050
 * Decision 5). Merges into the raw file rather than going through
 * saveConnectorConfig, which drops keys an older sidecar may still carry.
 */
export function markConnectorPaired(now: Date = new Date()): void {
  const existing = loadConnectorConfig();
  if (existing === null) {
    throw new Error('Set a connector server first, then pair. No connector server is configured on this device.');
  }
  let raw: Record<string, unknown> = {};
  try {
    raw = JSON.parse(fs.readFileSync(connectorConfigPath(), 'utf8')) as Record<string, unknown>;
  } catch {
    // Unreachable while loadConnectorConfig succeeded; rebuild from it anyway.
    raw = { server: existing.server };
  }
  const target = connectorConfigPath();
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.writeFileSync(target, `${JSON.stringify({ ...raw, paired_at: now.toISOString() }, null, 2)}\n`, { mode: 0o600 });
}

function readRaw(): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(fs.readFileSync(connectorConfigPath(), 'utf8')) as unknown;
    return raw !== null && typeof raw === 'object' && typeof (raw as Record<string, unknown>).server === 'string' ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function writeRaw(raw: Record<string, unknown>): void {
  fs.writeFileSync(connectorConfigPath(), `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Record a push of the shared scopes that the connector server accepted, so
 * the GUI can say how old Cloud Connect's copy is. With a fingerprint (ADR
 * 0063 D5) it also records what was pushed, so automatic push sends only a
 * change. Device-local and not a secret. Best effort: a failed write never
 * fails the push it follows. Only an accepted push may call this.
 */
export function markConnectorPushed(now: Date = new Date(), fingerprint?: string): void {
  try {
    const raw = readRaw();
    if (raw === null) return;
    writeRaw({ ...raw, last_pushed_at: now.toISOString(), ...(fingerprint !== undefined ? { auto_push_fingerprint: fingerprint } : {}) });
  } catch {
    // Unwritable: the push itself already succeeded.
  }
}

/** The fingerprint of the shared scopes at the last accepted push, or null (ADR 0063 D5). */
export function connectorPushFingerprint(): string | null {
  const value = readRaw()?.auto_push_fingerprint;
  return typeof value === 'string' ? value : null;
}

/** ADR 0063 D5 switch, device-local: automatic push is on unless the user turned it off. */
export function connectorAutoPushEnabled(): boolean {
  return readRaw()?.auto_push !== false;
}

export function setConnectorAutoPush(enabled: boolean): void {
  const raw = readRaw();
  if (raw === null) throw new Error('Set a connector server first. No connector server is configured on this device.');
  writeRaw({ ...raw, auto_push: enabled });
}

/** When this device last pushed its shared scopes to the configured server, or null. */
export function connectorLastPushedAt(): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(connectorConfigPath(), 'utf8')) as Record<string, unknown>;
    return typeof raw?.last_pushed_at === 'string' ? raw.last_pushed_at : null;
  } catch {
    return null;
  }
}

/** When this device last paired with the configured server, or null. */
export function connectorPairedAt(): string | null {
  return loadConnectorConfig()?.paired_at ?? null;
}

/**
 * The gate for a sync with nothing shared (ADR 0050 Decision 5). Releases up to
 * 0.21.0 paired without writing paired_at, so a server with no paired_at key
 * counts as paired; current writers record unpaired as `paired_at: null`.
 */
export function connectorPaired(): boolean {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(connectorConfigPath(), 'utf8')) as Record<string, unknown>;
  } catch {
    return false;
  }
  if (raw === null || typeof raw !== 'object' || typeof raw.server !== 'string') return false;
  if (!('paired_at' in raw)) return true;
  return typeof raw.paired_at === 'string';
}

/**
 * One-time migration (ADR 0038): move a pre-0038 sidecar's `sharedScopes` list
 * into the vault, then rewrite the sidecar without it. Idempotent. A missing
 * file or a sidecar with no `sharedScopes` key still pins fold-done so a later
 * Time Machine restore of a pre-0038 list cannot re-stamp. Additive only: it
 * can mark a scope shared in the vault, never unmark one, so it cannot revoke a
 * share made elsewhere.
 *
 * ORDER IS LOAD-BEARING (review F4): the vault is SAVED before the sidecar key
 * is stripped. A crash between the two leaves both copies present, and the next
 * run refolds — an additive no-op. Stripping first risked the reverse: legacy
 * list gone, vault never saved, shares silently lost.
 *
 * Every share path calls this before reading `vault.sharedScopes()`, so a user
 * upgrading mid-flight keeps their existing shares without silent revocation.
 */
export function foldSidecarScopesIntoVault(vault: Vault): { folded: string[] } {
  if (vault.isSidecarFoldDone()) return { folded: [] };
  let raw: { sharedScopes?: unknown };
  try {
    raw = JSON.parse(fs.readFileSync(connectorConfigPath(), 'utf8')) as { sharedScopes?: unknown };
  } catch (err) {
    // Missing sidecar: this vault has nothing to fold (new vault, or 0.19.0
    // already stripped the key and the file was deleted). Mark done so a later
    // Time Machine restore of a pre-0038 sidecar cannot re-stamp shares.
    // Corrupt JSON: leave unmarked so a readable sidecar can still fold (F4).
    const code = err && typeof err === 'object' && 'code' in err ? (err as NodeJS.ErrnoException).code : undefined;
    if (code === 'ENOENT') {
      vault.markSidecarFoldDone();
      vault.save();
    }
    return { folded: [] };
  }
  if (!Array.isArray(raw.sharedScopes)) {
    vault.markSidecarFoldDone();
    vault.save();
    return { folded: [] };
  }
  const scopes = [...new Set(raw.sharedScopes.filter((s): s is string => typeof s === 'string' && s.trim() !== ''))].sort();
  if (scopes.length > 0) {
    for (const scope of scopes) vault.setScopeShared(scope, true);
  }
  vault.markSidecarFoldDone();
  vault.save();
  // Strip the key so the fold-in never runs again. A stale sidecar list
  // re-asserting itself later could resurrect a share the user has since
  // revoked on another device.
  const rest = { ...(raw as Record<string, unknown>) };
  delete rest.sharedScopes;
  fs.writeFileSync(connectorConfigPath(), `${JSON.stringify(rest, null, 2)}\n`, { mode: 0o600 });
  return { folded: scopes };
}

/**
 * Refuse a non-https connector server unless it's loopback (tests / self-host).
 * Same stance as the sync sidecar: the connector token must never cross the
 * network in the clear.
 */
export function assertConnectorUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Not a valid connector server URL: "${rawUrl}"`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && loopback) return url;
  throw new Error(
    `Refusing a non-https connector server ("${rawUrl}"). Use https:// so your connector token never crosses the network unprotected.`,
  );
}

const OLD_HOSTED_CONNECTOR = 'https://northkeep-connector-server.vercel.app';

/**
 * The address a person pastes into an AI app. NorthKeep's hosted connector has
 * two names for one service, so a device that saved the old one shows the new
 * one. Display only: the saved server still decides where this device sends.
 */
export function connectorMcpUrl(server: string): string {
  const base = server.replace(/\/$/, '');
  return `${base === OLD_HOSTED_CONNECTOR ? 'https://mcp.northkeep.ai' : base}/mcp`;
}

/**
 * Set (or change) the connector server. A pre-0038 sidecar's sharedScopes key
 * is preserved verbatim until foldSidecarScopesIntoVault runs — rewriting it
 * away here would silently drop shares before they reach the vault.
 *
 * A pairing belongs to one server, so a different URL (or a first server)
 * writes `paired_at: null`; setting the same URL again keeps what is there,
 * including a legacy file's absent key (see connectorPaired).
 */
export function setConnectorServer(serverUrl: string): ConnectorConfig {
  const url = assertConnectorUrl(serverUrl);
  const server = url.toString().replace(/\/$/, '');
  let raw: Record<string, unknown> = {};
  try {
    raw = JSON.parse(fs.readFileSync(connectorConfigPath(), 'utf8')) as Record<string, unknown>;
  } catch {
    // No existing file — start fresh.
  }
  const next: Record<string, unknown> = { ...raw, server };
  if (raw.server !== server) {
    next.paired_at = null;
    delete next.last_pushed_at;
    // A new server holds none of our rows, so the next automatic push must send them.
    delete next.auto_push_fingerprint;
  }
  const target = connectorConfigPath();
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.writeFileSync(target, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  if (typeof raw.server === 'string') rememberServerMove({ service: 'cloud', url: raw.server }, server);
  const config: ConnectorConfig = { server };
  if (typeof next.paired_at === 'string') config.paired_at = next.paired_at;
  return config;
}
