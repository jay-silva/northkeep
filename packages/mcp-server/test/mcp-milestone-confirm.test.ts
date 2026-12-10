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
  readProjectProvenance,
} from '@northkeep/core';
import { readCallLog } from '../src/log.js';
import { createServer } from '../src/server.js';

const PASSPHRASE = 'adr 0106 mcp milestone confirm test';
const PLAN =
  'M1 Define requirements | test: requirements documented\n' +
  'M2 Ship core feature | test: unit tests pass\n' +
  'M3 Verify end-to-end | test: live run green';

let home: string;
let vaultPath: string;
const saved: Record<string, string | undefined> = {};
const clients: Client[] = [];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'northkeep-0106-'));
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
  Vault.create({
    path: vaultPath,
    passphrase: PASSPHRASE,
    deviceSecret: secret,
    kdf: KDF_INTERACTIVE,
  }).close();
  const header = Vault.readHeader(vaultPath);
  process.env.NORTHKEEP_MASTER_KEY = deriveMasterKey(
    PASSPHRASE,
    secret,
    header.salt,
    header.kdf,
  ).toString('hex');
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

async function connect(name = 'cursor'): Promise<Client> {
  const server = createServer(vaultPath);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name, version: '1.0' });
  await Promise.all([mcp.connect(a), server.connect(b)]);
  clients.push(mcp);
  return mcp;
}

async function call(mcp: Client, name: string, args: Record<string, unknown>) {
  const result = await mcp.callTool({ name, arguments: args });
  const text = (result.content as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n');
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON text */
  }
  return { isError: result.isError === true, text, json };
}

function openVault(): Vault {
  return Vault.openWithKey(vaultPath, Buffer.from(process.env.NORTHKEEP_MASTER_KEY!, 'hex'));
}

async function createSampleProject(mcp: Client): Promise<string> {
  const res = await call(mcp, 'project_create', {
    project: 'alpha',
    what_why: 'Test project for ADR 0106',
    status: 'Starting M1',
    milestones: PLAN,
  });
  expect(res.isError, res.text).toBe(false);
  return res.json.revision as string;
}

describe('ADR 0106: opt-in project_milestone_confirm', () => {
  it('refuses by default when allow_mcp_milestone_confirm is off and logs denied call', async () => {
    const mcp = await connect('cursor');
    const rev = await createSampleProject(mcp);

    const r = await call(mcp, 'project_milestone_confirm', {
      project: 'alpha',
      milestone_id: 'M1',
      expected_revision: rev,
    });
    expect(r.isError).toBe(true);
    expect(r.json?.error?.code).toBe('scope_denied');
    expect(r.json?.error?.message).toContain('MCP milestone confirmation is off');

    const logRows = readCallLog().filter((row) => row.tool === 'project_milestone_confirm' && row.phase === 'done');
    expect(logRows).toHaveLength(1);
    expect(logRows[0]!.ok).toBe(false);
    expect(logRows[0]!.denied).toBe(true);
    expect(logRows[0]!.host).toBe('cursor');
  });

  it('confirms both agent-passed and current open milestones as (you) once opted in, logging host and provenance', async () => {
    const mcp = await connect('claude-desktop');
    const rev0 = await createSampleProject(mcp);

    // Agent first reports M1 passed via checkpoint (`(agent)`).
    const cp = await call(mcp, 'project_checkpoint', {
      project: 'alpha',
      expected_revision: rev0,
      status: 'M1 built and tested',
      completed: 'Finished M1 requirements',
      next_actions: 'Confirm M1 and begin M2',
      milestone_passed: 'M1',
      evidence: 'Ran verification suite',
    });
    expect(cp.isError, cp.text).toBe(false);
    const rev1 = cp.json.receipt.result_revision as string;

    // Enable the opt-in setting like the Mac app or CLI would.
    const vEnable = openVault();
    try {
      expect(vEnable.allowMcpMilestoneConfirm()).toBe(false);
      vEnable.setAllowMcpMilestoneConfirm(true);
      vEnable.save();
    } finally {
      vEnable.close();
    }

    // Confirm (agent)-passed M1 -> stamps (you).
    const c1 = await call(mcp, 'project_milestone_confirm', {
      project: 'alpha',
      milestone_id: 'M1',
      expected_revision: rev1,
    });
    expect(c1.isError, c1.text).toBe(false);
    expect(c1.json.passed.id).toBe('M1');
    expect(c1.json.passed.by).toBe('you');

    // Confirm open current milestone M2 directly -> stamps (you).
    const c2 = await call(mcp, 'project_milestone_confirm', {
      project: 'alpha',
      milestone_id: 'M2',
      expected_revision: c1.json.revision,
    });
    expect(c2.isError, c2.text).toBe(false);
    expect(c2.json.passed.id).toBe('M2');
    expect(c2.json.passed.by).toBe('you');
    expect(c2.json.milestones.kind).toBe('plan');
    const items = c2.json.milestones.items as Array<{ id: string; state: string; by?: string }>;
    expect(items.filter((i) => i.state === 'passed')).toHaveLength(2);
    expect(items.find((i) => i.state === 'open')?.id).toBe('M3');

    // Verify provenance + call log host attribution.
    const vCheck = openVault();
    try {
      const latest = vCheck.list({ scope: 'project:alpha', type: 'working' })[0]!;
      expect(latest.source).toBe('mcp:claude-desktop');
      expect(readProjectProvenance(latest)?.host).toBe('claude-desktop');
    } finally {
      vCheck.close();
    }

    const doneLogs = readCallLog().filter(
      (row) => row.tool === 'project_milestone_confirm' && row.phase === 'done' && row.ok,
    );
    expect(doneLogs).toHaveLength(2);
    expect(doneLogs[0]!.host).toBe('claude-desktop');
    expect(doneLogs[0]!.params?.id).toBe('M1');
  });

  it('enforces order, already-confirmed, stale revision, scope grant, redaction, and turning off again', async () => {
    const mcp = await connect('cursor');
    const rev = await createSampleProject(mcp);

    const v = openVault();
    try {
      v.setAllowMcpMilestoneConfirm(true);
      v.save();
    } finally {
      v.close();
    }

    // Out-of-order M2 while M1 is open -> milestone_refused
    const outOfOrder = await call(mcp, 'project_milestone_confirm', {
      project: 'alpha',
      milestone_id: 'M2',
      expected_revision: rev,
    });
    expect(outOfOrder.isError).toBe(true);
    expect(outOfOrder.json?.error?.code).toBe('milestone_refused');

    // Stale expected_revision -> stale_project
    const stale = await call(mcp, 'project_milestone_confirm', {
      project: 'alpha',
      milestone_id: 'M1',
      expected_revision: '00000000-0000-0000-0000-000000000000',
    });
    expect(stale.isError).toBe(true);
    expect(stale.json?.error?.code).toBe('stale_project');

    // Valid confirm M1
    const ok1 = await call(mcp, 'project_milestone_confirm', {
      project: 'alpha',
      milestone_id: 'M1',
      expected_revision: rev,
    });
    expect(ok1.isError, ok1.text).toBe(false);

    // Already confirmed by (you) -> milestone_refused
    const dup = await call(mcp, 'project_milestone_confirm', {
      project: 'alpha',
      milestone_id: 'M1',
      expected_revision: ok1.json.revision,
    });
    expect(dup.isError).toBe(true);
    expect(dup.json?.error?.code).toBe('milestone_refused');

    // Unscoped connection refused
    process.env.NORTHKEEP_SCOPES = 'personal';
    const noScope = await call(mcp, 'project_milestone_confirm', {
      project: 'alpha',
      milestone_id: 'M2',
      expected_revision: ok1.json.revision,
    });
    expect(noScope.isError).toBe(true);
    expect(noScope.json?.error?.code).toBe('scope_denied');
    delete process.env.NORTHKEEP_SCOPES;

    // Tier 2 masking refuses project writes
    process.env.NORTHKEEP_REDACT_TIER = '2';
    const maskedWrite = await call(mcp, 'project_milestone_confirm', {
      project: 'alpha',
      milestone_id: 'M2',
      expected_revision: ok1.json.revision,
    });
    expect(maskedWrite.isError).toBe(true);
    expect(maskedWrite.json?.error?.code).toBe('invalid_request');
    delete process.env.NORTHKEEP_REDACT_TIER;

    // Turn setting back OFF -> refused again
    const vOff = openVault();
    try {
      vOff.setAllowMcpMilestoneConfirm(false);
      vOff.save();
    } finally {
      vOff.close();
    }
    const refusedAgain = await call(mcp, 'project_milestone_confirm', {
      project: 'alpha',
      milestone_id: 'M2',
      expected_revision: ok1.json.revision,
    });
    expect(refusedAgain.isError).toBe(true);
    expect(refusedAgain.json?.error?.code).toBe('scope_denied');
  });
});
