import { isProjectScope, projectScope, type MemoryEntry, type Vault } from '@northkeep/core';
import { keepVersionsInVault, planDownSync, takeVersionInVault, type ConflictReason, type DownSyncConflict, type PendingRow, type PendingSnapshot } from './connector-client.js';

/** ADR 0117: the waiting project versions a phone may settle, and which of them this vault has settled. */

const OFFERED: ReadonlySet<ConflictReason> = new Set<ConflictReason>(['moved', 'stale', 'legacy', 'milestones_changed']);

export interface WaitingVersion extends DownSyncConflict {
  /** When the version it started from was saved; null when that is unknown. */
  base_updated_at: string | null;
}

export interface WaitingVersions {
  project: string;
  local: { revision: string; content: string; updated_at: string };
  /** Sorted by id: the server promises no order. */
  rows: WaitingVersion[];
  /** Covers everything shown. A press carries it back, and writes nothing when it differs. */
  hash: string;
}

export interface SettledVersions {
  /** Taken, and still the current text: safe to acknowledge under the current revision's id. */
  taken: Array<{ server_id: string; local_entry_id: string }>;
  /** Taken, then edited: acknowledging would put the old text back under the newer revision's id. */
  edited: string[];
  /** Kept as a memory. */
  kept: string[];
}

type ConnectorMark = { server_id?: unknown; discarded?: unknown };
const markOf = (e: MemoryEntry): ConnectorMark => (e.metadata?.connector as ConnectorMark | undefined) ?? {};

function projectRows(pending: PendingSnapshot): PendingRow[] {
  return pending.entries.filter((r) => r.type === 'working' && isProjectScope(r.scope));
}

/** Which waiting rows this vault already settled. For clearing, `vault` must be opened from the synced file. */
export function settledVersions(vault: Vault, pending: PendingSnapshot): SettledVersions {
  const out: SettledVersions = { taken: [], edited: [], kept: [] };
  const byScope = new Map<string, MemoryEntry[]>();
  for (const row of projectRows(pending)) {
    let entries = byScope.get(row.scope);
    if (entries === undefined) {
      entries = vault.list({ scope: row.scope, includeSuperseded: true, includeForgotten: true });
      byScope.set(row.scope, entries);
    }
    const docs = entries.filter((e) => e.type === 'working' && e.forgotten_at === null);
    if (docs.some((e) => markOf(e).server_id === row.server_id)) {
      const heads = docs.filter((e) => e.superseded_at === null);
      const head = heads.length === 1 ? heads[0]! : null;
      // Later revisions copy the mark, so the head took this row only if the revision before it lacks the mark.
      const before = head === null ? undefined : docs.find((e) => e.superseded_by === head.id);
      if (head !== null && before !== undefined && markOf(head).server_id === row.server_id && markOf(before).server_id !== row.server_id) {
        out.taken.push({ server_id: row.server_id, local_entry_id: head.id });
      } else {
        out.edited.push(row.server_id);
      }
    } else if (entries.some((e) => e.forgotten_at === null && e.superseded_at === null && markOf(e).discarded === row.server_id)) {
      out.kept.push(row.server_id);
    }
  }
  return out;
}

export function settledIds(settled: SettledVersions): string[] {
  return [...settled.taken.map((t) => t.server_id), ...settled.edited, ...settled.kept];
}

/**
 * Every project with versions a phone may settle. Left to the Mac: pages, versions that would share a
 * project, bring back a deleted one or meet two current documents, and projects with a newer ordinary update.
 */
export function waitingVersions(vault: Vault, pending: PendingSnapshot): WaitingVersions[] {
  const plan = planDownSync({ vault, pending });
  const settled = new Set(settledIds(settledVersions(vault, pending)));
  const newer = new Set(plan.replacements.map((r) => r.scope));
  const grouped = new Map<string, DownSyncConflict[]>();
  for (const c of plan.conflicts) {
    if (c.kind === 'page' || c.shares_scope || c.local_revision === null || !OFFERED.has(c.reason)) continue;
    if (newer.has(c.scope) || settled.has(c.server_id)) continue;
    grouped.set(c.project, [...(grouped.get(c.project) ?? []), c]);
  }
  const out: WaitingVersions[] = [];
  for (const [project, conflicts] of grouped) {
    const docs = vault.list({ scope: projectScope(project), type: 'working', includeSuperseded: true, includeForgotten: true });
    const head = docs.find((e) => e.id === conflicts[0]!.local_revision);
    if (head === undefined) continue;
    const times = new Map(docs.map((e) => [e.id, e.created_at]));
    const rows = conflicts
      .map((c): WaitingVersion => ({ ...c, base_updated_at: c.base_revision === null ? null : (times.get(c.base_revision) ?? null) }))
      .sort((a, b) => (a.server_id < b.server_id ? -1 : 1));
    const local = { revision: head.id, content: head.content, updated_at: head.created_at };
    const hash = JSON.stringify([project, local.revision, local.content, rows.map((r) => [r.server_id, r.base_revision, r.reason, r.content, r.app ?? null, r.pass_changes])]);
    out.push({ project, local, rows, hash });
  }
  return out;
}

/** An ordinary update waits for this project, so asking about older versions would hide a newer one. */
export function newerUpdateWaits(vault: Vault, pending: PendingSnapshot, project: string): boolean {
  return planDownSync({ vault, pending }).replacements.some((r) => r.scope === projectScope(project));
}

export type VersionChoice = { kind: 'keep' } | { kind: 'use'; server_id: string };
export type SettleOutcome = 'done' | 'changed' | 'gone' | 'newer';

/**
 * One press, vault half. Writes nothing unless what waits now is exactly what was shown. Throws when it
 * cannot save: the caller must then drop the open vault, which holds the unsaved choice.
 */
export function settleVersionsInVault(opts: {
  vault: Vault;
  pending: PendingSnapshot;
  project: string;
  shownHash: string;
  choice: VersionChoice;
  clientLabel: string;
  now?: Date;
}): SettleOutcome {
  const { vault, pending, project, choice, clientLabel } = opts;
  if (newerUpdateWaits(vault, pending, project)) return 'newer';
  const waiting = waitingVersions(vault, pending).find((w) => w.project === project);
  if (waiting === undefined) return 'gone';
  if (waiting.hash !== opts.shownHash) return 'changed';
  if (choice.kind === 'keep') {
    keepVersionsInVault({ vault, scope: projectScope(project), rows: waiting.rows, clientLabel, now: opts.now });
    return 'done';
  }
  const row = waiting.rows.find((r) => r.server_id === choice.server_id);
  if (row === undefined) return 'changed';
  takeVersionInVault({ vault, project, row, expected_revision: waiting.local.revision, clientLabel });
  return 'done';
}
