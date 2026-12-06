import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  KDF_INTERACTIVE,
  Vault,
  deriveMasterKey,
  ensureDeviceSecret,
  searchIndexPathForVault,
} from '@northkeep/core';
import { deriveSyncCreds, setSyncServer } from '@northkeep/sync';
import { createSyncServer } from '../../sync-server/dist/server.js';
import { InMemoryStorage } from '../../sync-server/dist/storage.js';
import { handleApi } from '../src/api.js';
import { UiSession } from '../src/session.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const indexHtml = fs.readFileSync(path.resolve(testDir, '..', 'static', 'index.html'), 'utf8');

describe('second-brain web API & Meridian UI', () => {
  let tmpDir: string;
  let prevHome: string | undefined;
  let session: UiSession;
  let vaultPath: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-web-sb-'));
    prevHome = process.env.NORTHKEEP_HOME;
    process.env.NORTHKEEP_HOME = tmpDir;
    const { secret: deviceSecret } = ensureDeviceSecret();
    vaultPath = path.join(tmpDir, 'vault.nkv');
    const pass = 'correct-horse-battery-staple';
    const v = Vault.create({ path: vaultPath, passphrase: pass, deviceSecret, kdf: KDF_INTERACTIVE });
    v.close();
    session = new UiSession(vaultPath);
    await session.unlock(pass);
    // Keep deriveMasterKey exercised in case test uses raw vault checks
    void deriveMasterKey;
  });

  afterEach(() => {
    session?.autoSync.stop();
    session?.lock();
    if (prevHome === undefined) delete process.env.NORTHKEEP_HOME;
    else process.env.NORTHKEEP_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('captures to inbox, shows Gardener brief, and promotes to personal', async () => {
    const cap = await handleApi(
      session,
      'POST',
      '/api/capture',
      new URLSearchParams(),
      Buffer.from(JSON.stringify({ content: 'Renew passport before October', type: 'episodic', due_at: '2026-10-15T00:00:00Z' })),
    );
    expect(cap.status).toBe(200);
    const mem = (cap.body as { memory: { id: string; scope: string } }).memory;
    expect(mem.scope).toBe('inbox');

    const gard = await handleApi(session, 'GET', '/api/gardener', new URLSearchParams(), Buffer.alloc(0));
    expect(gard.status).toBe(200);
    const gardBody = gard.body as { inbox: { count: number; previews?: Array<{ id: string }> }; lines: string[] };
    expect(gardBody.inbox.count).toBe(1);
    expect(gardBody.inbox.previews?.[0]?.id).toBe(mem.id);
    expect(gardBody.lines.some((l) => l.includes('Unfiled inbox captures: 1'))).toBe(true);

    const prom = await handleApi(
      session,
      'POST',
      '/api/inbox/promote',
      new URLSearchParams(),
      Buffer.from(JSON.stringify({ id: mem.id, target_scope: 'personal' })),
    );
    expect(prom.status).toBe(200);
    expect((prom.body as { memory: { scope: string } }).memory.scope).toBe('personal');

    const gardAfter = await handleApi(session, 'GET', '/api/gardener', new URLSearchParams(), Buffer.alloc(0));
    expect((gardAfter.body as { inbox: { count: number } }).inbox.count).toBe(0);
  });

  it('creates, reads, updates, briefs, and checks revision on Living Pages', async () => {
    const cap = await handleApi(
      session,
      'POST',
      '/api/capture',
      new URLSearchParams(),
      Buffer.from(JSON.stringify({ content: 'Prefer TypeScript strict mode across services.', type: 'semantic' })),
    );
    const memId = (cap.body as { memory: { id: string } }).memory.id;
    await handleApi(
      session,
      'POST',
      '/api/inbox/promote',
      new URLSearchParams(),
      Buffer.from(JSON.stringify({ id: memId, target_scope: 'personal' })),
    );

    const created = await handleApi(
      session,
      'POST',
      '/api/pages/update',
      new URLSearchParams(),
      Buffer.from(JSON.stringify({
        key: 'Me',
        scope: 'personal',
        title: 'Core Identity',
        content: `## Summary\n- TypeScript strict mode preference [m:${memId}]\n`,
        expected_revision: null,
      })),
    );
    expect(created.status).toBe(200);
    expect((created.body as { key: string }).key).toBe('me');
    const rev1 = (created.body as { revision: string }).revision;

    const list = await handleApi(session, 'GET', '/api/pages', new URLSearchParams(), Buffer.alloc(0));
    expect(list.status).toBe(200);
    expect((list.body as { pages: Array<{ key: string }> }).pages.map((p) => p.key)).toContain('me');

    const getRes = await handleApi(session, 'GET', '/api/pages/get', new URLSearchParams('key=me&scope=personal&history=1'), Buffer.alloc(0));
    expect(getRes.status).toBe(200);
    const getBody = getRes.body as {
      cited_ids: string[];
      cited_memories: Record<string, { content: string; forgotten: boolean }>;
    };
    expect(getBody.cited_ids).toContain(memId);
    expect(getBody.cited_memories[memId]?.content).toContain('Prefer TypeScript strict mode across services.');
    expect(getBody.cited_memories[memId]?.forgotten).toBe(false);

    const prevOllama = process.env.NORTHKEEP_OLLAMA_URL;
    process.env.NORTHKEEP_OLLAMA_URL = 'http://127.0.0.1:9';
    try {
      const statusRes = await handleApi(
        session,
        'GET',
        '/api/pages/compiler-status',
        new URLSearchParams(),
        Buffer.alloc(0),
      );
      expect(statusRes.status).toBe(200);
      expect((statusRes.body as { available: boolean; model: string }).available).toBe(false);
      expect(typeof (statusRes.body as { model: string }).model).toBe('string');

      const compRes = await handleApi(
        session,
        'POST',
        '/api/pages/compile',
        new URLSearchParams(),
        Buffer.from(JSON.stringify({ key: 'me', scope: 'personal' })),
      );
      expect(compRes.status).toBe(503);
      expect((compRes.body as { code: string }).code).toBe('ollama_unavailable');
    } finally {
      if (prevOllama === undefined) delete process.env.NORTHKEEP_OLLAMA_URL;
      else process.env.NORTHKEEP_OLLAMA_URL = prevOllama;
    }

    const briefRes = await handleApi(session, 'GET', '/api/brief', new URLSearchParams(), Buffer.alloc(0));
    expect(briefRes.status).toBe(200);
    expect((briefRes.body as { brief: string }).brief).toContain('TypeScript strict mode preference');

    const stale = await handleApi(
      session,
      'POST',
      '/api/pages/update',
      new URLSearchParams(),
      Buffer.from(JSON.stringify({
        key: 'me',
        scope: 'personal',
        title: 'Core Identity',
        content: `## Summary\n- Updated line [m:${memId}]\n`,
        expected_revision: 'wrong-revision-id',
      })),
    );
    expect(stale.status).toBe(409);
    expect(rev1).toBeTruthy();
  });

  it('populates the encrypted sidecar on GET /api/memories?q=...', async () => {
    const addRes = await handleApi(
      session,
      'POST',
      '/api/memories',
      new URLSearchParams(),
      Buffer.from(JSON.stringify({ content: 'Solar arrays use MPPT inverters in the cabin.', type: 'semantic', scope: 'personal' })),
    );
    expect(addRes.status).toBe(200);

    const sidecarPath = searchIndexPathForVault(vaultPath);
    expect(fs.existsSync(sidecarPath)).toBe(false);

    const searchRes = await handleApi(session, 'GET', '/api/memories', new URLSearchParams('q=MPPT+inverters'), Buffer.alloc(0));
    expect(searchRes.status).toBe(200);
    const body = searchRes.body as { memories: Array<{ content: string }> };
    expect(body.memories.some((m) => m.content.includes('MPPT'))).toBe(true);
    expect(fs.existsSync(sidecarPath)).toBe(true);
  });

  it('reports sync v2 status and shared brains list', async () => {
    const v2 = await handleApi(session, 'GET', '/api/sync/v2/status', new URLSearchParams(), Buffer.alloc(0));
    expect(v2.status).toBe(200);
    expect(v2.body).toMatchObject({ configured: false, locked: false, migrated: false });

    const brains = await handleApi(session, 'GET', '/api/brains', new URLSearchParams(), Buffer.alloc(0));
    expect(brains.status).toBe(200);
    expect(brains.body).toEqual({ brains: [] });
  });

  it('includes Pages, Quick Capture, Delta Sync v2, and Shared Brains controls in index.html', () => {
    expect(indexHtml).toContain('data-view="pages"');
    expect(indexHtml).toContain('id="view-pages"');
    expect(indexHtml).toContain('id="captureBtn"');
    expect(indexHtml).toContain('id="pageSaveBtn"');
    expect(indexHtml).toContain('id="pageReaderPanel"');
    expect(indexHtml).toContain('id="pagesCompileBtn"');
    expect(indexHtml).toContain('id="pageKindSelect"');
    expect(indexHtml).toContain('id="pageMemoryPicker"');
    expect(indexHtml).toContain('id="pageEmptyPane"');
    expect(indexHtml).toContain('id="pageLocalModelNote"');
    expect(indexHtml).toContain('id="pageOpenModelsBtn"');
    expect(indexHtml).toContain('id="v2MigrateBtn"');
    expect(indexHtml).toContain('id="brainsList"');
    expect(indexHtml).toContain('id="syncProtocolBadge"');
    expect(indexHtml).toContain('<h3 class="sect">Shared Brains</h3>');
    expect(indexHtml).toContain('input[type=date]');
    expect(indexHtml).toContain('color-scheme: dark;');
    expect(indexHtml).not.toContain('var(--border)');
    expect(indexHtml).toContain('body:has(#view-pages:not([hidden])) main { max-width:1220px; width:100%; }');
    expect(indexHtml).toMatch(/button\.btn:hover:not\(:disabled\)/);
    const pagesSection = indexHtml.slice(indexHtml.indexOf('<section id="view-pages"'));
    expect(pagesSection.indexOf('class="card brain-capture-card"')).toBeGreaterThan(-1);
    expect(pagesSection.indexOf('class="card brain-capture-card"')).toBeLessThan(pagesSection.indexOf('class="pages-split"'));
  });

  it('serves GET /api/sync/status, POST /api/sync/push, and POST /api/sync/pull with protocol="v2" once migrated (no 426)', async () => {
    const prevOpen = process.env.NORTHKEEP_SYNC_OPEN;
    process.env.NORTHKEEP_SYNC_OPEN = '1';
    const server = createSyncServer(new InMemoryStorage(), null);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const { secret } = ensureDeviceSecret();
      const { accountId } = deriveSyncCreds(secret);
      setSyncServer(serverUrl, accountId);

      const mig = await handleApi(session, 'POST', '/api/sync/v2/migrate', new URLSearchParams(), Buffer.alloc(0));
      expect(mig.status).toBe(200);

      const statusRes = await handleApi(session, 'GET', '/api/sync/status', new URLSearchParams(), Buffer.alloc(0));
      expect(statusRes.status).toBe(200);
      expect(statusRes.body).toMatchObject({ configured: true, protocol: 'v2', state: 'in-sync' });

      await handleApi(
        session,
        'POST',
        '/api/capture',
        new URLSearchParams(),
        Buffer.from(JSON.stringify({ content: 'Capture to push over v2 push route', type: 'semantic' })),
      );
      const pushRes = await handleApi(session, 'POST', '/api/sync/push', new URLSearchParams(), Buffer.alloc(0));
      expect(pushRes.status).toBe(200);
      expect(pushRes.body).toMatchObject({ ok: true, protocol: 'v2', pushed: 1 });

      const pullRes = await handleApi(session, 'POST', '/api/sync/pull', new URLSearchParams(), Buffer.alloc(0));
      expect(pullRes.status).toBe(200);
      expect(pullRes.body).toMatchObject({ ok: true, protocol: 'v2', pulled: 0, pushed: 0 });
    } finally {
      await new Promise((r) => server.close(r));
      if (prevOpen === undefined) delete process.env.NORTHKEEP_SYNC_OPEN;
      else process.env.NORTHKEEP_SYNC_OPEN = prevOpen;
    }
  });
});
