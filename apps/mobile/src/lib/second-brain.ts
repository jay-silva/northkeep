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
