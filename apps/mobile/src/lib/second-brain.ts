import {
  buildGardenerReport,
  writePlainSummary,
  type BrainIdentityRecord,
  type GardenerTemporalItem,
  type ListLivingPagesOptions,
  type ListLivingPagesResult,
  type LivingPageProposalView,
  type LivingPageView,
  type Vault,
} from '@northkeep/core';

export interface MobileSavePageInput {
  key: string;
  scope?: string;
  title: string;
  /** Plain text, as the person sees and edits it. */
  text: string;
  expectedRevision: string | null;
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
  const view = writePlainSummary(vault, {
    key: input.key.trim(),
    scope: input.scope?.trim() || 'personal',
    title: input.title.trim(),
    text: input.text,
    expectedRevision: input.expectedRevision,
    source: 'mobile:owner',
    memorySource: 'mobile',
  });
  vault.save();
  return view;
}

/** Memories with a date that is here or close. Done on one clears its date only. */
export function listMobileReminders(vault: Vault, now?: Date): GardenerTemporalItem[] {
  return buildGardenerReport(vault, { includeInbox: true, ...(now ? { now } : {}) }).temporal_due.filter((item) => item.field === 'due_at');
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
