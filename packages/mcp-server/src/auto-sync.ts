import { onVaultSave } from '@northkeep/core';
import { AutoSync, ConnectorAutoPush, isAutoSyncVault, type AutoSyncEvent, type AutoSyncPhase, type ConnectorAutoPushEvent } from '@northkeep/sync';
import { resolveMasterKey } from './key.js';

/**
 * Automatic sync for the STANDALONE stdio server (ADR 0044). A Claude Code or
 * Claude Desktop session that writes a memory through this process is a
 * desktop write like any other, so it pushes after the write, and the session
 * starting is a wake (fast-forward pull only; the engine never pulls over
 * local edits). The web GUI runs its own engine, so the embedded case (web or
 * CLI importing createServer) must not create one here.
 *
 * Every line goes to stderr: stdout is the MCP protocol. Nothing here ever
 * logs content; events carry versions and error strings only.
 */

export interface StandaloneAutoSync {
  auto: AutoSync;
  connector: ConnectorAutoPush;
  /** Detach the save hook. Idempotent. */
  dispose(): void;
}

export const OTHER_VAULT_NOTICE =
  'northkeep MCP server: automatic sync applies to the default vault only; this vault syncs by hand';

export function createStandaloneAutoSync(
  vaultPath: string,
  log: (line: string) => void = (line) => console.error(line),
): StandaloneAutoSync {
  if (!isAutoSyncVault(vaultPath)) log(OTHER_VAULT_NOTICE);
  const getMasterKey = () => resolveMasterKey(vaultPath)?.key ?? null;
  let auto: AutoSync | null = null;
  const connector = new ConnectorAutoPush({
    vaultPath,
    getMasterKey,
    autoSyncStatus: () => auto?.status() ?? null,
    onEvent: (event) => log(describeConnectorEvent(event)),
  });
  auto = new AutoSync({
    vaultPath,
    getMasterKey,
    onEvent: (event) => {
      log(describeEvent(event));
      if (event.type === 'pushed' || event.type === 'pulled' || event.type === 'in-sync') connector.onVaultCurrent();
    },
  });
  const off = onVaultSave((savedPath) => {
    if (savedPath !== vaultPath) return;
    auto!.notifyWrite(savedPath);
    connector.notifyWrite(savedPath);
  });
  let disposed = false;
  return {
    auto,
    connector,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      off();
      auto!.stop();
      connector.stop();
    },
  };
}

/** One stderr line per Cloud Connect event. Scope names only, never content. */
export function describeConnectorEvent(event: ConnectorAutoPushEvent): string {
  switch (event.type) {
    case 'pushed':
      return `northkeep MCP server updated Cloud Connect (${event.scopes.length} shared scope${event.scopes.length === 1 ? '' : 's'})`;
    case 'paused':
      return `northkeep MCP server paused Cloud Connect updates: ${event.message}`;
    case 'error':
      return `northkeep MCP server could not update Cloud Connect: ${event.message}`;
  }
}

function pauseReasonText(reason: 'subscription' | 'private' | 'upgrade' | 'deleted'): string {
  if (reason === 'upgrade') return 'upgrade required (v2 delta sync)';
  if (reason === 'deleted') return 'hosted data was deleted';
  return reason === 'subscription' ? 'subscription required' : 'private server';
}

export function describeEvent(event: AutoSyncEvent): string {
  switch (event.type) {
    case 'pushed':
      return `northkeep MCP server synced: pushed version ${event.version}`;
    case 'pulled':
      return `northkeep MCP server synced: pulled version ${event.version} (previous copy kept at ${event.backupPath})`;
    case 'in-sync':
      return 'northkeep MCP server synced: in sync';
    case 'diverged':
      return "northkeep MCP server sync: this vault differs from the server's newer copy; pull, then push, from the app or CLI";
    case 'pull-refused':
      return 'northkeep MCP server sync: the server copy would remove or undo something on this device, so it was not pulled; review it with "northkeep sync pull"';
    case 'error':
      return `northkeep MCP server sync failed: ${event.message}`;
    case 'paused':
      return `northkeep MCP server sync paused: ${pauseReasonText(event.reason)}`;
  }
}

export type FlushOutcome = 'flushed' | 'failed' | 'timeout';

/**
 * Push whatever is pending, but never let a slow or hung server hold up
 * shutdown: the orphan-prevention exit in server.ts must stay reliable.
 * 'flushed' when the flush finished inside the budget, 'failed' when it threw
 * (logged on stderr; the write stays on disk and the next wake pushes it),
 * 'timeout' when the budget ran out. The engine is stopped in every case.
 */
export interface FlushableEngine {
  flush(): Promise<void>;
  stop(): void;
  status(): { phase: AutoSyncPhase; pushPending: boolean; pausedReason: 'subscription' | 'private' | 'upgrade' | 'deleted' | null };
}

export async function flushBounded(
  auto: FlushableEngine,
  budgetMs: number,
  log: (line: string) => void = (line) => console.error(line),
): Promise<FlushOutcome> {
  const before = auto.status();
  const pushWasPending = before.pushPending;
  const pausedReason = before.pausedReason;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<FlushOutcome>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), budgetMs);
  });
  const flush = auto.flush().then(
    (): FlushOutcome => 'flushed',
    (err: unknown): FlushOutcome => {
      log(`northkeep MCP server sync failed at exit: ${err instanceof Error ? err.message : String(err)}`);
      return 'failed';
    },
  );
  try {
    const outcome = await Promise.race([flush, timeout]);
    if (pausedReason !== null && pushWasPending) {
      log(
        `northkeep MCP server exiting with a push still pending (sync paused: ${pauseReasonText(pausedReason)})`,
      );
    } else if (outcome === 'timeout') {
      log(
        pushWasPending
          ? 'northkeep MCP server exiting with a push still pending (the next wake sends it)'
          : 'northkeep MCP server exiting while a sync was still running',
      );
    }
    return outcome;
  } finally {
    if (timer !== null) clearTimeout(timer);
    auto.stop();
  }
}
