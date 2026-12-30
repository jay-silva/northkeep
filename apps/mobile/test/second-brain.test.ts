import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, generateDeviceSecret } from '@northkeep/core';
import { UPGRADE_REQUIRED_MESSAGE, classifySyncError } from '../src/lib/sync-errors.js';
import {
  acceptMobileLivingPageProposal,
  dismissMobileLivingPageProposal,
  getMobileLivingPage,
  listMobileLivingPageProposals,
  listMobileLivingPages,
  listMobileReminders,
  listMobileSharedBrains,
  saveMobileLivingPage,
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

  /** A summary an AI app made, where every line names its memory. */
  function sourcedPage() {
    const memory = vault.remember({ content: 'Deadline is Friday', type: 'semantic', scope: 'work' });
    const page = vault.updateLivingPage({
      key: 'topic:filing',
      scope: 'work',
      title: 'Filing',
      content: `## Summary\n- Deadline is Friday [m:${memory.id}]`,
      expectedRevision: null,
      actor: 'agent',
      source: 'mcp:test',
    });
    return { memory, page };
  }
  const edit = (text: string, expectedRevision: string | null) =>
    saveMobileLivingPage(vault, { key: 'topic:filing', scope: 'work', title: 'Filing', text, expectedRevision });

  it('saves a summary from plain text, turning an added line into a memory', () => {
    const { memory, page } = sourcedPage();
    const saved = edit('Summary\n- Deadline is Friday\n- Bring two copies', page.revision);
    expect(saved.cited_ids).toHaveLength(2);
    expect(saved.cited_ids[0]).toBe(memory.id);
    expect(vault.list().find((e) => e.id === saved.cited_ids[1])).toMatchObject({ content: 'Bring two copies', source: 'mobile' });
    expect(listMobileLivingPages(vault).pages.map((p) => p.key)).toEqual(['topic:filing']);
    expect(listMobileSharedBrains(vault)).toEqual([]);
  });

  it('keeps nothing, not even the added line, when the summary changed since it was opened', () => {
    const { page } = sourcedPage();
    edit('Summary\n- Deadline is Friday\n- Bring two copies', page.revision);
    expect(() => edit('Summary\n- Deadline is Friday\n- Lost line', page.revision)).toThrow();
    expect(vault.list().some((e) => e.content.includes('Lost line'))).toBe(false);
  });

  it('lists, accepts and dismisses suggested changes', () => {
    const { memory, page } = sourcedPage();
    const propose = (text: string, revision: string) =>
      vault.proposeLivingPageRefresh({
        key: 'topic:filing',
        scope: 'work',
        title: 'Filing',
        content: `## Summary\n- Deadline is Friday [m:${memory.id}]\n\n## Recent Updates\n- ${text} [m:${memory.id}]\n`,
        summary: 'New date',
        expectedRevision: revision,
        proposedBy: 'claude-desktop',
      });
    propose('Deadline moved', page.revision);
    const accepted = acceptMobileLivingPageProposal(vault, listMobileLivingPageProposals(vault)[0]!.id);
    expect(accepted.content).toContain('Deadline moved');
    expect(listMobileLivingPageProposals(vault)).toEqual([]);

    propose('Never mind', accepted.revision);
    const second = listMobileLivingPageProposals(vault)[0]!;
    expect(dismissMobileLivingPageProposal(vault, second.id)).toEqual({ id: second.id, dismissed: true });
    expect(getMobileLivingPage(vault, 'topic:filing', 'work').content).toContain('Deadline moved');
  });

  it('lists a memory with a close date until its date is cleared', () => {
    const now = new Date('2026-12-30T12:00:00Z');
    const due = vault.remember({ content: 'Renew the permit', type: 'semantic', scope: 'work', dueAt: '2026-12-29T00:00:00Z' });
    vault.remember({ content: 'Far away', type: 'semantic', scope: 'work', dueAt: '2028-01-01T00:00:00Z' });
    expect(listMobileReminders(vault, now).map((r) => [r.id, r.overdue])).toEqual([[due.id, true]]);
    vault.editMemory(due.id, { dueAt: null }, { actor: 'owner' });
    expect(listMobileReminders(vault, now)).toEqual([]);
    expect(vault.list().some((e) => e.content === 'Renew the permit')).toBe(true);
  });
});
