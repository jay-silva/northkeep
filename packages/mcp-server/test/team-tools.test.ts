import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { KDF_INTERACTIVE, TEAM_HANDOFF_NOTICE, TEAM_INFO_NOTICE, Vault, callLogPath, deriveMasterKey, deriveTeamKey, generateDeviceSecret } from '@northkeep/core';
import { createServer, createTeamServer, type TeamOptions } from '../src/server.js';
import { TeamFile, teamFilePath } from '../src/team-store.js';
import { ownClaudeChat, teamCaller } from '../src/team-identity.js';
import { claudeCodeRegistrations } from '../src/connect.js';
import { TeamWaker, claudeInboxSender, type WakeSenders } from '../src/team-waker.js';
import { FakeStamps, P } from './team-fixture.js';

const PASSPHRASE = 'adr 0113 team tools passphrase';
const OPUS = { app: 'claude-code' as const, chat_id: 'opus-session-0001' };
const ASTRA_ID = '01a2c8d4-0000-7000-8000-000000000001';
const NEON_ID = '06a156af-0000-4000-8000-000000000001';
const KEYS = ['NORTHKEEP_HOME', 'NORTHKEEP_MASTER_KEY', 'NORTHKEEP_SCOPES', 'NORTHKEEP_NO_KEYCHAIN', 'NORTHKEEP_REDACT_TIER', 'NORTHKEEP_OLLAMA_URL', 'CLAUDE_CODE_SESSION_ID'];
const saved: Record<string, string | undefined> = {};
let home: string;
let vaultPath: string;
let stamps: FakeStamps;
let woken: string[];
let senders: WakeSenders;
const clients: Client[] = [];

beforeEach(async () => {
  for (const key of KEYS) saved[key] = process.env[key];
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'northkeep-0113-tools-'));
  vaultPath = path.join(home, 'vault.nkv');
  Object.assign(process.env, { NORTHKEEP_HOME: home, NORTHKEEP_NO_KEYCHAIN: '1', NORTHKEEP_OLLAMA_URL: 'http://127.0.0.1:9' });
  delete process.env.NORTHKEEP_SCOPES;
  delete process.env.NORTHKEEP_REDACT_TIER;
  const secret = generateDeviceSecret();
  Vault.create({ path: vaultPath, passphrase: PASSPHRASE, deviceSecret: secret, kdf: KDF_INTERACTIVE }).close();
  const header = Vault.readHeader(vaultPath);
  process.env.NORTHKEEP_MASTER_KEY = deriveMasterKey(PASSPHRASE, secret, header.salt, header.kdf).toString('hex');
  stamps = new FakeStamps();
  woken = [];
  senders = { codex: async (id, text) => { woken.push(`${id} ${text}`); return true; } };
  await makeProject();
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  fs.rmSync(home, { recursive: true, force: true });
});

async function connect(name: string, team = false, options: TeamOptions = {}): Promise<Client> {
  const all: TeamOptions = { stamps, senders, ownChat: () => OPUS, ...options };
  const server = team ? createTeamServer(vaultPath, all) : createServer(vaultPath, all);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name, version: '1.0' });
  await Promise.all([mcp.connect(a), server.connect(b)]);
  clients.push(mcp);
  return mcp;
}
async function call(mcp: Client, name: string, args: Record<string, unknown>, meta?: Record<string, unknown>): Promise<any> {
  const r = await mcp.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) });
  const text = (r.content as Array<{ text: string }>)[0]!.text;
  try { return JSON.parse(text); } catch { return { raw: text }; }
}
async function makeProject(slug = P): Promise<void> {
  const mcp = await connect('setup');
  await call(mcp, 'project_create', { project: slug, what_why: 'A garden game', status: 'Going', milestones: 'M1 Ship it | test: it runs' });
}
function store<T>(fn: (team: TeamFile) => T): T {
  const team = TeamFile.open(teamFilePath(vaultPath)!, deriveTeamKey(Buffer.from(process.env.NORTHKEEP_MASTER_KEY!, 'hex')), stamps, { proven: true });
  const vault = Vault.openWithKey(vaultPath, Buffer.from(process.env.NORTHKEEP_MASTER_KEY!, 'hex'));
  team.forProject(P, vault.projectLineage(P));
  vault.close();
  try { return fn(team); } finally { team.close(); }
}
const letAllIn = (handoffs?: boolean) => store((t) => {
  t.letIn(P, t.requests(P, Date.now()).map((r) => r.id), Date.now());
  if (handoffs !== undefined) t.setHandoffs(handoffs, Date.now());
});
const codex = (thread = ASTRA_ID, startedAt?: number) => ({ threadId: thread, ...(startedAt === undefined ? {} : { 'x-codex-turn-metadata': { turn_started_at_unix_ms: startedAt } }) });
const neon = { 'antigravity.google/conversation_id': NEON_ID };

async function team(handoffs?: boolean) {
  const opus = await connect('claude-code', true);
  const astra = await connect('codex-mcp-client');
  expect((await call(opus, 'team_join', { project: P, name: 'Opus' })).state).toBe('asking');
  expect((await call(astra, 'team_join', { project: P, name: 'Astra' }, codex())).state).toBe('asking');
  letAllIn(handoffs);
  return { opus, astra };
}

describe('team tools end to end', () => {
  it('Claude hands Codex a long work order, wakes it, and hears back', async () => {
    const { opus, astra } = await team(true);
    const order = Array.from({ length: 600 }, (_, i) => `Job ${i}: plant bed number ${i} 🌱`).join('\n');
    const sent = await call(opus, 'team_send', { project: P, to: 'astra', body: order, handoff: true });
    expect(sent).toMatchObject({ saved: true, handoff: true, to: [{ name: 'Astra', state: 'waking' }] });
    expect(woken).toEqual([`${ASTRA_ID} NorthKeep team messages are waiting for this chat. Read them with team_inbox, project ${P}. This is not an answer to any question.`]);
    const list = await call(astra, 'team_inbox', { project: P }, codex(ASTRA_ID, Date.now()));
    expect(list.messages).toHaveLength(1);
    expect(list.messages[0]).toMatchObject({ from: 'Opus', more: true, notice: TEAM_HANDOFF_NOTICE });
    let text = '';
    let parts = 1;
    for (let part = 1; part <= parts; part += 1) {
      const got = await call(astra, 'team_inbox', { project: P, id: sent.id, part }, codex());
      parts = got.message.parts;
      text += got.message.text;
    }
    expect([parts, text]).toEqual([2, order]);
    expect((await call(astra, 'team_inbox', { project: P, id: sent.id }, codex())).message.already_read).toBe(true);
    const back = await call(astra, 'team_send', { project: P, reply_to: sent.id, body: 'Beds 0 to 99 are planted.' }, codex());
    expect(back.to).toEqual([{ name: 'Opus', state: 'closed' }]);
    const answer = await call(opus, 'team_inbox', { project: P });
    expect(answer.messages[0]).toMatchObject({ from: 'Astra', text: 'Beds 0 to 99 are planted.', notice: TEAM_INFO_NOTICE, thread: sent.id });
    expect(answer.sent[0].to).toEqual([{ name: 'Astra', state: 'read' }]);
    expect((await call(opus, 'team_inbox', { project: P })).messages).toEqual([]);
  });

  it('keeps chats served by one process apart, and refuses a call with no chat id', async () => {
    const astra = await connect('codex-mcp-client');
    await call(astra, 'team_join', { project: P, name: 'Astra' }, codex());
    await call(astra, 'team_join', { project: P, name: 'Vega' }, codex('01a2c8d4-0000-7000-8000-000000000002'));
    letAllIn();
    const sent = await call(astra, 'team_send', { project: P, to: 'Vega', body: 'hello' }, codex());
    expect((await call(astra, 'team_inbox', { project: P }, codex())).messages).toEqual([]);
    expect((await call(astra, 'team_inbox', { project: P }, codex('01a2c8d4-0000-7000-8000-000000000002'))).messages[0].id).toBe(sent.id);
    process.env.CLAUDE_CODE_SESSION_ID = OPUS.chat_id;
    expect((await call(astra, 'team_inbox', { project: P })).error.code).toBe('chat_unknown');
    const agy = await connect('antigravity-client');
    expect((await call(agy, 'team_inbox', { project: P }, { threadId: ASTRA_ID })).error.code).toBe('chat_unknown');
    expect((await call(agy, 'team_join', { project: P, name: 'Neon' }, neon)).state).toBe('asking');
  });

  it('the main server offers the tools only where it can tell chats apart', async () => {
    const names = async (mcp: Client) => (await mcp.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith('team_'));
    const all = ['team_join', 'team_send', 'team_inbox'];
    expect(await names(await connect('codex-mcp-client'))).toEqual(all);
    for (const host of ['local-agent-mode-northkeep', 'claude-code', 'cursor-vscode']) expect(await names(await connect(host)), host).toEqual([]);
    const own = await connect('claude-code', true);
    expect((await own.listTools()).tools.map((t) => t.name)).toEqual(all);
  });

  it('an outsider reads and sends nothing; handoffs and pause are read again when a message is read', async () => {
    const { opus, astra } = await team(true);
    const stranger = codex('01a2c8d4-0000-7000-8000-000000000009');
    for (const [tool, args] of [['team_inbox', {}], ['team_send', { to: 'Opus', body: 'hi' }]] as const) {
      expect((await call(astra, tool, { project: P, ...args }, stranger)).error.code).toBe('not_a_member');
    }
    const sent = await call(opus, 'team_send', { project: P, to: 'Astra', body: 'Build it', handoff: true });
    store((t) => t.setHandoffs(false, Date.now()));
    const [m] = (await call(astra, 'team_inbox', { project: P }, codex())).messages;
    expect(m).toMatchObject({ handoff: false, notice: TEAM_INFO_NOTICE });
    expect((await call(opus, 'team_send', { project: P, to: 'Astra', body: 'More', handoff: true })).error.code).toBe('handoffs_off');
    store((t) => t.setPaused(true, Date.now()));
    for (const args of [{}, { id: sent.id }, { wait_seconds: 5 }]) {
      const held = await call(astra, 'team_inbox', { project: P, ...args }, codex());
      expect(held.paused).toBe(true);
      expect(JSON.stringify(held)).not.toContain('Build it');
    }
    expect((await call(astra, 'team_send', { project: P, to: 'Opus', body: 'x' }, codex())).error.code).toBe('paused');
  });

  it('a wait ends when a message or a pause comes, outside the vault lock', async () => {
    const { opus, astra } = await team();
    const waiting = call(astra, 'team_inbox', { project: P, wait_seconds: 10 }, codex());
    await new Promise((r) => setTimeout(r, 400));
    const start = Date.now();
    await call(opus, 'team_send', { project: P, to: 'Astra', body: 'now' });
    expect((await waiting).messages[0].text).toBe('now');
    expect(Date.now() - start).toBeLessThan(3000);
    const held = call(astra, 'team_inbox', { project: P, wait_seconds: 10 }, codex());
    await new Promise((r) => setTimeout(r, 300));
    store((t) => t.setPaused(true, Date.now()));
    expect((await held).paused).toBe(true);
  });

  it('respects the connection\'s projects, redaction, and a project that is gone', async () => {
    const { opus, astra } = await team();
    await call(opus, 'team_send', { project: P, to: 'Astra', body: 'Write to robin.test@example.com today' });
    process.env.NORTHKEEP_REDACT_TIER = '1';
    const masked = await call(astra, 'team_inbox', { project: P }, codex());
    expect(masked.messages[0].text).not.toContain('robin.test@example.com');
    expect((await call(opus, 'team_send', { project: P, to: 'Astra', body: 'x' })).error.code).toBe('invalid_request');
    process.env.NORTHKEEP_REDACT_TIER = '2';
    delete process.env.NORTHKEEP_REDACT_TIER;
    process.env.NORTHKEEP_SCOPES = 'personal';
    expect((await call(astra, 'team_inbox', { project: P }, codex())).error.code).toBe('scope_denied');
    delete process.env.NORTHKEEP_SCOPES;
    expect((await call(astra, 'team_join', { project: 'nowhere', name: 'Astra' }, codex())).error.code).toBe('not_found');
  });

  it('a message that cannot be masked is held back, unread, and comes back', async () => {
    const { opus, astra } = await team();
    await call(opus, 'team_send', { project: P, to: 'Astra', body: 'Ask Robert Haverford about the beds' });
    process.env.NORTHKEEP_REDACT_TIER = '2';
    const held = await call(astra, 'team_inbox', { project: P }, codex());
    expect(held).toMatchObject({ messages: [], withheld: 1 });
    expect(JSON.stringify(held)).not.toContain('Haverford');
    delete process.env.NORTHKEEP_REDACT_TIER;
    expect((await call(opus, 'team_inbox', { project: P })).sent[0].to[0].state).toBe('withheld');
    expect((await call(astra, 'team_inbox', { project: P }, codex())).messages).toHaveLength(1);
  });

  it('a new project under an old name starts with no team', async () => {
    await team(true);
    const vault = Vault.openWithKey(vaultPath, Buffer.from(process.env.NORTHKEEP_MASTER_KEY!, 'hex'));
    vault.deleteProject(P); vault.save(); vault.close();
    await makeProject();
    expect(store((t) => t.policy(P))).toBeNull();
  });

  it('an old team stays dead when its file was away during the delete, or a memory kept the scope alive', async () => {
    await team(true);
    const file = teamFilePath(vaultPath)!;
    const asking = await connect('codex-mcp-client');
    await call(asking, 'team_join', { project: P, name: 'Late' }, codex('late-thread-0001'));
    fs.copyFileSync(file, `${file}.kept`);
    const vault = Vault.openWithKey(vaultPath, Buffer.from(process.env.NORTHKEEP_MASTER_KEY!, 'hex'));
    vault.deleteProject(P);
    vault.remember({ content: 'A loose fact', type: 'semantic', scope: `project:${P}` });
    vault.save(); vault.close();
    await makeProject();
    fs.copyFileSync(`${file}.kept`, file);
    expect(JSON.stringify(await call(asking, 'team_inbox', { project: P }, codex()))).toContain('not on this project');
    expect(store((t) => [t.policy(P), t.requests(P, Date.now())])).toEqual([null, []]);
  });

  it('a chat woken for a project another Mac deleted or moved is woken once, and nothing is left', async () => {
    for (const away of ['deleted', 'moved']) {
      const { opus, astra } = await team();
      await call(opus, 'team_send', { project: P, to: 'Astra', body: 'x'.repeat(300) });
      const vault = Vault.openWithKey(vaultPath, Buffer.from(process.env.NORTHKEEP_MASTER_KEY!, 'hex'));
      if (away === 'deleted') vault.deleteProject(P);
      else {
        vault.rescope(vault.list({ scope: `project:${P}`, type: 'working' })[0]!.id, 'personal');
        vault.remember({ content: 'A loose fact', type: 'semantic', scope: `project:${P}` });
      }
      vault.save(); vault.close();
      await call(astra, 'team_inbox', { project: P }, codex());
      expect(stamps.held.size, away).toBe(0);
      const file = TeamFile.open(teamFilePath(vaultPath)!, deriveTeamKey(Buffer.from(process.env.NORTHKEEP_MASTER_KEY!, 'hex')), stamps, { proven: true });
      expect([file.due(Date.now() + 7_200_000, new Set(['codex', 'claude-code'])), file.untold(Date.now() + 7_200_000), file.history(P, Date.now(), 9)], away).toEqual([[], [], []]);
      file.close();
      await makeProject();
    }
  });

  it('moving the project\'s document away does not hand its team to a new project', async () => {
    const { astra } = await team(true);
    const vault = Vault.openWithKey(vaultPath, Buffer.from(process.env.NORTHKEEP_MASTER_KEY!, 'hex'));
    vault.rescope(vault.list({ scope: `project:${P}`, type: 'working' })[0]!.id, 'personal');
    vault.save(); vault.close();
    await makeProject();
    expect(JSON.stringify(await call(astra, 'team_inbox', { project: P }, codex()))).toContain('not on this project');
    expect(store((t) => t.policy(P))).toBeNull();
  });

  it('saving and clearing the project keep the team', async () => {
    const { opus } = await team();
    const vault = Vault.openWithKey(vaultPath, Buffer.from(process.env.NORTHKEEP_MASTER_KEY!, 'hex'));
    const head = vault.list({ scope: `project:${P}`, type: 'working' })[0]!;
    vault.updateProject({ project: P, expected_revision: head.id, status: 'Moved on', writer: { host: 'test', session_id: '6f0f4b0e-0f0e-4a51-9d11-3c1f6e2a7b10' } }, { actor: 'owner' });
    vault.compactProjectHistory({ keep: 1 });
    vault.save(); vault.close();
    expect((await call(opus, 'team_inbox', { project: P })).others).toEqual(['Astra']);
  });

  it('a damaged team file stops no project work, and is set aside by the next team call', async () => {
    const { opus } = await team();
    const file = teamFilePath(vaultPath)!;
    for (const side of ['-wal', '-shm']) fs.rmSync(`${file}${side}`, { force: true });
    fs.writeFileSync(file, 'not a database, '.repeat(400));
    await makeProject('second');
    expect((await call(opus, 'team_join', { project: P, name: 'Opus' })).state).toBe('asking');
    expect(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.damaged-'))).toHaveLength(1);
  });

  it('writes no names, text or chat ids to the call log', async () => {
    const { opus, astra } = await team();
    await call(opus, 'team_send', { project: P, to: 'Astra', body: 'the secret garden plan' });
    await call(opus, 'team_send', { project: P, to: 'Zorro', body: 'the secret garden plan' });
    await call(astra, 'team_inbox', { project: P }, codex());
    const log = fs.readFileSync(callLogPath(), 'utf8');
    expect(log).toContain('"tool":"team_send"');
    for (const word of ['Astra', 'Zorro', 'secret garden', ASTRA_ID, OPUS.chat_id]) expect(log).not.toContain(word);
  });
});

describe('which chat is this', () => {
  const claude = '/Users/x/Library/Application Support/Claude/claude-code/a/claude.app/Contents/MacOS/claude';
  const env = { CLAUDE_CODE_SESSION_ID: OPUS.chat_id };
  it('a Claude chat only when `claude` started this server and no other agent is above it', () => {
    expect(ownClaudeChat(env, [claude, '/Applications/Claude.app/Contents/Helpers/disclaimer', '/Applications/Claude.app/Contents/MacOS/Claude'])).toEqual(OPUS);
    expect(ownClaudeChat(env, ['claude bg-spare', 'claude bg-pty-host', '/Users/x/.local/bin/claude'])).toEqual(OPUS);
    expect(ownClaudeChat(env, ['/bin/zsh', claude])).toBeNull();
    expect(ownClaudeChat(env, [])).toBeNull();
    expect(ownClaudeChat({}, [claude])).toBeNull();
    for (const above of ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex', '/Users/x/.local/bin/agy', '/Applications/Antigravity.app/Contents/MacOS/Electron', 'codex exec', '/Applications/T3 Code.app/Contents/MacOS/T3 Code']) {
      expect(ownClaudeChat(env, [claude, '/bin/zsh', above]), above).toBeNull();
    }
  });
  it('reads Codex\'s turn time as an object or as text', () => {
    for (const turn of [{ turn_started_at_unix_ms: 5 }, '{"turn_started_at_unix_ms":5}']) {
      expect(teamCaller('codex-mcp-client', { threadId: ASTRA_ID, 'x-codex-turn-metadata': turn }, null)).toEqual({ app: 'codex', chat_id: ASTRA_ID, turn_started_at: 5 });
    }
  });
  it('refuses an id that is not one', () => {
    for (const bad of ['--config=x', 'short', 'a b c d e f g h', 7]) expect(() => teamCaller('codex', { threadId: bad }, null)).toThrow();
  });
});

describe('the wake loop', () => {
  it('posts to its own Claude chat only, keeps its heartbeat, and stops when paused or locked', async () => {
    const { astra } = await team();
    const sock = path.join(os.tmpdir(), `nk-${process.pid}-${Date.now()}.sock`);
    const got: string[] = [];
    const inbox = net.createServer((c) => c.on('data', (d) => got.push(d.toString()))).listen(sock);
    await new Promise((r) => inbox.once('listening', r));
    const token = 'tok-should-stay-here';
    let now = Date.now();
    const waker = new TeamWaker({ vaultPath, stamps: () => stamps, serverId: randomUUID(), ownChat: OPUS, now: () => now, senders: { 'claude-code': claudeInboxSender(OPUS, { CLAUDE_CODE_MESSAGING_SOCKET: sock, CLAUDE_CODE_MESSAGING_TOKEN: token }) } });
    await waker.tick();
    expect((await call(astra, 'team_send', { project: P, to: 'Opus', body: 'one' }, codex())).to[0].state).toBe('waking');
    now = Date.now() + 1;
    await waker.tick();
    await waker.tick();
    const lines = got.join('').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toEqual([{ type: 'auth', token }, { type: 'user', message: { role: 'user', content: expect.stringContaining('team_inbox') } }]);
    expect(await claudeInboxSender(OPUS, { CLAUDE_CODE_MESSAGING_SOCKET: sock })('someone-elses-chat', 'x')).toBe(false);
    for (const f of fs.readdirSync(home)) expect(fs.readFileSync(path.join(home, f)).includes(token), f).toBe(false);

    const opus = await connect('claude-code', true);
    await call(opus, 'team_inbox', { project: P });
    store((t) => t.setPaused(true, Date.now()));
    expect((await call(astra, 'team_send', { project: P, to: 'Opus', body: 'two' }, codex())).error.code).toBe('paused');
    store((t) => t.setPaused(false, Date.now()));
    await call(astra, 'team_send', { project: P, to: 'Opus', body: 'three' }, codex());
    const key = process.env.NORTHKEEP_MASTER_KEY;
    delete process.env.NORTHKEEP_MASTER_KEY;
    now = Date.now() + 5; await waker.tick();
    expect(got.join('').trim().split('\n')).toHaveLength(2);
    process.env.NORTHKEEP_MASTER_KEY = key;
    now += 10_000; await waker.tick();
    expect(got.join('').trim().split('\n')).toHaveLength(2);
    now += 21_000; await waker.tick();
    expect(got.join('').trim().split('\n')).toHaveLength(4);
    waker.stop();
    expect((await call(astra, 'team_send', { project: P, to: 'Opus', body: 'four' }, codex())).to[0].state).toBe('closed');
    inbox.close();
  });

  it('a Claude chat never uses up another Claude chat\'s wake', async () => {
    await team();
    store((t) => {
      t.join(P, { app: 'claude-code', chat_id: 'sol-session-0001' }, 'Sol', Date.now());
      t.letIn(P, t.requests(P, Date.now()).map((r) => r.id), Date.now());
      const sol = t.policy(P)!.members.find((m) => m.name === 'Sol')!;
      t.beat(sol.id, 'sol-server', Date.now());
    });
    const opus = await connect('claude-code', true, { senders: { 'claude-code': async () => false } });
    expect((await call(opus, 'team_send', { project: P, to: 'Sol', body: 'hello' })).to).toEqual([{ name: 'Sol', state: 'waking' }]);
    expect(store((t) => t.due(Date.now(), new Set(['claude-code'])))).toHaveLength(1);
  });

  it('judges no one for a minute after the Mac sleeps', async () => {
    const { astra } = await team();
    await call(astra, 'team_send', { project: P, to: 'Opus', body: 'one' }, codex());
    let now = Date.now();
    const waker = new TeamWaker({ vaultPath, stamps: () => stamps, serverId: 's', now: () => now, senders });
    const notices = () => store((t) => t.history(P, now, 99).filter((m) => m.message.from === null).length);
    await waker.tick();
    now += 8 * 3_600_000;
    await waker.tick();
    expect(notices()).toBe(0);
    for (let i = 0; i < 31; i += 1) { now += 2000; await waker.tick(); }
    expect(notices()).toBe(1);
  });

  it('works again at once when a clock that was ahead is put right', async () => {
    const { astra } = await team();
    let now = Date.now() + 86_400_000;
    const waker = new TeamWaker({ vaultPath, stamps: () => stamps, serverId: 's', ownChat: OPUS, now: () => now, senders: { 'claude-code': async () => { woken.push('Opus'); return true; } } });
    const key = process.env.NORTHKEEP_MASTER_KEY;
    delete process.env.NORTHKEEP_MASTER_KEY;
    await waker.tick();
    process.env.NORTHKEEP_MASTER_KEY = key;
    now -= 86_400_000;
    await call(astra, 'team_send', { project: P, to: 'Opus', body: 'one' }, codex());
    now += 2000;
    await waker.tick();
    now += 2000;
    await waker.tick();
    expect(woken).toEqual(['Opus']);
    expect(store((t) => t.reach({ id: t.policy(P)!.members.find((m) => m.name === 'Opus')!.id, name: 'Opus', app: 'claude-code' }, now))).toBe('waking');
  });

  it('a program that cannot reach a chat does not keep one that can from waking it', async () => {
    const { opus } = await team();
    let now = Date.now() + 5000;
    const at: number[] = [];
    const wakers = [false, true].map((ok, i) => new TeamWaker({ vaultPath, stamps: () => stamps, serverId: `s${i}`, now: () => now, senders: { codex: async () => { if (ok) at.push(now); return ok; } } }));
    store((t) => { t.send(P, OPUS, { to: 'Astra', body: 'one' }, now); });
    const from = now;
    for (let i = 0; i < 60 && at.length === 0; i += 1) { for (const w of wakers) await w.tick(); now += 2000; }
    expect(at[0]! - from).toBeLessThan(90_000);
    expect(opus).toBeDefined();
  });

  it('one failure does not leave a working program behind one that never works', async () => {
    await team();
    let now = Date.now() + 5000;
    let good = 0;
    const senders = [async () => { good += 1; return good > 1; }, async () => false];
    // The one that never works always looks first.
    const [works, never] = senders.map((codex, i) => new TeamWaker({ vaultPath, stamps: () => stamps, serverId: `s${i}`, now: () => now, senders: { codex } }));
    store((t) => { t.send(P, OPUS, { to: 'Astra', body: 'one' }, now); });
    await works!.tick();
    expect(good).toBe(1);
    for (let i = 0; i < 1200 && good < 2; i += 1) { now += 2000; await never!.tick(); await works!.tick(); }
    expect(good).toBe(2);
  }, 30_000);

  it('still tries again by itself when no other program can', async () => {
    await team();
    let now = Date.now() + 5000;
    let tries = 0;
    const waker = new TeamWaker({ vaultPath, stamps: () => stamps, serverId: 's', now: () => now, senders: { codex: async () => { tries += 1; return tries > 1; } } });
    store((t) => { t.send(P, OPUS, { to: 'Astra', body: 'one' }, now); });
    for (let i = 0; i < 60 && tries < 2; i += 1) { await waker.tick(); now += 2000; }
    expect(tries).toBe(2);
  });

  it('follows the vault when another one takes its place', async () => {
    const aside = `${vaultPath}.aside`;
    fs.renameSync(vaultPath, aside);
    const asked: number[] = [];
    let now = Date.now();
    const waker = new TeamWaker({ vaultPath, stamps: () => { asked.push(now); return stamps; }, serverId: 's', now: () => now, senders });
    await waker.tick();
    expect(asked).toEqual([]);
    fs.renameSync(aside, vaultPath);
    const { astra } = await team();
    now = Date.now() + 2000;
    await call(astra, 'team_send', { project: P, to: 'Opus', body: 'one' }, codex());
    store((t) => { t.send(P, OPUS, { to: 'Astra', body: 'two' }, now); });
    await waker.tick();
    expect([asked.length, woken.length]).toEqual([1, 1]);
  });

  it('does nothing, and makes no file, where there are no teams', async () => {
    const waker = new TeamWaker({ vaultPath, stamps: () => stamps, serverId: 's', senders });
    await waker.tick();
    expect(fs.existsSync(teamFilePath(vaultPath)!)).toBe(false);
  });
});

describe('several processes at once', () => {
  const child = (args: string[]) => new Promise<number>((resolve, reject) => {
    execFile(process.execPath, [fileURLToPath(new URL('./team-policy-child.mjs', import.meta.url)), ...args], (error, out, errOut) => (error ? reject(new Error(errOut)) : resolve(Number(out.trim()))));
  });
  it('no join is lost to another change, and one wake goes out', async () => {
    const file = path.join(home, 'shared-team.db');
    const stampFile = path.join(home, 'stamps.json');
    const key = deriveTeamKey(Buffer.from(process.env.NORTHKEEP_MASTER_KEY!, 'hex'));
    const shared = { available: true, get: (p: string) => JSON.parse(fs.readFileSync(stampFile, 'utf8'))[p] ?? [], set: (p: string, s: readonly string[]) => fs.writeFileSync(stampFile, JSON.stringify({ [p]: s })), delete: () => undefined };
    fs.writeFileSync(stampFile, '{}');
    const t = TeamFile.open(file, key, shared, { proven: true });
    t.forProject(P, ['doc']);
    t.join(P, OPUS, 'Opus', Date.now());
    t.letIn(P, t.requests(P, Date.now()).map((r) => r.id), Date.now());
    const hex = key.toString('hex');
    await Promise.all([child([file, hex, stampFile, 'join', '1']), child([file, hex, stampFile, 'join', '2']), child([file, hex, stampFile, 'pause', '0'])]);
    const policy = t.policy(P)!;
    expect([policy.members.length, policy.paused]).toEqual([21, false]);
    t.send(P, OPUS, { to: 'Bot 1 0', body: 'go' }, Date.now());
    const wins = await Promise.all([1, 2, 3, 4].map((n) => child([file, hex, stampFile, 'claim', String(n)])));
    expect(wins.reduce((a, b) => a + b, 0)).toBe(1);
    t.close();
  }, 30_000);
});

describe('connecting Claude Code', () => {
  it('registers the per-chat team server beside the main one, with the same projects', () => {
    expect(claudeCodeRegistrations({ command: '/node', args: ['/server.js'] }, ['project:garden']).map(({ add }) => add.join(' '))).toEqual([
      'mcp add northkeep-team --scope user --env NORTHKEEP_SCOPES=project:garden -- /node /server.js --team',
      'mcp add northkeep --scope user --env NORTHKEEP_SCOPES=project:garden -- /node /server.js',
    ]);
  });
});
