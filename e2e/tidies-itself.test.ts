import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Vault, deriveMasterKey, loadDeviceSecret } from '@northkeep/core';
import { startUiServer, type RunningUiServer } from '../apps/web/dist/server.js';

/**
 * ADR 0093 acceptance, the Mac part (milestone 6): real MCP clients, the real
 * local web API and the CLI's export over one throwaway vault, fictional facts
 * only. Every step prints the call and the reply, so a run is its own
 * evidence. The Cloud part is apps/connector-server/test/adr0093-tidies-itself.test.ts.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(repoRoot, 'packages', 'cli', 'dist', 'index.js');
const PASSPHRASE = 'tidies itself e2e passphrase';
const saved = { home: process.env.NORTHKEEP_HOME, keychain: process.env.NORTHKEEP_NO_KEYCHAIN };

let home: string;
let env: Record<string, string>;
let app: Client;
let server: RunningUiServer;
let origin: string;
let token: string;
const open: Client[] = [];

type Row = { id: string; content: string; chars: number; scope: string; flags: Record<string, unknown> };
type Exported = {
  northkeep_export: { schema_version: string };
  memories: Array<{ id: string; content: string; validity: { superseded_at: string | null; forgotten_at: string | null } }>;
  tidy?: Array<Record<string, any>>;
};

async function connect(name: string, extra: Record<string, string> = {}): Promise<Client> {
  const transport = new StdioClientTransport({ command: process.execPath, args: [cliPath, 'serve'], env: { ...env, ...extra }, stderr: 'ignore' });
  const client = new Client({ name, version: '1.0.0' });
  await client.connect(transport);
  open.push(client);
  return client;
}

async function callRaw(client: Client, step: string, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n');
  const flat = text.replace(/\s+/g, ' ');
  console.log(`${step}\n  ${name} ${JSON.stringify(args)}\n  -> ${flat.length > 900 ? `${flat.slice(0, 900)}...` : flat}`);
  return { text, isError: result.isError === true };
}

async function call(client: Client, step: string, name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const { text, isError } = await callRaw(client, step, name, args);
  expect(isError, text).toBe(false);
  return JSON.parse(text) as Record<string, any>;
}

async function ui(step: string, route: string, body?: unknown, authenticated = true) {
  const response = await fetch(origin + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(authenticated ? { 'X-NorthKeep-Token': token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await response.json()) as Record<string, any>;
  console.log(`${step}\n  Mac app ${route} ${body === undefined ? '' : JSON.stringify(body).replace(PASSPHRASE, '[passphrase]')}\n  -> ${response.status} ${JSON.stringify(data).slice(0, 700)}`);
  return { status: response.status, data };
}

const save = async (content: string, scope = 'personal', client = app): Promise<string> =>
  (JSON.parse(((await client.callTool({ name: 'memory_remember', arguments: { content, type: 'semantic', scope, distinct: true } })).content as Array<{ text: string }>)[0]!.text) as { stored: { id: string } }).stored.id;

/** The save tool refuses an exact repeat, so the repeats come from the CLI, as an import would leave them. */
function cliSave(content: string): string {
  const out = execFileSync(process.execPath, [cliPath, 'remember', content, '--type', 'semantic'], { env: { ...env, NORTHKEEP_PASSPHRASE: PASSPHRASE }, encoding: 'utf8' });
  return out.trim().split(/\s+/).pop()!;
}

/** Every page of the scan, as an app would read it. */
async function scanAll(step: string, args: Record<string, unknown> = {}): Promise<Row[]> {
  const rows: Row[] = [];
  let cursor: string | null = null;
  do {
    const page: Record<string, any> = await call(app, step, 'memory_tidy_scan', { ...args, ...(cursor === null ? {} : { cursor }) });
    rows.push(...(page.memories as Row[]));
    cursor = page.next_cursor as string | null;
  } while (cursor !== null);
  return rows;
}

function exportVault(): Exported {
  return JSON.parse(execFileSync(process.execPath, [cliPath, 'export'], { env: { ...env, NORTHKEEP_PASSPHRASE: PASSPHRASE }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })) as Exported;
}

const search = async (step: string, query: string): Promise<string[]> =>
  ((await call(app, step, 'memory_retrieve', { query })).results as Array<{ content: string }>).map((r) => r.content);
const liveIn = (doc: Exported) => doc.memories.filter((m) => m.validity.superseded_at === null && m.validity.forgotten_at === null);

beforeAll(async () => {
  expect(fs.existsSync(cliPath), 'run pnpm build first').toBe(true);
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'northkeep-tidy-'));
  // Never a real vault: refuse to run anywhere but the system temp folder.
  expect(fs.realpathSync(home).startsWith(fs.realpathSync(os.tmpdir()))).toBe(true);
  process.env.NORTHKEEP_HOME = home;
  process.env.NORTHKEEP_NO_KEYCHAIN = '1';
  execFileSync(process.execPath, [cliPath, 'init'], { env: { ...process.env, NORTHKEEP_HOME: home, NORTHKEEP_PASSPHRASE: PASSPHRASE }, stdio: 'ignore' });
  const header = Vault.readHeader(path.join(home, 'vault.nkv'));
  const key = deriveMasterKey(PASSPHRASE, loadDeviceSecret(), header.salt, header.kdf);
  env = { PATH: process.env.PATH ?? '', NORTHKEEP_HOME: home, NORTHKEEP_NO_KEYCHAIN: '1', NORTHKEEP_MASTER_KEY: key.toString('hex'), NORTHKEEP_OLLAMA_URL: 'http://127.0.0.1:9' };
  app = await connect('client-a');
  server = await startUiServer({ vaultPath: path.join(home, 'vault.nkv') });
  const url = new URL(server.url);
  origin = url.origin;
  token = url.searchParams.get('token')!;
}, 120_000);

afterAll(async () => {
  for (const client of open) await client.close();
  await server?.close();
  if (saved.home === undefined) delete process.env.NORTHKEEP_HOME; else process.env.NORTHKEEP_HOME = saved.home;
  if (saved.keychain === undefined) delete process.env.NORTHKEEP_NO_KEYCHAIN; else process.env.NORTHKEEP_NO_KEYCHAIN = saved.keychain;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('ADR 0093 acceptance: an app walks the user through a cleanup in chat', () => {
  it('case 1: archive notes that outrank a fact are set aside, and come back', async () => {
    const one = await save('Decisions archive: ferry dock ferry dock rules, the ferry dock opened, the ferry dock closed', 'project:harbor');
    const two = await save('Decisions archive, part two: ferry dock ferry dock painting, ferry dock lamps', 'project:harbor');
    const fact = await save('The ferry dock opens at six in the morning', 'project:harbor');
    const rows = await scanAll('1a. Scan.', { scope: 'project:harbor' });
    expect(rows.filter((r) => r.flags.archive_like === true).map((r) => r.id).sort()).toEqual([one, two].sort());
    const before = await search('1b. Search before.', 'ferry dock');
    expect(before).toHaveLength(3);
    const applied = await call(app, '1c. Apply.', 'memory_tidy_apply', { items: [{ kind: 'set_aside', ids: [one, two], reason: 'old decision archives' }], said: 'Yes, set both archives aside.' });
    expect(applied.results[0].applied).toBe(true);
    expect(await search('1d. Search after.', 'ferry dock')).toEqual(['The ferry dock opens at six in the morning']);
    const browsed = await call(app, '1d. Browse after.', 'memory_list', { scope: 'project:harbor' });
    expect(browsed.memories.map((m: Row) => m.id)).toEqual([fact]);
    const aside = liveIn(exportVault()).find((m) => m.content.startsWith('Decisions archive, part two'))!;
    const byId = await call(app, '1d. Read one by id.', 'memory_list', { id: aside.id });
    expect(byId.memories.map((m: Row) => m.content)).toEqual([aside.content]);
    const undone = await call(app, '1e. Undo in chat.', 'memory_tidy_undo', { changes: [applied.results[0].change], said: 'Put them back.' });
    expect(undone.results[0].restored.sort()).toEqual([one, two].sort());
    expect((await search('1f. Search after undo.', 'ferry dock')).sort()).toEqual(before.sort());
    expect(liveIn(exportVault()).map((m) => m.id).sort()).toEqual([one, two, fact].sort());
  });

  it('case 2: a wrong year is retired behind the right one', async () => {
    const wrong = await save('The mooring lease was signed in 2019');
    const right = await save('The mooring lease was signed in 2024');
    const r = await call(app, '2a. Keep the newer.', 'memory_tidy_apply', { items: [{ kind: 'keep_one', keep: right, retire: [wrong] }], said: '2024 is right.' });
    expect(r.results[0]).toMatchObject({ applied: true, kept: right, changed: [wrong] });
    expect(await search('2b. Search.', 'mooring lease signed')).toEqual(['The mooring lease was signed in 2024']);
    expect(exportVault().memories.find((m) => m.id === wrong)!.content).toBe('The mooring lease was signed in 2019');
  });

  it('case 3: nine near-identical notes become one, and an invented number is refused', async () => {
    const ids: string[] = [];
    for (let i = 1; i <= 9; i++) ids.push(await save(`Lantern build ${i} went to the testers`, 'lantern'));
    const rows = await scanAll('3a. Scan.', { scope: 'lantern' });
    expect(rows.map((r) => r.content.replace(/\d/, 'N'))).toEqual(Array(9).fill('Lantern build N went to the testers'));
    const eight = ids.slice(0, 8);
    const invented = await call(app, '3b. An invented number.', 'memory_tidy_apply', { items: [{ kind: 'combine', ids: eight, text: 'Lantern builds 1 to 12 went to the testers' }], said: 'Combine them.' });
    expect(invented.results[0]).toEqual({ applied: false, kind: 'combine', refused: 'the text holds the number 12, which none of its memories hold' });
    const items = [
      { kind: 'combine', ids: eight, text: 'Lantern builds 1 to 8 went to the testers' },
      { kind: 'set_aside', ids: [ids[8]!] },
    ];
    const checked = await call(app, '3c. Check only.', 'memory_tidy_apply', { items, said: 'Combine them.', check: true });
    expect([checked.checked_only, checked.results.map((x: { applied: boolean }) => x.applied)]).toEqual([true, [true, true]]);
    expect(liveIn(exportVault()).filter((m) => m.content.startsWith('Lantern'))).toHaveLength(9);
    const r = await call(app, '3d. Apply.', 'memory_tidy_apply', { items, said: 'Combine the first eight, set the ninth aside.' });
    expect(r.results.map((x: { applied: boolean }) => x.applied)).toEqual([true, true]);
    expect(await search('3e. Search.', 'lantern build testers')).toEqual(['Lantern builds 1 to 8 went to the testers']);
  });

  it('case 4: exact repeats are flagged, and the owner undoes the change in the Mac app', async () => {
    const older = cliSave('The chandlery takes cash only');
    const newer = cliSave('The chandlery takes cash only');
    const rows = await scanAll('4a. Scan.', { scope: 'personal' });
    expect(rows.find((r) => r.id === older)!.flags.repeat_of).toBe(newer);
    const r = await call(app, '4b. Keep one.', 'memory_tidy_apply', { items: [{ kind: 'keep_one', keep: newer, retire: [older] }], said: 'Keep one of them.' });
    expect((await ui('4c. No token.', '/api/tidy/list', undefined, false)).status).toBe(401);
    expect((await ui('4d. Locked.', '/api/tidy/list')).status).toBe(423);
    expect((await ui('4e. Unlock.', '/api/unlock', { passphrase: PASSPHRASE })).status).toBe(200);
    const listed = await ui('4f. The list in Review.', '/api/tidy/list');
    const top = listed.data.changes[0];
    expect(top).toMatchObject({ id: r.results[0].change, kind: 'keep_one', app: 'client-a', said: 'Keep one of them.', cloud: false, can_undo: true });
    expect(top.memories.map((m: { label: string; text: string }) => [m.label, m.text])).toEqual([['Kept', 'The chandlery takes cash only'], ['Replaced', 'The chandlery takes cash only']]);
    expect((await ui('4g. A bad id.', '/api/tidy/undo', { change: 'nope' })).status).toBe(400);
    const undone = await ui('4h. Undo.', '/api/tidy/undo', { change: top.id });
    expect([undone.status, undone.data.restored]).toEqual([200, 1]);
    expect((await ui('4i. Undo again.', '/api/tidy/undo', { change: top.id })).status).toBe(409);
    expect((await ui('4j. The list.', '/api/tidy/list')).data.changes[0]).toMatchObject({ undone_by: 'owner', can_undo: false });
    expect(liveIn(exportVault()).filter((m) => m.content === 'The chandlery takes cash only').map((m) => m.id).sort()).toEqual([older, newer].sort());
  });

  it('refuses an edited memory, an ungranted one and a missing one in the same words', async () => {
    const edited = await save('The harbor flag is green');
    await call(app, '5a. Edit.', 'memory_edit', { id: edited, content: 'The harbor flag is blue' });
    const hidden = await save('A private thing', 'diary');
    const scoped = await connect('client-b', { NORTHKEEP_SCOPES: 'personal' });
    const refusals: string[] = [];
    for (const id of [edited, hidden, '00000000-0000-4000-8000-000000000000']) {
      refusals.push((await call(scoped, '5b. Scoped app.', 'memory_tidy_apply', { items: [{ kind: 'set_aside', ids: [id] }], said: 'Yes.' })).results[0].refused);
    }
    expect(new Set(refusals).size).toBe(1);
    const scan = await call(scoped, '5c. Scoped scan.', 'memory_tidy_scan', {});
    expect(new Set((scan.memories as Row[]).map((m) => m.scope))).toEqual(new Set(['personal']));
    expect((scan.recent_changes as Array<{ scope: string }>).every((c) => c.scope === 'personal')).toBe(true);
    const others = exportVault().tidy!.find((c) => c.scope === 'lantern')!.id as string;
    expect((await call(scoped, '5d. Undo outside the grant.', 'memory_tidy_undo', { changes: [others], said: 'Undo.' })).results[0]).toMatchObject({ undone: false, refused: 'there is no such change' });
  });

  it('a confirmed memory goes in a call of its own', async () => {
    const sure = await save('The harbor pilot is called Wren');
    const other = await save('The harbor cat is called Moss');
    const done = spawnSync(process.execPath, [cliPath, 'confirm', sure], { env: { ...env, NORTHKEEP_PASSPHRASE: PASSPHRASE }, encoding: 'utf8' });
    expect(done.status, done.stderr).toBe(0);
    const id = liveIn(exportVault()).find((m) => m.content === 'The harbor pilot is called Wren')!.id;
    const both = await call(app, '6a. Beside another item.', 'memory_tidy_apply', { items: [{ kind: 'set_aside', ids: [id] }, { kind: 'set_aside', ids: [other] }], said: 'Yes, both.' });
    expect(both.results.map((x: { applied: boolean }) => x.applied)).toEqual([false, true]);
    expect((await call(app, '6b. Alone.', 'memory_tidy_apply', { items: [{ kind: 'set_aside', ids: [id] }], said: 'Yes, that one too.' })).results[0].applied).toBe(true);
  });

  it('masks the whole text before cutting it, and refuses writes the app could not have read', async () => {
    const filler = 'x'.repeat(225);
    await save(`${filler} 4111 1111 1111 1111 and after`, 'masked');
    const plain = await save('Second masked note about rope', 'masked');
    const third = await save('Third masked note about rope', 'masked');
    const masked = await connect('client-m', { NORTHKEEP_REDACT_TIER: '1' });
    const scan = await call(masked, '7a. Masked scan.', 'memory_tidy_scan', { scope: 'masked' });
    const long = (scan.memories as Row[]).find((m) => m.chars > 240)!;
    expect(long.content.length).toBeLessThanOrEqual(240);
    expect(long.content).not.toMatch(/4111/);
    const combine = await call(masked, '7b. Masked combine.', 'memory_tidy_apply', { items: [{ kind: 'combine', ids: [plain, third], text: 'Two masked notes about rope' }], said: 'Yes.' });
    expect(combine.results[0].refused).toContain('masking');
    const tier2 = await connect('client-m2', { NORTHKEEP_REDACT_TIER: '2' });
    expect((await callRaw(tier2, '7c. Names masked.', 'memory_tidy_apply', { items: [{ kind: 'set_aside', ids: [plain] }], said: 'Yes.' })).isError).toBe(true);
  });

  it('keeps every row, forgets nothing, verifies, and stays on schema 1.0', async () => {
    const doc = exportVault();
    expect(doc.northkeep_export.schema_version).toBe('1.0');
    expect(doc.memories.filter((m) => m.validity.forgotten_at !== null)).toEqual([]);
    expect(doc.memories.every((m) => m.content !== '')).toBe(true);
    expect(doc.tidy!.length).toBeGreaterThanOrEqual(6);
    expect(JSON.stringify(doc.tidy)).not.toContain('Lantern');
    const vault = Vault.openWithKey(path.join(home, 'vault.nkv'), Buffer.from(env.NORTHKEEP_MASTER_KEY!, 'hex'));
    const chain = vault.verifyChain();
    vault.close();
    console.log(`8. hash chain -> ${JSON.stringify(chain)}`);
    expect(chain.ok).toBe(true);
    const log = fs.readdirSync(home).filter((f) => f.endsWith('.jsonl') || f.endsWith('.log')).map((f) => fs.readFileSync(path.join(home, f), 'utf8')).join('');
    expect(log).toContain('memory_tidy_apply');
    for (const words of ['Yes, set both archives aside', 'Lantern', 'chandlery']) expect(log).not.toContain(words);
  });
});
