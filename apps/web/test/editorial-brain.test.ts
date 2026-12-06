import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, ensureDeviceSecret } from '@northkeep/core';
import { handleApi } from '../src/api.js';
import {
  buildBrainConstellation,
  computeLineDiff,
  computePageBacklinks,
  extractWikilinks,
  suggestInboxDestinations,
  summarizeDiff,
} from '../src/editorialBrain.js';
import { UiSession } from '../src/session.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const indexHtml = fs.readFileSync(path.resolve(testDir, '..', 'static', 'index.html'), 'utf8');

describe('editorial brain engine, API enrichment, and Mac UI checks', () => {
  let tmpDir: string;
  let prevHome: string | undefined;
  let session: UiSession;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-editorial-'));
    prevHome = process.env.NORTHKEEP_HOME;
    process.env.NORTHKEEP_HOME = tmpDir;
    const { secret: deviceSecret } = ensureDeviceSecret();
    const vaultPath = path.join(tmpDir, 'vault.nkv');
    const pass = 'editorial-brain-test-pass';
    const v = Vault.create({ path: vaultPath, passphrase: pass, deviceSecret, kdf: KDF_INTERACTIVE });
    v.close();
    session = new UiSession(vaultPath);
    await session.unlock(pass);
  });

  afterEach(() => {
    session?.autoSync.stop();
    session?.lock();
    if (prevHome === undefined) delete process.env.NORTHKEEP_HOME;
    else process.env.NORTHKEEP_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('computes accurate unified line diffs and summary statistics', () => {
    const before = ['## Summary', '- Old claim [m:1]', '- Shared line'].join('\n');
    const after = ['## Summary', '- Updated claim [m:1]', '- Shared line', '- Added detail [m:2]'].join('\n');
    const diff = computeLineDiff(before, after);
    const stats = summarizeDiff(diff);

    expect(stats).toEqual({ added: 2, removed: 1, unchanged: 2 });
    expect(diff.some((d) => d.kind === 'del' && d.text.includes('Old claim'))).toBe(true);
    expect(diff.some((d) => d.kind === 'add' && d.text.includes('Updated claim'))).toBe(true);
    expect(diff.some((d) => d.kind === 'add' && d.text.includes('Added detail'))).toBe(true);

    const emptyDiff = computeLineDiff('', after);
    expect(emptyDiff.every((d) => d.kind === 'add')).toBe(true);
    expect(summarizeDiff(emptyDiff).added).toBe(4);
  });

  it('extracts normalized deduplicated wikilinks with optional aliases', () => {
    const links = extractWikilinks(
      'See [[topic:espresso|Espresso setup]], [[ME]], [[topic:espresso]], and [[person:alex]].',
    );
    expect(links).toEqual(['topic:espresso', 'me', 'person:alex']);
  });

  it('computes backlinks, constellation graph, inbox suggestions, and enriched API routes', async () => {
    const seeded = await session.withVault((vault) => {
      const mWork = vault.remember({
        content: 'Quarterly compliance audit for broker dealer systems finishes in May.',
        type: 'semantic',
        scope: 'work',
        source: 'test',
        sourceModel: null,
        confidence: 1,
      });
      const mPersonal = vault.remember({
        content: 'Morning single-origin espresso dial-in recipe uses 18g in and 38g out.',
        type: 'procedural',
        scope: 'personal',
        source: 'test',
        sourceModel: null,
        confidence: 1,
      });
      const inboxItem = vault.remember({
        content: 'Finish broker compliance audit checklist before Friday.',
        type: 'semantic',
        scope: 'inbox',
        source: 'web:capture',
        sourceModel: null,
        confidence: 1,
      });

      const pageMe = vault.updateLivingPage({
        key: 'me',
        scope: 'personal',
        title: 'About Me',
        content: `## Summary\n- Morning routine uses [[topic:espresso|Espresso Dial-In]] [m:${mPersonal.id}]\n`,
        expectedRevision: null,
        actor: 'owner',
        source: 'test',
      });
      const pageEsp = vault.updateLivingPage({
        key: 'topic:espresso',
        scope: 'personal',
        title: 'Espresso Dial-In',
        content: `## Summary\n- Daily recipe 18g in / 38g out [m:${mPersonal.id}]\n`,
        expectedRevision: null,
        actor: 'owner',
        source: 'test',
      });

      vault.proposeLivingPageRefresh({
        key: 'topic:espresso',
        scope: 'personal',
        title: 'Espresso Dial-In',
        content: `## Summary\n- Daily recipe 18g in / 38g out [m:${mPersonal.id}]\n\n## Recent Updates\n- Added morning compliance note check [m:${mWork.id}]\n`,
        summary: 'Add latest morning workflow note',
        expectedRevision: pageEsp.revision,
        proposedBy: 'claude-desktop',
      });

      vault.updateProject(
        {
          project: 'coffee-bot',
          title: 'Coffee Bot',
          status: 'Updating Topic Espresso Dial-In automation',
          expected_revision: null,
        },
        { actor: 'owner' },
      );

      vault.save();
      return {
        mWork,
        mPersonal,
        inboxItem,
        pageMe,
        pageEsp,
        backlinks: computePageBacklinks(vault, 'topic:espresso', 'personal'),
        constellation: buildBrainConstellation(vault),
        suggestions: suggestInboxDestinations(vault, [
          { id: inboxItem.id, preview: inboxItem.content, type: inboxItem.type },
        ]),
      };
    });

    expect(seeded.backlinks.some((b) => b.kind === 'page' && b.id === 'me' && b.reason === 'wikilink')).toBe(true);
    expect(seeded.backlinks.some((b) => b.kind === 'project' && b.id === 'coffee-bot')).toBe(true);

    expect(seeded.constellation.nodes.some((n) => n.kind === 'page' && n.key === 'topic:espresso')).toBe(true);
    expect(seeded.constellation.edges.some((e) => e.kind === 'wikilink')).toBe(true);
    expect(seeded.suggestions[seeded.inboxItem.id]?.[0]?.scope).toBe('work');

    const getRes = await handleApi(
      session,
      'GET',
      '/api/pages/get',
      new URLSearchParams('key=topic:espresso&scope=personal'),
      Buffer.alloc(0),
    );
    expect(getRes.status).toBe(200);
    const getBody = getRes.body as {
      backlinks: Array<{ kind: string; id: string }>;
      pending_proposal: { diff: Array<{ kind: string }>; diff_stats: { added: number } } | null;
      cited_memories: Record<string, { source?: string }>;
    };
    expect(getBody.backlinks.some((b) => b.id === 'me')).toBe(true);
    expect(getBody.pending_proposal).not.toBeNull();
    expect(getBody.pending_proposal!.diff_stats.added).toBeGreaterThanOrEqual(1);
    expect(getBody.cited_memories[seeded.mPersonal.id]?.source).toBe('test');

    const gardenerRes = await handleApi(session, 'GET', '/api/gardener', new URLSearchParams(), Buffer.alloc(0));
    expect(gardenerRes.status).toBe(200);
    const gBody = gardenerRes.body as {
      inbox: { previews: Array<{ id: string; suggestions?: Array<{ scope: string }> }> };
    };
    expect(gBody.inbox.previews[0]?.suggestions?.[0]?.scope).toBe('work');

    const constRes = await handleApi(session, 'GET', '/api/brain/constellation', new URLSearchParams(), Buffer.alloc(0));
    expect(constRes.status).toBe(200);
    expect((constRes.body as { nodes: unknown[] }).nodes.length).toBeGreaterThanOrEqual(3);

    const pulseRes = await handleApi(session, 'GET', '/api/pulse', new URLSearchParams(), Buffer.alloc(0));
    expect(pulseRes.status).toBe(200);
    const pBody = pulseRes.body as { proposals: Array<{ diff?: unknown[] }> };
    expect(pBody.proposals[0]?.diff?.length).toBeGreaterThan(0);
  });

  it('includes valid M3 editorial controls, map, diff viewer, and brain switcher in index.html', () => {
    expect(indexHtml).toContain('id="brainSwitcher"');
    expect(indexHtml).toContain('id="brainConstellationCard"');
    expect(indexHtml).toContain('id="citePopover"');
    expect(indexHtml).toContain('id="pageBacklinksSection"');
    expect(indexHtml).toContain('id="pageProposalBanner"');
    expect(indexHtml).toContain('id="inboxFocusToggle"');
    expect(indexHtml).not.toContain('var(--border)');
    const m3CssStart = indexHtml.indexOf('/* M3 Editorial Brain');
    const m3CssEnd = indexHtml.indexOf('</style>', m3CssStart);
    expect(indexHtml.slice(m3CssStart, m3CssEnd)).not.toMatch(/[—–]/);
    const constStart = indexHtml.indexOf('id="brainConstellationCard"');
    const constEnd = indexHtml.indexOf('</section>', constStart);
    expect(indexHtml.slice(constStart, constEnd)).not.toMatch(/[—–]/);

    const scriptMatch = indexHtml.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).toBeTruthy();
    expect(() => new Function(scriptMatch![1]!)).not.toThrow();
  });
});
