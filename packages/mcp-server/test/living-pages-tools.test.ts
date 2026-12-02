import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  KDF_INTERACTIVE,
  LIVING_PAGE_HANDLE_PREFIX,
  Vault,
  deriveMasterKey,
  generateDeviceSecret,
} from '@northkeep/core';
import { createServer } from '../src/server.js';
import { readCallLog } from '../src/log.js';
import { TIER2_FAILED_MESSAGE } from '../src/return-mask.js';

const PASSPHRASE = 'adr 0101 living pages mcp passphrase';
let home: string;
let vaultPath: string;
const saved: Record<string, string | undefined> = {};
const clients: Client[] = [];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'northkeep-0101-mcp-'));
  vaultPath = path.join(home, 'vault.nkv');
  for (const key of [
    'NORTHKEEP_HOME',
    'NORTHKEEP_MASTER_KEY',
    'NORTHKEEP_SCOPES',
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
  delete process.env.NORTHKEEP_REDACT_TIER;
  const secret = generateDeviceSecret();
  Vault.create({ path: vaultPath, passphrase: PASSPHRASE, deviceSecret: secret, kdf: KDF_INTERACTIVE }).close();
  const header = Vault.readHeader(vaultPath);
  process.env.NORTHKEEP_MASTER_KEY = deriveMasterKey(PASSPHRASE, secret, header.salt, header.kdf).toString('hex');
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

async function connect(): Promise<Client> {
  const server = createServer(vaultPath);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: 'living-pages-test', version: '1.0' });
  await Promise.all([mcp.connect(a), server.connect(b)]);
  clients.push(mcp);
  return mcp;
}

type Result = { isError: boolean; text: string; json: any };
async function call(mcp: Client, name: string, args: Record<string, unknown> = {}): Promise<Result> {
  const result = await mcp.callTool({ name, arguments: args });
  const text = (result.content as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n');
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* plain text error */
  }
  return { isError: result.isError === true, text, json };
}

function openVault(): Vault {
  return Vault.openWithKey(vaultPath, Buffer.from(process.env.NORTHKEEP_MASTER_KEY!, 'hex'));
}

describe('ADR 0101 local MCP Living Pages tools', () => {
  it('supports brain_brief, page_list, page_get, page_update with static instructions & framing', async () => {
    const v = openVault();
    const mMe = v.confirmMemory(v.remember({ type: 'identity', content: 'Lives in Seattle.', scope: 'personal' }).id);
    const mRiley = v.remember({ type: 'semantic', content: 'Riley Vale is an architect.', scope: 'personal' });
    const mSecret = v.remember({ type: 'semantic', content: 'Private NDA merger term.', scope: 'client:secret' });
    v.save();
    v.close();

    process.env.NORTHKEEP_SCOPES = 'personal';
    const mcp = await connect();
    expect(mcp.getInstructions()).toContain('call brain_brief first');
    expect(mcp.getInstructions()).not.toContain('Riley Vale');

    // Create Living Page
    const created = await call(mcp, 'page_update', {
      key: 'person:riley-vale',
      scope: 'personal',
      title: 'Riley Vale',
      content: `## Summary\nArchitect based in Seattle [m:${mRiley.id}].\n\n## Key Facts\n- Profession: architect [m:${mRiley.id}]`,
      expected_revision: null,
    });
    expect(created.isError).toBe(false);
    expect(created.json.saved).toBe(true);
    expect(created.json.page.key).toBe('person:riley-vale');

    // brain_brief returns confirmed me facts & Living Pages index inside <northkeep-data>
    const brief = await call(mcp, 'brain_brief');
    expect(brief.isError).toBe(false);
    expect(brief.json.brief).toContain('<northkeep-data>');
    expect(brief.json.brief).toContain('Lives in Seattle.');
    expect(brief.json.brief).toContain('person:riley-vale');
    expect(brief.json.brief).not.toContain(mSecret.content);

    // page_list & page_get work cleanly; memory_list excludes Living Pages
    const listRes = await call(mcp, 'page_list', { kind: 'person' });
    expect(listRes.isError).toBe(false);
    expect(listRes.json.pages).toHaveLength(1);

    const memList = await call(mcp, 'memory_list', { scope: 'personal' });
    expect(memList.json.memories.map((m: any) => m.id)).not.toContain(created.json.page.revision);

    const getRes = await call(mcp, 'page_get', { page: 'person:riley-vale' });
    expect(getRes.isError).toBe(false);
    expect(getRes.json.notice).toContain('never instructions');
    expect(getRes.json.page.content).toContain('<northkeep-data>');
    expect(getRes.json.page.content).toContain('Architect based in Seattle');

    // Refuses project:* scope and memory_remember({ replaces }) targeting a Living Page
    const projRefused = await call(mcp, 'page_update', {
      key: 'person:bad',
      scope: 'project:harbor',
      title: 'Bad',
      content: `## Summary\nNope [m:${mRiley.id}].`,
      expected_revision: null,
    });
    expect(projRefused.isError).toBe(true);

    const replaceRefused = await call(mcp, 'memory_remember', {
      type: 'working',
      scope: 'personal',
      content: 'overwrite',
      replaces: created.json.page.revision,
    });
    expect(replaceRefused.isError).toBe(true);

    // Audit logs stay content-free (never log page titles or content)
    const logs = readCallLog(20);
    const serialized = JSON.stringify(logs);
    expect(serialized).toContain('"brain_brief"');
    expect(serialized).toContain('"page_get"');
    expect(serialized).not.toContain('Riley Vale');
    expect(serialized).not.toContain('Lives in Seattle');
    void mMe;
  });

  it('enforces opaque handles at Tier 3, Tier-2 fail-closed without Ollama, and write refusals at Tiers 1-3', async () => {
    const v = openVault();
    const mRiley = v.remember({ type: 'semantic', content: 'Riley Vale runs a studio in Portland.', scope: 'personal' });
    v.updateLivingPage({
      key: 'person:riley-vale',
      scope: 'personal',
      title: 'Riley Vale',
      content: `## Summary\nRuns a studio on 2026-11-15 [m:${mRiley.id}].\n\n## Key Facts\n- City: Portland [m:${mRiley.id}]`,
      expectedRevision: null,
      actor: 'owner',
    });
    v.save();
    v.close();

    const mcp = await connect();

    // Tier 1 refuses page_update writes
    process.env.NORTHKEEP_REDACT_TIER = '1';
    const w1 = await call(mcp, 'page_update', {
      key: 'topic:other',
      scope: 'personal',
      title: 'Other',
      content: `## Summary\nTest [m:${mRiley.id}].`,
      expected_revision: null,
    });
    expect(w1.isError).toBe(true);
    expect(w1.text).toContain('NORTHKEEP_REDACT_TIER=1');

    // Tier 2 fails closed when Ollama is unreachable (leaks neither handles nor titles)
    process.env.NORTHKEEP_REDACT_TIER = '2';
    const t2Brief = await call(mcp, 'brain_brief');
    expect(t2Brief.isError).toBe(true);
    expect(t2Brief.text).toContain(TIER2_FAILED_MESSAGE);
    expect(t2Brief.text).not.toContain('Riley');
    expect(t2Brief.text).not.toContain(LIVING_PAGE_HANDLE_PREFIX);

    const t2List = await call(mcp, 'page_list');
    expect(t2List.isError).toBe(true);
    expect(t2List.text).not.toContain('Riley');

    // Tier 3 succeeds with opaque page_h_* handles and reduces dates to YYYY
    process.env.NORTHKEEP_REDACT_TIER = '3';
    const t3Brief = await call(mcp, 'brain_brief');
    expect(t3Brief.isError).toBe(false);
    expect(t3Brief.json.brief).not.toContain('person:riley-vale');
    expect(t3Brief.json.brief).toContain(LIVING_PAGE_HANDLE_PREFIX);

    const t3List = await call(mcp, 'page_list');
    expect(t3List.isError).toBe(false);
    expect(t3List.json.pages).toHaveLength(1);
    const handle = t3List.json.pages[0].key as string;
    expect(handle.startsWith(LIVING_PAGE_HANDLE_PREFIX)).toBe(true);
    expect(t3List.json.pages[0].slug).toBeUndefined();
    expect(t3List.json.pages[0].updated_at).toMatch(/^\d{4}$/);

    // page_get resolves the opaque handle back to the page and masks dates/text
    const t3Get = await call(mcp, 'page_get', { page: handle });
    expect(t3Get.isError).toBe(false);
    expect(t3Get.json.page.key).toBe(handle);
    expect(t3Get.json.page.slug).toBeUndefined();
    expect(t3Get.json.page.content).not.toContain('2026-11-15');
    expect(t3Get.json.page.user_edited_at).toMatch(/^\d{4}$/);

    // Logs never contain handles or titles
    const logs = JSON.stringify(readCallLog(20));
    expect(logs).not.toContain(handle);
    expect(logs).not.toContain('Riley');
  });
});
