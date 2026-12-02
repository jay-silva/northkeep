import { describe, expect, it } from 'vitest';
import {
  KDF_INTERACTIVE,
  LIVING_PAGE_CONFIRM_MESSAGE,
  LIVING_PAGE_FORGET_REFUSAL_MESSAGE,
  LIVING_PAGE_REPLACE_MESSAGE,
  PROJECT_COMPACT_DEFAULT_KEEP,
  REDACTED_FORGOTTEN_MARKER,
  Vault,
} from '../src/index.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function makeTempVault(): Promise<{ vault: Vault; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-living-pages-'));
  const vault = Vault.create({
    path: path.join(dir, 'vault.nkv'),
    passphrase: 'test-passphrase-living-pages',
    deviceSecret: Buffer.alloc(32, 7),
    kdf: KDF_INTERACTIVE,
  });
  return { vault, dir };
}

describe('Vault Living Pages (ADR 0101)', () => {
  it('creates, updates with CAS, tracks history/citations, and preserves hash chain', async () => {
    const { vault, dir } = await makeTempVault();
    try {
      const m1 = vault.remember({ type: 'semantic', content: 'Riley Vale is the spouse of Alex.', scope: 'personal' });
      const m2 = vault.remember({ type: 'identity', content: 'Alex prefers Celsius temperatures.', scope: 'personal' });
      const confirmedM2 = vault.confirmMemory(m2.id);

      const created = vault.updateLivingPage({
        key: 'person:riley-vale',
        scope: 'personal',
        title: 'Riley Vale',
        content: `## Summary\nSpouse of Alex [m:${m1.id}].\n\n## Key Facts\n- Spouse: Alex [m:${m1.id}]`,
        expectedRevision: null,
        actor: 'agent',
        compiler: 'test-model',
      });
      expect(created.key).toBe('person:riley-vale');
      expect(created.revision).toBeTruthy();
      expect(created.citation_status).toEqual([{ id: m1.id, status: 'live' }]);

      // Stale CAS fails
      expect(() =>
        vault.updateLivingPage({
          key: 'person:riley-vale',
          scope: 'personal',
          title: 'Riley Vale',
          content: `## Summary\nUpdated [m:${m1.id}].`,
          expectedRevision: null,
          actor: 'agent',
        }),
      ).toThrow(/changed/i);

      // Update with valid revision succeeds
      const updated = vault.updateLivingPage({
        key: 'person:riley-vale',
        scope: 'personal',
        title: 'Riley Vale',
        content: `## Summary\nSpouse of Alex [m:${m1.id}].\n\n## Key Facts\n- Prefers Celsius [m:${confirmedM2.id}]`,
        expectedRevision: created.revision,
        actor: 'agent',
      });
      expect(updated.revisions?.length).toBe(2);

      // Owner confirmationLevel===2 fact cannot be silently dropped by an agent update
      expect(() =>
        vault.updateLivingPage({
          key: 'person:riley-vale',
          scope: 'personal',
          title: 'Riley Vale',
          content: `## Summary\nSpouse of Alex [m:${m1.id}].`,
          expectedRevision: updated.revision,
          actor: 'agent',
        }),
      ).toThrow(/user-confirmed citation/i);

      // Owner edits set user_edited_at, blocking silent agent section overwrites
      const ownerEdited = vault.updateLivingPage({
        key: 'person:riley-vale',
        scope: 'personal',
        title: 'Riley Vale',
        content: `## Summary\nHand-edited spouse bio [m:${m1.id}].\n\n## Key Facts\n- Prefers Celsius [m:${confirmedM2.id}]`,
        expectedRevision: updated.revision,
        actor: 'owner',
      });
      expect(ownerEdited.user_edited_at).toBeTruthy();

      expect(() =>
        vault.updateLivingPage({
          key: 'person:riley-vale',
          scope: 'personal',
          title: 'Riley Vale',
          content: `## Summary\nOverwritten summary [m:${m1.id}].\n\n## Key Facts\n- Prefers Celsius [m:${confirmedM2.id}]`,
          expectedRevision: ownerEdited.revision,
          actor: 'agent',
        }),
      ).toThrow(/edited by the owner/i);

      // Appending to Recent Updates while preserving owner sections succeeds
      const appended = vault.updateLivingPage({
        key: 'person:riley-vale',
        scope: 'personal',
        title: 'Riley Vale',
        content: `## Summary\n\nHand-edited spouse bio [m:${m1.id}].\n\n## Key Facts\n\n- Prefers Celsius [m:${confirmedM2.id}]\n\n## Recent Updates\n\n- 2026-12-01 - Note [m:${m1.id}]`,
        expectedRevision: ownerEdited.revision,
        actor: 'agent',
      });
      expect(appended.user_edited_at).toBe(ownerEdited.user_edited_at);

      expect(vault.verifyChain().ok).toBe(true);
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces all isLivingPageDoc guards across forget, edit, replace, confirm, tidy, and search', async () => {
    const { vault, dir } = await makeTempVault();
    try {
      const m1 = vault.remember({ type: 'semantic', content: 'Heron Cabin has copper pipes.', scope: 'personal' });
      const page = vault.updateLivingPage({
        key: 'property:heron-cabin',
        scope: 'personal',
        title: 'Heron Cabin',
        content: `## Summary\nHeron Cabin summary [m:${m1.id}].\n\n## Key Facts\n- Copper pipes [m:${m1.id}]`,
        expectedRevision: null,
        actor: 'agent',
      });

      expect(() => vault.forget(page.revision, { actor: 'agent' })).toThrow(LIVING_PAGE_FORGET_REFUSAL_MESSAGE);
      expect(() => vault.editMemory(page.revision, { content: 'hack' }, { actor: 'agent' })).toThrow(LIVING_PAGE_REPLACE_MESSAGE);
      expect(() => vault.replaceMemory(page.revision, { content: 'hack', type: 'working' }, { actor: 'agent' })).toThrow(LIVING_PAGE_REPLACE_MESSAGE);
      expect(() => vault.markReplaced(page.revision, m1.id)).toThrow(LIVING_PAGE_REPLACE_MESSAGE);
      expect(() => vault.confirmMemory(page.revision)).toThrow(LIVING_PAGE_CONFIRM_MESSAGE);
      expect(() => vault.rescope(page.revision, 'work')).toThrow(LIVING_PAGE_REPLACE_MESSAGE);

      const hits = vault.retrieve('Heron Cabin', { skipProjectPaperwork: true });
      expect(hits.map((h) => h.entry.id)).not.toContain(page.revision);

      const tidyScan = vault.tidyScan({});
      expect(tidyScan.rows.map((r) => r.id)).not.toContain(page.revision);
      const tidyApply = vault.applyTidy({
        app: 'test',
        said: 'set aside page',
        items: [{ kind: 'set_aside', ids: [page.revision], reason: 'test' }],
      });
      expect(tidyApply.results[0]!.applied).toBe(false);
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scrubs forgotten lineage citations immediately on vault.forget and sets needs_rebuild', async () => {
    const { vault, dir } = await makeTempVault();
    try {
      const orig = vault.remember({ type: 'semantic', content: 'Heron Cabin alarm code 4421.', scope: 'personal' });
      const keepFact = vault.remember({ type: 'semantic', content: 'Heron Cabin built in 1998.', scope: 'personal' });
      const edited = vault.editMemory(orig.id, { content: 'Heron Cabin alarm code 4421.' }, { actor: 'owner' });

      vault.updateLivingPage({
        key: 'property:heron-cabin',
        scope: 'personal',
        title: 'Heron Cabin',
        content: [
          '## Summary',
          `Cabin summary mentioning alarm [m:${edited.id}].`,
          '',
          '## Key Facts',
          `- Alarm code 4421 [m:${orig.id}]`,
          `- Built 1998 [m:${keepFact.id}]`,
          `- Combined line [m:${edited.id}] [m:${keepFact.id}]`,
        ].join('\n'),
        expectedRevision: null,
        actor: 'agent',
      });

      vault.forget(orig.id, { actor: 'owner' });
      const after = vault.getLivingPage({ key: 'property:heron-cabin', scope: 'personal' });
      expect(after.needs_rebuild).toBe(true);
      expect(after.dirty).toBe(true);
      expect(after.content).not.toContain('4421');
      expect(after.content).not.toContain(`[m:${orig.id}]`);
      expect(after.content).not.toContain(`[m:${edited.id}]`);
      expect(after.content).toContain(`Built 1998 [m:${keepFact.id}]`);
      expect(after.content).toContain(REDACTED_FORGOTTEN_MARKER);
      expect(vault.verifyChain().ok).toBe(true);
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('walks markReplaced lineage with distinct timestamps on vault.forget', async () => {
    const { vault, dir } = await makeTempVault();
    try {
      const oldFact = vault.remember({ type: 'semantic', content: 'Riley Vale works at Northwind.', scope: 'personal' });
      const replacement = vault.remember({ type: 'semantic', content: 'Riley Vale founded Rainier.', scope: 'personal' });
      await new Promise((resolve) => setTimeout(resolve, 15));
      vault.markReplaced(oldFact.id, replacement.id);

      vault.updateLivingPage({
        key: 'person:riley-vale',
        scope: 'personal',
        title: 'Riley Vale',
        content: `## Summary\nFounded Rainier [m:${replacement.id}].`,
        expectedRevision: null,
        actor: 'owner',
      });

      vault.forget(oldFact.id, { actor: 'owner' });
      const after = vault.getLivingPage({ key: 'person:riley-vale', scope: 'personal' });
      expect(after.dirty).toBe(true);
      expect(after.needs_rebuild).toBe(true);
      expect(after.content).toContain(REDACTED_FORGOTTEN_MARKER);
      expect(after.content).not.toContain('Founded Rainier');
      expect(vault.verifyChain().ok).toBe(true);
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('compacts superseded snapshots per (scope, pageKey) and builds scope-safe brain_brief', async () => {
    const { vault, dir } = await makeTempVault();
    try {
      const meMem = vault.confirmMemory(
        vault.remember({ type: 'identity', content: 'Lives in Portland.', scope: 'personal' }).id,
      );
      const secretMem = vault.confirmMemory(
        vault.remember({ type: 'identity', content: 'Secret NDA client codename.', scope: 'client:secret' }).id,
      );
      vault.updateLivingPage({
        key: 'topic:secret',
        scope: 'client:secret',
        title: 'Secret Topic',
        content: `## Summary\nConfidential [m:${secretMem.id}].`,
        expectedRevision: null,
        actor: 'agent',
      });

      let rev: string | null = null;
      for (let i = 0; i < PROJECT_COMPACT_DEFAULT_KEEP + 5; i += 1) {
        const saved = vault.updateLivingPage({
          key: 'me',
          scope: 'personal',
          title: 'Alex',
          content: `## Summary\nRevision ${i} [m:${meMem.id}].`,
          expectedRevision: rev,
          actor: 'agent',
        });
        rev = saved.revision;
      }

      expect(vault.getLivingPage({ key: 'me', scope: 'personal' }, { history: true }).revisions?.length).toBe(PROJECT_COMPACT_DEFAULT_KEEP + 1);
      // Unrelated Living Page in client:secret still exists untouched
      expect(vault.getLivingPage({ key: 'topic:secret', scope: 'client:secret' }).title).toBe('Secret Topic');

      // brain_brief respects allowedScopes isolation (One-Scope & grant boundary)
      const briefPersonalOnly = vault.buildBrainBriefData({ allowedScopes: ['personal'] });
      expect(briefPersonalOnly).toContain('Lives in Portland.');
      expect(briefPersonalOnly).not.toContain('Secret NDA client codename');
      expect(briefPersonalOnly).not.toContain('topic:secret');
      expect(briefPersonalOnly).toContain('<northkeep-data>');
      expect(vault.verifyChain().ok).toBe(true);
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
