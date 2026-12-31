import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault } from '@northkeep/core';
import { TeamFile, teamFilePath, type TeamStamps } from '@northkeep/mcp-server';
import { handleProjectsApi } from '../src/projectsApi.js';
import { handleMessagesApi } from '../src/teamApi.js';
import { UiSession } from '../src/session.js';

const passphrase = 'synthetic team panel';
const saved = { home: process.env.NORTHKEEP_HOME, keychain: process.env.NORTHKEEP_NO_KEYCHAIN, codex: process.env.NORTHKEEP_CODEX_CONFIG };
const OPUS = { app: 'claude-code' as const, chat_id: 'opus-session-0001' };
const ASTRA = { app: 'codex' as const, chat_id: 'astra-thread-0001' };
let dir: string;
let session: UiSession;
let stamps: TeamStamps;
let lineage: string[];

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nk-web-team-')));
  Object.assign(process.env, { NORTHKEEP_HOME: dir, NORTHKEEP_NO_KEYCHAIN: '1', NORTHKEEP_CODEX_CONFIG: path.join(dir, 'codex.toml') });
  const deviceSecret = Buffer.alloc(32, 7);
  fs.writeFileSync(path.join(dir, 'device.secret'), `${deviceSecret.toString('hex')}\n`, { mode: 0o600 });
  const vaultPath = path.join(dir, 'vault.nkv');
  const v = Vault.create({ path: vaultPath, passphrase, deviceSecret, kdf: KDF_INTERACTIVE });
  v.updateProject({ project: 'garden', expected_revision: null, status: 'Going', writer: { host: 'test', session_id: '6f0f4b0e-0f0e-4a51-9d11-3c1f6e2a7b10' } }, { actor: 'owner' });
  lineage = v.projectLineage('garden');
  v.save();
  v.close();
  const held = new Map<string, readonly string[]>();
  stamps = { available: true, get: (p) => [...(held.get(p) ?? [])], set: (p, s) => { held.set(p, s); }, delete: (p) => { held.delete(p); } };
  session = new UiSession(vaultPath);
  session.teamStamps = stamps;
  await session.unlock(passphrase);
});
afterEach(() => {
  session.autoSync.stop();
  session.connectorAutoPush.stop();
  session.lock();
  for (const [name, value] of [['NORTHKEEP_HOME', saved.home], ['NORTHKEEP_NO_KEYCHAIN', saved.keychain], ['NORTHKEEP_CODEX_CONFIG', saved.codex]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function store<T>(fn: (team: TeamFile) => T): T {
  const team = TeamFile.open(teamFilePath(session.vaultPath)!, session.teamKey(), stamps, { proven: true });
  team.forProject('garden', lineage);
  try { return fn(team); } finally { team.close(); }
}
async function call(method: string, action = '', json?: unknown, slug = 'garden'): Promise<{ status: number; body: any }> {
  return (await handleProjectsApi(session, method, `/api/projects/${slug}/team${action}`, Buffer.from(json === undefined ? '' : JSON.stringify(json))))!;
}
const ask = () => store((t) => { t.join('garden', OPUS, 'Opus', Date.now()); t.join('garden', ASTRA, 'Astra', Date.now()); });
const ids = async () => (await call('GET')).body.requests.map((r: { id: string }) => r.id) as string[];
const messages = async (method = 'GET', action = '', json?: unknown): Promise<{ status: number; body: any }> =>
  (await handleMessagesApi(session, method, `/api/messages${action}`, Buffer.from(json === undefined ? '' : JSON.stringify(json))))!;
const letIn = async (more: Record<string, unknown> = {}) => call('POST', '/let-in', { requests: await ids(), passphrase, ...more });

describe('the team routes (ADR 0113)', () => {
  it('shows nothing, and makes no file, before any chat asks', async () => {
    expect(await call('GET')).toEqual({ status: 200, body: { handoffs: false, paused: false, team: null, requests: [], messages: [], set_up_again: false } });
    expect((await messages()).body).toEqual({ handoffs: false, paused: false, set_up_again: false, names: [{ project: 'garden', title: 'garden' }], projects: [], messages: [] });
    expect((await messages('GET', '/asking')).body).toEqual({ asking: 0 });
    expect(fs.existsSync(teamFilePath(session.vaultPath)!)).toBe(false);
  });

  it('answers 423 to every route while the vault is locked', async () => {
    ask();
    session.lock();
    expect((await call('GET')).status).toBe(423);
    expect((await call('POST', '/let-in', { requests: ['x'], passphrase })).status).toBe(423);
    for (const [method, action, json] of [['GET', '', undefined], ['GET', '/asking', undefined], ['POST', '/pause', { paused: true }], ['POST', '/handoffs', { on: false }]] as const) {
      expect((await messages(method, action, json)).status, action).toBe(423);
    }
  });

  it('lets in only the chats shown, and only with the passphrase', async () => {
    ask();
    const shown = await ids();
    expect((await call('POST', '/let-in', { requests: shown })).body.code).toBe('passphrase_needed');
    expect((await call('POST', '/let-in', { requests: shown, passphrase: 'wrong' })).status).toBe(401);
    expect((await call('GET')).body.team).toBeNull();
    store((t) => t.join('garden', { app: 'codex', chat_id: 'late-thread-0001' }, 'Late', Date.now()));
    const done = await call('POST', '/let-in', { requests: shown, passphrase });
    expect(done.body).toMatchObject({ handoffs: false, paused: false });
    expect(done.body.team.members.map((m: { name: string }) => m.name).sort()).toEqual(['Astra', 'Opus']);
    expect(done.body.requests).toMatchObject([{ name: 'Late', chat: '0001', takes_over: false }]);
  });

  it('needs the passphrase to turn handoffs on and to resume, and not to stop anything', async () => {
    expect((await messages('POST', '/handoffs', { on: true })).status).toBe(400);
    expect((await messages('POST', '/handoffs', { on: true, passphrase: 'wrong' })).status).toBe(401);
    expect((await messages('POST', '/handoffs', { on: true, passphrase })).body.handoffs).toBe(true);
    expect((await messages('POST', '/handoffs', { on: false })).body.handoffs).toBe(false);
    expect((await messages('POST', '/pause', { paused: true })).body.paused).toBe(true);
    expect((await messages('POST', '/pause', { paused: false })).status).toBe(400);
    expect((await messages()).body.paused).toBe(true);
    expect((await messages('POST', '/pause', { paused: false, passphrase })).body.paused).toBe(false);
  });

  it('letting a chat in, or a project, cannot touch the switches', async () => {
    ask();
    expect((await letIn({ handoffs: true })).status).toBe(400);
    for (const action of ['/handoffs', '/pause']) expect((await call('POST', action, { on: true, paused: false, passphrase })).status).toBe(404);
    expect((await letIn()).body).toMatchObject({ handoffs: false, paused: false });
  });

  it('one switch covers every project, and the page lists them all', async () => {
    await session.withVault((v) => {
      for (const project of ['attic', 'cellar']) v.updateProject({ project, title: `The ${project}`, expected_revision: null, status: 'Going', writer: { host: 'test', session_id: '6f0f4b0e-0f0e-4a51-9d11-3c1f6e2a7b10' } }, { actor: 'owner' });
      v.save();
    });
    await messages('POST', '/handoffs', { on: true, passphrase });
    ask();
    await letIn();
    const attic = await session.projectLineage('attic');
    store((t) => { t.forProject('attic', attic); t.join('attic', OPUS, 'Opus', Date.now()); t.send('garden', OPUS, { to: 'Astra', body: 'Plant the beds', handoff: true }, Date.now()); });
    const { body } = await messages();
    expect(body).toMatchObject({ handoffs: true, paused: false });
    expect(body.names.map((n: { title: string }) => n.title)).toEqual(['garden', 'The attic', 'The cellar']);
    expect(body.projects.map((p: any) => [p.project, p.requests.length, p.team?.members.length ?? 0])).toEqual([['garden', 0, 2], ['attic', 1, 0]]);
    expect(body.messages).toEqual([expect.objectContaining({ project: 'garden', title: 'garden', text: 'Plant the beds' })]);
    expect((await messages('GET', '/asking')).body).toEqual({ asking: 1 });
    for (const secret of [OPUS.chat_id, ASTRA.chat_id, ...stamps.get('garden'), ...stamps.get('_all')]) expect(JSON.stringify(body)).not.toContain(secret);
    const { get } = stamps;
    stamps.get = (p) => { if (p === 'garden') throw new Error('Keychain busy'); return get(p); };
    expect((await messages()).body).toMatchObject({ handoffs: true, projects: [{ project: 'garden', unreadable: true }, { project: 'attic', unreadable: false }] });
    expect((await messages('POST', '/pause', { paused: true })).body.paused).toBe(true);
    expect((await messages('GET', '/asking')).body).toEqual({ asking: 1 });
    stamps.get = get;
    expect((await handleProjectsApi(session, 'DELETE', '/api/projects/attic', Buffer.alloc(0)))!.status).toBe(200);
    expect((await messages()).body.projects).toHaveLength(1);
    expect((await messages('GET', '/asking')).body).toEqual({ asking: 0 });
  });

  it('declines, removes, and shows messages with who read them', async () => {
    ask();
    const [first] = await ids();
    expect((await call('POST', '/decline', { request: first })).body.requests).toHaveLength(1);
    ask();
    const { body } = await letIn();
    store((t) => t.send('garden', OPUS, { to: 'Astra', body: 'Plant the beds' }, Date.now()));
    const [message] = (await call('GET')).body.messages;
    expect(message).toMatchObject({ from: 'Opus', to: [{ name: 'Astra', state: 'unread' }], text: 'Plant the beds', handoff: false });
    const astra = body.team.members.find((m: { name: string }) => m.name === 'Astra').id;
    const after = await call('POST', '/remove', { member: astra });
    expect(after.body.team.members.map((m: { name: string }) => m.name)).toEqual(['Opus']);
    expect(after.body.messages[0]).toMatchObject({ from: null, text: expect.stringContaining('Astra is no longer on this team') });
    expect(after.body.messages[1].to[0].state).toBe('expired');
  });

  it('says when a Codex chat has not picked a message up, and when ChatGPT needs connecting again', async () => {
    ask();
    const { body } = await letIn();
    expect(body.team.reconnect_chatgpt).toBe(false);
    const server = '[mcp_servers.northkeep]\ncommand = "x"\nargs = []\n';
    fs.writeFileSync(path.join(dir, 'codex.toml'), server);
    const astra = body.team.members.find((m: { name: string }) => m.name === 'Astra').id;
    const sent = Date.now() - 3 * 60_000;
    store((t) => {
      t.send('garden', OPUS, { to: 'Astra', body: 'Plant the beds' }, sent);
      t.claimWake({ member_id: astra, project: 'garden', app: 'codex' }, sent);
      t.wakeSent(astra, true, sent);
    });
    const { team } = (await call('GET')).body;
    expect(team.reconnect_chatgpt).toBe(true);
    expect(team.members.map((m: { name: string; state: string }) => [m.name, m.state])).toEqual([['Opus', 'closed'], ['Astra', 'queued']]);
    fs.writeFileSync(path.join(dir, 'codex.toml'), `thread_unload_delay_secs = 86400\n${server}`);
    expect((await call('GET')).body.team.reconnect_chatgpt).toBe(false);
  });

  it('never returns a whole chat id or a record stamp', async () => {
    ask();
    const { body } = await letIn();
    for (const secret of [OPUS.chat_id, ASTRA.chat_id, ...stamps.get('garden')]) expect(JSON.stringify(body)).not.toContain(secret);
  });

  it('refuses the wrong method, extra fields, and a project that is not there', async () => {
    expect((await call('POST')).status).toBe(405);
    expect((await messages('GET', '/pause')).status).toBe(405);
    expect((await messages('POST', '/asking')).status).toBe(405);
    expect((await messages('POST', '/pause', { paused: true, admin: true })).status).toBe(400);
    expect((await call('POST', '/remove', { member: 'x' }, 'nowhere')).status).toBe(404);
  });

  it('a damaged file asks to be set up again, stops no delete, and mends when a chat is let in', async () => {
    ask();
    const file = teamFilePath(session.vaultPath)!;
    for (const side of ['-wal', '-shm']) fs.rmSync(`${file}${side}`, { force: true });
    fs.writeFileSync(file, 'not a database, '.repeat(400));
    expect((await call('GET')).body.set_up_again).toBe(true);
    expect((await messages()).body).toMatchObject({ set_up_again: true, projects: [] });
    ask();
    expect((await letIn()).body.team.members).toHaveLength(2);
    fs.writeFileSync(file, 'not a database, '.repeat(400));
    const deleted = await handleProjectsApi(session, 'DELETE', '/api/projects/garden', Buffer.alloc(0));
    expect(deleted!.status).toBe(200);
  });

  it('never says nothing changed when the change was saved', async () => {
    ask();
    await letIn();
    const { get, set } = stamps;
    let saves = 0;
    stamps.set = (p, v) => { set(p, v); saves += 1; };
    stamps.get = (p) => { if (saves >= 1) throw new Error('Keychain busy'); return get(p); };
    const answer = await messages('POST', '/pause', { paused: true });
    expect([answer.status, answer.body.code]).toEqual([500, 'team_unconfirmed']);
    expect(answer.body.error).toContain('was saved');
    Object.assign(stamps, { get, set });
    expect((await messages()).body.paused).toBe(true);
    expect((await call('POST', '/remove', { member: 'nobody' })).body.team.members).toHaveLength(2);
  });

  it('deleting the project clears its team', async () => {
    ask();
    await letIn();
    expect((await handleProjectsApi(session, 'DELETE', '/api/projects/garden', Buffer.alloc(0)))!.status).toBe(200);
    expect(stamps.get('garden')).toEqual([]);
    expect((await call('GET')).body).toEqual({ handoffs: false, paused: false, team: null, requests: [], messages: [], set_up_again: false });
  });
});
