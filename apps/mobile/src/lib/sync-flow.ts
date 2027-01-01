import type { SyncErrorKind } from './sync-errors';

export type SyncStatus = 'idle' | 'syncing' | 'synced' | 'conflict-recovered' | 'error';

export interface SyncState {
  status: SyncStatus;
  version: number;
  detail: string | null;
  errorKind?: SyncErrorKind;
}

export type SyncEvent =
  | { type: 'start' }
  /** No sync server on this phone: not a failure, so nothing red. A deleted-data notice stays. */
  | { type: 'off' }
  | { type: 'synced'; version: number }
  | {
      type: 'conflict-recovered';
      version: number;
      displacedOwnUpload?: boolean;
    }
  | { type: 'error'; message: string; kind?: SyncErrorKind };

export interface PushResultLike {
  ok: boolean;
  conflict: boolean;
  version: number;
  sha256?: string;
  generation?: number;
}

export function initialSyncState(version = 0): SyncState {
  return { status: 'idle', version, detail: null };
}

export function reduceSync(state: SyncState, event: SyncEvent): SyncState {
  switch (event.type) {
    case 'start':
      return { ...state, status: 'syncing', detail: null, errorKind: undefined };
    case 'off':
      return state.errorKind === 'deleted' ? state : initialSyncState(state.version);
    case 'synced':
      return { status: 'synced', version: event.version, detail: null };
    case 'conflict-recovered':
      return {
        status: 'conflict-recovered',
        version: event.version,
        detail: event.displacedOwnUpload
          ?
            'A newer save replaced this one. This phone kept a copy.'
          : 'Another device made changes too. Yours were kept, and this phone saved a copy of theirs.',
      };
    case 'error':
      return { ...state, status: 'error', detail: event.message, errorKind: event.kind };
    default: {
      const _never: never = event;
      return state;
    }
  }
}

export function pushRequiresConflictRecovery(result: PushResultLike): boolean {
  return result.ok === false && result.conflict === true;
}

export function conflictRepushBaseVersion(conflict: PushResultLike, lastKnown: number): number {
  return Number.isInteger(conflict.version) && conflict.version >= 0 ? conflict.version : lastKnown;
}

export function conflictRepushSyncGeneration(localGen: number, remoteGen: number): number {
  return Math.max(localGen, remoteGen) + 1;
}

export function nextPushGeneration(currentStamp: number, lastSyncGeneration: number | null): number | null {
  if (lastSyncGeneration === null) return currentStamp + 1;
  if (currentStamp <= lastSyncGeneration) return lastSyncGeneration + 1;
  return null;
}

export interface SyncBaseline {
  version: number;
  sha: string | null;
  generation: number | null;
  pendingStampSha?: string | null;
}

const HEX_SHA_RE = /^[0-9a-f]{64}$/;

function validSha(value: unknown): value is string {
  return typeof value === 'string' && HEX_SHA_RE.test(value);
}

export function parseSyncBaseline(raw: string | null): SyncBaseline | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;
  if (!Number.isInteger(value.version) || (value.version as number) < 0) return null;
  if (!(value.sha === null || value.sha === undefined || validSha(value.sha))) return null;
  if (
    !(
      value.generation === null ||
      value.generation === undefined ||
      (Number.isInteger(value.generation) && (value.generation as number) >= 0)
    )
  ) {
    return null;
  }
  if (!(value.pendingStampSha === null || value.pendingStampSha === undefined || validSha(value.pendingStampSha))) {
    return null;
  }
  return {
    version: value.version as number,
    sha: validSha(value.sha) ? value.sha : null,
    generation: typeof value.generation === 'number' ? value.generation : null,
    pendingStampSha: validSha(value.pendingStampSha) ? value.pendingStampSha : null,
  };
}

export function serializeSyncBaseline(baseline: SyncBaseline): string {
  return JSON.stringify({
    version: baseline.version,
    sha: baseline.sha,
    generation: baseline.generation,
    pendingStampSha: baseline.pendingStampSha ?? null,
  });
}

export type RepairPlan = 'record-baseline' | 'fast-forward';

export function decideRepair(statusSha: string | null, currentSha: string | null): RepairPlan {
  return statusSha !== null && currentSha !== null && statusSha === currentSha
    ? 'record-baseline'
    : 'fast-forward';
}

export function nextPushGenerationWithPending(input: {
  currentStamp: number;
  lastSyncGeneration: number | null;
  currentSha: string | null;
  pendingStampSha: string | null | undefined;
}): number | null {
  const next = nextPushGeneration(input.currentStamp, input.lastSyncGeneration);
  if (next === null) return null;
  if (
    input.lastSyncGeneration === null &&
    input.pendingStampSha != null &&
    input.currentSha !== null &&
    input.currentSha === input.pendingStampSha
  ) {
    return null;
  }
  return next;
}

export function pulledBlobIsReplay(pulledGeneration: number, lastSyncGeneration: number | null): boolean {
  return pulledGeneration < (lastSyncGeneration ?? 0);
}

export function conflictDisplacedOwnUpload(displacedSha: string | null, lastSyncedSha: string | null): boolean {
  return displacedSha !== null && lastSyncedSha !== null && displacedSha === lastSyncedSha;
}

export interface SyncAfterSavePorts {
  hasMasterKey(): boolean;
  loadBaseVersion(): Promise<number>;
  push(baseVersion: number, opts?: { skipGenerationBump?: boolean }): Promise<PushResultLike>;
  fetchRemote(): Promise<{ version: number } | null>;
  verifyRemoteOpens(): boolean;
  remoteSyncGeneration(): number;
  localSyncGeneration(): number | Promise<number>;
  applyConflictRepushGeneration(nextGeneration: number): void | Promise<void>;
  stashRemote(): void;
  displacedRemoteWasOwnUpload?(): boolean | Promise<boolean>;
  /** Runs before another device's newer copy is replaced. If it throws, nothing is replaced. */
  beforeReplacingRemote?(): Promise<void>;
  saveBaseVersion(version: number, sha256?: string, generation?: number): Promise<void>;
  adoptGeneration?(generation: number): void;
}

export async function runSyncAfterSave(ports: SyncAfterSavePorts): Promise<SyncEvent> {
  const base = await ports.loadBaseVersion();
  const push1 = await ports.push(base);
  if (push1.ok) {
    if (push1.generation !== undefined) ports.adoptGeneration?.(push1.generation);
    await ports.saveBaseVersion(push1.version, push1.sha256, push1.generation);
    return { type: 'synced', version: push1.version };
  }
  if (!pushRequiresConflictRecovery(push1)) {
    return { type: 'error', message: 'The push was refused for an unexpected reason.' };
  }
  if (!ports.hasMasterKey()) {
    return { type: 'error', message: 'Unlock the vault to resolve the sync conflict.' };
  }
  const remote = await ports.fetchRemote();
  if (remote === null) {
    return { type: 'error', message: 'The server changed during sync. Your edit is saved here; try syncing again.' };
  }
  if (!ports.verifyRemoteOpens()) {
    return {
      type: 'error',
      message:
        'The other version on the server did not open with your key, so nothing was overwritten. ' +
        'Your edit is saved on this phone.',
    };
  }
  ports.stashRemote();
  const displacedOwnUpload = (await ports.displacedRemoteWasOwnUpload?.()) === true;
  if (!displacedOwnUpload) await ports.beforeReplacingRemote?.();
  const nextGen = conflictRepushSyncGeneration(await ports.localSyncGeneration(), ports.remoteSyncGeneration());
  await ports.applyConflictRepushGeneration(nextGen);
  const base2 = conflictRepushBaseVersion(push1, base);
  const push2 = await ports.push(base2, { skipGenerationBump: true });
  if (!push2.ok) {
    return {
      type: 'error',
      message: 'Another device is syncing at the same time. Your edit is saved here; sync again in a moment.',
    };
  }
  if (push2.generation !== undefined) ports.adoptGeneration?.(push2.generation);
  await ports.saveBaseVersion(push2.version, push2.sha256, push2.generation ?? nextGen);
  return displacedOwnUpload
    ? { type: 'conflict-recovered', version: push2.version, displacedOwnUpload: true }
    : { type: 'conflict-recovered', version: push2.version };
}

export function isSyncing(status: SyncStatus): boolean {
  return status === 'syncing';
}

export function syncStatusLabel(status: SyncStatus): string {
  switch (status) {
    case 'idle':
      return 'Idle';
    case 'syncing':
      return 'Syncing...';
    case 'synced':
      return 'Synced';
    case 'conflict-recovered':
      return 'Conflict resolved';
    case 'error':
      return 'Sync error';
  }
}

export type WakeAction =
  | 'none'
  | 'retry-push'
  | 'pull'
  | 'check'
  | 'establish'
  | 'needs-pull'
  | 'repair'
  | 'clear-dirty';

export const NEEDS_PULL_MESSAGE =
  "The server's copy differs from this phone's. Pull to replace this phone's vault; a copy is kept.";

export interface WakeInput {
  unlocked: boolean;
  configured: boolean;
  status: SyncStatus;
  errorKind?: SyncErrorKind;
  localDirty: boolean;
  localChanged: boolean;
  baselineKnown: boolean;
  remoteVersion: number | null;
  lastSyncedVersion: number;
}

export function vaultUnchangedSinceSync(lastSyncSha: string | null, currentSha: string | null): boolean {
  return lastSyncSha !== null && currentSha !== null && lastSyncSha === currentSha;
}

export function localBytesMoved(expectedSha: string | undefined, currentSha: string | null): boolean {
  if (expectedSha === undefined) return false;
  return currentSha === null || currentSha !== expectedSha;
}

export function hasUnpushedBytes(input: {
  localDirty: boolean;
  lastSyncSha: string | null;
  currentSha: string | null;
}): boolean {
  if (input.localDirty) return true;
  return !vaultUnchangedSinceSync(input.lastSyncSha, input.currentSha);
}

export function establishBaseVersion(remoteVersion: number | null, lastSyncedVersion: number): number {
  return remoteVersion === null ? 0 : lastSyncedVersion;
}

export function decideWakeAction(input: WakeInput): WakeAction {
  if (!input.unlocked || !input.configured) return 'none';
  if (input.status === 'syncing') return 'none';
  if (input.status === 'error' && (input.errorKind === 'subscription-required' || input.errorKind === 'not-enabled' || input.errorKind === 'deleted')) {
    return 'none';
  }
  if (input.localDirty && !input.localChanged) return 'clear-dirty';
  if (input.localDirty) return 'retry-push';
  if (!input.baselineKnown) {
    if (input.remoteVersion === null) return 'check';
    return input.remoteVersion === input.lastSyncedVersion ? 'establish' : 'needs-pull';
  }
  if (input.localChanged) return 'repair';
  if (input.remoteVersion === null) return 'check';
  if (input.remoteVersion > input.lastSyncedVersion) return 'pull';
  return 'none';
}

export function syncAgeLabel(lastSyncedAt: string | null, now: number = Date.now()): string | null {
  if (!lastSyncedAt) return null;
  const then = Date.parse(lastSyncedAt);
  if (Number.isNaN(then)) return null;
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

export function syncAgeLine(lastSyncedAt: string | null, now: number = Date.now()): string | null {
  const label = syncAgeLabel(lastSyncedAt, now);
  if (label === null) return null;
  const then = Date.parse(lastSyncedAt as string);
  const stale = now - then >= 60 * 60 * 1000;
  return stale ? `Last synced ${label}` : `Synced ${label}`;
}
