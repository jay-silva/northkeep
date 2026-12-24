import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, ensureDeviceSecret } from '@northkeep/core';
import { appendCallLog } from '@northkeep/mcp-server';
import { handleApi } from '../src/api.js';
import { startUiServer, type RunningUiServer } from '../src/server.js';
import { UiSession } from '../src/session.js';

describe('Command Center API & SSE live stream (M2)', () => {
  let tmpDir: string;
  let prevHome: string | undefined;
  let prevNoKeychain: string | undefined;
  let session: UiSession;
  let vaultPath: string;
  const pass = 'command-center-test-passphrase';
  let liveServer: RunningUiServer | null = null;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-web-m2-'));
    prevHome = process.env.NORTHKEEP_HOME;
    prevNoKeychain = process.env.NORTHKEEP_NO_KEYCHAIN;
    process.env.NORTHKEEP_HOME = tmpDir;
    process.env.NORTHKEEP_NO_KEYCHAIN = '1';
    const { secret: deviceSecret } = ensureDeviceSecret();
    vaultPath = path.join(tmpDir, 'vault.nkv');
    const v = Vault.create({ path: vaultPath, passphrase: pass, deviceSecret, kdf: KDF_INTERACTIVE });
    v.close();
    session = new UiSession(vaultPath);
    await session.unlock(pass);
  });

  afterEach(async () => {
    if (liveServer) {
      await liveServer.close().catch(() => undefined);
      liveServer = null;
    }
    session?.autoSync.stop();
    session?.lock();
    if (prevHome === undefined) delete process.env.NORTHKEEP_HOME;
    else process.env.NORTHKEEP_HOME = prevHome;
    if (prevNoKeychain === undefined) delete process.env.NORTHKEEP_NO_KEYCHAIN;
    else process.env.NORTHKEEP_NO_KEYCHAIN = prevNoKeychain;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns /api/pulse with Privacy Shield, Agent Pulse feed, pending proposals, and recent items', async () => {
    let m1Id = '';
    let baseRev = '';
    await session.withVault((vault) => {
      vault.updateProject(
        {
          project: 'northkeep',
          expected_revision: null,
          title: 'NorthKeep',
          what_why: 'Local vault.',
          status: 'Building M2 command center.',
          draft: true,
        },
        { actor: 'owner' },
      );
      const m1 = vault.remember({ type: 'semantic', content: 'Jay works from Brooklyn.', scope: 'personal' });
      m1Id = m1.id;
      const page = vault.updateLivingPage({
        key: 'me',
        scope: 'personal',
        title: 'Jay',
        content: `## Summary\nWorks in compliance [m:${m1.id}].`,
        expectedRevision: null,
        actor: 'agent',
      });
      baseRev = page.revision;
      vault.proposeLivingPageRefresh({
        key: 'me',
        scope: 'personal',
        title: 'Jay',
        content: `## Summary\nLives in Brooklyn and works in compliance [m:${m1.id}].`,
        summary: 'Add Brooklyn location',
        expectedRevision: baseRev,
        proposedBy: 'mcp:claude-code',
      });
      vault.save();
    });

    appendCallLog({
      ts: new Date().toISOString(),
      tool: 'brain_context',
      provider: 'claude-code@1.0',
      host: 'claude-code',
      session_id: 's1',
      ok: true,
      redaction_tier: 2,
      params: { scope: 'project:northkeep' },
      disclosed_scopes: ['project:northkeep'],
      call_id: 'c1',
      phase: 'done',
    });
    appendCallLog({
      ts: new Date().toISOString(),
      tool: 'brain_capture',
      provider: 'cursor@1.0',
      host: 'cursor',
      session_id: 's2',
      ok: true,
      redaction_tier: 0,
      params: { scope: 'inbox' },
      disclosed_scopes: ['inbox'],
      call_id: 'c2',
      phase: 'done',
    });

    const pulseRes = await handleApi(session, 'GET', '/api/pulse', new URLSearchParams(), Buffer.alloc(0));
    expect(pulseRes.status).toBe(200);
    const pulse = pulseRes.body as {
      unlocked: boolean;
      privacy_shield: { calls_24h: number; writes_24h: number; masked_calls_24h: number; denied_calls_24h: number; hosts_24h: string[] };
      feed: Array<{ tool: string; summary: string; host: string }>;
      proposals: Array<{ id: string; key: string; summary: string }>;
      active_projects: Array<{ project: string }>;
      recent_memories: Array<{ id: string }>;
    };
    expect(pulse.unlocked).toBe(true);
    expect(pulse.privacy_shield.calls_24h).toBe(2);
    expect(pulse.privacy_shield.writes_24h).toBe(1);
    expect(pulse.privacy_shield.masked_calls_24h).toBe(1);
    expect(pulse.privacy_shield.hosts_24h).toEqual(['claude-code', 'cursor']);
    expect(pulse.feed[0]!.summary).toContain('Captured note to Inbox');
    expect(pulse.proposals).toHaveLength(1);
    expect(pulse.proposals[0]!.summary).toBe('Add Brooklyn location');
    expect(pulse.active_projects.some((p) => p.project === 'northkeep')).toBe(true);
    expect(pulse.recent_memories.some((m) => m.id === m1Id)).toBe(true);
  });

  it('lists, accepts, and dismisses Living Page proposals and searches across /api/omnibar', async () => {
    let proposalId = '';
    await session.withVault((vault) => {
      vault.updateProject(
        {
          project: 'atlas',
          expected_revision: null,
          title: 'Atlas Release',
          what_why: 'Shipping roadmap.',
          status: 'On track.',
          draft: true,
        },
        { actor: 'owner' },
      );
      const m1 = vault.remember({ type: 'semantic', content: 'Atlas launches in Q2.', scope: 'personal' });
      const prop = vault.proposeLivingPageRefresh({
        key: 'topic:atlas',
        scope: 'personal',
        title: 'Atlas Topic',
        content: `## Summary\nAtlas launches in Q2 [m:${m1.id}].`,
        summary: 'Create Atlas topic page',
        expectedRevision: null,
        proposedBy: 'mcp:cursor',
      });
      proposalId = prop.id;
      vault.save();
    });

    const omni = await handleApi(session, 'GET', '/api/omnibar', new URLSearchParams('q=atlas'), Buffer.alloc(0));
    expect(omni.status).toBe(200);
    const ob = omni.body as {
      projects: Array<{ project: string }>;
      proposals: Array<{ id: string }>;
      memories: Array<{ content: string }>;
    };
    expect(ob.projects.some((p) => p.project === 'atlas')).toBe(true);
    expect(ob.proposals.some((p) => p.id === proposalId)).toBe(true);
    expect(ob.memories.some((m) => m.content.includes('Q2'))).toBe(true);

    const acc = await handleApi(
      session,
      'POST',
      '/api/pages/proposals/accept',
      new URLSearchParams(),
      Buffer.from(JSON.stringify({ id: proposalId })),
    );
    expect(acc.status).toBe(200);

    const listAfter = await handleApi(session, 'GET', '/api/pages/proposals', new URLSearchParams(), Buffer.alloc(0));
    expect((listAfter.body as { proposals: unknown[] }).proposals).toHaveLength(0);

    let secondId = '';
    await session.withVault((vault) => {
      const cur = vault.getLivingPage({ key: 'topic:atlas', scope: 'personal' });
      const prop = vault.proposeLivingPageRefresh({
        key: 'topic:atlas',
        scope: 'personal',
        title: 'Atlas Topic',
        content: cur.content + '\n\n## Recent Updates\n- Minor note [m:' + cur.cited_ids[0] + ']',
        summary: 'Dismissable change',
        expectedRevision: cur.revision,
      });
      secondId = prop.id;
      vault.save();
    });
    const dis = await handleApi(
      session,
      'POST',
      '/api/pages/proposals/dismiss',
      new URLSearchParams(),
      Buffer.from(JSON.stringify({ id: secondId })),
    );
    expect(dis.status).toBe(200);
  });

  it('requires token auth on GET /api/events and streams live vault events over SSE', async () => {
    liveServer = await startUiServer({ vaultPath, port: 0 });
    const parsed = new URL(liveServer.url);
    const token = parsed.searchParams.get('token')!;
    const origin = `${parsed.protocol}//${parsed.host}`;

    const unauth = await fetch(`${origin}/api/events`);
    expect(unauth.status).toBe(401);

    const unlockRes = await fetch(`${origin}/api/unlock`, {
      method: 'POST',
      headers: { 'X-NorthKeep-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase: pass }),
    });
    expect(unlockRes.status).toBe(200);

    const ac = new AbortController();
    const sseRes = await fetch(`${origin}/api/events`, {
      headers: { 'X-NorthKeep-Token': token },
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    expect(decoder.decode(firstChunk.value)).toContain(': connected');

    const capRes = await fetch(`${origin}/api/capture`, {
      method: 'POST',
      headers: { 'X-NorthKeep-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'SSE live test capture', type: 'semantic' }),
    });
    expect(capRes.status).toBe(200);

    let received = '';
    for (let i = 0; i < 4; i += 1) {
      const next = await reader.read();
      if (next.done) break;
      received += decoder.decode(next.value);
      if (received.includes('"kind":"vault"')) break;
    }
    expect(received).toContain('"kind":"vault"');
    ac.abort();
  });

  it('says another app changed the vault only when this app did not', async () => {
    liveServer = await startUiServer({ vaultPath, port: 0 });
    const parsed = new URL(liveServer.url);
    const token = parsed.searchParams.get('token')!;
    const origin = `${parsed.protocol}//${parsed.host}`;
    const headers = { 'X-NorthKeep-Token': token, 'Content-Type': 'application/json' };
    await fetch(`${origin}/api/unlock`, { method: 'POST', headers, body: JSON.stringify({ passphrase: pass }) });

    const ac = new AbortController();
    const sse = await fetch(`${origin}/api/events`, { headers, signal: ac.signal });
    let received = '';
    const decoder = new TextDecoder();
    const reader = sse.body!.getReader();
    const pump = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        received += decoder.decode(value);
      }
    })().catch(() => undefined);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 1200));

    try {
      await settle();
      received = '';
      const saved = await fetch(`${origin}/api/capture`, {
        method: 'POST', headers, body: JSON.stringify({ content: 'My own note.', type: 'semantic' }),
      });
      expect(saved.status).toBe(200);
      await settle();
      expect(received).toContain('"detail":"local-save"');
      expect(received).not.toContain('"detail":"external"');

      received = '';
      fs.copyFileSync(vaultPath, `${vaultPath}.other`);
      fs.renameSync(`${vaultPath}.other`, vaultPath);
      await settle();
      expect(received).toContain('"detail":"external"');
    } finally {
      ac.abort();
      await pump;
    }
  }, 20_000);
});
