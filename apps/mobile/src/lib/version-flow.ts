import { ConnectorOversizeError, settledIds, type PendingSnapshot, type SettledVersions, type SettleOutcome, type VersionChoice, type WaitingVersions } from '@northkeep/sync';
import { REVIEW_CHANGED, REVIEW_NOT_IN_SYNC, REVIEW_SAVED_NOT_SENT, type ReviewPorts } from './review-flow';

export const VERSION_NEWER = 'A newer update to this project just arrived, so nothing changed. Open NorthKeep on your Mac to decide.';
export const VERSION_SETTLED = 'This was already decided. Nothing changed.';
export const VERSION_NOT_SAVED = 'This phone couldn’t save that, so nothing changed. Try again.';
export const VERSION_TOO_LONG = 'Saved on this phone. Your AI apps can’t see it yet, because a shared memory is too long.';

export interface VersionPorts extends Pick<ReviewPorts, 'syncCheck' | 'fetchPending' | 'ack' | 'pushVault' | 'pushCloud'> {
  /** 'not-saved': the open vault no longer holds the choice either. */
  settle(pending: PendingSnapshot, project: string, shownHash: string, choice: VersionChoice): Promise<SettleOutcome | 'not-saved'>;
  /** From the open vault, so only a reason to look closer. */
  looksSettled(pending: PendingSnapshot): Promise<SettledVersions>;
  /** From the file the sync server holds. Null when that cannot be shown. */
  provenSettled(pending: PendingSnapshot): Promise<{ settled: SettledVersions; vaultVersion: number | null } | null>;
  /** The last push replaced another device's newer copy, and none has gone cleanly since. */
  pushHeld(): Promise<boolean>;
  discard(serverIds: string[]): Promise<void>;
}

/** Merging sync shows no whole-file hash, so only what was there before and after a sync counts. */
export function settledInBoth(before: SettledVersions, after: SettledVersions): SettledVersions {
  const had = new Set(settledIds(before));
  return {
    taken: after.taken.filter((t) => had.has(t.server_id)),
    edited: after.edited.filter((id) => had.has(id)),
    kept: after.kept.filter((id) => had.has(id)),
  };
}

export type ClearResult = { kind: 'nothing' } | { kind: 'cleared' } | { kind: 'waiting'; tooLong?: string };

/**
 * The only code that clears a waiting version. It is told nothing about what was just chosen: a press and
 * every refresh call it alike, and it trusts only what the synced file holds.
 */
export async function clearSettled(ports: VersionPorts, fetched?: PendingSnapshot): Promise<ClearResult> {
  try {
    const pending = fetched ?? (await ports.fetchPending());
    if (settledIds(await ports.looksSettled(pending)).length === 0) return { kind: 'nothing' };
    const proof = await ports.provenSettled(pending);
    if (proof === null || settledIds(proof.settled).length === 0) return { kind: 'waiting' };
    const { taken, edited, kept } = proof.settled;
    if (await ports.pushHeld()) {
      // The apps may hold that device's newer work, so send nothing. Dropping a turned-down version only gives them back the last shared text.
      if (kept.length > 0) await ports.discard(kept);
      return { kind: 'waiting' };
    }
    if (taken.length > 0) await ports.ack({ acked: taken, forgets: [], replaces: [] });
    let pushError: unknown = null;
    try {
      await ports.pushCloud(proof.vaultVersion);
    } catch (err) {
      pushError = err ?? new Error('push failed');
    }
    const done = pushError === null ? [...edited, ...kept] : kept;
    if (done.length > 0) await ports.discard(done);
    if (pushError === null) return { kind: 'cleared' };
    const tooLong = pushError instanceof ConnectorOversizeError ? pushError.entries[0]?.id : undefined;
    return { kind: 'waiting', ...(tooLong !== undefined ? { tooLong } : {}) };
  } catch {
    return { kind: 'waiting' };
  }
}

export type VersionResult =
  | { kind: 'done'; note?: string; tooLong?: string }
  | { kind: 'refused'; message: string }
  | { kind: 'changed'; message: string };

/** What the project page says after a choice. */
export interface VersionNotice {
  project: string;
  done: string;
  note?: string;
  /** The shared memory that is too long to send. */
  tooLong?: string;
}

export async function settleVersions(ports: VersionPorts, shown: Pick<WaitingVersions, 'project' | 'hash'>, choice: VersionChoice): Promise<VersionResult> {
  if ((await ports.syncCheck()) === 'behind') return { kind: 'refused', message: REVIEW_NOT_IN_SYNC };
  const pending = await ports.fetchPending();
  const out = await ports.settle(pending, shown.project, shown.hash, choice);
  switch (out) {
    case 'changed':
      return { kind: 'changed', message: REVIEW_CHANGED };
    case 'gone':
      return { kind: 'refused', message: VERSION_SETTLED };
    case 'newer':
      return { kind: 'refused', message: VERSION_NEWER };
    case 'not-saved':
      return { kind: 'refused', message: VERSION_NOT_SAVED };
    case 'done':
      break;
  }
  await ports.pushVault().catch(() => undefined);
  const cleared = await clearSettled(ports);
  if (cleared.kind !== 'waiting') return { kind: 'done' };
  return cleared.tooLong !== undefined ? { kind: 'done', note: VERSION_TOO_LONG, tooLong: cleared.tooLong } : { kind: 'done', note: REVIEW_SAVED_NOT_SENT };
}
