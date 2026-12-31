import {
  isLivingPageDoc,
  isLivingPageProposal,
  isProjectPaperwork,
  isProjectScope,
  listProjectViews,
  type LivingPageSummary,
  type MemoryEntry,
  type Vault,
} from '@northkeep/core';

export interface PageBacklink {
  kind: 'page' | 'project';
  id: string;
  title: string;
  scope: string;
  reason: 'wikilink' | 'shared_source' | 'mention';
}

export interface ConstellationNode {
  id: string;
  kind: 'page' | 'project' | 'brain';
  label: string;
  scope: string;
  key?: string;
  slug?: string;
  shared: boolean;
  dirty?: boolean;
  weight: number;
}

export interface ConstellationEdge {
  source: string;
  target: string;
  kind: 'wikilink' | 'shared_source' | 'shared_brain' | 'project_link';
}

export interface BrainConstellation {
  nodes: ConstellationNode[];
  edges: ConstellationEdge[];
  shared_brains: Array<{ brain_id: string; local_scope: string; role: string }>;
}

export interface InboxSuggestion {
  scope: string;
  score: number;
  reason: string;
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'will', 'about',
  'into', 'your', 'just', 'when', 'what', 'which', 'were', 'been', 'they',
  'them', 'then', 'than', 'also', 'more', 'some', 'only', 'such', 'make',
  'note', 'need', 'want', 'should', 'could', 'would', 'here', 'there', 'over',
]);

export function extractWikilinks(markdown: string): string[] {
  if (!markdown) return [];
  const re = /\[\[([^\]]+)\]\]/g;
  const seen = new Set<string>();
  const out: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    const raw = match[1] ?? '';
    const pipe = raw.indexOf('|');
    const target = (pipe >= 0 ? raw.slice(0, pipe) : raw).trim().toLowerCase();
    if (!target || seen.has(target)) continue;
    seen.add(target);
    out.push(target);
  }
  return out;
}

function listAllLivingPageViews(vault: Vault) {
  const summaries: LivingPageSummary[] = vault.listLivingPages({ limit: 200 }).pages;
  return summaries.map((s) => vault.getLivingPage({ key: s.key, scope: s.scope }));
}

export function computePageBacklinks(
  vault: Vault,
  targetKey: string,
  targetScope: string,
): PageBacklink[] {
  let target;
  try {
    target = vault.getLivingPage({ key: targetKey, scope: targetScope });
  } catch {
    return [];
  }

  const keyLower = target.key.toLowerCase();
  const titleLower = target.title.trim().toLowerCase();
  const targetCited = new Set(target.cited_ids);
  const seen = new Set<string>();
  const out: PageBacklink[] = [];

  for (const other of listAllLivingPageViews(vault)) {
    if (other.key === target.key && other.scope === target.scope) continue;
    const dedupeKey = `page:${other.scope}:${other.key}`;
    if (seen.has(dedupeKey)) continue;

    const links = extractWikilinks(other.content);
    let reason: PageBacklink['reason'] | null = null;
    if (links.includes(keyLower) || (titleLower.length > 0 && links.includes(titleLower))) {
      reason = 'wikilink';
    } else if (other.cited_ids.some((id) => targetCited.has(id))) {
      reason = 'shared_source';
    } else if (titleLower.length >= 4 && other.content.toLowerCase().includes(titleLower)) {
      reason = 'mention';
    }

    if (reason) {
      seen.add(dedupeKey);
      out.push({
        kind: 'page',
        id: other.key,
        title: other.title,
        scope: other.scope,
        reason,
      });
    }
  }

  const projects = listProjectViews(vault).filter((p) => !p.conflict);
  for (const pr of projects) {
    const dedupeKey = `project:${pr.scope}:${pr.project}`;
    if (seen.has(dedupeKey)) continue;
    const hay = `${pr.project}\n${pr.title ?? ''}\n${pr.status ?? ''}`.toLowerCase();
    if (
      hay.includes(keyLower) ||
      (titleLower.length >= 4 && hay.includes(titleLower))
    ) {
      seen.add(dedupeKey);
      out.push({
        kind: 'project',
        id: pr.project,
        title: pr.title || pr.project,
        scope: pr.scope,
        reason: 'mention',
      });
    }
  }

  return out.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'page' ? -1 : 1;
    return a.title.localeCompare(b.title);
  });
}

export function buildBrainConstellation(vault: Vault): BrainConstellation {
  const brains = vault.listBrainIdentities();
  const sharedScopes = new Set(brains.map((b) => b.local_scope_name));
  const nodes: ConstellationNode[] = [];
  const edges: ConstellationEdge[] = [];
  const edgeKeys = new Set<string>();

  const addEdge = (source: string, target: string, kind: ConstellationEdge['kind'], undirected = false) => {
    const pair = undirected && source > target ? `${target}|${source}|${kind}` : `${source}|${target}|${kind}`;
    if (source === target || edgeKeys.has(pair)) return;
    edgeKeys.add(pair);
    edges.push({ source, target, kind });
  };

  for (const b of brains) {
    nodes.push({
      id: `brain:${b.local_scope_name}`,
      kind: 'brain',
      label: b.local_scope_name,
      scope: b.local_scope_name,
      shared: true,
      weight: 3,
    });
  }

  const pages = listAllLivingPageViews(vault);
  for (const p of pages) {
    const isShared = sharedScopes.has(p.scope);
    const nodeId = `page:${p.scope}:${p.key}`;
    nodes.push({
      id: nodeId,
      kind: 'page',
      key: p.key,
      label: p.title || p.key,
      scope: p.scope,
      shared: isShared,
      dirty: p.dirty,
      weight: Math.min(8, Math.max(1, p.cited_ids.length)),
    });
    if (isShared) {
      addEdge(nodeId, `brain:${p.scope}`, 'shared_brain');
    }
  }

  const projects = listProjectViews(vault).filter((p) => !p.conflict);
  for (const pr of projects) {
    nodes.push({
      id: `project:${pr.project}`,
      kind: 'project',
      slug: pr.project,
      label: pr.title || pr.project,
      scope: pr.scope,
      shared: false,
      weight: 2,
    });
  }

  for (let i = 0; i < pages.length; i += 1) {
    const a = pages[i]!;
    const aId = `page:${a.scope}:${a.key}`;
    const aLinks = new Set(extractWikilinks(a.content));
    const aCited = new Set(a.cited_ids);

    for (let j = 0; j < pages.length; j += 1) {
      if (i === j) continue;
      const b = pages[j]!;
      const bId = `page:${b.scope}:${b.key}`;
      const bKey = b.key.toLowerCase();
      const bTitle = b.title.trim().toLowerCase();
      if (aLinks.has(bKey) || (bTitle.length > 0 && aLinks.has(bTitle))) {
        addEdge(aId, bId, 'wikilink');
      }
      if (j > i && b.cited_ids.some((id) => aCited.has(id))) {
        addEdge(aId, bId, 'shared_source', true);
      }
    }

    const aKey = a.key.toLowerCase();
    const aTitle = a.title.trim().toLowerCase();
    for (const pr of projects) {
      const hay = `${pr.project}\n${pr.title ?? ''}\n${pr.status ?? ''}`.toLowerCase();
      if (hay.includes(aKey) || (aTitle.length >= 4 && hay.includes(aTitle))) {
        addEdge(aId, `project:${pr.project}`, 'project_link', true);
      }
    }
  }

  return {
    nodes,
    edges,
    shared_brains: brains.map((b) => ({
      brain_id: b.brain_id,
      local_scope: b.local_scope_name,
      role: b.role,
    })),
  };
}

function tokenizeWords(text: string): string[] {
  const parts = text
    .toLowerCase()
    .split(/[^a-z0-9_-]+/g)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
  return [...new Set(parts)];
}

export function suggestInboxDestinations(
  vault: Vault,
  previews: ReadonlyArray<{ id: string; preview: string; type?: string }>,
): Record<string, InboxSuggestion[]> {
  if (previews.length === 0) return {};

  const scopeTokens = new Map<string, Map<string, number>>();
  const ensureScope = (scope: string): Map<string, number> => {
    let bag = scopeTokens.get(scope);
    if (!bag) {
      bag = new Map<string, number>();
      scopeTokens.set(scope, bag);
    }
    return bag;
  };
  const addTokens = (scope: string, text: string, weight: number) => {
    const bag = ensureScope(scope);
    for (const tok of tokenizeWords(text)) {
      bag.set(tok, (bag.get(tok) ?? 0) + weight);
    }
  };

  const liveMemories: MemoryEntry[] = vault
    .list({ includeSuperseded: false, includeForgotten: false })
    .filter(
      (m) =>
        m.scope !== 'inbox' &&
        !isProjectScope(m.scope) &&
        !isProjectPaperwork(m) &&
        !isLivingPageDoc(m) &&
        !isLivingPageProposal(m),
    );

  for (const m of liveMemories) {
    addTokens(m.scope, m.content, 1);
  }
  for (const p of vault.listLivingPages({ limit: 200 }).pages) {
    if (p.scope && !isProjectScope(p.scope) && p.scope !== 'inbox') {
      addTokens(p.scope, `${p.title} ${p.key} ${p.summary_line}`, 2);
    }
  }
  for (const b of vault.listBrainIdentities()) {
    ensureScope(b.local_scope_name);
    addTokens(b.local_scope_name, b.local_scope_name, 3);
  }

  const candidateScopes = [...scopeTokens.keys()].sort();
  const out: Record<string, InboxSuggestion[]> = {};

  for (const item of previews) {
    const words = tokenizeWords(item.preview);
    const wordSet = new Set(words);
    const scored: InboxSuggestion[] = [];

    for (const scope of candidateScopes) {
      const bag = scopeTokens.get(scope)!;
      let score = 0;
      const matched: string[] = [];

      const scopeWords = tokenizeWords(scope.replace(/:/g, ' '));
      for (const sw of scopeWords) {
        if (wordSet.has(sw)) {
          score += 3;
          matched.push(sw);
        }
      }

      for (const w of words) {
        const freq = bag.get(w);
        if (freq && freq > 0) {
          score += Math.min(3, freq);
          if (matched.length < 3 && !matched.includes(w)) matched.push(w);
        }
      }

      if (score > 0) {
        scored.push({
          scope,
          score,
          reason: matched.length > 0 ? `Matches "${matched.slice(0, 2).join(', ')}"` : 'Similar memories',
        });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.scope.localeCompare(b.scope));
    out[item.id] = scored.slice(0, 3);
  }

  return out;
}
