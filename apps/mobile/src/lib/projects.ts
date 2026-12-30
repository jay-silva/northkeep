import {
  ProjectHandoffError,
  boardStatusLine,
  getProjectView,
  listProjectOverview,
  splitLogEntries,
  type ListFilter,
  type MemoryEntry,
  type MilestonePlan,
  type MilestoneSummary,
  type ProjectFileReference,
  type ProjectVaultReader,
} from '@northkeep/core';

const HANDLED_FILTER_KEYS = new Set(['type', 'scope', 'allowedScopes', 'includeSuperseded', 'includeForgotten']);

export function entriesReader(entries: readonly MemoryEntry[]): ProjectVaultReader {
  return {
    list(filter: ListFilter = {}) {
      for (const key of Object.keys(filter)) {
        if (!HANDLED_FILTER_KEYS.has(key)) throw new Error(`entriesReader does not support the "${key}" filter.`);
      }
      return entries.filter(
        (e) =>
          (filter.type === undefined || e.type === filter.type) &&
          (filter.scope === undefined || e.scope === filter.scope) &&
          (filter.allowedScopes === undefined || filter.allowedScopes.includes(e.scope)),
      );
    },
    getVaultId: () => '',
    sharedScopes: () => [],
  };
}

export function progressLine(summary: MilestoneSummary | null): string {
  if (summary === null) return 'No plan yet';
  const where = summary.current ? `${summary.current.id} ${summary.current.title}` : 'All passed';
  return `${summary.passed} of ${summary.total} · ${where}`;
}

export interface ProjectRow {
  slug: string;
  name: string;
  statusLine: string;
  updatedAt: string | null;
  appName: string | null;
  notes: string[];
  nextAction: string;
  searchText: string;
  conflict: boolean;
  draft: boolean;
  milestones: MilestoneSummary | null;
  progress: string | null;
}

function compareRows(a: ProjectRow, b: ProjectRow): number {
  if (a.conflict !== b.conflict) return a.conflict ? -1 : 1;
  if (a.updatedAt === b.updatedAt) return a.slug.localeCompare(b.slug);
  if (a.updatedAt === null) return 1;
  if (b.updatedAt === null) return -1;
  return a.updatedAt < b.updatedAt ? 1 : -1;
}

/** Longer than two lines on the widest phone, so the screen ends the text with "…", not a cut word. */
const STATUS_MAX_CHARS = 400;

/** Every project on this phone: conflicting projects first, then newest update first. */
export function projectRows(entries: readonly MemoryEntry[]): ProjectRow[] {
  const rows = listProjectOverview(entriesReader(entries)).map((p): ProjectRow => {
    const notes: string[] = [];
    if (p.conflict) notes.push('Open NorthKeep on your Mac to choose which version to keep.');
    if (p.draft) notes.push('Draft');
    if (p.imported) notes.push('Imported; the date is when it was imported');
    const line = p.status === null ? '' : boardStatusLine(p.status, STATUS_MAX_CHARS);
    return {
      slug: p.project,
      name: p.title ?? projectName(p.project),
      statusLine: line.length > 0 ? line : p.conflict ? 'More than one version is saved' : 'Nothing written yet',
      updatedAt: p.updated_at,
      appName: p.last_writer_host,
      notes,
      nextAction: p.conflict ? '' : textBlocks(p.next_actions ?? '').find(block => block.text.trim())?.text ?? '',
      searchText: [p.project, p.title, p.status, p.next_actions].filter(Boolean).join(' ').toLocaleLowerCase(),
      conflict: p.conflict,
      draft: p.draft,
      milestones: p.milestones,
      progress: p.conflict ? null : progressLine(p.milestones),
    };
  });
  return rows.sort(compareRows);
}

export function filterProjectRows(rows: readonly ProjectRow[], query: string): ProjectRow[] {
  const words = query.trim().toLocaleLowerCase();
  return rows.filter((row) => row.searchText.includes(words));
}

/** A project with no title of its own, in words rather than its short code. */
export function projectName(slug: string): string {
  const words = slug.split('-').filter(Boolean).map((part) => part[0]!.toUpperCase() + part.slice(1)).join(' ');
  return words || slug;
}

export function firstSentence(text: string): string {
  const first = text.trim().split('\n')[0]!.replace(/^#{1,6}\s+/, '').replace(/\*\*|__|`/g, '');
  const end = first.search(/[.!?](\s|$)/);
  if (end >= 0 && end < 240) return first.slice(0, end + 1);
  return first.length > 240 ? `${first.slice(0, 240).replace(/\s+\S*$/, '')}…` : first;
}

export function continueRequest(project: { slug: string; name: string }): string {
  return `Let’s work on my NorthKeep project “${project.name}” (${project.slug}).`;
}

export function newProjectRequest(name: string): string {
  return `Start a NorthKeep project called “${name.trim()}”. Suggest the steps first, and create it once I agree.`;
}

export type TextBlock = { kind: 'item'; text: string } | { kind: 'paragraph'; text: string };

export function textBlocks(body: string): TextBlock[] {
  const blocks: TextBlock[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length > 0) blocks.push({ kind: 'paragraph', text: paragraph.join('\n') });
    paragraph = [];
  };
  for (const raw of body.split('\n')) {
    const line = raw.trimEnd();
    const bullet = /^\s*(?:[-*]|\d+[.)])\s+(.*)$/.exec(line);
    if (bullet) {
      flush();
      blocks.push({ kind: 'item', text: bullet[1]! });
    } else if (line.trim().length === 0) {
      flush();
    } else if (paragraph.length === 0 && blocks.at(-1)?.kind === 'item' && /^\s+\S/.test(raw)) {
      const last = blocks.at(-1)!;
      last.text += '\n' + line.trim();
    } else {
      paragraph.push(line);
    }
  }
  flush();
  return blocks;
}

export type MilestoneMark = 'you' | 'agent' | 'current' | 'open';

export interface MilestoneLine {
  id: string;
  title: string;
  mark: MilestoneMark;
  sub: string | null;
  label: string;
}

export type MilestonesView =
  | { kind: 'absent' }
  | { kind: 'none'; reason: string }
  | { kind: 'unreadable' }
  | { kind: 'plan'; passed: number; total: number; nowOn: string | null; lines: MilestoneLine[] };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function passedLine(on: string, by: 'you' | 'agent', thisYear: number): string {
  const [year, month, day] = on.split('-').map(Number) as [number, number, number];
  const date = `${MONTHS[month - 1]} ${day}${year === thisYear ? '' : `, ${year}`}`;
  return `Passed ${date} · ${by === 'you' ? 'you confirmed' : 'reported by an AI app'}`;
}

export function milestonesView(plan: MilestonePlan, thisYear: number): MilestonesView {
  switch (plan.kind) {
    case 'absent':
      return { kind: 'absent' };
    case 'none':
      return { kind: 'none', reason: plan.reason };
    case 'malformed':
      return { kind: 'unreadable' };
    case 'plan': {
      let currentSeen = false;
      const lines = plan.items.map((item): MilestoneLine => {
        const name = `${item.id} ${item.title}`;
        if (item.state === 'passed') {
          const sub = passedLine(item.on, item.by, thisYear);
          return { id: item.id, title: item.title, mark: item.by, sub, label: `${name}. ${sub.replace(' · ', ', ')}.` };
        }
        if (!currentSeen) {
          currentSeen = true;
          return { id: item.id, title: item.title, mark: 'current', sub: `Test: ${item.test}`, label: `${name}. Current milestone. Test: ${item.test}.` };
        }
        return { id: item.id, title: item.title, mark: 'open', sub: null, label: `${name}. Not started.` };
      });
      const passed = lines.filter((l) => l.mark === 'you' || l.mark === 'agent').length;
      const current = lines.find((l) => l.mark === 'current');
      return { kind: 'plan', passed, total: lines.length, nowOn: current ? current.id : null, lines };
    }
    default: {
      const unreachable: never = plan;
      return unreachable;
    }
  }
}

export interface ProjectDetail {
  slug: string;
  name: string;
  /** What Update edits, exactly as saved, and the version it edits. */
  edit: { revision: string; status: string; nextActions: string };
  lead: string;
  updatedAt: string;
  appName: string | null;
  draft: boolean;
  whatWhy: TextBlock[];
  status: TextBlock[];
  nextActions: TextBlock[];
  decisions: TextBlock[];
  openQuestions: TextBlock[];
  log: string[];
  files: ProjectFileReference[];
  filesText: string | null;
  milestones: MilestonesView;
}

export type ProjectDetailResult = { ok: true; detail: ProjectDetail } | { ok: false; message: string };

function logLine(entry: string): string {
  return entry.replace(/^- /, '');
}

export function projectDetail(entries: readonly MemoryEntry[], slug: string, today: Date = new Date()): ProjectDetailResult {
  try {
    const view = getProjectView(entriesReader(entries), slug);
    return {
      ok: true,
      detail: {
        slug: view.project,
        name: view.title ?? projectName(view.project),
        edit: { revision: view.revision, status: view.status, nextActions: view.next_actions },
        lead: firstSentence(view.status) || 'Nothing written yet.',
        updatedAt: view.updated_at,
        appName: view.last_writer?.host ?? null,
        draft: view.draft,
        whatWhy: textBlocks(view.what_why),
        status: textBlocks(view.status),
        nextActions: textBlocks(view.next_actions),
        decisions: textBlocks(view.decisions),
        openQuestions: textBlocks(view.open_questions),
        log: splitLogEntries(view.log).map(logLine),
        files: view.files ?? [],
        filesText: view.files === null && view.files_text.trim().length > 0 ? view.files_text : null,
        milestones: milestonesView(view.milestones, today.getFullYear()),
      },
    };
  } catch (err) {
    if (err instanceof ProjectHandoffError && err.code === 'project_conflict') {
      return { ok: false, message: 'More than one version of this project is saved. Open NorthKeep on your Mac to choose which one to keep.' };
    }
    if (err instanceof ProjectHandoffError && err.code === 'invalid_request') {
      return { ok: false, message: 'This project document cannot be read here. Open it on your Mac to fix it.' };
    }
    return { ok: false, message: 'That project is not on this phone. Go to Memories and pull down.' };
  }
}

export function updatedLabel(iso: string | null): string {
  return iso === null ? 'Update time unknown' : `Updated ${iso.slice(0, 10)}`;
}

export const FILE_ACCESS_LABELS: Record<ProjectFileReference['access'], string> = {
  reported_available: 'reported available',
  unavailable: 'unavailable',
  unverified: 'unverified',
};

export const FILE_TYPE_LABELS: Record<ProjectFileReference['type'], string> = {
  local_path: 'File on a computer',
  url: 'Web link',
  memory: 'Memory',
};
