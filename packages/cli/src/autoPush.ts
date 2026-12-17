import { loadDeviceSecret, onVaultSave } from '@northkeep/core';
import {
  ConnectorAutoPush,
  connectorAutoPushEnabled,
  isAutoSyncVault,
  loadConnectorConfig,
  loadSyncConfig,
  pushVault,
  SubscriptionRequiredError,
  SyncBusyError,
  HostedDataDeletedError,
  trySyncPersonalV2IfMigrated,
} from '@northkeep/sync';


export interface AutoPushOptions {
  vaultPath: string;
  masterKey: Buffer | null;
  saved: boolean;
  log?: (line: string) => void;
  loadDeviceSecret?: () => Buffer;
}

export type AutoPushOutcome = 'pushed' | 'in-sync' | 'skipped' | 'not-configured' | 'locked' | 'busy' | 'other-vault' | 'failed';

export const NOT_UNLOCKED_HINT = 'sync: not pushed (unlock with "northkeep unlock" to sync automatically).';
export const BUSY_HINT = 'sync: another NorthKeep process is syncing; your write is saved and goes with the next sync.';
export const OTHER_VAULT_HINT = 'sync: automatic sync applies to the default vault only; use "northkeep sync push --vault" for this one.';
export const SYNC_LOCK_WAIT_MS = 2_000;

export async function autoPushAfterWrite(options: AutoPushOptions): Promise<AutoPushOutcome> {
  const log = options.log ?? ((line: string) => console.error(line));
  if (!options.saved) return 'skipped';
  const cfg = loadSyncConfig();
  if (cfg === null) {
    await connectorAfterWrite(options, log);
    return 'not-configured';
  }
  if (!isAutoSyncVault(options.vaultPath)) {
    log(OTHER_VAULT_HINT);
    return 'other-vault';
  }
  if (options.masterKey === null) {
    log(NOT_UNLOCKED_HINT);
    return 'locked';
  }
  try {
    const deviceSecret = (options.loadDeviceSecret ?? loadDeviceSecret)();
    const v2Res = await trySyncPersonalV2IfMigrated({
      vaultPath: options.vaultPath,
      masterKey: Buffer.from(options.masterKey),
      deviceSecret,
      serverUrl: cfg.serverUrl,
    });
    if (v2Res !== null) {
      log(`↑ synced (Delta Sync v2, cursor ${v2Res.latestSeq})`);
      await connectorAfterWrite(options, log);
      return 'pushed';
    }
    const result = await pushVault({
      vaultPath: options.vaultPath,
      deviceSecret,
      masterKey: Buffer.from(options.masterKey),
      syncLockWaitMs: SYNC_LOCK_WAIT_MS,
    });
    if (result.ok) {
      log(`↑ synced (version ${result.version})`);
      await connectorAfterWrite(options, log);
      return 'pushed';
    }
    log('sync: this machine and the server both changed. Run "northkeep sync pull", then "northkeep sync push".');
    return 'failed';
  } catch (err) {
    if (err instanceof SyncBusyError) {
      log(BUSY_HINT);
      return 'busy';
    }
    if (err instanceof SubscriptionRequiredError) {
      log('sync: this server requires a subscription. Run "northkeep sync subscribe".');
      return 'failed';
    }
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof HostedDataDeletedError) {
      log(`sync: ${message}`);
      return 'failed';
    }
    log(
      /HTTP 403/.test(message)
        ? 'sync: this server is private and does not list this account.'
        : `sync: ${message}. Run "northkeep sync push" later.`,
    );
    return 'failed';
  }
}

async function connectorAfterWrite(options: AutoPushOptions, log: (line: string) => void): Promise<void> {
  if (options.masterKey === null || loadConnectorConfig() === null || !connectorAutoPushEnabled()) return;
  const key = options.masterKey;
  let pushed = false;
  const engine = new ConnectorAutoPush({
    vaultPath: options.vaultPath,
    getMasterKey: () => Buffer.from(key),
    ...(options.loadDeviceSecret ? { loadDeviceSecret: options.loadDeviceSecret } : {}),
    onEvent: (event) => {
      if (event.type === 'pushed') pushed = true;
    },
  });
  try {
    const status = await engine.runOnce();
    if (pushed) log('↑ Cloud Connect updated');
    else if ((status.phase === 'paused' || status.phase === 'error') && status.message) log(`Cloud Connect: ${status.message}`);
  } finally {
    engine.stop();
  }
}

export async function trackSaves<T>(vaultPath: string, fn: () => Promise<T>): Promise<{ result: T; saved: boolean }> {
  let saved = false;
  const off = onVaultSave((p) => {
    if (p === vaultPath) saved = true;
  });
  try {
    const result = await fn();
    return { result, saved };
  } finally {
    off();
  }
}
