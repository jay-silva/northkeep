import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, ensureDeviceSecret } from '@northkeep/core';
import { handleApi } from '../src/api.js';
import { UiSession } from '../src/session.js';
import { plainSummaryText, restoreSummaryText } from '../src/summaryEdit.js';

const STORED = '## Summary\nSam lives by the lake [m:aaaa1111].\n\n## Key Facts\n- Drinks strong tea [m:bbbb2222] [m:cccc3333]';

describe('plain summary editing', () => {
  it('shows no codes or heading marks', () => {
    expect(plainSummaryText(STORED)).toBe('Summary\nSam lives by the lake.\n\nKey Facts\n- Drinks strong tea');
  });
  it('puts an untouched summary back exactly', () => {
    expect(restoreSummaryText(STORED, plainSummaryText(STORED), () => { throw new Error('no new memory'); })).toBe(STORED);
  });
  it('asks for a memory only for a changed or added line', () => {
    const facts: string[] = [];
    const out = restoreSummaryText(STORED, 'Summary\nSam lives by the sea.\n\nKey Facts\n- Drinks strong tea\n- Up early', (fact) => { facts.push(fact); return 'new' + facts.length; });
    expect(facts).toEqual(['Sam lives by the sea.', 'Up early']);
    expect(out).toBe('## Summary\nSam lives by the sea. [m:new1]\n\n## Key Facts\n- Drinks strong tea [m:bbbb2222] [m:cccc3333]\n- Up early [m:new2]');
  });
  it('leaves a new plain summary alone', () => {
    expect(restoreSummaryText('', 'Just some words.', () => { throw new Error('no'); })).toBe('Just some words.');
  });
});

describe('saving from the summary editor and clearing a reminder', () => {
  let dir: string, session: UiSession;
  const saved = { home: process.env.NORTHKEEP_HOME, chain: process.env.NORTHKEEP_NO_KEYCHAIN };
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-summary-'));
    process.env.NORTHKEEP_HOME = dir;
    process.env.NORTHKEEP_NO_KEYCHAIN = '1';
    const vaultPath = path.join(dir, 'vault.nkv');
    const { secret } = ensureDeviceSecret();
    Vault.create({ path: vaultPath, passphrase: 'made up words here', deviceSecret: secret, kdf: KDF_INTERACTIVE }).close();
    session = new UiSession(vaultPath);
    await session.unlock('made up words here');
  });
  afterEach(() => {
    session.autoSync.stop();
    session.lock();
    for (const [key, value] of [['NORTHKEEP_HOME', saved.home], ['NORTHKEEP_NO_KEYCHAIN', saved.chain]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const call = (method: string, url: string, json?: unknown) => {
    const u = new URL(url, 'http://x');
    return handleApi(session, method, u.pathname, u.searchParams, Buffer.from(json ? JSON.stringify(json) : '')) as Promise<{ status: number; body: any }>;
  };
  const memories = async () => (await call('GET', '/api/memories?scope=personal')).body.memories.filter((m: any) => !m.living_page);

  it('saves the new line as a memory once, and writes nothing when the page is stale', async () => {
    const first = (await call('POST', '/api/memories', { content: 'Sam lives by the lake', type: 'semantic', scope: 'personal' })).body.memory;
    const page = (await call('POST', '/api/pages/update', { key: 'me', scope: 'personal', title: 'Sam', content: `## Summary\nSam lives by the lake [m:${first.id}]`, expected_revision: null })).body;

    const stale = await call('POST', '/api/pages/write', { key: 'me', scope: 'personal', title: 'Sam', text: 'Summary\nNew words', expected_revision: '00000000-0000-4000-8000-000000000000' });
    expect(stale.status).toBe(409);
    expect(await memories()).toHaveLength(1);

    const text = 'Summary\nSam lives by the lake\nSam keeps bees';
    const res = await call('POST', '/api/pages/write', { key: 'me', scope: 'personal', title: 'Sam', text, expected_revision: page.revision });
    expect(res.status).toBe(200);
    const bees = (await memories()).find((m: any) => m.content === 'Sam keeps bees');
    expect(res.body.content).toContain(`Sam lives by the lake [m:${first.id}]`);
    expect(res.body.content).toContain(`Sam keeps bees [m:${bees.id}]`);

    await call('POST', '/api/pages/write', { key: 'me', scope: 'personal', title: 'Sam', text: text + '\n- Sam lives by the lake', expected_revision: res.body.revision });
    expect(await memories()).toHaveLength(2);
  });

  it('Done clears the date and keeps the memory', async () => {
    const id = await session.withVault((vault) => {
      const memory = vault.remember({ type: 'semantic', content: 'Order firewood', scope: 'home', dueAt: '2026-01-02T12:00:00.000Z' });
      vault.save();
      return memory.id;
    });
    const due = async () => (await call('GET', '/api/pulse')).body.gardener.temporal_due.map((item: any) => item.preview);
    expect(await due()).toEqual(['Order firewood']);
    expect((await call('POST', '/api/memories/edit', { id, due_at: '2027-01-01' })).status).toBe(400);
    expect((await call('POST', '/api/memories/edit', { id, due_at: null })).status).toBe(200);
    expect(await due()).toEqual([]);
    expect((await call('GET', '/api/memories?scope=home')).body.memories.map((m: any) => m.content)).toEqual(['Order firewood']);
  });
});
