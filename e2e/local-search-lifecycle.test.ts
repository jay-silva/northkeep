import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  Vault,
  deriveMasterKey,
  deriveSearchKey,
  decryptSearchIndexBytes,
  loadDeviceSecret,
  memzero,
  searchIndexPathForVault,
} from '@northkeep/core';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(repoRoot, 'packages', 'cli', 'dist', 'index.js');
const PASSPHRASE = 'e2e adr0102 search lifecycle passphrase';

let home = '';
let vaultPath = '';
let masterKeyHex = '';
let env: Record<string, string>;

function openVault(): Vault {
  return Vault.openWithKey(vaultPath, Buffer.from(masterKeyHex, 'hex'));
}

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-e2e-0102-'));
  vaultPath = path.join(home, 'vault.nkv');
  env = {
    ...process.env as Record<string, string>,
    NORTHKEEP_HOME: home,
    NORTHKEEP_NO_KEYCHAIN: '1',
    NORTHKEEP_OLLAMA_URL: 'http://127.0.0.1:9',
  };
  execFileSync(process.execPath, [cliPath, 'init'], {
    env: { ...env, NORTHKEEP_PASSPHRASE: PASSPHRASE },
  });
  const header = Vault.readHeader(vaultPath);
  process.env.NORTHKEEP_HOME = home;
  process.env.NORTHKEEP_NO_KEYCHAIN = '1';
  const secret = loadDeviceSecret();
  masterKeyHex = deriveMasterKey(PASSPHRASE, secret, header.salt, header.kdf).toString('hex');
  env.NORTHKEEP_MASTER_KEY = masterKeyHex;
});

afterAll(() => {
  delete process.env.NORTHKEEP_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('ADR 0102 E2E local search sidecar, capture, gardener, and brain_brief', () => {
  it('captures text/file to unsharable inbox, indexes & erases cleanly via index.nkx, and surfaces Gardener summary', async () => {
    const sampleDoc = path.join(home, 'capture-note.txt');
    const CAPTURE_CANARY = 'e2e_capture_canary_zeta99';
    fs.writeFileSync(sampleDoc, `Quarterly note ${CAPTURE_CANARY} for homeowner insurance renewal.`);

    const captureOut = execFileSync(
      process.execPath,
      [cliPath, 'capture', sampleDoc, '--due', '2026-12-28T00:00:00Z'],
      { env, encoding: 'utf8' },
    );
    expect(captureOut).toContain('Captured to inbox');

    // Also store a personal memory and a paused project to check sidecar search & gardener.
    const PERSONAL_SENTINEL = 'e2e_forget_me_token_771';
    const v1 = openVault();
    const mPersonal = v1.remember({
      type: 'semantic',
      scope: 'personal',
      content: `Personal note with ${PERSONAL_SENTINEL} in it.`,
    });
    v1.remember({
      type: 'semantic',
      scope: 'personal',
      content: 'Homeowners insurance agent discussed roof coverage.',
      dueAt: '2026-12-15T00:00:00Z',
    });
    v1.updateProject({ project: 'roof-repair', expected_revision: null, status: 'Active roof work' }, { actor: 'owner' });
    v1.setProjectState('roof-repair', 'paused');
    v1.save();

    const searchHit = await v1.searchWithSidecar('roofing coverage');
    expect(searchHit.results.some((r) => r.entry.content.includes('Homeowners insurance'))).toBe(true);

    // KS-1 forget cleans decrypted SQLite sidecar image.
    v1.forget(mPersonal.id, { actor: 'owner' });
    v1.save();
    const vaultId = v1.getVaultId();
    v1.close();

    const master = Buffer.from(masterKeyHex, 'hex');
    const sk = deriveSearchKey(master);
    memzero(master);
    try {
      const idxBytes = fs.readFileSync(searchIndexPathForVault(vaultPath));
      const decImg = decryptSearchIndexBytes(idxBytes, vaultId, sk);
      expect(decImg.includes(Buffer.from(PERSONAL_SENTINEL, 'utf8'))).toBe(false);
    } finally {
      memzero(sk);
    }

    // CLI brief / gardener outputs human-readable summary with zero em dashes.
    const briefOut = execFileSync(process.execPath, [cliPath, 'brief'], { env, encoding: 'utf8' });
    expect(briefOut).toContain('Unfiled inbox captures: 1');
    expect(briefOut).not.toContain('—');

    // MCP stdio server excludes inbox by default on memory_retrieve/memory_list and includes Gardener in brain_brief.
    const client = new Client({ name: 'nk-e2e-0102', version: '1.0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cliPath, 'serve'],
        env,
        stderr: 'ignore',
      }),
    );
    try {
      const retrieveRes = await client.callTool({ name: 'memory_retrieve', arguments: { query: CAPTURE_CANARY } });
      const retrieveJson = JSON.parse((retrieveRes.content as Array<{ text?: string }>).map((c) => c.text ?? '').join(''));
      expect(retrieveJson.results).toEqual([]);

      const listRes = await client.callTool({ name: 'memory_list', arguments: { scope: 'inbox' } });
      const listJson = JSON.parse((listRes.content as Array<{ text?: string }>).map((c) => c.text ?? '').join(''));
      expect(listJson.memories).toEqual([]);

      const briefRes = await client.callTool({ name: 'brain_brief', arguments: {} });
      const briefJson = JSON.parse((briefRes.content as Array<{ text?: string }>).map((c) => c.text ?? '').join(''));
      expect(briefJson.brief).toContain('## Gardener');
      expect(briefJson.brief).toContain('Unfiled inbox captures: 1');
      expect(briefJson.brief).not.toContain(CAPTURE_CANARY);
    } finally {
      await client.close();
    }
  });
});
