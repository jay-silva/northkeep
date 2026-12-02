import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, generateDeviceSecret } from '@northkeep/core';
import {
  applyDownSync,
  deriveConnectorToken,
  fetchPending,
  pushSharedScopes,
  startPairing,
  tokenHash,
} from '@northkeep/sync';
import { createConnectorServer } from '../src/create-server.js';
import { InMemoryConnectorStorage } from '../src/storage.js';
import { REDIRECT_URI, startServer } from './adr0061-support.js';

const tmp = fs.realpathSync(os.tmpdir());
const home = fs.mkdtempSync(path.join(tmp, 'nk-conn-living-pages-'));
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

const PASS = 'connector living pages passphrase';
const deviceSecret = generateDeviceSecret();
const connToken = deriveConnectorToken(deviceSecret);
const accountHash = tokenHash(connToken);

type Reply = { text: string; isError: boolean; json: any; structured: any };

async function readRpc(resp: Response): Promise<any> {
  const text = await resp.text();
  if ((resp.headers.get('content-type') || '').includes('text/event-stream')) {
    const line = text.split('\n').find((l) => l.startsWith('data:'));
    return line ? JSON.parse(line.slice(5).trim()) : null;
  }
  return JSON.parse(text);
}

describe('ADR 0101 Cloud Connect Living Pages & doc_seq CAS isolation', () => {
  const storage = new InMemoryConnectorStorage();
  let base = '';
  let close: () => Promise<void> = async () => {};
  let vault: Vault;

  beforeAll(async () => {
    const srv = await startServer(() => createConnectorServer(storage));
    base = srv.base;
    close = srv.close;
    vault = Vault.create({ path: path.join(home, 'vault.nkv'), passphrase: PASS, deviceSecret, kdf: KDF_INTERACTIVE });
  });

  afterAll(async () => {
    vault?.close();
    await close();
  });

  async function cloudApp(name: string) {
    const pairingCode = await startPairing({ server: base, deviceSecret });
    const reg = (await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: name,
        redirect_uris: [REDIRECT_URI],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: 'mcp',
      }),
    }).then((r) => r.json())) as { client_id: string };
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest().toString('base64url');
    const resource = `${base}/mcp`;
    const consent = await fetch(`${base}/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      redirect: 'manual',
      body: new URLSearchParams({
        client_id: reg.client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        state: 's',
        scope: 'mcp',
        resource,
        pairing_code: pairingCode,
      }).toString(),
    });
    const code = new URL(consent.headers.get('location')!).searchParams.get('code')!;
    const tok = (await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        client_id: reg.client_id,
        code_verifier: verifier,
        resource,
      }),
    }).then((r) => r.json())) as { access_token: string };
    return async (tool: string, args: Record<string, unknown> = {}): Promise<Reply> => {
      const call = await readRpc(
        await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${tok.access_token}`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
        }),
      );
      const blocks = ((call?.result?.content ?? []) as Array<{ text?: string }>).map((b) => b.text ?? '');
      const text = blocks[0] ?? call?.error?.message ?? '';
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* plain text reply */
      }
      return { text, isError: call?.result?.isError === true || Boolean(call?.error), json, structured: call?.result?.structuredContent };
    };
  }

  it('pushes >8 KB Living Page, enforces 8 KB plain-memory cap, hides from v<6, isolates doc_seq CAS, enforces authority & forget scrub, and keeps DB ciphertext-only', async () => {
    const confirmedMe = vault.confirmMemory(vault.remember({ type: 'identity', content: 'Owner lives in Austin.', scope: 'personal' }).id);
    const rileyFact = vault.remember({ type: 'semantic', content: 'Riley Vale teaches ceramics at Oak Studio.', scope: 'personal' });
    const confirmedRiley = vault.confirmMemory(
      vault.remember({ type: 'semantic', content: 'Riley prefers kiln firing at Cone 6.', scope: 'personal' }).id,
    );

    const longFacts = Array.from({ length: 100 }, (_, i) => `- Studio note ${i}: ${'k'.repeat(55)} [m:${rileyFact.id}]`).join('\n');
    const bigRileyDoc = `## Summary\nRiley Vale teaches ceramics at Oak Studio [m:${rileyFact.id}]. [m:${confirmedRiley.id}]\n\n## Key Facts\n- Cone 6 kiln preference [m:${confirmedRiley.id}]\n${longFacts}`;
    expect(Buffer.byteLength(bigRileyDoc, 'utf8')).toBeGreaterThan(8 * 1024);

    const meView = vault.updateLivingPage({
      key: 'me',
      scope: 'personal',
      title: 'Me',
      content: `## Summary\nLives in Austin [m:${confirmedMe.id}].`,
      expectedRevision: null,
      actor: 'owner',
    });
    const rileyView = vault.updateLivingPage({
      key: 'person:riley-vale',
      scope: 'personal',
      title: 'Riley Vale',
      content: bigRileyDoc,
      expectedRevision: null,
      actor: 'agent',
      compiler: 'ollama',
    });
    vault.setScopeShared('personal', true);
    vault.save();

    await pushSharedScopes({ server: base, deviceSecret, scopes: ['personal'], vault });

    // Plain memory > 8 KB in personal still returns 413 on PUT /client/entries
    const oversizePut = await fetch(`${base}/client/entries`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${connToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scopes: ['personal'],
        entries: [
          {
            entry_id: 'plain_too_big',
            entry_hash: 'h',
            scope: 'personal',
            type: 'semantic',
            content: 'z'.repeat(9000),
          },
        ],
      }),
    });
    expect(oversizePut.status).toBe(413);

    const claude = await cloudApp('Claude Desktop');

    // Concurrent reads, memory_remember, and independent page_updates in personal: doc_seq prevents spurious CAS collision
    const remembered = await claude('memory_remember', {
      scope: 'personal',
      type: 'semantic',
      content: 'Riley hosts Sunday open studio.',
    });
    expect(remembered.isError).toBe(false);

    // Updating person:riley-vale WITHOUT bumping me's expected_revision must succeed
    const rileyUpdated = await claude('page_update', {
      key: 'person:riley-vale',
      scope: 'personal',
      title: 'Riley Vale',
      content: `## Summary\nRiley teaches ceramics [m:${rileyFact.id}] [m:${confirmedRiley.id}].\n\n## Key Facts\n- Cone 6 kiln preference [m:${confirmedRiley.id}]`,
      expected_revision: rileyView.revision,
    });
    expect(rileyUpdated.isError, rileyUpdated.text).toBe(false);

    // Now updating `me` with `meView.revision` STILL succeeds even though BOTH memory_remember and person:riley-vale mutated `personal`!
    const meUpdated = await claude('page_update', {
      key: 'me',
      scope: 'personal',
      title: 'Me',
      content: `## Summary\nLives in Austin [m:${confirmedMe.id}].\n\n## Recent Updates\n- 2026-12-01 - App note [m:${confirmedMe.id}]`,
      expected_revision: meView.revision,
    });
    expect(meUpdated.isError, meUpdated.text).toBe(false);

    // Concurrent write against stale meView.revision fails with stale_page
    const staleMe = await claude('page_update', {
      key: 'me',
      scope: 'personal',
      title: 'Me',
      content: `## Summary\nStale overwrite [m:${confirmedMe.id}].`,
      expected_revision: meView.revision,
    });
    expect(staleMe.isError).toBe(true);

    // Owner-edited protection & confirmed citation protection:
    // Calling page_update on `me` trying to overwrite ## Summary (when me had user_edited_at set by owner) must be refused
    const meWithDroppedConfirmed = await claude('page_update', {
      key: 'me',
      scope: 'personal',
      title: 'Me',
      content: `## Summary\nMoved to Boston [m:${rileyFact.id}].\n\n## Recent Updates\n- 2026-12-01 - App note [m:${confirmedMe.id}]`,
      expected_revision: meUpdated.structured.revision,
    });
    expect(meWithDroppedConfirmed.isError).toBe(true);

    // Dropping confirmedRiley while live must also fail
    const dropConfirmedRiley = await claude('page_update', {
      key: 'person:riley-vale',
      scope: 'personal',
      title: 'Riley Vale',
      content: `## Summary\nRiley teaches ceramics [m:${rileyFact.id}].\n\n## Key Facts\n- Ceramics [m:${rileyFact.id}]`,
      expected_revision: rileyUpdated.structured.revision,
    });
    expect(dropConfirmedRiley.isError).toBe(true);

    // ?v=2..5 omit Living Pages while ?v=6 delivers them with valid metadata
    for (const v of [2, 3, 4, 5]) {
      const snap = (await fetch(`${base}/client/pending?v=${v}`, {
        headers: { Authorization: `Bearer ${connToken}` },
      }).then((r) => r.json())) as { entries: Array<Record<string, unknown>> };
      expect(snap.entries.some((e) => e.page !== undefined || String(e.content).includes('Riley teaches ceramics'))).toBe(false);
    }
    const v6 = await fetchPending({ server: base, deviceSecret, replaces: true, answers: true, tidies: true, pages: true });
    expect(v6.entries.filter((e) => e.page !== undefined).map((e) => e.page!.key).sort()).toEqual(['me', 'person:riley-vale']);

    // Cloud memory_forget of rileyFact immediately filters page_get & brain_brief and sets needs_rebuild
    const forgot = await claude('memory_forget', { id: rileyFact.id });
    expect(forgot.isError).toBe(false);

    const gotRiley = await claude('page_get', { page: 'person:riley-vale', scope: 'personal' });
    expect(gotRiley.isError).toBe(false);
    expect(gotRiley.json.page.needs_rebuild).toBe(true);
    expect(gotRiley.json.page.content).not.toContain('Riley teaches ceramics');
    expect(gotRiley.json.page.content).toContain('<northkeep-data>');

    const brief = await claude('brain_brief');
    expect(brief.isError).toBe(false);
    expect(brief.json.brief).toContain('<northkeep-data>');
    expect(brief.json.brief).toContain('Lives in Austin');

    // Zero plaintext leaks in stored DB rows
    const storedRows = await storage.listEntries(accountHash);
    for (const row of storedRows) {
      expect(row.type).toBe('');
      expect(row.page).toBeUndefined();
      expect(row.content.startsWith('nkc1:')).toBe(true);
      expect(row.content).not.toContain('Riley');
      expect(row.content).not.toContain('Austin');
      expect(row.content).not.toContain('person:riley-vale');
    }

    // Down-sync fast-forwards Living Pages when approved
    const down = await applyDownSync({
      server: base,
      deviceSecret,
      vault,
      approve: { server_ids: [meUpdated.structured.revision, rileyUpdated.structured.revision] },
    });
    expect(down.replaced).toBe(2);
    expect(vault.getLivingPage({ key: 'person:riley-vale', scope: 'personal' }).content).toContain('Cone 6 kiln preference');
  });
});
