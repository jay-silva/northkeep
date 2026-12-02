import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  KDF_INTERACTIVE,
  Vault,
  deriveMasterKey,
  generateDeviceSecret,
} from '@northkeep/core';
import { maskReturnPayload } from '../src/return-mask.js';
import { createServer } from '../src/server.js';

const PASSPHRASE = 'adr 0102 mask inbox test passphrase';
let home = '';
let vaultPath = '';
const saved: Record<string, string | undefined> = {};
const clients: Client[] = [];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'northkeep-0102-mcp-'));
  vaultPath = path.join(home, 'vault.nkv');
  for (const key of [
    'NORTHKEEP_HOME',
    'NORTHKEEP_MASTER_KEY',
    'NORTHKEEP_SCOPES',
    'NORTHKEEP_ALLOW_INBOX',
    'NORTHKEEP_NO_KEYCHAIN',
    'NORTHKEEP_REDACT_TIER',
    'NORTHKEEP_OLLAMA_URL',
  ]) {
    saved[key] = process.env[key];
  }
  process.env.NORTHKEEP_HOME = home;
  process.env.NORTHKEEP_NO_KEYCHAIN = '1';
  process.env.NORTHKEEP_OLLAMA_URL = 'http://127.0.0.1:9';
  delete process.env.NORTHKEEP_SCOPES;
  delete process.env.NORTHKEEP_ALLOW_INBOX;
  delete process.env.NORTHKEEP_REDACT_TIER;

  const secret = generateDeviceSecret();
  Vault.create({ path: vaultPath, passphrase: PASSPHRASE, deviceSecret: secret, kdf: KDF_INTERACTIVE }).close();
  const header = Vault.readHeader(vaultPath);
  process.env.NORTHKEEP_MASTER_KEY = deriveMasterKey(PASSPHRASE, secret, header.salt, header.kdf).toString('hex');
});

afterEach(async () => {
  while (clients.length > 0) {
    await clients.pop()!.close().catch(() => {});
  }
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

async function connectToolClient(): Promise<(name: string, args?: Record<string, unknown>) => Promise<any>> {
  const server = createServer(vaultPath);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'adr0102-test', version: '1.0' });
  await client.connect(clientTransport);
  clients.push(client);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n');
    return JSON.parse(text);
  };
}

describe('ADR 0102 MCP return masking & inbox default exclusion', () => {
  it('masks entity_links subject/object at Tiers 1/2/3 while preserving predicate, scope, and Tier-3 YYYY temporal truncation', async () => {
    const pseudo = {};
    const sampleMemoryPayload = {
      results: [
        {
          id: 'mem-1',
          type: 'semantic',
          content: 'Alice Smith met Acme Corp about 555-123-4567.',
          scope: 'work',
          source: 'Alice Smith',
          due_at: '2026-11-15T09:00:00Z',
          expires_at: '2027-01-31T00:00:00Z',
          review_after: '2026-09-01T00:00:00Z',
          entity_links: [
            {
              subject: '555-123-4567',
              predicate: 'vendor_for',
              object: 'alice@example.com',
              scope: 'work',
            },
          ],
        },
      ],
    };

    const t1 = await maskReturnPayload(sampleMemoryPayload, 'memory', 1, pseudo);
    const link1 = (t1.payload as any).results[0].entity_links[0];
    expect(link1.subject).not.toContain('555-123-4567');
    expect(link1.object).not.toContain('alice@example.com');
    expect(link1.predicate).toBe('vendor_for');
    expect(link1.scope).toBe('work');
    expect((t1.payload as any).results[0].due_at).toBe('2026-11-15T09:00:00Z');

    const t3 = await maskReturnPayload(sampleMemoryPayload, 'memory', 3, pseudo);
    const res3 = (t3.payload as any).results[0];
    expect(res3.due_at).toBe('2026');
    expect(res3.expires_at).toBe('2027');
    expect(res3.review_after).toBe('2026');
    expect(res3.entity_links[0].predicate).toBe('vendor_for');

    // brain_brief project masking keeps project_state exact while masking prose status and collapsing due_at at Tier 3.
    const sampleBriefPayload = {
      brief: 'data',
      gardener: {
        temporal_due: [{ id: 'm1', scope: 'work', type: 'working', field: 'due_at', due_at: '2026-12-05T10:00:00Z', date: '2026-12-05T10:00:00Z', overdue: false, preview: 'Call alice@example.com' }],
        stale_projects: [{ project: 'proj-a', scope: 'project:proj-a', project_state: 'paused', state_mismatch: false, last_activity: '2026-10-01', status: 'Waiting on alice@example.com' }],
      },
    };
    const b1 = await maskReturnPayload(sampleBriefPayload, 'project', 1, pseudo);
    expect((b1.payload as any).gardener.stale_projects[0].project_state).toBe('paused');
    expect((b1.payload as any).gardener.stale_projects[0].status).not.toContain('alice@example.com');

    const b3 = await maskReturnPayload(sampleBriefPayload, 'project', 3, pseudo);
    expect((b3.payload as any).gardener.stale_projects[0].project_state).toBe('paused');
    expect((b3.payload as any).gardener.stale_projects[0].status).not.toContain('alice@example.com');
    expect((b3.payload as any).gardener.temporal_due[0].due_at).toBe('2026');
  });

  it('excludes inbox from memory_retrieve and memory_list even when NORTHKEEP_SCOPES is unset unless NORTHKEEP_ALLOW_INBOX=1 or inbox is explicitly granted', async () => {
    const v = Vault.openWithKey(vaultPath, Buffer.from(process.env.NORTHKEEP_MASTER_KEY!, 'hex'));
    v.remember({ type: 'working', scope: 'inbox', content: 'Unreviewed inbox note alpha91' });
    v.remember({ type: 'semantic', scope: 'personal', content: 'Personal note alpha91' });
    v.save();
    v.close();

    // Unset NORTHKEEP_SCOPES must still exclude inbox.
    const callDefault = await connectToolClient();
    const listDefault = await callDefault('memory_list', {});
    expect(listDefault.memories.map((m: any) => m.scope)).toEqual(['personal']);
    const listInboxReq = await callDefault('memory_list', { scope: 'inbox' });
    expect(listInboxReq.memories).toEqual([]);
    const retDefault = await callDefault('memory_retrieve', { query: 'alpha91' });
    expect(retDefault.results.map((r: any) => r.scope)).toEqual(['personal']);

    // NORTHKEEP_ALLOW_INBOX=1 exposes inbox even with NORTHKEEP_SCOPES unset.
    process.env.NORTHKEEP_ALLOW_INBOX = '1';
    const callAllowed = await connectToolClient();
    const listAllowed = await callAllowed('memory_list', { scope: 'inbox' });
    expect(listAllowed.memories).toHaveLength(1);
    delete process.env.NORTHKEEP_ALLOW_INBOX;

    // Explicit NORTHKEEP_SCOPES='inbox,personal' exposes inbox.
    process.env.NORTHKEEP_SCOPES = 'inbox,personal';
    const callExplicit = await connectToolClient();
    const retExplicit = await callExplicit('memory_retrieve', { query: 'alpha91' });
    expect(retExplicit.results.map((r: any) => r.scope).sort()).toEqual(['inbox', 'personal']);
  });
});
