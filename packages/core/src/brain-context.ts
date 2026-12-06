/**
 * ADR 0105: `brain_context` repo-aware, token-budgeted session orientation builder.
 * Pure over an unlocked Vault instance + optional pre-ranked memory results.
 */
import { buildGardenerReport, formatGardenerBriefLines, type GardenerReport } from './gardener.js';
import {
  NORTHKEEP_DATA_HEADER,
  isLivingPageDoc,
  isLivingPageProposal,
  sanitizeNorthKeepData,
  wrapNorthKeepData,
  type LivingPageKind,
} from './living-page-doc.js';
import { ProjectHandoffError, getProjectView, listProjectViews, type ProjectView } from './project-handoff.js';
import type { MilestonePlan } from './project-milestones.js';
import { confirmationLevel, isProjectPaperwork, searchTerms } from './search-rules.js';
import { flatLine, tameOneLine } from './text-safe.js';
import type { MemoryEntry, MemoryType } from './types.js';
import type { Vault } from './vault.js';

export const BRAIN_CONTEXT_DEFAULT_TOKENS = 2400;
export const BRAIN_CONTEXT_MIN_TOKENS = 400;
export const BRAIN_CONTEXT_MAX_TOKENS = 8000;

export interface MatchedProjectContext {
  project: string;
  scope: string;
  title: string | null;
  revision: string;
  updated_at: string;
  match_reason: 'explicit' | 'file_locator' | 'repo_basename';
  status: string;
  next_actions: string;
  decisions: string;
  open_questions: string;
  agent_detail: string;
  milestones: MilestonePlan;
}

export interface BrainContextPageItem {
  key: string;
  kind: LivingPageKind;
  title: string;
  scope: string;
  revision: string;
  dirty: boolean;
  updated_at: string;
  excerpt: string;
}

export interface BrainContextMemoryItem {
  id: string;
  type: MemoryType;
  scope: string;
  content: string;
  relevance: number;
  confirmed: boolean;
  created_at: string;
}

export interface BuildBrainContextOptions {
  intent?: string;
  project?: string;
  repoPath?: string;
  allowedScopes?: string[];
  includeInbox?: boolean;
  budgetTokens?: number;
  retrievedMemories?: Array<{ entry: MemoryEntry; score: number }>;
  openSessions?: Array<{ project: string; scope: string; session_id: string; host: string; opened_at: string; last_read_at: string }>;
  now?: Date;
}

export interface BrainContextResult {
  matched_project: MatchedProjectContext | null;
  pages: BrainContextPageItem[];
  memories: BrainContextMemoryItem[];
  gardener: GardenerReport;
  pending_proposals_count: number;
  context_markdown: string;
  budget: {
    tokens: number;
    max_chars: number;
    used_chars: number;
    truncated: boolean;
  };
}

function normalizePosixPath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

function stripHomePrefix(posixPath: string): string {
  if (posixPath.startsWith('~/')) return posixPath.slice(2);
  const usersMatch = posixPath.match(/^\/Users\/[^/]+\/(.+)$/);
  if (usersMatch?.[1]) return usersMatch[1];
  const homeMatch = posixPath.match(/^\/home\/[^/]+\/(.+)$/);
  if (homeMatch?.[1]) return homeMatch[1];
  return posixPath;
}

function slugFromPath(posixPath: string): string {
  const clean = normalizePosixPath(posixPath);
  const parts = clean.split('/').filter(Boolean);
  const base = parts[parts.length - 1] ?? '';
  return base.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
}

function locatorMatchesRepo(locator: string, normalizedRepo: string, strippedRepo: string): boolean {
  const normLoc = normalizePosixPath(locator);
  if (!normLoc) return false;
  const strippedLoc = stripHomePrefix(normLoc);
  if (normLoc === normalizedRepo || strippedLoc === strippedRepo) return true;
  if (normalizedRepo.startsWith(`${normLoc}/`)) return true;
  if (strippedRepo !== strippedLoc && strippedRepo.startsWith(`${strippedLoc}/`)) return true;
  if (normLoc.length >= 6 && normalizedRepo.endsWith(`/${strippedLoc}`)) return true;
  return false;
}

export function matchProjectForRepo(
  vault: Vault,
  repoPath: string,
  allowedScopes?: string[],
): { view: ProjectView; match_reason: 'file_locator' | 'repo_basename' } | null {
  const normalizedRepo = normalizePosixPath(repoPath);
  if (!normalizedRepo) return null;
  const strippedRepo = stripHomePrefix(normalizedRepo);
  const basenameSlug = slugFromPath(normalizedRepo);

  const summaries = listProjectViews(vault, allowedScopes);
  let basenameCandidate: ProjectView | null = null;

  for (const summary of summaries) {
    if (summary.conflict) continue;
    let view: ProjectView;
    try {
      view = getProjectView(vault, summary.project, allowedScopes);
    } catch (err) {
      if (err instanceof ProjectHandoffError) continue;
      throw err;
    }
    const files = view.files ?? [];
    for (const file of files) {
      if (file.type === 'local_path' && locatorMatchesRepo(file.locator, normalizedRepo, strippedRepo)) {
        return { view, match_reason: 'file_locator' };
      }
    }
    if (!basenameCandidate && basenameSlug && summary.project === basenameSlug) {
      basenameCandidate = view;
    }
  }

  return basenameCandidate ? { view: basenameCandidate, match_reason: 'repo_basename' } : null;
}

function clipText(text: string, maxChars: number): { text: string; truncated: boolean } {
  const clean = text.trim();
  if (clean.length <= maxChars) return { text: clean, truncated: false };
  if (maxChars <= 16) return { text: clean.slice(0, Math.max(0, maxChars)), truncated: true };
  return { text: `${clean.slice(0, maxChars - 14).trimEnd()}\n[+truncated]`, truncated: true };
}

function clampBudgetTokens(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return BRAIN_CONTEXT_DEFAULT_TOKENS;
  return Math.max(BRAIN_CONTEXT_MIN_TOKENS, Math.min(BRAIN_CONTEXT_MAX_TOKENS, Math.floor(raw)));
}

export function buildBrainContext(vault: Vault, options: BuildBrainContextOptions = {}): BrainContextResult {
  const now = options.now ?? new Date();
  const tokens = clampBudgetTokens(options.budgetTokens);
  const maxChars = tokens * 4;
  const intent = options.intent?.trim() ?? '';

  let matchedView: ProjectView | null = null;
  let matchReason: 'explicit' | 'file_locator' | 'repo_basename' | null = null;

  if (options.project?.trim()) {
    try {
      matchedView = getProjectView(vault, options.project.trim(), options.allowedScopes);
      matchReason = 'explicit';
    } catch (err) {
      if (!(err instanceof ProjectHandoffError) || (err.code !== 'not_found' && err.code !== 'scope_denied')) {
        throw err;
      }
    }
  } else if (options.repoPath?.trim()) {
    const matched = matchProjectForRepo(vault, options.repoPath, options.allowedScopes);
    if (matched) {
      matchedView = matched.view;
      matchReason = matched.match_reason;
    }
  }

  const matchedProject: MatchedProjectContext | null =
    matchedView && matchReason
      ? {
          project: matchedView.project,
          scope: matchedView.scope,
          title: matchedView.title,
          revision: matchedView.revision,
          updated_at: matchedView.updated_at,
          match_reason: matchReason,
          status: matchedView.status,
          next_actions: matchedView.next_actions,
          decisions: matchedView.decisions,
          open_questions: matchedView.open_questions,
          agent_detail: matchedView.agent_detail,
          milestones: matchedView.milestones,
        }
      : null;

  const queryText = [intent, matchedProject?.project ?? '', matchedProject?.title ?? '']
    .filter(Boolean)
    .join(' ');
  const queryTerms = searchTerms(queryText);

  const listedPages = vault.listLivingPages({ allowedScopes: options.allowedScopes, limit: 100 }).pages;
  const scoredPages = listedPages.map((p) => {
    const view = vault.getLivingPage({ key: p.key, scope: p.scope }, { allowedScopes: options.allowedScopes });
    const hayTerms = searchTerms(`${p.key} ${p.title} ${p.scope} ${view.content}`);
    let hits = 0;
    for (const term of queryTerms) {
      if (hayTerms.has(term)) hits += 1;
    }
    const isMe = p.kind === 'me' ? 100 : 0;
    const dirtyBoost = p.dirty ? 0.5 : 0;
    return { summary: p, view, rank: isMe + hits + dirtyBoost, hits };
  });
  scoredPages.sort((a, b) => b.rank - a.rank || b.summary.updated_at.localeCompare(a.summary.updated_at));

  const selectedRaw = scoredPages
    .filter((item, idx) => item.summary.kind === 'me' || item.hits > 0 || (queryTerms.size === 0 && idx < 4))
    .slice(0, 4);

  const selectedMemories: BrainContextMemoryItem[] = (options.retrievedMemories ?? [])
    .filter(({ entry }) => !isProjectPaperwork(entry) && !isLivingPageDoc(entry) && !isLivingPageProposal(entry))
    .slice(0, 8)
    .map(({ entry, score }) => ({
      id: entry.id,
      type: entry.type,
      scope: entry.scope,
      content: entry.content,
      relevance: Number(score.toFixed(3)),
      confirmed: confirmationLevel(entry.metadata) >= 2,
      created_at: entry.created_at,
    }));

  const gardener = buildGardenerReport(vault, {
    now,
    allowedScopes: options.allowedScopes,
    includeInbox: options.includeInbox === true,
    includeInboxPreviews: options.includeInbox === true,
    openSessions: options.openSessions,
  });

  const pendingProposalsCount = vault.listLivingPageProposals({ allowedScopes: options.allowedScopes }).length;

  // Allocate character budget cleanly inside `<northkeep-data>...</northkeep-data>`.
  const envelopeOverhead = NORTHKEEP_DATA_HEADER.length + '\n<northkeep-data>\n\n</northkeep-data>'.length;
  let remaining = Math.max(200, maxChars - envelopeOverhead);
  let truncated = false;
  const sectionBlocks: string[] = [];

  if (matchedProject) {
    const projectCap = Math.min(remaining, Math.max(320, Math.floor(maxChars * 0.45)));
    const lines = [
      `## Project: ${sanitizeNorthKeepData(matchedProject.title || matchedProject.project)} (${matchedProject.project}, ${matchedProject.match_reason}, rev ${matchedProject.revision})`,
      matchedProject.status ? `Status: ${sanitizeNorthKeepData(flatLine(matchedProject.status))}` : '',
      matchedProject.next_actions ? `Next Actions:\n${sanitizeNorthKeepData(matchedProject.next_actions)}` : '',
      matchedProject.decisions ? `Decisions:\n${sanitizeNorthKeepData(matchedProject.decisions)}` : '',
      matchedProject.agent_detail ? `For the Next Agent:\n${sanitizeNorthKeepData(matchedProject.agent_detail)}` : '',
    ].filter(Boolean);
    const clipped = clipText(lines.join('\n'), projectCap);
    if (clipped.truncated) truncated = true;
    sectionBlocks.push(clipped.text);
    remaining = Math.max(0, remaining - clipped.text.length - 2);
  }

  const outPages: BrainContextPageItem[] = [];
  if (selectedRaw.length > 0 && remaining > 120) {
    const pagesHeader = '## Living Pages';
    const pageLines: string[] = [pagesHeader];
    let pageBudget = Math.min(remaining, Math.max(240, Math.floor(maxChars * 0.35)));
    pageBudget -= pagesHeader.length + 1;
    for (const item of selectedRaw) {
      if (pageBudget < 80) {
        truncated = true;
        break;
      }
      const perPageCap = Math.min(pageBudget, 700);
      const excerptClip = clipText(sanitizeNorthKeepData(item.view.content), Math.max(60, perPageCap - 80));
      if (excerptClip.truncated) truncated = true;
      const dirtyTag = item.summary.dirty ? ' [dirty]' : '';
      const entryBlock = `- ${item.summary.key} "${sanitizeNorthKeepData(tameOneLine(item.summary.title, 80))}" [${item.summary.scope}]${dirtyTag}:\n${excerptClip.text}`;
      if (entryBlock.length > pageBudget) {
        const clippedBlock = clipText(entryBlock, pageBudget);
        pageLines.push(clippedBlock.text);
        truncated = true;
        outPages.push({
          key: item.summary.key,
          kind: item.summary.kind,
          title: item.summary.title,
          scope: item.summary.scope,
          revision: item.summary.revision,
          dirty: item.summary.dirty,
          updated_at: item.summary.updated_at,
          excerpt: excerptClip.text,
        });
        pageBudget = 0;
        break;
      }
      pageLines.push(entryBlock);
      pageBudget -= entryBlock.length + 1;
      outPages.push({
        key: item.summary.key,
        kind: item.summary.kind,
        title: item.summary.title,
        scope: item.summary.scope,
        revision: item.summary.revision,
        dirty: item.summary.dirty,
        updated_at: item.summary.updated_at,
        excerpt: excerptClip.text,
      });
    }
    if (pageLines.length > 1) {
      const joined = pageLines.join('\n');
      sectionBlocks.push(joined);
      remaining = Math.max(0, remaining - joined.length - 2);
    }
  } else if (selectedRaw.length > 0) {
    truncated = true;
  }

  const outMemories: BrainContextMemoryItem[] = [];
  if (selectedMemories.length > 0 && remaining > 100) {
    const memLines: string[] = ['## Relevant Memories'];
    let memBudget = remaining;
    memBudget -= memLines[0]!.length + 1;
    for (const mem of selectedMemories) {
      const clean = sanitizeNorthKeepData(tameOneLine(flatLine(mem.content), 280));
      const line = `- [m:${mem.id}] (${mem.scope}, ${mem.type}) ${clean}`;
      if (line.length + 1 > memBudget) {
        truncated = true;
        break;
      }
      memLines.push(line);
      memBudget -= line.length + 1;
      outMemories.push(mem);
    }
    if (memLines.length > 1) {
      const joined = memLines.join('\n');
      sectionBlocks.push(joined);
      remaining = Math.max(0, remaining - joined.length - 2);
    }
  } else if (selectedMemories.length > 0) {
    truncated = true;
  }

  const gardenerLines = formatGardenerBriefLines(gardener).map((line) => sanitizeNorthKeepData(line));
  if (pendingProposalsCount > 0) {
    gardenerLines.push(`Pending Living Page refresh proposals: ${pendingProposalsCount}`);
  }
  if (gardenerLines.length > 0 && remaining > 60) {
    const gardenerText = `## Gardener\n${gardenerLines.join('\n')}`;
    const clipped = clipText(gardenerText, remaining);
    if (clipped.truncated) truncated = true;
    sectionBlocks.push(clipped.text);
  } else if (gardenerLines.length > 0) {
    truncated = true;
  }

  const rawInner = sectionBlocks.length > 0 ? sectionBlocks.join('\n\n') : 'No matching project, pages, or memories yet.';
  const maxInner = Math.max(60, maxChars - envelopeOverhead);
  const finalInner = rawInner.length <= maxInner ? rawInner : (truncated = true, clipText(rawInner, maxInner).text);
  const contextMarkdown = `${NORTHKEEP_DATA_HEADER}\n${wrapNorthKeepData(finalInner)}`;

  return {
    matched_project: matchedProject,
    pages: outPages,
    memories: outMemories,
    gardener,
    pending_proposals_count: pendingProposalsCount,
    context_markdown: contextMarkdown,
    budget: {
      tokens,
      max_chars: maxChars,
      used_chars: contextMarkdown.length,
      truncated,
    },
  };
}
