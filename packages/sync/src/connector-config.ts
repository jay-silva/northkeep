import fs from 'node:fs';
import path from 'node:path';
import { northkeepHome, type Vault } from '@northkeep/core';
import { rememberServerMove } from './hosted-record.js';

export interface ConnectorConfig {
  /** Connector server base URL (https, or loopback for tests). */
  server: string;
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
  const body: Record<string, unknown> = { server: config.server, paired_at: config.paired_at ?? null };
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.writeFileSync(target, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
}

export function markConnectorPaired(now: Date = new Date()): void {
  const existing = loadConnectorConfig();
  if (existing === null) {
    throw new Error('Set a connector server first, then pair. No connector server is configured on this device.');
  }
  let raw: Record<string, unknown> = {};
  try {
    raw = JSON.parse(fs.readFileSync(connectorConfigPath(), 'utf8')) as Record<string, unknown>;
  } catch {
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

/** A new online copy starts empty, so the next automatic push must not take the last one's content as sent. */
export function forgetConnectorPush(): void {
  const raw = readRaw();
  if (raw === null) return;
  delete raw.auto_push_fingerprint;
  delete raw.last_pushed_at;
  writeRaw(raw);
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

/** Whether "Make your key safer" was already put off on this device for this server (ADR 0116). */
export function saferKeyPutOff(): boolean {
  return readRaw()?.safer_key_put_off === true;
}

export function putOffSaferKey(): void {
  const raw = readRaw();
  if (raw !== null) writeRaw({ ...raw, safer_key_put_off: true });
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

export function foldSidecarScopesIntoVault(vault: Vault): { folded: string[] } {
  if (vault.isSidecarFoldDone()) return { folded: [] };
  let raw: { sharedScopes?: unknown };
  try {
    raw = JSON.parse(fs.readFileSync(connectorConfigPath(), 'utf8')) as { sharedScopes?: unknown };
  } catch (err) {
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
  const rest = { ...(raw as Record<string, unknown>) };
  delete rest.sharedScopes;
  fs.writeFileSync(connectorConfigPath(), `${JSON.stringify(rest, null, 2)}\n`, { mode: 0o600 });
  return { folded: scopes };
}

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

export function connectorMcpUrl(server: string): string {
  const base = server.replace(/\/$/, '');
  return `${base === OLD_HOSTED_CONNECTOR ? 'https://mcp.northkeep.ai' : base}/mcp`;
}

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
    delete next.auto_push_fingerprint;
    delete next.safer_key_put_off;
  }
  const target = connectorConfigPath();
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.writeFileSync(target, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  if (typeof raw.server === 'string') rememberServerMove({ service: 'cloud', url: raw.server }, server);
  const config: ConnectorConfig = { server };
  if (typeof next.paired_at === 'string') config.paired_at = next.paired_at;
  return config;
}
