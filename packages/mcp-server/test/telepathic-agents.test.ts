import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { LIVING_PAGE_HANDLE_PREFIX } from '@northkeep/core';
import { readCallLog } from '../src/log.js';
import { TIER2_FAILED_MESSAGE } from '../src/return-mask.js';
import { createHarness, text, type Harness } from './harness-0060.js';

let h: Harness;
afterEach(async () => {
  if (h) await h.close();
});

function parseJson(result: Awaited<ReturnType<Awaited<ReturnType<Harness['connect']>>['callTool']>>): any {
  return JSON.parse(text(result));
}

describe('Telepathic Agents MCP surface (ADR 0105)', () => {
  it('brain_context matches repo, masks Tier 1 secrets, and enforces Tier 2 handles + fail-closed', async () => {
    h = createHarness();
    {
      const vault = h.openVault();
      try {
        vault.updateProject(
          {
            project: 'northkeep',
            expected_revision: null,
            title: 'NorthKeep Core',
            what_why: 'Vault engine.',
            status: 'Working with key sk-1234567890abcdefghijklmnop in dev.',
            next_actions: '- Finish telepathic tools',
            draft: true,
          },
          { actor: 'owner' },
        );
        const m1 = vault.remember({ type: 'semantic', content: 'Zyler Okonkwo runs SRE.', scope: 'work' });
        vault.updateLivingPage({
          key: 'person:zyler-okonkwo',
          scope: 'work',
          title: 'Zyler Okonkwo',
          content: `## Summary\nZyler Okonkwo leads SRE [m:${m1.id}].\n\n## Key Facts\n- Updated 2026-04-12 [m:${m1.id}]`,
          expectedRevision: null,
          actor: 'agent',
        });
        vault.save();
      } finally {
        vault.close();
      }
    }

    process.env.NORTHKEEP_REDACT_TIER = '1';
    let mcp = await h.connect();
    const t1 = await mcp.callTool({
      name: 'brain_context',
      arguments: { repo_path: '/Users/dev/repos/northkeep', intent: 'SRE', budget_tokens: 1500 },
    });
    expect(t1.isError).not.toBe(true);
    const j1 = parseJson(t1);
    expect(j1.matched_project.project).toBe('northkeep');
    expect(j1.matched_project.status).not.toContain('sk-1234567890abcdefghijklmnop');
    expect(j1.context_markdown).toContain('<northkeep-data>');

    process.env.NORTHKEEP_REDACT_TIER = '2';
    mcp = await h.connect();
    const t2 = await mcp.callTool({
      name: 'brain_context',
      arguments: { repo_path: '/Users/dev/repos/northkeep', intent: 'SRE' },
    });
    expect(t2.isError).not.toBe(true);
    const j2 = parseJson(t2);
    expect(j2.pages.some((p: { key: string }) => p.key.startsWith(LIVING_PAGE_HANDLE_PREFIX))).toBe(true);
    expect(j2.context_markdown).not.toContain('Zyler Okonkwo');
    expect(j2.context_markdown).not.toContain('person:zyler-okonkwo');

    process.env.NORTHKEEP_REDACT_TIER = '3';
    const t3 = await mcp.callTool({
      name: 'brain_context',
      arguments: { repo_path: '/Users/dev/repos/northkeep', intent: 'SRE' },
    });
    expect(t3.isError).not.toBe(true);
    const j3 = parseJson(t3);
    expect(j3.matched_project.updated_at).toMatch(/^\d{4}$/);

    // Fail closed at Tier 2 if NER goes offline
    await h.close();
    h = createHarness({ ner: 'offline' });
    {
      const vault = h.openVault();
      try {
        vault.remember({ type: 'semantic', content: 'Zyler Okonkwo fact.', scope: 'personal' });
        vault.save();
      } finally {
        vault.close();
      }
    }
    process.env.NORTHKEEP_REDACT_TIER = '2';
    mcp = await h.connect();
    const failed = await mcp.callTool({ name: 'brain_context', arguments: { intent: 'Zyler' } });
    expect(failed.isError).toBe(true);
    expect(text(failed)).toBe(TIER2_FAILED_MESSAGE);
  });

  it('brain_capture writes to inbox, deduplicates, enforces scope grant, and refuses Tier 2+', async () => {
    h = createHarness();
    const mcp = await h.connect();

    const first = await mcp.callTool({
      name: 'brain_capture',
      arguments: { content: 'Call plumber on Monday.', due_at: '2026-12-10T09:00:00Z', tags: ['home'] },
    });
    expect(first.isError).not.toBe(true);
    const jFirst = parseJson(first);
    expect(jFirst.scope).toBe('inbox');
    expect(jFirst.captured.content).toBe('Call plumber on Monday.');
    expect(jFirst.captured.due_at).toBe('2026-12-10T09:00:00Z');

    const dup = await mcp.callTool({
      name: 'brain_capture',
      arguments: { content: 'Call plumber on Monday.' },
    });
    expect(parseJson(dup).already_saved).toBe(true);

    process.env.NORTHKEEP_SCOPES = 'personal';
    const denied = await mcp.callTool({
      name: 'brain_capture',
      arguments: { content: 'Blocked from inbox.' },
    });
    expect(denied.isError).toBe(true);
    expect(text(denied)).toContain('not granted the "inbox" scope');
    delete process.env.NORTHKEEP_SCOPES;

    process.env.NORTHKEEP_REDACT_TIER = '2';
    const maskedWrite = await mcp.callTool({
      name: 'brain_capture',
      arguments: { content: 'Masked capture refused.' },
    });
    expect(maskedWrite.isError).toBe(true);
  });

  it('allows omitted operation_id and vault_id on checkpoint/wrap while rejecting mismatched vault_id', async () => {
    h = createHarness();
    const mcp = await h.connect();
    const created = parseJson(await mcp.callTool({
      name: 'project_create',
      arguments: {
        project: 'handoff-easy',
        what_why: 'Ergonomic handoffs.',
        status: 'Ready.',
        milestones: 'M1 Agree the milestones | test: the user approves the plan',
      },
    }));

    const cp = await mcp.callTool({
      name: 'project_checkpoint',
      arguments: {
        project: 'handoff-easy',
        expected_revision: created.revision,
        status: 'In progress.',
        completed: 'Tested omitted ids.',
        next_actions: '- Wrap up',
      },
    });
    expect(cp.isError).not.toBe(true);
    const cpJson = parseJson(cp);

    const badVault = await mcp.callTool({
      name: 'project_wrap',
      arguments: {
        vault_id: randomUUID(),
        project: 'handoff-easy',
        expected_revision: cpJson.receipt.result_revision,
        status: 'Done.',
        completed: 'Should fail.',
        next_actions: '',
      },
    });
    expect(badVault.isError).toBe(true);
    expect(text(badVault)).toContain('Vault id does not match');
  });

  it('gardener_queue and page_propose_refresh stage proposals safely and respect masking + scope grants', async () => {
    h = createHarness();
    let mNewId = '';
    let pageRev = '';
    {
      const vault = h.openVault();
      try {
        const m1 = vault.remember({ type: 'semantic', content: 'Alex started NorthKeep.', scope: 'personal' });
        const page = vault.updateLivingPage({
          key: 'me',
          scope: 'personal',
          title: 'Alex',
          content: `## Summary\nFounder of NorthKeep [m:${m1.id}].`,
          expectedRevision: null,
          actor: 'agent',
        });
        pageRev = page.revision;
        // Replacing a cited memory marks the citing page dirty; add a fresh uncited memory too.
        const mReplaced = vault.remember({ type: 'semantic', content: 'Alex founded NorthKeep in 2026.', scope: 'personal' });
        vault.markReplaced(m1.id, mReplaced.id);
        const m2 = vault.remember({ type: 'semantic', content: 'Alex added Delta Sync v2.', scope: 'personal' });
        mNewId = m2.id;
        vault.remember({ type: 'semantic', content: 'Secret client note.', scope: 'client:secret' });
        vault.save();
      } finally {
        vault.close();
      }
    }

    process.env.NORTHKEEP_SCOPES = 'personal';
    const mcp = await h.connect();
    const q = parseJson(await mcp.callTool({ name: 'gardener_queue', arguments: {} }));
    expect(q.dirty_pages.some((p: { key: string }) => p.key === 'me')).toBe(true);
    expect(q.dirty_pages[0].new_memories.some((m: { id: string }) => m.id === mNewId)).toBe(true);
    expect(q.known_scopes).toEqual(['personal']);
    expect(q.known_scopes).not.toContain('client:secret');

    const proposed = parseJson(await mcp.callTool({
      name: 'page_propose_refresh',
      arguments: {
        key: 'me',
        scope: 'personal',
        title: 'Alex',
        content: `## Summary\nFounder of NorthKeep [m:${mNewId}].\n\n## Recent Updates\n- Shipped Delta Sync v2 [m:${mNewId}]`,
        summary: 'Add Delta Sync v2',
        expected_revision: q.dirty_pages[0].revision,
      },
    }));
    expect(proposed.proposed).toBe(true);

    // Masking refuses page_propose_refresh
    process.env.NORTHKEEP_REDACT_TIER = '1';
    const blocked = await mcp.callTool({
      name: 'page_propose_refresh',
      arguments: {
        key: 'me',
        scope: 'personal',
        title: 'Alex',
        content: `## Summary\nFounder [m:${mNewId}].`,
        summary: 'Blocked under masking',
        expected_revision: pageRev,
      },
    });
    expect(blocked.isError).toBe(true);
  });

  it('exposes masked MCP Resources and Prompts with call-log audit and opaque handles', async () => {
    h = createHarness();
    {
      const vault = h.openVault();
      try {
        vault.updateProject(
          {
            project: 'atlas',
            expected_revision: null,
            title: 'Atlas Launch',
            what_why: 'Launch checklist with token sk-1234567890abcdefghijklmnop.',
            status: 'Ready.',
            draft: true,
          },
          { actor: 'owner' },
        );
        const m1 = vault.remember({ type: 'semantic', content: 'Zyler Okonkwo approved budget.', scope: 'personal' });
        vault.updateLivingPage({
          key: 'person:zyler-okonkwo',
          scope: 'personal',
          title: 'Zyler Okonkwo',
          content: `## Summary\nApproved budget [m:${m1.id}].`,
          expectedRevision: null,
          actor: 'agent',
        });
        vault.save();
      } finally {
        vault.close();
      }
    }

    const mcp = await h.connect();

    // Prompts registered
    const prompts = await mcp.listPrompts();
    expect(prompts.prompts.map((p) => p.name).sort()).toEqual([
      'bootstrap-repo',
      'morning-brief',
      'synthesize-topic',
      'wrap-session',
    ]);
    const synth = await mcp.getPrompt({ name: 'synthesize-topic', arguments: { topic: 'topic:tax-plan' } });
    expect(JSON.stringify(synth.messages)).toContain('page_propose_refresh');

    // Tier 1 resource read masks secrets and writes audit log
    process.env.NORTHKEEP_REDACT_TIER = '1';
    const resList = await mcp.listResources();
    expect(resList.resources.some((r) => r.uri === 'northkeep://brain/brief')).toBe(true);
    const atlas = await mcp.readResource({ uri: 'northkeep://projects/atlas' });
    const atlasText = (atlas.contents[0] as { text: string }).text;
    expect(atlasText).not.toContain('sk-1234567890abcdefghijklmnop');
    expect(atlasText).toContain('<northkeep-data>');
    expect(readCallLog().some((row) => row.tool === 'resource:project' && row.ok)).toBe(true);

    // Tier 2 masks page list URIs into handles and reads back through handle
    process.env.NORTHKEEP_REDACT_TIER = '2';
    const templates = await mcp.listResourceTemplates();
    expect(templates.resourceTemplates.some((t) => t.uriTemplate.includes('northkeep://pages'))).toBe(true);

    const briefRes = await mcp.readResource({ uri: 'northkeep://brain/brief' });
    const briefText = (briefRes.contents[0] as { text: string }).text;
    const handleMatch = briefText.match(/- (page_h_[a-f0-9]+) /);
    expect(handleMatch?.[1]).toBeTruthy();

    const pageRes = await mcp.readResource({ uri: `northkeep://pages/${handleMatch![1]}` });
    const pageText = (pageRes.contents[0] as { text: string }).text;
    expect(pageText).not.toContain('Zyler Okonkwo');
    expect(pageText).toContain('Approved budget');

    // Scope grant blocks ungranted project resource
    process.env.NORTHKEEP_SCOPES = 'personal';
    await expect(mcp.readResource({ uri: 'northkeep://projects/atlas' })).rejects.toThrow();
  });
});
