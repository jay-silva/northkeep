import fs from 'node:fs';
import path from 'node:path';
import { northkeepHome } from '@northkeep/core';
import { rememberServerMove } from './hosted-record.js';

export interface SyncConfig {
  /** Sync server base URL (https, or loopback for tests). */
  serverUrl: string;
  accountId: string;
  /** Highest server version this machine has pulled or pushed. 0 = never synced. */
  lastVersion: number;
  lastSyncedAt: string | null;
  /**
   * sha256 of the vault file as it stood at the end of the last successful push
   * or pull. Lets `syncState` tell "the server moved on" apart from "we BOTH
   * moved on" without downloading the remote blob. Null on configs written
   * before this field existed, and on a server change; callers treat null as
   * "cannot prove the local file is untouched".
   */
  lastSha: string | null;
  lastGeneration: number | null;
  protocol?: 'v1' | 'v2';
}

export function syncConfigPath(): string {
  return path.join(northkeepHome(), 'sync.json');
}

export function loadSyncConfig(): SyncConfig | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(syncConfigPath(), 'utf8')) as SyncConfig;
    if (typeof parsed.serverUrl !== 'string') return null;
    return {
      serverUrl: parsed.serverUrl,
      accountId: typeof parsed.accountId === 'string' ? parsed.accountId : '',
      lastVersion: Number.isInteger(parsed.lastVersion) ? parsed.lastVersion : 0,
      lastSyncedAt: typeof parsed.lastSyncedAt === 'string' ? parsed.lastSyncedAt : null,
      lastSha: typeof parsed.lastSha === 'string' ? parsed.lastSha : null,
      lastGeneration: Number.isInteger(parsed.lastGeneration) ? parsed.lastGeneration : null,
      ...(parsed.protocol === 'v1' || parsed.protocol === 'v2' ? { protocol: parsed.protocol } : {}),
    };
  } catch {
    return null;
  }
}

export function saveSyncConfig(config: SyncConfig): void {
  const target = syncConfigPath();
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.sync.json.tmp-${process.pid}-${Date.now()}`);
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(config, null, 2)}\n`);
      try {
        fs.fsyncSync(fd);
      } catch {
        // ignore
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}

export function assertSyncUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Not a valid sync server URL: "${rawUrl}"`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && loopback) return url;
  throw new Error(
    `Refusing a non-https sync server ("${rawUrl}"). Use https:// so your token and vault never cross the network unprotected.`,
  );
}

/** Set (or change) the sync server, validating the URL and caching the account id. */
export function setSyncServer(serverUrl: string, accountId: string): SyncConfig {
  const url = assertSyncUrl(serverUrl);
  const existing = loadSyncConfig();
  const config: SyncConfig = {
    serverUrl: url.toString().replace(/\/$/, ''),
    accountId,
    lastVersion: existing && existing.accountId === accountId ? existing.lastVersion : 0,
    lastSyncedAt: existing && existing.accountId === accountId ? existing.lastSyncedAt : null,
    lastSha: existing && existing.accountId === accountId ? existing.lastSha : null,
    lastGeneration: existing && existing.accountId === accountId ? existing.lastGeneration : null,
    ...(existing && existing.accountId === accountId && existing.protocol ? { protocol: existing.protocol } : {}),
  };
  saveSyncConfig(config);
  if (existing) rememberServerMove({ service: 'sync', url: existing.serverUrl }, config.serverUrl);
  return config;
}
