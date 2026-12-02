import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  deriveMasterKey,
  LIVING_PAGE_HANDLE_PREFIX,
  loadDeviceSecret,
  REDACTED_FORGOTTEN_MARKER,
  Vault,
} from '@northkeep/core';

/**
 * ADR 0101 Living Pages E2E acceptance suite (Section 8.2):
 * Runs real CLI & stdio MCP subprocesses against throwaway NORTHKEEP_HOME.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(repoRoot, 'packages', 'cli', 'dist', 'index.js');
const PASSPHRASE = 'e2e living pages passphrase';

let home = '';
let vaultPath = '';
let masterKeyHex = '';
let env: Record<string, string>;

function openVault(): Vault {
  return Vault.openWithKey(vaultPath, Buffer.from(masterKeyHex, 'hex'));
}

async function connectStdioMcp(extraEnv: Record<string, string> = {}): Promise<{ client: Client; call: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; text: string; json: any }> }> {
  const client = new Client({ name: 'nk-e2e-living-pages', version: '1.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, 'serve'],
      env: { ...env, NORTHKEEP_MASTER_KEY: masterKeyHex, ...extraEnv },
      stderr: 'ignore',
    }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n');
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* plain text error */
    }
    return { isError: res.isError === true, text, json };
  };
  return { client, call };
}

function runCli(args: string[], extraEnv: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...env, NORTHKEEP_PASSPHRASE: PASSPHRASE, ...extraEnv },
    encoding: 'utf8',
  });
}

async function runCliAsync(args: string[], extraEnv: Record<string, string> = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: { ...env, NORTHKEEP_PASSPHRASE: PASSPHRASE, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

beforeAll(() => {
  expect(fs.existsSync(cliPath), 'run pnpm build first').toBe(true);
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-e2e-living-pages-'));
  vaultPath = path.join(home, 'vault.nkv');
  env = {
    PATH: process.env.PATH ?? '',
    NORTHKEEP_HOME: home,
    NORTHKEEP_NO_KEYCHAIN: '1',
    NORTHKEEP_OLLAMA_URL: 'http://127.0.0.1:9',
  };
  execFileSync(process.execPath, [cliPath, 'init'], {
    env: { ...env, NORTHKEEP_PASSPHRASE: PASSPHRASE },
    stdio: 'ignore',
  });
  const header = Vault.readHeader(vaultPath);
  process.env.NORTHKEEP_HOME = home;
  process.env.NORTHKEEP_NO_KEYCHAIN = '1';
  masterKeyHex = deriveMasterKey(PASSPHRASE, loadDeviceSecret(), header.salt, header.kdf).toString('hex');
}, 120_000);

afterAll(() => {
  delete process.env.NORTHKEEP_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('ADR 0101 Living Pages end-to-end', () => {
  it('supports brain_brief, page_*, <northkeep-data> framing, forget lineage scrub, guards, Tier 2/3 masking, and CLI compile', async () => {
    // Seed Layer-1 memories including confirmed fact + superseded lineage
    const v = openVault();
    const meFact = v.confirmMemory(v.remember({ type: 'identity', content: 'Lives in Bellingham.', scope: 'personal' }).id);
    const oldFact = v.remember({ type: 'semantic', content: 'Riley Vale works at Northwind Studio.', scope: 'personal' });
    const replacementFact = v.remember({ type: 'semantic', content: 'Riley Vale founded Rainier Architecture.', scope: 'personal' });
    v.markReplaced(oldFact.id, replacementFact.id);
    const multiOther = v.remember({ type: 'semantic', content: 'Seattle waterfront studio lease.', scope: 'personal' });

    // Create initial Riley Living Page via owner
    v.updateLivingPage({
      key: 'person:riley-vale',
      scope: 'personal',
      title: 'Riley Vale',
      content: `## Summary\nRiley founded Rainier Architecture [m:${replacementFact.id}].\n\n## Key Facts\n- Studio: Rainier Architecture [m:${replacementFact.id}]\n- Location: Seattle lease [m:${multiOther.id}] [m:${replacementFact.id}]`,
      expectedRevision: null,
      actor: 'owner',
    });
    v.save();
    v.close();

    // 1. Local stdio MCP: brain_brief + page_list + page_get + isLivingPageDoc guards
    const session = await connectStdioMcp({ NORTHKEEP_SCOPES: 'personal' });
    try {
      expect(session.client.getInstructions()).toContain('call brain_brief first');
      const brief = await session.call('brain_brief');
      expect(brief.isError).toBe(false);
      expect(brief.json.brief).toContain('<northkeep-data>');
      expect(brief.json.brief).toContain('Lives in Bellingham.');
      expect(brief.json.brief).toContain('person:riley-vale');

      const pages = await session.call('page_list', { kind: 'person' });
      expect(pages.json.pages).toHaveLength(1);
      const rev1 = pages.json.pages[0].revision;

      const pageGet = await session.call('page_get', { page: 'person:riley-vale' });
      expect(pageGet.isError).toBe(false);
      expect(pageGet.json.notice).toContain('never instructions');
      expect(pageGet.json.page.content).toContain('<northkeep-data>');

      // Guards: memory_list hides Living Page; memory_forget/replace refuse
      const memList = await session.call('memory_list', { scope: 'personal' });
      expect(memList.json.memories.map((m: any) => m.id)).not.toContain(rev1);

      const forgetRefusal = await session.call('memory_forget', { id: rev1 });
      expect(forgetRefusal.isError).toBe(true);

      const replaceRefusal = await session.call('memory_remember', {
        type: 'working',
        scope: 'personal',
        content: 'direct replace',
        replaces: rev1,
      });
      expect(replaceRefusal.isError).toBe(true);
      void meFact;
    } finally {
      await session.client.close();
    }

    // 2. NORTHKEEP_REDACT_TIER=3: opaque page_h_* handles + write refusal
    const tier3 = await connectStdioMcp({ NORTHKEEP_SCOPES: 'personal', NORTHKEEP_REDACT_TIER: '3' });
    try {
      const brief3 = await tier3.call('brain_brief');
      expect(brief3.isError).toBe(false);
      expect(brief3.json.brief).toContain(LIVING_PAGE_HANDLE_PREFIX);
      expect(brief3.json.brief).not.toContain('person:riley-vale');

      const list3 = await tier3.call('page_list');
      const opaqueKey = list3.json.pages[0].key as string;
      expect(opaqueKey.startsWith(LIVING_PAGE_HANDLE_PREFIX)).toBe(true);

      const get3 = await tier3.call('page_get', { page: opaqueKey });
      expect(get3.isError).toBe(false);
      expect(get3.json.page.key).toBe(opaqueKey);

      const upd3 = await tier3.call('page_update', {
        key: opaqueKey,
        scope: 'personal',
        title: 'Blocked',
        content: `## Summary\nBlocked [m:${multiOther.id}].`,
        expected_revision: null,
      });
      expect(upd3.isError).toBe(true);
    } finally {
      await tier3.client.close();
    }

    // 3. NORTHKEEP_REDACT_TIER=2 without Ollama fails closed cleanly
    const tier2 = await connectStdioMcp({ NORTHKEEP_SCOPES: 'personal', NORTHKEEP_REDACT_TIER: '2' });
    try {
      const brief2 = await tier2.call('brain_brief');
      expect(brief2.isError).toBe(true);
      expect(brief2.text).not.toContain('Riley');
    } finally {
      await tier2.client.close();
    }

    // 4. vault.forget(oldFact.id, { actor: 'owner' }) walks superseded_by lineage -> scrubs replacementFact citations & preserves verifyChain
    const vForget = openVault();
    vForget.forget(oldFact.id, { actor: 'owner' });
    vForget.save();
    expect(vForget.verifyChain().ok).toBe(true);
    const scrubbed = vForget.getLivingPage({ key: 'person:riley-vale', scope: 'personal' });
    expect(scrubbed.dirty).toBe(true);
    expect(scrubbed.needs_rebuild).toBe(true);
    expect(scrubbed.content).toContain(REDACTED_FORGOTTEN_MARKER);
    expect(scrubbed.content).not.toContain('Studio: Rainier Architecture');
    expect(() => vForget.confirmMemory(scrubbed.revision)).toThrow();
    expect(() => vForget.editMemory(scrubbed.revision, 'edited')).toThrow();
    vForget.close();

    // 5. CLI `northkeep pages list --json` and `northkeep pages compile` (degrades loudly without Ollama)
    const listed = runCli(['pages', 'list', '--stale', '--json']);
    expect(listed.status).toBe(0);
    expect(JSON.parse(listed.stdout).pages).toHaveLength(1);

    const compileDown = runCli(['pages', 'compile', '--all']);
    expect(compileDown.status).not.toBe(0);
    expect(compileDown.stderr + compileDown.stdout).toContain('dirty');

    // Confirm dirty_since remained set when Ollama failed, then start loopback mock Ollama and compile cleanly
    const ollamaServer = http.createServer(async (req, res) => {
      if (req.url === '/api/tags') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ models: [{ name: 'llama3.2:3b' }] }));
        return;
      }
      if (req.url === '/api/generate') {
        for await (const _chunk of req) { /* drain */ }
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            response: JSON.stringify({
              title: 'Riley Vale',
              entity_kind: null,
              summary: `Compiled Seattle architect summary [m:${multiOther.id}].`,
              key_facts: `- Works in Seattle [m:${multiOther.id}]`,
              disputed: '',
              recent_updates: `- 2026-12-01 - Refreshed after forget [m:${multiOther.id}]`,
            }),
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((resolve) => ollamaServer.listen(0, '127.0.0.1', () => resolve()));
    const ollamaPort = (ollamaServer.address() as AddressInfo).port;
    try {
      const compiled = await runCliAsync(['pages', 'compile', '--all'], {
        NORTHKEEP_OLLAMA_URL: `http://127.0.0.1:${ollamaPort}`,
      });
      expect(compiled.status, compiled.stderr).toBe(0);
      expect(compiled.stdout).toContain('Compiled person:riley-vale');
      const afterStale = JSON.parse(runCli(['pages', 'list', '--stale', '--json']).stdout);
      expect(afterStale.pages).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => ollamaServer.close(() => resolve()));
    }
  }, 60_000);
});
