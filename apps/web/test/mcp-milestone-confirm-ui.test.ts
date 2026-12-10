import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, ensureDeviceSecret } from '@northkeep/core';
import { handleApi } from '../src/api.js';
import { UiSession } from '../src/session.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const indexHtml = fs.readFileSync(path.resolve(testDir, '..', 'static', 'index.html'), 'utf8');

describe('ADR 0106 desktop setting API and Connect UI toggle', () => {
  let tmpDir: string;
  let prevHome: string | undefined;
  let session: UiSession;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-mcp-confirm-ui-'));
    prevHome = process.env.NORTHKEEP_HOME;
    process.env.NORTHKEEP_HOME = tmpDir;
    const { secret: deviceSecret } = ensureDeviceSecret();
    const vaultPath = path.join(tmpDir, 'vault.nkv');
    const pass = 'adr-0106-ui-pass';
    Vault.create({ path: vaultPath, passphrase: pass, deviceSecret, kdf: KDF_INTERACTIVE }).close();
    session = new UiSession(vaultPath);
    await session.unlock(pass);
  });

  afterEach(() => {
    session?.autoSync.stop();
    session?.lock();
    if (prevHome === undefined) delete process.env.NORTHKEEP_HOME;
    else process.env.NORTHKEEP_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('defaults to false in /api/status, persists toggling via POST /api/settings/mcp-milestone-confirm, and validates input', async () => {
    const initial = await handleApi(session, 'GET', '/api/status', new URLSearchParams(), Buffer.alloc(0));
    expect(initial.status).toBe(200);
    expect((initial.body as { allow_mcp_milestone_confirm: boolean }).allow_mcp_milestone_confirm).toBe(false);

    const badReq = await handleApi(
      session,
      'POST',
      '/api/settings/mcp-milestone-confirm',
      new URLSearchParams(),
      Buffer.from(JSON.stringify({ enabled: 'yes' })),
    );
    expect(badReq.status).toBe(400);

    const onRes = await handleApi(
      session,
      'POST',
      '/api/settings/mcp-milestone-confirm',
      new URLSearchParams(),
      Buffer.from(JSON.stringify({ enabled: true })),
    );
    expect(onRes.status).toBe(200);
    expect((onRes.body as { allow_mcp_milestone_confirm: boolean }).allow_mcp_milestone_confirm).toBe(true);

    const afterOn = await handleApi(session, 'GET', '/api/status', new URLSearchParams(), Buffer.alloc(0));
    expect((afterOn.body as { allow_mcp_milestone_confirm: boolean }).allow_mcp_milestone_confirm).toBe(true);

    const offRes = await handleApi(
      session,
      'POST',
      '/api/settings/mcp-milestone-confirm',
      new URLSearchParams(),
      Buffer.from(JSON.stringify({ enabled: false })),
    );
    expect(offRes.status).toBe(200);
    expect((offRes.body as { allow_mcp_milestone_confirm: boolean }).allow_mcp_milestone_confirm).toBe(false);
  });

  it('exposes the Milestone approvals toggle in index.html cleanly with valid inline JS and zero em/en dashes', () => {
    expect(indexHtml).toContain('id="mcpMilestoneConfirmSwitch"');
    expect(indexHtml).toContain('/api/settings/mcp-milestone-confirm');
    const cardStart = indexHtml.indexOf('id="mcpMilestoneConfirmCard"');
    const cardEnd = indexHtml.indexOf('</section>', cardStart);
    expect(indexHtml.slice(cardStart, cardEnd)).not.toMatch(/[—–]/);

    const scriptMatch = indexHtml.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).toBeTruthy();
    expect(() => new Function(scriptMatch![1]!)).not.toThrow();
  });
});
