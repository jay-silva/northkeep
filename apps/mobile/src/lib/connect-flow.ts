/**
 * Cloud Connect orchestration (Phase B of phone-first onboarding): the pure
 * decision logic behind the Sharing screen's share / unshare / pair /
 * sync-now actions. NO React Native or Expo imports, so the state transitions
 * (including the rollback-on-failure invariants) are unit-tested under Node in
 * apps/mobile/test/connect-flow.test.ts, following the sync-flow /
 * sync-setup-flow pattern. The Cloud Connect screens (app/sharing/*, chiefly
 * app/sharing/scopes.tsx) wire the ports to SecureStore and to the VaultSession
 * connector methods and stay thin.
 *
 * Invariant #1 lives here: sharing is per-scope, opt-in, and loudly confirmed
 * BY THE SCREEN before runShareScopes is ever called; reaching these functions
 * means the user confirmed. What this module enforces is the honesty half:
 *  - share: mark locally, push, and take the marks back only if the push was
 *    refused. An unknown result keeps them, so a copy on the server never
 *    loses its Shared badge (ADR 0111 D4 and D5, as on the desktop).
 *  - unshare: delete server-side FIRST, and only then drop the local mark. If
 *    the server delete fails the scope stays marked Shared, because the
 *    server really does still hold the copies (mirrors /api/share/remove).
 *
 * App Store steering (WS4): every failure is folded through classifySyncError,
 * and the 402 state gets connector-specific NEUTRAL copy below. No price, no
 * link, no purchase verb, no em dashes, ever.
 */

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  SHARED_ENTRIES_MAX,
  SHARED_TOTAL_MAX_BYTES,
  ShareListChangedError,
  type ShareableScopes,
  type ShareMark,
} from '@northkeep/core';
import {
  connectorMcpUrl,
  ConnectorPushUnknownError,
  ConnectorStalePushError,
  LAPSED_UNSHARE_HINT,
  UNSHARE_FAILED_MESSAGE,
  UNSHARE_LOCAL_SAVE_FAILED_MESSAGE,
  type VaultStamp,
} from '@northkeep/sync';
import { folderName } from './memory-view';
import { classifySyncError, type SyncErrorKind } from './sync-errors';

export const DEFAULT_CONNECTOR_SERVER_URL = 'https://northkeep-connector-server.vercel.app';

export const PAIRING_CODE_TTL_SECONDS = 600;

export const CONNECTOR_SUBSCRIPTION_MESSAGE = 'Sharing with web and phone apps is part of the NorthKeep subscription.';

export const CONNECTOR_NETWORK_MESSAGE =
  'We couldn’t reach our server. Check your connection and try again.';

export const NOTHING_SHARED_MESSAGE = 'Nothing is shared yet. Share a folder first.';

export const PHONE_NOT_IN_SYNC_MESSAGE =
  'This phone doesn’t match your other devices yet, so nothing was shared. Wait a minute, then share again.';

export const PHONE_STALE_PUSH_MESSAGE =
  'Another device just sent a newer copy. Wait a minute, then share again.';

/** The same 428 while sharing: the marks were kept, and the button to finish is on this screen. */
export const PHONE_SHARE_STALE_MESSAGE =
  'Another device just sent a newer copy. Wait a minute, then tap Send again. It stays marked Shared.';

/** The push went out and no answer proved what Cloud Connect stored (ADR 0111 D5). */
export const PHONE_PUSH_UNKNOWN_MESSAGE =
  'We couldn’t tell if that went through. It’s marked Shared, because a copy may be there.';

/** Nothing was sent: this phone may not hold the newest vault. */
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

/** The stamp once a vault syncs by changes: the mark keeps the two kinds of version number apart, as on the Mac. */
export function phoneVaultStampV2(syncServerUrl: string, latestSeq: number): VaultStamp {
  const normalized = new URL(syncServerUrl).toString().replace(/\/$/, '');
  return { server: bytesToHex(sha256(utf8ToBytes(`${normalized}#v2`))).slice(0, 16), version: latestSeq };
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
  "This server only takes accounts its owner has turned on, and yours isn't one yet.";

export function shareIdFromConnectorToken(connectorToken: string): string {
  return allowlistHashFromToken(connectorToken);
}

export function allowlistHashFromToken(token: string): string {
  return bytesToHex(sha256(utf8ToBytes(token)));
}

export function mcpUrlFor(server: string): string {
  return connectorMcpUrl(server);
}

export function pairingTimeLeft(secondsLeft: number): string {
  if (secondsLeft <= 0) return 'This code ran out.';
  return secondsLeft > 60 ? `Good for ${Math.ceil(secondsLeft / 60)} minutes.` : `Good for ${secondsLeft} seconds.`;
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
  if (err instanceof PhoneNotInSyncError || err instanceof ShareListChangedError) return { kind: 'failed', errorKind: 'other', message: err.message };
  const friendly = classifySyncError(err);
  if (friendly.kind === 'subscription-required') {
    return {
      kind: 'failed',
      errorKind: friendly.kind,
      message: `${CONNECTOR_SUBSCRIPTION_MESSAGE} ${LAPSED_UNSHARE_HINT}`,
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

export type KeyStep = 'safer' | 'done' | 'moved' | 'close' | 'new' | 'empty';

/** After "Start a new online copy": offer to close the old one first, then say how the new one stands. */
export function afterStartAgain(r: { old_open: boolean; sent: boolean }): { step: KeyStep; then: KeyStep | null } {
  const ready = r.sent ? 'new' : 'empty';
  return r.old_open ? { step: 'close', then: ready } : { step: ready, then: null };
}

/** Which way back the sharing page offers. Unsent folders come before the old copy: until they go up, apps find nothing. */
export type KeyRow = 'safer' | 'moved' | 'unsent' | 'old';
export function keyRow(page: 'safer' | 'moved' | null, at: { ready: boolean; sharing: boolean; unsent: boolean; old_open: boolean }): KeyRow | null {
  if (page !== null || !at.ready) return page;
  return at.sharing && at.unsent ? 'unsent' : at.old_open ? 'old' : null;
}

/** True when a refused share, code or sync means the online copy was moved or closed. */
export async function isMovedAway(failure: Pick<ConnectorFailure, 'errorKind'>, page: (refused: boolean) => Promise<string | null>): Promise<boolean> {
  if (failure.errorKind !== 'moved' && failure.errorKind !== 'deleted') return false;
  return (await page(true).catch(() => null)) === 'moved';
}

export interface SharedScopeStore {
  load(): Promise<string[]>;
  save(scopes: string[]): Promise<void>;
}

export type ShareScopesOutcome =
  | { kind: 'shared'; scopes: string[]; pushed: number }
  /** The scopes stay marked Shared and Send again finishes it (ADR 0111 D5). */
  | { kind: 'kept'; message: string }
  | ConnectorFailure;

export interface ShareScopesPorts {
  /**
   * The phoneVaultStamp, read before anything is written. Throws
   * PhoneNotInSyncError when the phone does not hold exactly the sync
   * server's copy, so nothing is saved and nothing is sent.
   */
  stamp(): Promise<VaultStamp | undefined>;
  /**
   * Mark the chosen scopes in the vault, on this phone only, in one step under
   * the vault gate. Returns the marks it added and every scope now shared.
   */
  mark(): Promise<{ added: ShareMark[]; shared: string[] }>;
  /**
   * Push the plaintext entries of ALL shared scopes ("make these scopes match
   * exactly") with the stamp read before the mark.
   */
  pushScopes(scopes: string[], stamp: VaultStamp | undefined): Promise<{ pushed: number }>;
  /** Which of the added marks a refused push may take back (@northkeep/sync marksToUndo). */
  marksToUndo(error: unknown, added: string[]): Promise<string[]>;
  /** Take back exactly these marks, then push the vault as every edit does. */
  unmark(marks: ShareMark[]): Promise<void>;
  /** Carry the marks to the sync server: the normal push after a save. */
  syncVault(): Promise<void>;
}

/**
 * Share scopes, AFTER the screen's loud confirmation (ADR 0063 D5, ADR 0111).
 * The phone must hold exactly the sync server's copy. Whole-vault sync never
 * pushes first, because its last-writer-wins push could displace a newer Mac
 * vault; sync by changes merges, so there the stamp catches up first. A refused push takes back only
 * this call's own marks; an unknown result keeps them, because an unmarked
 * scope is never cleaned up on the server.
 */
export async function runShareScopes(ports: ShareScopesPorts): Promise<ShareScopesOutcome> {
  let stamp: VaultStamp | undefined;
  let marked: { added: ShareMark[]; shared: string[] };
  try {
    stamp = await ports.stamp();
    marked = await ports.mark();
  } catch (err) {
    return classifyConnectorError(err);
  }
  let pushed: number;
  try {
    ({ pushed } = await ports.pushScopes(marked.shared, stamp));
  } catch (err) {
    const stale = err instanceof ConnectorStalePushError;
    const keep = stale || err instanceof ConnectorPushUnknownError;
    const added = marked.added.map((m) => m.scope);
    try {
      // When even the question fails, a refused push still takes its marks back.
      const undo = keep ? [] : await ports.marksToUndo(err, added).catch(() => added);
      if (undo.length > 0) await ports.unmark(marked.added.filter((m) => undo.includes(m.scope)));
      if (undo.length < added.length) await syncQuietly(ports);
    } catch {
      return { kind: 'kept', message: PHONE_PUSH_UNKNOWN_MESSAGE }; // the marks could not be taken back
    }
    if (keep) return { kind: 'kept', message: stale ? PHONE_SHARE_STALE_MESSAGE : PHONE_PUSH_UNKNOWN_MESSAGE };
    return classifyConnectorError(err);
  }
  await syncQuietly(ports);
  return { kind: 'shared', scopes: marked.added.map((m) => m.scope), pushed };
}

/** A failed vault push must not undo a mark; the next save or wake pushes it, and the sync line says why. */
async function syncQuietly(ports: Pick<ShareScopesPorts, 'syncVault'>): Promise<void> {
  try {
    await ports.syncVault();
  } catch {
    // Reported through the session's sync state.
  }
}

/** Private scopes picked in the Share all list, measured against Cloud Connect's limits. */
export function shareAllTotals(
  list: ShareableScopes,
  ticked: ReadonlySet<string>,
): { scopes: number; count: number; over: boolean } {
  const picked = list.scopes.filter((s) => ticked.has(s.scope));
  const count = picked.reduce((n, s) => n + s.count, 0);
  const bytes = picked.reduce((n, s) => n + s.bytes, 0);
  return {
    scopes: picked.length,
    count,
    over: list.shared.count + count > SHARED_ENTRIES_MAX || list.shared.bytes + bytes > SHARED_TOTAL_MAX_BYTES,
  };
}

/** What Select all ticks: everything that can be shared and was not turned off before. */
export function selectAllScopes(list: ShareableScopes): string[] {
  return list.scopes.filter((s) => s.blocked === null && !s.turned_off_before).map((s) => s.scope);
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
  label?(scope: string): string;
}

export async function applySyncOutcome(outcome: ConnectorSyncOutcome, view: SyncOutcomeView): Promise<void> {
  if (outcome.kind === 'synced') {
    view.setSharedScopes(await view.reloadShared());
    view.setSyncResult(connectorSyncSummary(outcome, view.label));
  } else if (outcome.kind === 'nothing-shared') {
    view.setSyncResult(outcome.message);
  } else {
    view.setSyncError(outcome);
  }
}

export function newlySharedMessage(scope: string, label: (scope: string) => string = folderName): string {
  return `${label(scope)} came from a connected app, so it is shared. You can turn that off above.`;
}

export function heldMessage(name: string): string {
  return `A connected app wrote to ${name}, which is private here. Share it to let that in. The app's version can replace yours, and yours stays in history.`;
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
  label: (scope: string) => string = folderName,
): string {
  const memories = (n: number) => (n === 1 ? '1 new memory' : `${n} new memories`);
  const parts: string[] = [];
  parts.push(
    r.added === 0
      ? 'No new memories from your AI apps.'
      : `${memories(r.added)} from your AI apps came in.`,
  );
  if (r.forgotten > 0) {
    parts.push(r.forgotten === 1 ? '1 was deleted.' : `${r.forgotten} were deleted.`);
  }
  if (r.deduped > 0) {
    parts.push(
      r.deduped === 1 ? '1 was already here.' : `${r.deduped} were already here.`,
    );
  }
  for (const scope of r.newlyShared ?? []) parts.push(newlySharedMessage(scope, label));
  for (const scope of r.held_scopes ?? []) parts.push(heldMessage(label(scope)));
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
