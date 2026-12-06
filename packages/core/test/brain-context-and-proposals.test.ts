import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  KDF_INTERACTIVE,
  LivingPageError,
  Vault,
  buildBrainContext,
  matchProjectForRepo,
  tidyRows,
} from '../src/index.js';

function makeTempVault(): { vault: Vault; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-brain-ctx-'));
  const vault = Vault.create({
    path: path.join(dir, 'vault.nkv'),
    passphrase: 'test-passphrase-brain-ctx-0105',
    deviceSecret: Buffer.alloc(32, 9),
    kdf: KDF_INTERACTIVE,
  });
  return { vault, dir };
}

describe('Brain context builder and repo matching (ADR 0105)', () => {
  it('matches project by file_locator first and repo_basename as fallback', () => {
    const { vault, dir } = makeTempVault();
    try {
      vault.updateProject(
        {
          project: 'northkeep',
          expected_revision: null,
          title: 'NorthKeep',
          what_why: 'Local encrypted AI memory.',
          status: 'Preparing M1.',
          next_actions: '- Build M1',
          draft: true,
          files: [
            {
              type: 'local_path',
              label: 'Workspace',
              locator: '~/Claude/Projects/CustomFolderName',
              access: 'unverified',
            },
          ],
        },
        { actor: 'owner' },
      );
      vault.updateProject(
        {
          project: 'billing-api',
          expected_revision: null,
          what_why: 'Stripe service.',
          status: 'Healthy.',
          draft: true,
        },
        { actor: 'owner' },
      );

      const byLocator = matchProjectForRepo(vault, '/Users/alice/Claude/Projects/CustomFolderName');
      expect(byLocator?.view.project).toBe('northkeep');
      expect(byLocator?.match_reason).toBe('file_locator');

      const byBasename = matchProjectForRepo(vault, '/tmp/dev/billing-api/');
      expect(byBasename?.view.project).toBe('billing-api');
      expect(byBasename?.match_reason).toBe('repo_basename');

      expect(matchProjectForRepo(vault, '/tmp/unrelated-repo')).toBeNull();
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds budgeted context wrapped in <northkeep-data> with relevant pages and memories', () => {
    const { vault, dir } = makeTempVault();
    try {
      vault.updateProject(
        {
          project: 'northkeep',
          expected_revision: null,
          title: 'NorthKeep',
          what_why: 'Encrypted vault and MCP server.',
          status: 'Active development on 0.34.0 M1.',
          next_actions: '- Ship brain_context and hooks',
          decisions: '- Decisions archive is automated.',
          draft: true,
        },
        { actor: 'owner' },
      );
      const m1 = vault.remember({ type: 'identity', content: 'Jay works from Brooklyn.', scope: 'personal' });
      vault.confirmMemory(m1.id);
      const m2 = vault.remember({
        type: 'semantic',
        content: 'NorthKeep desktop app bundles Node 24 for Tauri.',
        scope: 'work',
      });
      vault.remember({
        type: 'semantic',
        content: 'Unreviewed inbox note about groceries.',
        scope: 'inbox',
      });

      vault.updateLivingPage({
        key: 'me',
        scope: 'personal',
        title: 'About Jay',
        content: `## Summary\nLives in Brooklyn [m:${m1.id}].\n\n## Key Facts\n- Works in compliance [m:${m1.id}]`,
        expectedRevision: null,
        actor: 'agent',
      });
      vault.updateLivingPage({
        key: 'topic:desktop-build',
        scope: 'work',
        title: 'Desktop Build',
        content: `## Summary\nDesktop sidecar details [m:${m2.id}].\n\n## Key Facts\n- Bundles Node 24 [m:${m2.id}]`,
        expectedRevision: null,
        actor: 'agent',
      });

      const ctx = buildBrainContext(vault, {
        repoPath: '/Users/dev/repos/northkeep',
        intent: 'desktop build sidecar node',
        budgetTokens: 450,
        retrievedMemories: [{ entry: m2, score: 0.91 }],
      });

      expect(ctx.matched_project?.project).toBe('northkeep');
      expect(ctx.matched_project?.match_reason).toBe('repo_basename');
      expect(ctx.pages.some((p) => p.key === 'me')).toBe(true);
      expect(ctx.pages.some((p) => p.key === 'topic:desktop-build')).toBe(true);
      expect(ctx.budget.tokens).toBe(450);
      expect(ctx.budget.max_chars).toBe(1800);
      expect(ctx.budget.used_chars).toBeLessThanOrEqual(ctx.budget.max_chars);
      expect(ctx.context_markdown).toContain('<northkeep-data>');
      expect(ctx.context_markdown).toContain('</northkeep-data>');
      expect(ctx.context_markdown).not.toContain('groceries');
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Living Page refresh proposals (ADR 0105)', () => {
  it('stages proposals excluded from normal search/tidy/pages, enforces authority, and applies on accept', () => {
    const { vault, dir } = makeTempVault();
    try {
      const rawConfirmed = vault.remember({ type: 'semantic', content: 'Riley lives in Portland.', scope: 'personal' });
      const mConfirmed = vault.confirmMemory(rawConfirmed.id);
      const mNew = vault.remember({ type: 'semantic', content: 'Riley adopted a greyhound named Scout.', scope: 'personal' });

      const live = vault.updateLivingPage({
        key: 'person:riley',
        scope: 'personal',
        title: 'Riley',
        content: `## Summary\nLives in Portland [m:${mConfirmed.id}].`,
        expectedRevision: null,
        actor: 'agent',
      });

      // Dropping confirmed citation must be refused even in a proposal.
      expect(() =>
        vault.proposeLivingPageRefresh({
          key: 'person:riley',
          scope: 'personal',
          title: 'Riley',
          content: `## Summary\nAdopted Scout [m:${mNew.id}].`,
          summary: 'Adds Scout',
          expectedRevision: live.revision,
          proposedBy: 'claude-code',
        }),
      ).toThrowError(LivingPageError);

      // Wrong base revision must refuse as stale_page.
      expect(() =>
        vault.proposeLivingPageRefresh({
          key: 'person:riley',
          scope: 'personal',
          title: 'Riley',
          content: `## Summary\nLives in Portland [m:${mConfirmed.id}]. Adopted Scout [m:${mNew.id}].`,
          summary: 'Adds Scout',
          expectedRevision: '00000000-0000-4000-8000-000000000000',
          proposedBy: 'claude-code',
        }),
      ).toThrowError(/changed after it was read/);

      const proposal = vault.proposeLivingPageRefresh({
        key: 'person:riley',
        scope: 'personal',
        title: 'Riley',
        content: `## Summary\nLives in Portland [m:${mConfirmed.id}] with Scout [m:${mNew.id}].\n\n## Recent Updates\n- Adopted Scout [m:${mNew.id}]`,
        summary: 'Add Scout adoption detail',
        expectedRevision: live.revision,
        proposedBy: 'mcp:claude-code',
      });

      expect(proposal.base_revision).toBe(live.revision);
      expect(vault.listLivingPageProposals()).toHaveLength(1);

      // Live page unchanged until owner accepts.
      expect(vault.getLivingPage({ key: 'person:riley', scope: 'personal' }).content).not.toContain('Scout');

      // Excluded from retrieve, listLivingPages count, brain_brief facts, and tidy.
      const searchHits = vault.retrieve('Scout', { skipProjectPaperwork: true });
      expect(searchHits.map((s) => s.entry.id)).toEqual([mNew.id]);
      expect(vault.listLivingPages().pages).toHaveLength(1);
      expect(vault.buildBrainBriefData()).not.toContain('Add Scout adoption detail');
      const liveRows = vault.list({ includeSuperseded: false, includeForgotten: false });
      const tidiable = tidyRows(liveRows, new Set(), Date.now());
      expect(tidiable.some((r) => r.id === proposal.id)).toBe(false);

      // Agent cannot delete/edit a proposal directly via memory_forget / editMemory.
      expect(() => vault.forget(proposal.id, { actor: 'agent' })).toThrow(/proposals cannot be deleted/);

      // Accepting promotes proposal content to live Living Page head and clears queue.
      const accepted = vault.acceptLivingPageProposal(proposal.id);
      expect(accepted.content).toContain('with Scout');
      expect(accepted.compiler).toBe('mcp:claude-code');
      expect(vault.listLivingPageProposals()).toHaveLength(0);

      // Dismiss flow removes staged proposal without touching live page.
      const second = vault.proposeLivingPageRefresh({
        key: 'person:riley',
        scope: 'personal',
        title: 'Riley',
        content: `## Summary\nLives in Portland [m:${mConfirmed.id}] with Scout [m:${mNew.id}].\n\n## Recent Updates\n- Extra note [m:${mNew.id}]`,
        summary: 'Extra note',
        expectedRevision: accepted.revision,
      });
      expect(vault.listLivingPageProposals()).toHaveLength(1);
      vault.dismissLivingPageProposal(second.id);
      expect(vault.listLivingPageProposals()).toHaveLength(0);
      expect(vault.getLivingPage({ key: 'person:riley', scope: 'personal' }).revision).toBe(accepted.revision);
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
