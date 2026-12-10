/**
 * ADR 0101: Living Pages core types, errors, citation status, and human-authority
 * verification helpers used by Vault (`packages/core/src/vault.ts`) and MCP/CLI.
 */
import {
  getLivingPageSection,
  LIVING_PAGE_MAX_CHARS,
  livingPageSummaryLine,
  parseLivingPageDoc,
  parseLivingPageKey,
  parseLivingPageMeta,
  parseLivingPageProposalMeta,
  type LivingPageKind,
  type LivingPageMeta,
  type LivingPageProposalMeta,
  type LivingPageSectionUpdate,
} from './living-page-doc.js';
import type { MemoryEntry } from './types.js';

export type LivingPageErrorCode =
  | 'invalid_request'
  | 'not_found'
  | 'scope_denied'
  | 'stale_page'
  | 'page_conflict'
  | 'human_authority';

export class LivingPageError extends Error {
  readonly code: LivingPageErrorCode;
  readonly current?: LivingPageView;

  constructor(code: LivingPageErrorCode, message: string, current?: LivingPageView) {
    super(message);
    this.name = 'LivingPageError';
    this.code = code;
    this.current = current;
  }
}

export interface LivingPageSummary {
  key: string;
  kind: LivingPageKind;
  slug: string;
  title: string;
  entity_kind: string | null;
  scope: string;
  revision: string;
  summary_line: string;
  dirty: boolean;
  dirty_since: string | null;
  needs_rebuild: boolean;
  user_edited_at: string | null;
  last_compiled_at: string | null;
  updated_at: string;
}

export interface LivingPageRevisionSummary {
  revision: string;
  created_at: string;
  source: string;
  needs_rebuild: boolean;
  dirty_since: string | null;
  user_edited_at: string | null;
  compiler: string | null;
}

export interface LivingPageCitationStatus {
  id: string;
  status: 'live' | 'superseded' | 'forgotten' | 'missing';
}

export interface LivingPageView {
  key: string;
  kind: LivingPageKind;
  slug: string;
  title: string;
  entity_kind: string | null;
  scope: string;
  revision: string;
  content: string;
  sections: Array<{ level: number; title: string; body: string }>;
  dirty: boolean;
  dirty_since: string | null;
  needs_rebuild: boolean;
  user_edited_at: string | null;
  last_compiled_at: string | null;
  cited_ids: string[];
  compiler: string | null;
  updated_at: string;
  citation_status: LivingPageCitationStatus[];
  revisions?: LivingPageRevisionSummary[];
}

export interface ListLivingPagesOptions {
  kind?: LivingPageKind;
  scope?: string;
  staleOnly?: boolean;
  allowedScopes?: string[];
  limit?: number;
  cursor?: string;
}

export interface ListLivingPagesResult {
  pages: LivingPageSummary[];
  next_cursor: string | null;
  total: number;
}

export interface GetLivingPageOptions {
  scope?: string;
  allowedScopes?: string[];
  history?: boolean;
  revision?: string;
}

export interface UpdateLivingPageInput {
  key: string;
  scope?: string;
  title: string;
  content?: string;
  sections?: LivingPageSectionUpdate;
  entityKind?: string | null;
  expectedRevision: string | null;
  actor: 'agent' | 'owner';
  source?: string;
  compiler?: string | null;
  now?: Date;
}

export interface LivingPageProposalView {
  id: string;
  key: string;
  scope: string;
  title: string;
  entity_kind: string | null;
  base_revision: string | null;
  content: string;
  summary: string;
  cited_ids: string[];
  proposed_by: string;
  proposed_at: string;
}

export interface ProposeLivingPageRefreshInput {
  key: string;
  scope?: string;
  title: string;
  content: string;
  summary: string;
  entityKind?: string | null;
  expectedRevision: string | null;
  proposedBy?: string;
  source?: string;
  now?: Date;
}

export interface ListLivingPageProposalsOptions {
  scope?: string;
  key?: string;
  allowedScopes?: string[];
}

export function extractLivingPageMeta(entry: Pick<MemoryEntry, 'type' | 'metadata'>): LivingPageMeta | null {
  if (entry.type !== 'working') return null;
  return parseLivingPageMeta(entry.metadata?.page);
}

export function extractLivingPageProposalMeta(entry: Pick<MemoryEntry, 'type' | 'metadata'>): LivingPageProposalMeta | null {
  if (entry.type !== 'working') return null;
  return parseLivingPageProposalMeta(entry.metadata?.page_proposal);
}

export function toLivingPageSummary(entry: MemoryEntry, meta: LivingPageMeta): LivingPageSummary {
  return {
    key: meta.key,
    kind: meta.kind,
    slug: meta.slug,
    title: meta.title,
    entity_kind: meta.entity_kind,
    scope: entry.scope,
    revision: entry.id,
    summary_line: livingPageSummaryLine(entry.content),
    dirty: meta.dirty_since !== null || meta.needs_rebuild,
    dirty_since: meta.dirty_since,
    needs_rebuild: meta.needs_rebuild,
    user_edited_at: meta.user_edited_at,
    last_compiled_at: meta.last_compiled_at,
    updated_at: entry.created_at,
  };
}

/**
 * Enforce ADR 0101 §5 / W-6 human-authority boundaries before saving a new head:
 * 1. Live `confirmationLevel === 2` memories previously cited in `oldMeta.cited_ids`
 *    cannot be silently dropped unless those memories ceased to be live.
 * 2. When `oldMeta.user_edited_at !== null` and `actor !== 'owner'`, any section
 *    written by the user (outside `Recent Updates`) must keep its body intact.
 */
export function assertLivingPageAuthorityPreserved(args: {
  actor: 'agent' | 'owner';
  oldContent: string | null;
  oldMeta: LivingPageMeta | null;
  newContent: string;
  newCitedIds: readonly string[];
  liveConfirmedIdsInScope: ReadonlySet<string>;
}): void {
  const { actor, oldContent, oldMeta, newContent, newCitedIds, liveConfirmedIdsInScope } = args;
  if (oldMeta && actor !== 'owner') {
    const newSet = new Set(newCitedIds);
    const droppedConfirmed = oldMeta.cited_ids.filter(
      (id) => liveConfirmedIdsInScope.has(id) && !newSet.has(id),
    );
    if (droppedConfirmed.length > 0) {
      throw new LivingPageError(
        'human_authority',
        `Cannot drop user-confirmed citation(s) [${droppedConfirmed.join(', ')}] while those memories are still live.`,
      );
    }

    if (oldMeta.user_edited_at !== null && oldContent !== null) {
      const oldDoc = parseLivingPageDoc(oldContent);
      const newDoc = parseLivingPageDoc(newContent);
      const protectedSections = oldDoc.sections.filter((s) => s.title !== 'Recent Updates');
      for (const oldSection of protectedSections) {
        if (oldSection.body === '') continue;
        const matched = newDoc.sections.find((s) => s.title === oldSection.title);
        if (!matched || matched.body !== oldSection.body) {
          throw new LivingPageError(
            'human_authority',
            `Section "## ${oldSection.title}" was edited by the owner (${oldMeta.user_edited_at}) and cannot be overwritten automatically; keep owner-edited sections intact or append under "## Recent Updates".`,
          );
        }
      }
      const oldSummary = getLivingPageSection(oldDoc, 'Summary');
      const newSummary = getLivingPageSection(newDoc, 'Summary');
      if (oldSummary !== '' && newSummary !== oldSummary) {
        throw new LivingPageError(
          'human_authority',
          'Owner-edited ## Summary cannot be overwritten automatically.',
        );
      }
    }
  }
}

export function normalizeLivingPageSlugFromText(raw: string): string | null {
  const slug = raw
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return parseLivingPageKey(`topic:${slug}`) ? slug : null;
}

export { LIVING_PAGE_MAX_CHARS };
