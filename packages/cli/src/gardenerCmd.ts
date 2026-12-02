import {
  buildGardenerReport,
  formatGardenerBriefLines,
  listProjectViews,
  GARDENER_DEFAULT_WITHIN_DAYS,
} from '@northkeep/core';
import { openSessions, readCallLogStrict } from '@northkeep/mcp-server';
import type { WithVault } from './shareCmd.js';

export interface GardenerCmdOptions {
  days?: string;
  staleDays?: string;
  inbox?: boolean;
  json?: boolean;
}

function parseIntOpt(raw: string | undefined, fallback: number, min: number, max: number, label: string, fail: (m: string) => never): number {
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < min || n > max || String(n) !== raw.trim()) {
    fail(`${label} must be an integer between ${min} and ${max}.`);
  }
  return n;
}

/**
 * `northkeep gardener` / `northkeep brief`: read-only review of due/expiring items,
 * stale or state-mismatched projects, abandoned >48h open sessions, inbox items,
 * and unresolved contradictions/questions.
 */
export async function gardenerCmd(
  options: GardenerCmdOptions,
  withVault: WithVault,
  fail: (m: string) => never,
): Promise<void> {
  const withinDays = parseIntOpt(options.days, GARDENER_DEFAULT_WITHIN_DAYS, 1, 3650, '--days', fail);
  const staleDays = parseIntOpt(options.staleDays, 14, 0, 3650, '--stale-days', fail);

  const report = await withVault((vault) => {
    const now = new Date();
    const collectedOpen: Array<{ project: string; scope: string; session_id: string; host: string; opened_at: string; last_read_at: string }> = [];
    try {
      const rows = readCallLogStrict();
      for (const summary of listProjectViews(vault)) {
        for (const s of openSessions(rows, summary.scope, '', now)) {
          collectedOpen.push({ ...s, project: summary.project, scope: summary.scope });
        }
      }
    } catch {
      // Call log unavailable or unreadable; omit open sessions cleanly.
    }
    return buildGardenerReport(vault, {
      now,
      withinDays,
      staleDays,
      includeInbox: true,
      includeInboxPreviews: options.inbox === true,
      openSessions: collectedOpen,
    });
  });

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`NorthKeep Gardener Brief (${report.generated_at.slice(0, 10)}, next ${report.within_days}d):`);
  for (const line of formatGardenerBriefLines(report)) {
    console.log(line);
  }
  if (report.inbox.previews && report.inbox.previews.length > 0) {
    console.log('Inbox previews (unreviewed, read-only):');
    for (const item of report.inbox.previews) {
      console.log(`- [${item.id.slice(0, 8)}] (${item.created_at.slice(0, 10)}): ${item.preview}`);
    }
  }
}
