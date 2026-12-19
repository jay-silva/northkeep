import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  connectorMcpUrl,
  ConnectorStalePushError,
  holdMessage,
  LAPSED_UNSHARE_HINT,
  UNSHARE_FAILED_MESSAGE,
  UNSHARE_LOCAL_SAVE_FAILED_MESSAGE,
  type VaultStamp,
} from '@northkeep/sync';
import { classifySyncError, type SyncErrorKind } from './sync-errors';

export const DEFAULT_CONNECTOR_SERVER_URL = 'https://northkeep-connector-server.vercel.app';

export const PAIRING_CODE_TTL_SECONDS = 600;

export const CONNECTOR_SUBSCRIPTION_MESSAGE = 'Cloud Connect requires a NorthKeep subscription.';

export const CONNECTOR_SUBSCRIPTION_HINT =
  'See Subscription in Settings. Already subscribed? Cloud Connect turns on by itself once your subscription is active.';

export const CONNECTOR_NETWORK_MESSAGE =
  'Could not reach the connector server. Check your connection and try again.';

export const NOTHING_SHARED_MESSAGE = 'No scopes are shared yet. Share a scope first.';

export const PHONE_NOT_IN_SYNC_MESSAGE =
  'This phone is not in sync with your other devices yet, so nothing was shared. Let sync finish, then share again.';

export const PHONE_STALE_PUSH_MESSAGE =
  'Another device pushed a newer copy to Cloud Connect. Let this phone finish syncing, then share again.';

export class PhoneNotInSyncError extends Error {
  constructor() {
    super(PHONE_NOT_IN_SYNC_MESSAGE);
    this.name = 'PhoneNotInSyncError';
  }
}

export function vaultServerHashForPhone(syncServerUrl: string): string {
  const normalized = new URL(syncServerUrl).toString().replace(/\/$/, '');
  return bytesToHex(sha256(utf8ToBytes(normalized))).slice(0, 16);
}

export function phoneVaultStamp(input: {
  syncServerUrl: string | null;
  status: { version: number; sha256: string } | null;
  localSha: string | null;
}): VaultStamp | undefined {
  if (input.syncServerUrl === null) return undefined;
  if (input.status === null || input.localSha === null || input.status.sha256 !== input.localSha) {
    throw new PhoneNotInSyncError();
  }
  return { server: vaultServerHashForPhone(input.syncServerUrl), version: input.status.version };
}

export const CONNECTOR_PRIVATE_BETA_MESSAGE =
  "This connector server is in private beta. Your account isn't enabled yet.";

export function shareIdFromConnectorToken(connectorToken: string): string {
  return allowlistHashFromToken(connectorToken);
}

export function allowlistHashFromToken(token: string): string {
  return bytesToHex(sha256(utf8ToBytes(token)));
}

export function mcpUrlFor(server: string): string {
  return connectorMcpUrl(server);
}

export function formatPairingCountdown(secondsLeft: number): string {
  const s = Math.max(0, Math.floor(secondsLeft));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function heldSlug(scope: string): string {
  return scope.startsWith('project:') ? scope.slice('project:'.length) : scope;
}

export interface ScopeRow {
  scope: string;
  count: number;
  shared: boolean;
}

export function scopeRows(
  entries: ReadonlyArray<{ scope: string }>,
  sharedScopes: readonly string[],
): ScopeRow[] {
  const counts = new Map<string, number>();
  for (const e of entries) counts.set(e.scope, (counts.get(e.scope) ?? 0) + 1);
  const shared = new Set(sharedScopes);
  const all = [...new Set([...counts.keys(), ...shared])].sort();
  return all.map((scope) => ({ scope, count: counts.get(scope) ?? 0, shared: shared.has(scope) }));
}

export interface ConnectorFailure {
  kind: 'failed';
  errorKind: SyncErrorKind;
  message: string;
}

export function classifyConnectorError(err: unknown): ConnectorFailure {
  if (err instanceof ConnectorStalePushError) return { kind: 'failed', errorKind: 'other', message: PHONE_STALE_PUSH_MESSAGE };
  if (err instanceof PhoneNotInSyncError) return { kind: 'failed', errorKind: 'other', message: err.message };
  const friendly = classifySyncError(err);
  if (friendly.kind === 'subscription-required') {
    return {
      kind: 'failed',
      errorKind: friendly.kind,
      message: `${CONNECTOR_SUBSCRIPTION_MESSAGE} ${CONNECTOR_SUBSCRIPTION_HINT} ${LAPSED_UNSHARE_HINT}`,
    };
  }
  if (friendly.kind === 'network') {
    return { kind: 'failed', errorKind: friendly.kind, message: CONNECTOR_NETWORK_MESSAGE };
  }
  if (friendly.kind === 'not-enabled') {
    return { kind: 'failed', errorKind: friendly.kind, message: CONNECTOR_PRIVATE_BETA_MESSAGE };
  }
  return { kind: 'failed', errorKind: friendly.kind, message: friendly.message };
}

export interface SharedScopeStore {
  load(): Promise<string[]>;
  save(scopes: string[]): Promise<void>;
}

export type ShareScopeOutcome =
  | { kind: 'shared'; scope: string; pushed: number }
  | ConnectorFailure;

export interface ShareScopePorts {
  store: SharedScopeStore;
  stamp(): Promise<VaultStamp | undefined>;
  markLocal(scopes: string[]): Promise<void>;
  pushScopes(scopes: string[], stamp: VaultStamp | undefined): Promise<{ pushed: number }>;
  syncVault(): Promise<void>;
}

export async function runShareScope(ports: ShareScopePorts, scope: string): Promise<ShareScopeOutcome> {
  const before = await ports.store.load();
  const wasShared = before.includes(scope);
  const next = [...new Set([...before, scope])].sort();
  let stamp: VaultStamp | undefined;
  try {
    stamp = await ports.stamp();
  } catch (err) {
    return classifyConnectorError(err);
  }
  await ports.markLocal(next);
  let pushed: number;
  try {
    ({ pushed } = await ports.pushScopes(next, stamp));
  } catch (err) {
    if (!wasShared) {
      const current = await ports.store.load();
      await ports.store.save(current.filter((s) => s !== scope));
    }
    return classifyConnectorError(err);
  }
  try {
    await ports.syncVault();
  } catch {
    // Reported through the session's sync state.
  }
  return { kind: 'shared', scope, pushed };
}

export type UnshareScopeOutcome =
  | { kind: 'unshared'; scope: string; deleted: number }
  | ConnectorFailure;

export interface UnshareScopePorts {
  store: SharedScopeStore;
  unshare(scope: string): Promise<{ deleted: number }>;
}

export async function runUnshareScope(
  ports: UnshareScopePorts,
  scope: string,
): Promise<UnshareScopeOutcome> {
  let deleted: number;
  try {
    ({ deleted } = await ports.unshare(scope));
  } catch (err) {
    return { ...classifyConnectorError(err), message: UNSHARE_FAILED_MESSAGE };
  }
  try {
    const before = await ports.store.load();
    await ports.store.save(before.filter((s) => s !== scope));
  } catch {
    return { kind: 'failed', errorKind: 'other', message: UNSHARE_LOCAL_SAVE_FAILED_MESSAGE };
  }
  return { kind: 'unshared', scope, deleted };
}

export function unshareFailureText(outcome: ConnectorFailure): string {
  return outcome.message;
}

export interface ConnectorDownSyncCounts {
  added: number;
  forgotten: number;
  deduped: number;
  held: number;
  held_scopes: string[];
  skipped?: number;
}

export type ConnectorSyncOutcome =
  | ({ kind: 'synced'; newlyShared: string[] } & ConnectorDownSyncCounts)
  | { kind: 'nothing-shared'; message: string }
  | ConnectorFailure;

export interface ConnectorSyncPorts {
  store: SharedScopeStore;
  downSync(): Promise<ConnectorDownSyncCounts>;
  paired(): Promise<boolean>;
}

export async function runConnectorSyncNow(ports: ConnectorSyncPorts): Promise<ConnectorSyncOutcome> {
  const scopes = await ports.store.load();
  if (scopes.length === 0 && !(await ports.paired())) {
    return { kind: 'nothing-shared', message: NOTHING_SHARED_MESSAGE };
  }
  let down: ConnectorDownSyncCounts;
  try {
    down = await ports.downSync();
  } catch (err) {
    return classifyConnectorError(err);
  }
  const newlyShared = (await ports.store.load()).filter((s) => !scopes.includes(s));
  return { kind: 'synced', ...down, newlyShared };
}

export function canSyncNow(state: { sharedCount: number; paired: boolean }): boolean {
  return state.sharedCount > 0 || state.paired;
}

export interface SyncOutcomeView {
  reloadShared(): Promise<string[]>;
  setSharedScopes(scopes: string[]): void;
  setSyncResult(text: string | null): void;
  setSyncError(failure: ConnectorFailure | null): void;
}

export async function applySyncOutcome(outcome: ConnectorSyncOutcome, view: SyncOutcomeView): Promise<void> {
  if (outcome.kind === 'synced') {
    view.setSharedScopes(await view.reloadShared());
    view.setSyncResult(connectorSyncSummary(outcome));
  } else if (outcome.kind === 'nothing-shared') {
    view.setSyncResult(outcome.message);
  } else {
    view.setSyncError(outcome);
  }
}

export function newlySharedMessage(scope: string): string {
  return `"${scope}" came from a connected app and is now marked Shared. Later edits to it are pushed; unshare it to stop.`;
}

export function connectorSyncSummary(
  r: {
    added: number;
    forgotten: number;
    deduped: number;
    held_scopes?: readonly string[];
    skipped?: number;
    newlyShared?: readonly string[];
    deferred?: number;
    conflicts?: readonly unknown[];
  },
): string {
  const memories = (n: number) => (n === 1 ? '1 new memory' : `${n} new memories`);
  const parts: string[] = [];
  parts.push(
    r.added === 0
      ? 'No new memories from your AI apps.'
      : `${memories(r.added)} from your AI apps came into your vault.`,
  );
  if (r.forgotten > 0) {
    parts.push(r.forgotten === 1 ? '1 forget was applied.' : `${r.forgotten} forgets were applied.`);
  }
  if (r.deduped > 0) {
    parts.push(
      r.deduped === 1 ? '1 was already in your vault.' : `${r.deduped} were already in your vault.`,
    );
  }
  for (const scope of r.newlyShared ?? []) parts.push(newlySharedMessage(scope));
  for (const scope of r.held_scopes ?? []) parts.push(holdMessage(heldSlug(scope)));
  const forMac = (r.deferred ?? 0) + (r.conflicts?.length ?? 0);
  if (forMac > 0) {
    parts.push(
      forMac === 1
        ? '1 change from your AI apps would replace or remove something here. Review on your Mac.'
        : `${forMac} changes from your AI apps would replace or remove something here. Review on your Mac.`,
    );
  }
  if ((r.skipped ?? 0) > 0) {
    parts.push(
      r.skipped === 1
        ? '1 memory was skipped: its type is not one NorthKeep stores.'
        : `${r.skipped} memories were skipped: their type is not one NorthKeep stores.`,
    );
  }
  return parts.join(' ');
}
