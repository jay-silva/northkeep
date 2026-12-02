import {
  BOARD_DEFAULT_STALE_DAYS,
  BOARD_STATUS_MAX_CHARS,
  buildBoard,
  isProjectDone,
  tameBoardText,
  type BoardSessionInput,
  type BoardView,
} from './project-board.js';
import { ProjectHandoffError, getProjectView, listProjectViews } from './project-handoff.js';
import type { MemoryEntry, ProjectLifecycleStatus } from './types.js';
import type { Vault } from './vault.js';

export const GARDENER_DEFAULT_WITHIN_DAYS = 14;
export const GARDENER_ABANDONED_HOURS = 48;

export interface GardenerTemporalItem {
  id?: string;
  scope: string;
  type: string;
  field: 'due_at' | 'expires_at' | 'review_after' | 'board_dated';
  due_at?: string;
  expires_at?: string;
  review_after?: string;
  date: string;
  overdue: boolean;
  preview: string;
  project?: string;
}

export interface GardenerStaleProjectItem {
  project: string;
  scope: string;
  project_state: ProjectLifecycleStatus;
  state_mismatch: boolean;
  last_activity: string;
  status: string;
}

export interface GardenerAbandonedSessionItem {
  project: string;
  scope: string;
  session_id: string;
  host: string;
  last_read_at: string;
  hours_open: number;
}

export interface GardenerInboxPreview {
  id: string;
  created_at: string;
  preview: string;
}

export interface GardenerReport {
  generated_at: string;
  within_days: number;
  stale_days: number;
  temporal_due: GardenerTemporalItem[];
  stale_projects: GardenerStaleProjectItem[];
  abandoned_sessions: GardenerAbandonedSessionItem[];
  inbox: {
    count: number;
    previews?: GardenerInboxPreview[];
  };
  unresolved_questions_count: number;
}

export interface BuildGardenerOptions {
  now?: Date;
  withinDays?: number;
  staleDays?: number;
  allowedScopes?: string[];
  includeInbox?: boolean;
  includeInboxPreviews?: boolean;
  openSessions?: Array<BoardSessionInput & { project: string; scope: string }>;
}

const PROSE_NON_ACTIVE_PREFIX = /^(?:done|complete|completed|paused|on hold|waiting|archived)(?:$|[.:!\s])/i;

function earliestDueField(entry: MemoryEntry): { field: 'due_at' | 'expires_at' | 'review_after'; iso: string } | null {
  const candidates: Array<{ field: 'due_at' | 'expires_at' | 'review_after'; iso: string }> = [];
  if (entry.due_at) candidates.push({ field: 'due_at', iso: entry.due_at });
  if (entry.expires_at) candidates.push({ field: 'expires_at', iso: entry.expires_at });
  if (entry.review_after) candidates.push({ field: 'review_after', iso: entry.review_after });
  candidates.sort((a, b) => a.iso.localeCompare(b.iso));
  return candidates[0] ?? null;
}

export function buildGardenerReport(vault: Vault, options: BuildGardenerOptions = {}): GardenerReport {
  const now = options.now ?? new Date();
  const withinDays = options.withinDays ?? GARDENER_DEFAULT_WITHIN_DAYS;
  const staleDays = options.staleDays ?? BOARD_DEFAULT_STALE_DAYS;
  const nowIso = now.toISOString();
  const cutoffIso = new Date(now.getTime() + withinDays * 86_400_000).toISOString();

  const effectiveAllowed =
    options.includeInbox === true || options.allowedScopes === undefined
      ? options.allowedScopes
      : options.allowedScopes.filter((s) => s !== 'inbox');

  const temporalDue: GardenerTemporalItem[] = [];
  const rawTemporal = vault.listTemporalDue({
    allowedScopes: effectiveAllowed,
    before: cutoffIso,
  });
  for (const entry of rawTemporal) {
    if (options.includeInbox !== true && entry.scope === 'inbox') continue;
    const earliest = earliestDueField(entry);
    if (!earliest) continue;
    temporalDue.push({
      id: entry.id,
      scope: entry.scope,
      type: entry.type,
      field: earliest.field,
      ...(entry.due_at ? { due_at: entry.due_at } : {}),
      ...(entry.expires_at ? { expires_at: entry.expires_at } : {}),
      ...(entry.review_after ? { review_after: entry.review_after } : {}),
      date: earliest.iso,
      overdue: earliest.iso < nowIso,
      preview: tameBoardText(entry.content, 160),
    });
  }

  const summaries = listProjectViews(vault, effectiveAllowed);
  const views = new Map<string, BoardView>();
  for (const summary of summaries) {
    if (summary.conflict) continue;
    try {
      views.set(summary.project, getProjectView(vault, summary.project, effectiveAllowed));
    } catch (error) {
      if (!(error instanceof ProjectHandoffError)) throw error;
    }
  }

  const projectStateRows = vault.listProjectStates(effectiveAllowed);
  const stateMap = new Map<string, ProjectLifecycleStatus>();
  for (const row of projectStateRows) {
    stateMap.set(row.scope, row.status);
  }

  const sessionMap = new Map<string, BoardSessionInput[]>();
  const abandonedSessions: GardenerAbandonedSessionItem[] = [];
  for (const s of options.openSessions ?? []) {
    const bucket = sessionMap.get(s.project) ?? [];
    bucket.push({ session_id: s.session_id, host: s.host, opened_at: s.opened_at, last_read_at: s.last_read_at });
    sessionMap.set(s.project, bucket);
    const ms = now.getTime() - Date.parse(s.last_read_at);
    if (Number.isFinite(ms) && ms > GARDENER_ABANDONED_HOURS * 3_600_000) {
      abandonedSessions.push({
        project: s.project,
        scope: s.scope,
        session_id: s.session_id,
        host: tameBoardText(s.host, 80),
        last_read_at: s.last_read_at,
        hours_open: Math.floor(ms / 3_600_000),
      });
    }
  }

  const board = buildBoard({
    summaries,
    views,
    projectStates: stateMap,
    now,
    staleDays,
    openSessions: sessionMap,
  });

  for (const dated of board.dated.rows) {
    if (`${dated.date}T23:59:59Z` > cutoffIso) continue;
    temporalDue.push({
      scope: `project:${dated.project}`,
      type: 'working',
      field: 'board_dated',
      date: dated.date,
      overdue: dated.date < nowIso.slice(0, 10),
      preview: dated.line,
      project: dated.project,
    });
  }
  temporalDue.sort((a, b) => a.date.localeCompare(b.date));

  const staleSet = new Map(board.stale.rows.map((r) => [r.project, r]));
  const staleProjects: GardenerStaleProjectItem[] = [];
  for (const summary of summaries) {
    const view = views.get(summary.project);
    const explicit = stateMap.get(summary.scope);
    const statusText = tameBoardText(view?.status ?? summary.status ?? '', BOARD_STATUS_MAX_CHARS);
    const effectiveState: ProjectLifecycleStatus =
      explicit ?? (isProjectDone(statusText) ? 'done' : 'active');
    const proseLooksNonActive = PROSE_NON_ACTIVE_PREFIX.test(statusText);
    const mismatch =
      explicit !== undefined &&
      ((explicit === 'active' && proseLooksNonActive) ||
        ((explicit === 'done' || explicit === 'archived') && !isProjectDone(statusText) && !/archived/i.test(statusText)));
    const staleRow = staleSet.get(summary.project);
    if (staleRow || mismatch) {
      staleProjects.push({
        project: summary.project,
        scope: summary.scope,
        project_state: effectiveState,
        state_mismatch: mismatch,
        last_activity: staleRow?.last_activity ?? summary.updated_at ?? '',
        status: staleRow?.status ?? statusText,
      });
    }
  }

  const inboxRows = vault
    .list({ scope: 'inbox', includeSuperseded: false })
    .filter((e) => e.superseded_at === null && e.forgotten_at === null);
  const inboxSection: GardenerReport['inbox'] = {
    count: inboxRows.length,
    ...(options.includeInboxPreviews === true
      ? {
          previews: inboxRows.slice(-10).map((e) => ({
            id: e.id,
            created_at: e.created_at,
            preview: tameBoardText(e.content, 140),
          })),
        }
      : {}),
  };

  let unresolvedQuestionsCount = 0;
  try {
    const waiting = vault.waitingQuestions();
    for (const q of waiting) {
      if (effectiveAllowed !== undefined && !effectiveAllowed.includes(q.record.scope)) continue;
      if (options.includeInbox !== true && q.record.scope === 'inbox') continue;
      unresolvedQuestionsCount += 1;
    }
  } catch {
    unresolvedQuestionsCount = 0;
  }

  return {
    generated_at: nowIso,
    within_days: withinDays,
    stale_days: staleDays,
    temporal_due: temporalDue,
    stale_projects: staleProjects,
    abandoned_sessions: abandonedSessions,
    inbox: inboxSection,
    unresolved_questions_count: unresolvedQuestionsCount,
  };
}

export function formatGardenerBriefLines(report: GardenerReport): string[] {
  const lines: string[] = [];
  if (report.temporal_due.length > 0) {
    lines.push(`Due or expiring items (${report.temporal_due.length}):`);
    for (const item of report.temporal_due.slice(0, 10)) {
      const flag = item.overdue ? 'OVERDUE' : item.field;
      lines.push(`- [${flag}] ${item.date.slice(0, 10)} (${item.scope}): ${item.preview}`);
    }
  }
  if (report.stale_projects.length > 0) {
    lines.push(`Stale or mismatched projects (${report.stale_projects.length}):`);
    for (const p of report.stale_projects.slice(0, 10)) {
      const tag = p.state_mismatch ? `${p.project_state}, state_mismatch` : p.project_state;
      lines.push(`- ${p.project} [${tag}] (${p.last_activity || 'unknown'}): ${p.status}`);
    }
  }
  if (report.abandoned_sessions.length > 0) {
    lines.push(`Abandoned open sessions >48h (${report.abandoned_sessions.length}):`);
    for (const s of report.abandoned_sessions.slice(0, 10)) {
      lines.push(`- ${s.project} (${s.hours_open}h open via ${s.host || 'mcp'})`);
    }
  }
  lines.push(`Unfiled inbox captures: ${report.inbox.count}`);
  lines.push(`Unresolved contradictions/questions: ${report.unresolved_questions_count}`);
  return lines;
}
