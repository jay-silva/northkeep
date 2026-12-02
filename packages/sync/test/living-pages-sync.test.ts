import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  KDF_INTERACTIVE,
  parseLivingPageMeta,
  Vault,
  generateDeviceSecret,
  type LivingPageMeta,
} from '@northkeep/core';
import {
  applyDownSync,
  BASE_NEW,
  ConnectorOversizeError,
  fetchPending,
  oversizeSharedEntries,
  planDownSync,
  pushSharedScopes,
  resolveConflict,
} from '../src/connector-client.js';

const deviceSecret = generateDeviceSecret();
let home = '';
let vault: Vault;
let server: http.Server;
let baseUrl = '';
const priorHome = process.env.NORTHKEEP_HOME;

interface StubEntry {
  server_id: string;
  scope: string;
  type: string;
  content: string;
  base_revision: string | null;
  stale: boolean;
  page?: LivingPageMeta;
}

const pushedBatches: Array<{ scopes: string[]; entries: Array<{ entry_id: string; scope: string; type: string; content: string; page?: LivingPageMeta }> }> = [];
const requestedPendingUrls: string[] = [];
const ackedCalls: Array<{ acked: Array<{ server_id: string; local_entry_id: string }>; forgets: string[] }> = [];
const discardedIds: string[] = [];
let pendingStubEntries: StubEntry[] = [];

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-sync-living-pages-'));
  process.env.NORTHKEEP_HOME = home;
  vault = Vault.create({ path: path.join(home, 'vault.nkv'), passphrase: 'living-pages-sync-pass', deviceSecret, kdf: KDF_INTERACTIVE });
  pushedBatches.length = 0;
  requestedPendingUrls.length = 0;
  ackedCalls.length = 0;
  discardedIds.length = 0;
  pendingStubEntries = [];

  server = http.createServer(async (req, res) => {
    const url = req.url ?? '/';
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyText = Buffer.concat(chunks).toString('utf8');

    if (req.method === 'PUT' && url === '/client/entries') {
      pushedBatches.push(JSON.parse(bodyText));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && url.startsWith('/client/pending')) {
      requestedPendingUrls.push(url);
      const vMatch = /\?v=(\d+)/.exec(url);
      const v = vMatch ? Number(vMatch[1]) : 1;
      const entries = pendingStubEntries.filter((e) => v >= 6 || e.page === undefined);
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          entries,
          forgets: [],
          ...(v >= 3 ? { replaces: [] } : {}),
          ...(v >= 4 ? { answers: [] } : {}),
          ...(v >= 5 ? { tidies: [] } : {}),
        }),
      );
      return;
    }
    if (req.method === 'POST' && url === '/client/ack') {
      ackedCalls.push(JSON.parse(bodyText));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'POST' && url === '/client/discard') {
      const parsed = JSON.parse(bodyText) as { server_ids: string[] };
      discardedIds.push(...parsed.server_ids);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterEach(async () => {
  vault.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (priorHome === undefined) delete process.env.NORTHKEEP_HOME;
  else process.env.NORTHKEEP_HOME = priorHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function samplePageMeta(key: string, title: string, citedIds: string[]): LivingPageMeta {
  return parseLivingPageMeta({
    version: 1,
    key,
    kind: key === 'me' ? 'me' : (key.split(':')[0] as LivingPageMeta['kind']),
    slug: key === 'me' ? 'me' : key.split(':')[1],
    title,
    entity_kind: null,
    last_compiled_at: '2026-11-30T10:00:00.000Z',
    dirty_since: null,
    needs_rebuild: false,
    user_edited_at: null,
    cited_ids: citedIds,
    compiler: 'connector:test',
  })!;
}

describe('ADR 0101 Living Pages sync client', () => {
  it('grants 64 KB cap to Living Pages on push while keeping plain memories at 8 KB', async () => {
    const mem = vault.remember({ type: 'semantic', content: 'Riley works at Cascade Labs.', scope: 'personal' });
    const bigFactLines = Array.from({ length: 100 }, (_, i) => `- Fact line ${i}: ${'x'.repeat(60)} [m:${mem.id}]`).join('\n');
    const bigDoc = `## Summary\nRiley profile [m:${mem.id}].\n\n## Key Facts\n${bigFactLines}`;
    expect(Buffer.byteLength(bigDoc, 'utf8')).toBeGreaterThan(8 * 1024);
    expect(Buffer.byteLength(bigDoc, 'utf8')).toBeLessThan(16 * 1024);

    vault.updateLivingPage({
      key: 'person:riley',
      scope: 'personal',
      title: 'Riley',
      content: bigDoc,
      expectedRevision: null,
      actor: 'owner',
    });
    vault.setScopeShared('personal', true);
    vault.save();

    await pushSharedScopes({ server: baseUrl, deviceSecret, scopes: ['personal'], vault });
    expect(pushedBatches).toHaveLength(1);
    const pushedPage = pushedBatches[0]!.entries.find((e) => e.page?.key === 'person:riley');
    expect(pushedPage).toBeDefined();
    expect(pushedPage!.page?.key).toBe('person:riley');

    // Plain memory over 8 KB in personal is still blocked by oversizeSharedEntries
    const oversize = oversizeSharedEntries([
      { id: 'big-plain', scope: 'personal', type: 'semantic', content: 'y'.repeat(9000), created_at: new Date().toISOString(), metadata: null },
    ]);
    expect(oversize).toHaveLength(1);
    expect(() => new ConnectorOversizeError(oversize)).not.toThrow();
  });

  it('requests ?v=6 on applyDownSync, plans page additions/fast-forwards/conflicts, and resolves take-theirs + keep-mine', async () => {
    const m = vault.remember({ type: 'semantic', content: 'Ada owns a cabin in Bend.', scope: 'personal' });
    vault.setScopeShared('personal', true);
    vault.save();

    // 1. Cloud creates a new Living Page (BASE_NEW)
    const meta1 = samplePageMeta('person:ada', 'Ada', [m.id]);
    pendingStubEntries = [
      {
        server_id: 'conn_page_new',
        scope: 'personal',
        type: 'working',
        content: `## Summary\nAda has a cabin in Bend [m:${m.id}].\n\n## Key Facts\n- Cabin in Bend [m:${m.id}]`,
        base_revision: BASE_NEW,
        stale: false,
        page: meta1,
      },
    ];
    const snapV3 = await fetchPending({ server: baseUrl, deviceSecret });
    expect(snapV3.entries).toEqual([]); // v=3 does not receive pages
    const first = await applyDownSync({ server: baseUrl, deviceSecret, vault });
    expect(requestedPendingUrls).toContain('/client/pending?v=6');
    expect(first.added).toBe(1);
    const localV1 = vault.getLivingPage({ key: 'person:ada', scope: 'personal' });
    expect(localV1.content).toContain('Ada has a cabin in Bend');
    expect(ackedCalls.at(-1)!.acked).toEqual([{ server_id: 'conn_page_new', local_entry_id: localV1.revision }]);

    // 2. Cloud fast-forwards from localV1.revision -> needs approval, then applies
    pendingStubEntries = [
      {
        server_id: 'conn_page_ff',
        scope: 'personal',
        type: 'working',
        content: `## Summary\nAda owns two cabins in Bend [m:${m.id}].\n\n## Key Facts\n- Two cabins in Bend [m:${m.id}]`,
        base_revision: localV1.revision,
        stale: false,
        page: meta1,
      },
    ];
    const preview = planDownSync({ vault, pending: await fetchPending({ server: baseUrl, deviceSecret, replaces: true, pages: true }) });
    expect(preview.replacements).toHaveLength(1);
    expect(preview.replacements[0]!.kind).toBe('page');
    const second = await applyDownSync({ server: baseUrl, deviceSecret, vault, approve: { server_ids: ['conn_page_ff'] } });
    expect(second.replaced).toBe(1);
    const localV2 = vault.getLivingPage({ key: 'person:ada', scope: 'personal' });
    expect(localV2.content).toContain('two cabins');

    // 3. Conflict: local moves to localV3 while cloud edited against localV2
    const localV3 = vault.updateLivingPage({
      key: 'person:ada',
      scope: 'personal',
      title: 'Ada',
      content: `## Summary\nAda lives in Sisters [m:${m.id}].`,
      expectedRevision: localV2.revision,
      actor: 'owner',
    });
    vault.save();
    pendingStubEntries = [
      {
        server_id: 'conn_page_conflict',
        scope: 'personal',
        type: 'working',
        content: `## Summary\nCloud says Redmond [m:${m.id}].`,
        base_revision: localV2.revision,
        stale: false,
        page: meta1,
      },
    ];
    const conflicted = await applyDownSync({ server: baseUrl, deviceSecret, vault });
    expect(conflicted.conflicts).toHaveLength(1);
    expect(conflicted.conflicts[0]).toMatchObject({
      kind: 'page',
      page_key: 'person:ada',
      scope: 'personal',
      reason: 'moved',
      local_revision: localV3.revision,
    });

    // Resolve with keep-mine first (verify episodic archive & discard)
    const kept = await resolveConflict({
      server: baseUrl,
      deviceSecret,
      vault,
      kind: 'page',
      page: 'person:ada',
      scope: 'personal',
      choice: 'keep-mine',
    });
    expect(kept.choice).toBe('keep-mine');
    expect(kept.memory_ids).toHaveLength(1);
    expect(discardedIds).toContain('conn_page_conflict');

    // Now test take-theirs on a moved conflict
    pendingStubEntries = [
      {
        server_id: 'conn_page_conflict_2',
        scope: 'personal',
        type: 'working',
        content: `## Summary\nCloud accepted Redmond [m:${m.id}].`,
        base_revision: localV1.revision,
        stale: false,
        page: meta1,
      },
    ];
    const taken = await resolveConflict({
      server: baseUrl,
      deviceSecret,
      vault,
      kind: 'page',
      page: 'person:ada',
      scope: 'personal',
      choice: 'take-theirs',
      expected_revision: localV3.revision,
    });
    expect(taken.choice).toBe('take-theirs');
    expect(vault.getLivingPage({ key: 'person:ada', scope: 'personal' }).content).toContain('Cloud accepted Redmond');
  });

  it('holds deleted_here conflict if Living Page was forgotten locally', async () => {
    const m = vault.remember({ type: 'semantic', content: 'Topic Solar notes.', scope: 'personal' });
    const created = vault.updateLivingPage({
      key: 'topic:solar',
      scope: 'personal',
      title: 'Solar',
      content: `## Summary\nSolar [m:${m.id}].`,
      expectedRevision: null,
      actor: 'owner',
    });
    vault.forget(created.revision, { actor: 'owner' });
    vault.setScopeShared('personal', true);
    vault.save();

    pendingStubEntries = [
      {
        server_id: 'conn_page_recreate',
        scope: 'personal',
        type: 'working',
        content: `## Summary\nRecreated Solar [m:${m.id}].`,
        base_revision: BASE_NEW,
        stale: false,
        page: samplePageMeta('topic:solar', 'Solar', [m.id]),
      },
    ];
    const res = await applyDownSync({ server: baseUrl, deviceSecret, vault });
    expect(res.added).toBe(0);
    expect(res.conflicts).toHaveLength(1);
    expect(res.conflicts[0]).toMatchObject({ kind: 'page', page_key: 'topic:solar', reason: 'deleted_here' });
  });
});
