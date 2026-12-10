/**
 * Hermes-safe Second Brain helpers for mobile (Living Pages, Inbox capture/triage,
 * Gardener brief, Shared Brains list). Pure wrapper over @northkeep/core Vault
 * methods with zero Node builtins.
 */
import {
  buildGardenerReport,
  formatGardenerBriefLines,
  type BrainIdentityRecord,
  type GardenerReport,
  type ListLivingPagesOptions,
  type ListLivingPagesResult,
  type LivingPageProposalView,
  type LivingPageView,
  type MemoryEntry,
  type MemoryType,
  type Vault,
} from '@northkeep/core';

export interface MobileSavePageInput {
  key: string;
  scope?: string;
  title: string;
  content: string;
  expectedRevision: string | null;
}

export interface MobileGardenerSummary {
  report: GardenerReport;
  lines: string[];
}

export function listMobileLivingPages(
  vault: Vault,
  options: ListLivingPagesOptions = {},
): ListLivingPagesResult {
  return vault.listLivingPages(options);
}

export function getMobileLivingPage(
  vault: Vault,
  key: string,
  scope?: string,
): LivingPageView {
  return vault.getLivingPage({ key, scope }, { history: true });
}

export function saveMobileLivingPage(
  vault: Vault,
  input: MobileSavePageInput,
): LivingPageView {
  const view = vault.updateLivingPage({
    key: input.key.trim(),
    scope: input.scope?.trim() || 'personal',
    title: input.title.trim(),
    content: input.content,
    expectedRevision: input.expectedRevision,
    actor: 'owner',
    source: 'mobile:owner',
  });
  vault.save();
  return view;
}

export function captureToInbox(
  vault: Vault,
  input: {
    content: string;
    type?: MemoryType;
    dueAt?: string | null;
    expiresAt?: string | null;
    reviewAfter?: string | null;
  },
): MemoryEntry {
  const trimmed = input.content.trim();
  if (!trimmed) throw new Error('Capture content must not be empty.');
  const entry = vault.remember({
    content: trimmed,
    type: input.type ?? 'semantic',
    scope: 'inbox',
    source: 'mobile:capture',
    sourceModel: null,
    confidence: 1.0,
    dueAt: input.dueAt ?? null,
    expiresAt: input.expiresAt ?? null,
    reviewAfter: input.reviewAfter ?? null,
  });
  vault.save();
  return entry;
}

export function promoteInboxItem(
  vault: Vault,
  id: string,
  targetScope: string,
): MemoryEntry {
  const trimmedScope = targetScope.trim();
  if (!trimmedScope || trimmedScope === 'inbox' || trimmedScope.startsWith('project:')) {
    throw new Error('Choose a destination scope such as personal or work.');
  }
  const moved = vault.rescope(id, trimmedScope);
  vault.save();
  return moved;
}

export function buildMobileGardenerBrief(vault: Vault): MobileGardenerSummary {
  const report = buildGardenerReport(vault, {
    includeInbox: true,
    includeInboxPreviews: true,
  });
  return {
    report,
    lines: formatGardenerBriefLines(report),
  };
}

export function listMobileSharedBrains(vault: Vault): BrainIdentityRecord[] {
  return vault.listBrainIdentities();
}

export function listMobileLivingPageProposals(vault: Vault): LivingPageProposalView[] {
  return vault.listLivingPageProposals();
}

export function acceptMobileLivingPageProposal(vault: Vault, id: string): LivingPageView {
  const page = vault.acceptLivingPageProposal(id);
  vault.save();
  return page;
}

export function dismissMobileLivingPageProposal(
  vault: Vault,
  id: string,
): { id: string; dismissed: boolean } {
  const out = vault.dismissLivingPageProposal(id);
  vault.save();
  return out;
}

const MOBILE_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'will', 'about',
  'into', 'your', 'just', 'when', 'what', 'which', 'were', 'been', 'they',
]);

function mobileTokens(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9_-]+/g)
        .filter((t) => t.length >= 3 && !MOBILE_STOPWORDS.has(t)),
    ),
  ];
}

export function suggestMobileInboxScopes(
  entries: ReadonlyArray<Pick<MemoryEntry, 'content' | 'scope' | 'superseded_at' | 'forgotten_at'>>,
  content: string,
  fallbackScopes: readonly string[] = ['personal', 'work', 'home', 'learning'],
): string[] {
  const scopeBags = new Map<string, Map<string, number>>();
  for (const s of fallbackScopes) {
    if (!scopeBags.has(s)) scopeBags.set(s, new Map());
  }
  for (const e of entries) {
    if (e.superseded_at !== null || e.forgotten_at !== null) continue;
    if (!e.scope || e.scope === 'inbox' || e.scope.startsWith('project:')) continue;
    let bag = scopeBags.get(e.scope);
    if (!bag) {
      bag = new Map();
      scopeBags.set(e.scope, bag);
    }
    for (const tok of mobileTokens(e.content)) {
      bag.set(tok, (bag.get(tok) ?? 0) + 1);
    }
  }

  const words = mobileTokens(content);
  const wordSet = new Set(words);
  const scored: Array<{ scope: string; score: number; fallbackIdx: number }> = [];
  for (const [scope, bag] of scopeBags.entries()) {
    let score = 0;
    for (const sw of mobileTokens(scope.replace(/:/g, ' '))) {
      if (wordSet.has(sw)) score += 3;
    }
    for (const w of words) {
      const f = bag.get(w);
      if (f && f > 0) score += Math.min(3, f);
    }
    const idx = fallbackScopes.indexOf(scope);
    scored.push({ scope, score, fallbackIdx: idx >= 0 ? idx : 999 });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.fallbackIdx - b.fallbackIdx ||
      a.scope.localeCompare(b.scope),
  );
  return scored.map((s) => s.scope);
}
