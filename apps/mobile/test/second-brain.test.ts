import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, generateDeviceSecret } from '@northkeep/core';
import { UPGRADE_REQUIRED_MESSAGE, classifySyncError } from '../src/lib/sync-errors.js';
import {
  acceptMobileLivingPageProposal,
  buildMobileGardenerBrief,
  captureToInbox,
  dismissMobileLivingPageProposal,
  getMobileLivingPage,
  listMobileLivingPageProposals,
  listMobileLivingPages,
  listMobileSharedBrains,
  promoteInboxItem,
  saveMobileLivingPage,
  suggestMobileInboxScopes,
} from '../src/lib/second-brain.js';

function expectSteeringClean(text: string) {
  expect(text).not.toContain('northkeep sync subscribe');
  expect(text).not.toMatch(/\$\s*\d/);
  expect(text).not.toMatch(/https?:|www\./i);
  expect(text).not.toMatch(/subscribe\b/i);
  expect(text).not.toMatch(/[—–]/);
}

describe('mobile HTTP 426 classification', () => {
  it('classifies UpgradeRequiredError and HTTP 426 cleanly without steering', () => {
    const named = new Error('Client protocol too old for v2 op-log sync.');
    named.name = 'UpgradeRequiredError';
    for (const err of [
      named,
      new Error('Sync server returned HTTP 426 on status.'),
      new Error('This account has migrated to v2 delta sync.'),
    ]) {
      const classified = classifySyncError(err);
      expect(classified.kind).toBe('upgrade-required');
      expect(classified.message).toBe(UPGRADE_REQUIRED_MESSAGE);
      expectSteeringClean(classified.message);
    }
  });
});

describe('mobile second-brain helpers', () => {
  let dir: string;
  let vault: Vault;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nk-mobile-sb-'));
    vault = Vault.create({
      path: join(dir, 'v.nkv'),
      passphrase: 'test-passphrase',
      deviceSecret: Buffer.from(generateDeviceSecret()),
      kdf: KDF_INTERACTIVE,
    });
  });

  afterEach(() => {
    vault.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('captures to inbox, builds Gardener brief, promotes, and edits Living Pages', () => {
    const cap = captureToInbox(vault, { content: 'Set up dentist appointment', type: 'episodic' });
    expect(cap.scope).toBe('inbox');

    const brief = buildMobileGardenerBrief(vault);
    expect(brief.report.inbox.count).toBe(1);
    expect(brief.lines.some((l) => l.includes('Unfiled inbox captures: 1'))).toBe(true);

    const moved = promoteInboxItem(vault, cap.id, 'personal');
    expect(moved.scope).toBe('personal');
    expect(() => promoteInboxItem(vault, moved.id, 'inbox')).toThrow();

    const saved = saveMobileLivingPage(vault, {
      key: 'me',
      scope: 'personal',
      title: 'About Me',
      content: `## Summary\n- Dentist follow-up [m:${moved.id}]\n`,
      expectedRevision: null,
    });
    expect(saved.key).toBe('me');
    expect(saved.cited_ids).toContain(moved.id);

    const listed = listMobileLivingPages(vault);
    expect(listed.pages.map((p) => p.key)).toContain('me');

    const fetched = getMobileLivingPage(vault, 'me', 'personal');
    expect(fetched.title).toBe('About Me');

    expect(listMobileSharedBrains(vault)).toEqual([]);
  });

  it('lists, accepts, and dismisses Living Page proposals and ranks inbox triage scopes', () => {
    const baseMem = captureToInbox(vault, { content: 'Compliance filing deadline next Friday', type: 'semantic' });
    promoteInboxItem(vault, baseMem.id, 'work');

    const page = saveMobileLivingPage(vault, {
      key: 'topic:compliance',
      scope: 'work',
      title: 'Compliance',
      content: `## Summary\n- Deadline tracked [m:${baseMem.id}]\n`,
      expectedRevision: null,
    });

    const newMem = captureToInbox(vault, { content: 'Compliance team review call moved to Thursday', type: 'episodic' });
    promoteInboxItem(vault, newMem.id, 'work');

    vault.proposeLivingPageRefresh({
      key: 'topic:compliance',
      scope: 'work',
      title: 'Compliance',
      content: `## Summary\n- Deadline tracked [m:${baseMem.id}]\n\n## Recent Updates\n- Team review call Thursday [m:${newMem.id}]\n`,
      summary: 'Add Thursday review call note',
      expectedRevision: page.revision,
      proposedBy: 'claude-desktop',
    });

    const listedProposals = listMobileLivingPageProposals(vault);
    expect(listedProposals).toHaveLength(1);

    const accepted = acceptMobileLivingPageProposal(vault, listedProposals[0]!.id);
    expect(accepted.content).toContain('Team review call Thursday');
    expect(listMobileLivingPageProposals(vault)).toHaveLength(0);

    vault.proposeLivingPageRefresh({
      key: 'topic:compliance',
      scope: 'work',
      title: 'Compliance',
      content: `## Summary\n- Deadline tracked [m:${baseMem.id}]\n\n## Recent Updates\n- Team review call Thursday [m:${newMem.id}]\n- Temporary draft [m:${baseMem.id}]\n`,
      summary: 'Temporary draft',
      expectedRevision: accepted.revision,
      proposedBy: 'claude-desktop',
    });
    const secondProposal = listMobileLivingPageProposals(vault)[0]!;
    expect(dismissMobileLivingPageProposal(vault, secondProposal.id)).toEqual({
      id: secondProposal.id,
      dismissed: true,
    });
    expect(listMobileLivingPageProposals(vault)).toHaveLength(0);

    const ranked = suggestMobileInboxScopes(
      vault.list({ includeSuperseded: false, includeForgotten: false }),
      'Prepare compliance filing slides before Friday review',
      ['personal', 'work', 'home', 'learning'],
    );
    expect(ranked[0]).toBe('work');
  });
});
