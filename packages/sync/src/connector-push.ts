import { createHash } from 'node:crypto';
import { thisDevicePhrase, type MemoryEntry, type Vault } from '@northkeep/core';
import { loadSyncConfig } from './config.js';
import { isAutoSyncVault, pushVault, syncState, type PushResult } from './client.js';
import { trySyncPersonalV2IfMigrated } from './v2/auto-v2.js';
import { pushSharedScopes, type ManifestEntry, type PushSharedResult, type PushSource, type VaultStamp } from './connector-client.js';
import { markConnectorPushed } from './connector-config.js';


export function vaultServerHash(serverUrl: string): string {
  return createHash('sha256').update(serverUrl, 'utf8').digest('hex').slice(0, 16);
}

export function vaultStampFor(serverUrl: string, protocol: 'v1' | 'v2' | undefined, version: number): VaultStamp {
  return { server: vaultServerHash(protocol === 'v2' ? `${serverUrl}#v2` : serverUrl), version };
}

export type PushBlockedReason = 'behind' | 'diverged' | 'other-vault' | 'moved';

function blockedMessage(reason: PushBlockedReason): string {
  const here = thisDevicePhrase();
  const Here = here.charAt(0).toUpperCase() + here.slice(1);
  switch (reason) {
    case 'behind': return `${Here} is behind your other devices, so Cloud Connect was not updated. Sync ${here} first (northkeep sync pull), then push again.`;
    case 'diverged': return `${Here} and your other devices both have changes, so Cloud Connect was not updated. Sync ${here} first (northkeep sync pull), then push again.`;
    case 'other-vault': return 'Cloud Connect is updated from your main vault only, and this command used another vault file.';
    case 'moved': return `Another device synced while ${here} was pushing, so Cloud Connect was not updated. Sync ${here} first, then push again.`;
  }
}

export class ConnectorPushBlockedError extends Error {
  readonly reason: PushBlockedReason;
  constructor(reason: PushBlockedReason) {
    super(blockedMessage(reason));
    this.name = 'ConnectorPushBlockedError';
    this.reason = reason;
  }
}

export async function assertDeviceCanPush(opts: { vaultPath: string; deviceSecret: Buffer }): Promise<void> {
  if (loadSyncConfig() === null) return;
  if (!isAutoSyncVault(opts.vaultPath)) throw new ConnectorPushBlockedError('other-vault');
  const s = await syncState(opts);
  if (s.state === 'behind') throw new ConnectorPushBlockedError('behind');
  if (s.state === 'diverged') throw new ConnectorPushBlockedError('diverged');
}

export async function manualVaultStamp(opts: {
  vaultPath: string;
  deviceSecret: Buffer;
  masterKey: Buffer;
  runVaultPush?: (push: () => Promise<PushResult>) => Promise<PushResult>;
}): Promise<VaultStamp | undefined> {
  const config = loadSyncConfig();
  if (config === null) return undefined;
  if (!isAutoSyncVault(opts.vaultPath)) throw new ConnectorPushBlockedError('other-vault');
  const s = await syncState({ vaultPath: opts.vaultPath, deviceSecret: opts.deviceSecret });
  if (s.state === 'in-sync' && s.remoteVersion !== null) return vaultStampFor(config.serverUrl, s.protocol, s.remoteVersion);
  if (s.state === 'ahead' || s.state === 'no-remote') {
    let protocol: 'v1' | 'v2' = 'v1';
    const push = async (): Promise<PushResult> => {
      if (s.protocol === 'v2') {
        const v2Res = await trySyncPersonalV2IfMigrated({
          vaultPath: opts.vaultPath,
          masterKey: Buffer.from(opts.masterKey),
          deviceSecret: opts.deviceSecret,
          serverUrl: config.serverUrl,
        });
        if (v2Res !== null) {
          protocol = 'v2';
          return { ok: true, conflict: false, version: v2Res.latestSeq };
        }
      }
      return pushVault({ vaultPath: opts.vaultPath, deviceSecret: opts.deviceSecret, masterKey: Buffer.from(opts.masterKey) });
    };
    const result = await (opts.runVaultPush ? opts.runVaultPush(push) : push());
    if (!result.ok) throw new ConnectorPushBlockedError('moved');
    return vaultStampFor(config.serverUrl, protocol, result.version);
  }
  throw new ConnectorPushBlockedError(s.state === 'behind' ? 'behind' : 'diverged');
}

export interface SharedSnapshot {
  scopes: string[];
  fingerprint: string;
  source: PushSource;
}

export function snapshotSharedScopes(vault: Vault): SharedSnapshot {
  const scopes = [...new Set(vault.sharedScopes())].sort();
  const byScope = new Map<string, MemoryEntry[]>(scopes.map((scope) => [scope, vault.list({ scope })]));
  const rows = vault.sharedScopeRows();
  const answers = vault.answerStatesForPush(scopes);
  const hash = createHash('sha256').update(JSON.stringify(scopes));
  for (const scope of scopes) {
    for (const e of byScope.get(scope) ?? []) hash.update(`\n${e.id} ${e.entry_hash}`);
  }
  if (answers !== null) hash.update(`\nanswers ${JSON.stringify(answers)}`);
  return {
    scopes,
    fingerprint: hash.digest('hex'),
    source: {
      list: (filter?: { scope?: string }) => (filter?.scope !== undefined ? (byScope.get(filter.scope) ?? []) : [...byScope.values()].flat()),
      sharedScopeRows: () => rows,
      answerStatesForPush: () => answers,
    } as PushSource,
  };
}

export function connectorHoldsSnapshot(snapshot: SharedSnapshot, held: ManifestEntry[]): boolean {
  const key = (scope: string, id: string, hash: string) => `${scope}\n${id}\n${hash}`;
  const shared = new Set(snapshot.scopes);
  const want = new Set(snapshot.scopes.flatMap((scope) => snapshot.source.list({ scope }).map((e) => key(scope, e.id, e.entry_hash))));
  const have = held.filter((e) => e.pending !== true && shared.has(e.scope)).map((e) => key(e.scope, e.entry_id, e.entry_hash));
  return have.length === want.size && have.every((k) => want.has(k));
}

export async function pushSnapshot(opts: {
  server: string;
  deviceSecret: Buffer;
  entitlement?: string;
  snapshot: SharedSnapshot;
  vaultStamp?: VaultStamp;
  reset?: boolean;
}): Promise<PushSharedResult> {
  const result = await pushSharedScopes({
    server: opts.server,
    deviceSecret: opts.deviceSecret,
    scopes: opts.snapshot.scopes,
    vault: opts.snapshot.source,
    ...(opts.entitlement ? { entitlement: opts.entitlement } : {}),
    ...(opts.vaultStamp ? { vaultStamp: opts.vaultStamp } : {}),
    ...(opts.reset ? { reset: true } : {}),
  });
  markConnectorPushed(new Date(), opts.snapshot.fingerprint);
  return result;
}

export async function manualConnectorPush(opts: {
  server: string;
  deviceSecret: Buffer;
  vaultPath: string;
  masterKey: Buffer;
  entitlement?: string;
  reset?: boolean;
  withVault: <T>(fn: (vault: Vault) => T | Promise<T>) => Promise<T>;
  runVaultPush?: (push: () => Promise<PushResult>) => Promise<PushResult>;
  onVaultLanded?: () => Promise<void>;
}): Promise<PushSharedResult | null> {
  const vaultStamp = await manualVaultStamp(opts);
  if (opts.onVaultLanded) {
    try {
      await opts.onVaultLanded();
    } catch {
    }
  }
  const snapshot = await opts.withVault((vault) => snapshotSharedScopes(vault));
  if (snapshot.scopes.length === 0) return null;
  return pushSnapshot({ ...opts, snapshot, ...(vaultStamp ? { vaultStamp } : {}) });
}
