import { ProjectHandoffError, type ProjectView, type Vault } from '@northkeep/core';

export interface MobileProjectUpdate {
  slug: string;
  /** The version that was on screen when typing started. A newer one refuses the save. */
  revision: string;
  status?: string;
  nextActions?: string;
}

export const PROJECT_CHANGED =
  'This project changed while you were typing, so nothing was saved. Copy your text, go back, and open Update again.';

export function updateMobileProject(vault: Vault, input: MobileProjectUpdate, sessionId: string): ProjectView {
  const view = vault.updateProject(
    {
      project: input.slug,
      expected_revision: input.revision,
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.nextActions !== undefined ? { next_actions: input.nextActions } : {}),
      writer: { host: 'northkeep-app', host_version: null, session_id: sessionId },
    },
    { actor: 'owner' },
  );
  vault.save();
  return view;
}

export function projectUpdateError(err: unknown): string {
  if (err instanceof ProjectHandoffError && err.code === 'stale_project') return PROJECT_CHANGED;
  return err instanceof Error ? err.message : String(err);
}
