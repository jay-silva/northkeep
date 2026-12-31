import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { antigravityStatus, connectAntigravity, disconnectAntigravity, wakeAntigravity } from '../src/team-addon.js';

const ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist/index.js');
const entry = { command: '/app/node', args: ['/app/mcp-server/dist/index.js'] };

let dir: string;
let plugin: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-agy-'));
  plugin = path.join(dir, 'plugins', 'northkeep');
  fs.mkdirSync(path.join(dir, 'plugins', 'other'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugins', 'other', 'plugin.json'), '{}');
  fs.writeFileSync(path.join(dir, 'mcp_config.json'), '{"mcpServers":{"northkeep":{"url":"https://example.test"}}}');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const read = (name: string): Record<string, any> => JSON.parse(fs.readFileSync(path.join(plugin, name), 'utf8'));
const everything = (): string[] => (fs.readdirSync(dir, { recursive: true }) as string[]).sort();

describe('the Antigravity add-on', () => {
  it('adds the team tools and the waker, and nothing else', () => {
    const before = everything();
    connectAntigravity(entry, [], dir);
    expect(read('mcp_config.json').mcpServers).toEqual({
      'northkeep-team': { command: '/app/node', args: ['/app/mcp-server/dist/index.js', '--team'] },
    });
    const sidecar = read('sidecars/messages/sidecar.json');
    expect([sidecar.command, sidecar.args]).toEqual(['/app/node', ['/app/mcp-server/dist/index.js', '--team-wake']]);
    expect(sidecar).not.toHaveProperty('agent_permissions');
    expect(antigravityStatus(dir)).toEqual({ connected: true });
    expect(everything().filter((name) => !name.startsWith('plugins/northkeep'))).toEqual(before);
  });

  it('can be connected again, and removed without a trace', () => {
    const before = everything();
    connectAntigravity(entry, [], dir);
    connectAntigravity({ command: '/new/node', args: entry.args }, ['work'], dir);
    expect(read('mcp_config.json').mcpServers['northkeep-team']).toMatchObject({ command: '/new/node', env: { NORTHKEEP_SCOPES: 'work' } });
    expect(disconnectAntigravity(dir)).toEqual({ removed: true });
    expect(everything()).toEqual(before);
    expect(antigravityStatus(dir)).toEqual({ connected: false });
    expect(disconnectAntigravity(dir)).toEqual({ removed: false });
  });

  it("leaves somebody else's add-on of the same name alone", () => {
    fs.mkdirSync(plugin);
    fs.writeFileSync(path.join(plugin, 'plugin.json'), '{"name":"northkeep"}');
    expect(() => connectAntigravity(entry, [], dir)).toThrow(/did not make/);
    expect(disconnectAntigravity(dir)).toEqual({ removed: false });
    expect(read('plugin.json')).toEqual({ name: 'northkeep' });
  });

  it('refuses a link in place of the folder', () => {
    fs.symlinkSync(path.join(dir, 'plugins', 'other'), plugin);
    expect(() => connectAntigravity(entry, [], dir)).toThrow(/did not make/);
    expect(fs.readdirSync(path.join(dir, 'plugins', 'other'))).toEqual(['plugin.json']);
  });

  it('keeps a file the user put in the folder', () => {
    connectAntigravity(entry, [], dir);
    fs.writeFileSync(path.join(plugin, 'mine.txt'), 'x');
    disconnectAntigravity(dir);
    expect(fs.readdirSync(plugin)).toEqual(['mine.txt']);
  });

  it('connects again when only leftovers are in the folder', () => {
    connectAntigravity(entry, [], dir);
    fs.writeFileSync(path.join(plugin, '.DS_Store'), 'x');
    disconnectAntigravity(dir);
    expect(fs.readdirSync(plugin)).toEqual(['.DS_Store']);
    connectAntigravity(entry, [], dir);
    expect(antigravityStatus(dir)).toEqual({ connected: true });
  });

  it('connects over leftovers inside the sidecar folders too', () => {
    connectAntigravity(entry, [], dir);
    fs.writeFileSync(path.join(plugin, 'sidecars', '.DS_Store'), 'x');
    fs.writeFileSync(path.join(plugin, 'sidecars', 'messages', 'sidecar.json.1234.northkeep-tmp'), 'x');
    disconnectAntigravity(dir);
    connectAntigravity(entry, [], dir);
    expect(antigravityStatus(dir)).toEqual({ connected: true });
  });

  it.each(['.antigravity-plugin/plugin.json', '.gemini-plugin/plugin.json', 'skills/a/SKILL.md', 'rules/a.md', 'hooks.json', 'sidecars.json'])('leaves an add-on with only %s alone', (name) => {
    fs.mkdirSync(path.dirname(path.join(plugin, name)), { recursive: true });
    fs.writeFileSync(path.join(plugin, name), 'theirs');
    expect(() => connectAntigravity(entry, [], dir)).toThrow(/did not make/);
    expect(disconnectAntigravity(dir)).toEqual({ removed: false });
    expect(fs.readdirSync(plugin, { recursive: true }).filter((f) => fs.statSync(path.join(plugin, String(f))).isFile())).toEqual([name]);
  });

  it('counts a folder it cannot read as somebody else\'s, and still answers', () => {
    const locked = path.join(plugin, 'private');
    fs.mkdirSync(locked, { recursive: true });
    fs.chmodSync(locked, 0);
    try {
      expect(antigravityStatus(dir)).toEqual({ connected: false });
      expect(() => connectAntigravity(entry, [], dir)).toThrow(/did not make/);
      expect(disconnectAntigravity(dir)).toEqual({ removed: false });
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });

  it('never writes or deletes through a link inside the folder', () => {
    connectAntigravity(entry, [], dir);
    const theirs = path.join(dir, 'mcp_config.json');
    const before = fs.readFileSync(theirs, 'utf8');
    fs.rmSync(path.join(plugin, 'mcp_config.json'));
    fs.symlinkSync(theirs, path.join(plugin, 'mcp_config.json'));
    connectAntigravity(entry, [], dir);
    expect(fs.readFileSync(theirs, 'utf8')).toBe(before);
    expect(read('mcp_config.json').mcpServers).toHaveProperty('northkeep-team');

    const own = path.join(dir, 'their-sidecars', 'messages', 'sidecar.json');
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, 'theirs');
    fs.rmSync(path.join(plugin, 'sidecars'), { recursive: true });
    fs.symlinkSync(path.join(dir, 'their-sidecars'), path.join(plugin, 'sidecars'));
    expect(() => connectAntigravity(entry, [], dir)).toThrow(/link/);
    expect(disconnectAntigravity(dir)).toEqual({ removed: true });
    expect(fs.readFileSync(own, 'utf8')).toBe('theirs');
    expect(antigravityStatus(dir)).toEqual({ connected: false });
  });

  it('is only not connected when the plugins folder is something else', () => {
    fs.rmSync(path.join(dir, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'plugins'), 'a file');
    expect(antigravityStatus(dir)).toEqual({ connected: false });
    expect(() => connectAntigravity(entry, [], dir)).toThrow();
    expect(fs.readFileSync(path.join(dir, 'plugins'), 'utf8')).toBe('a file');
  });

  it('says so when Antigravity is not here', () => {
    expect(() => connectAntigravity(entry, [], path.join(dir, 'missing'))).toThrow(/not found on this Mac/);
  });
});

describe('waking an Antigravity chat', () => {
  const env = { ...process.env };
  afterEach(() => { process.env = { ...env }; });

  it('sends only to a chat that exists, and passes on no NorthKeep secret', async () => {
    const log = path.join(dir, 'calls');
    // As the real one does: details of a missing chat fail, sending to it does not.
    fs.writeFileSync(path.join(dir, 'agentapi'), `#!/bin/sh\necho "$@ key=$NORTHKEEP_MASTER_KEY token=$ANTIGRAVITY_CSRF_TOKEN" >> ${log}\n[ "$1 $2" = "get-conversation-metadata gone-0000-0001" ] && exit 1\nexit 0\n`, { mode: 0o755 });
    process.env.PATH = `${dir}:/usr/bin:/bin`;
    process.env.NORTHKEEP_MASTER_KEY = 'secret';
    process.env.ANTIGRAVITY_CSRF_TOKEN = 't';
    expect(await wakeAntigravity('gone-0000-0001', 'wake up')).toBe(false);
    expect(await wakeAntigravity('here-0000-0001', 'wake up')).toBe(true);
    expect(await wakeAntigravity('--help', 'wake up')).toBe(false);
    expect(fs.readFileSync(log, 'utf8').trim().split('\n')).toEqual([
      'get-conversation-metadata gone-0000-0001 key= token=t',
      'get-conversation-metadata here-0000-0001 key= token=t',
      'send-message here-0000-0001 wake up key= token=t',
    ]);
  });
});

describe('the waker Antigravity runs', () => {
  const children: ChildProcess[] = [];
  afterEach(() => { for (const child of children.splice(0)) child.kill('SIGKILL'); });

  async function start(entryPath: string): Promise<{ child: ChildProcess; exit: Promise<number | null> }> {
    const child = spawn(process.execPath, [entryPath, '--team-wake'], {
      stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, NORTHKEEP_HOME: dir, NORTHKEEP_NO_KEYCHAIN: '1' },
    });
    children.push(child);
    const exit = new Promise<number | null>((resolve) => child.once('exit', resolve));
    await new Promise<void>((resolve, reject) => {
      child.stderr!.on('data', (b: Buffer) => { if (b.toString().includes('ready')) resolve(); });
      void exit.then((code) => reject(new Error(`exited with ${String(code)}`)));
    });
    return { child, exit };
  }

  it('keeps running with nothing on stdin, and stops when told', async () => {
    const { child, exit } = await start(ENTRY);
    await new Promise((resolve) => setTimeout(resolve, 6000));
    expect(child.exitCode).toBeNull();
    child.kill('SIGTERM');
    expect(await exit).toBe(0);
  }, 20_000);

  it('does not stay when Antigravity went away while it was starting', async () => {
    const out = path.join(dir, 'pid');
    const env = { ...process.env, NORTHKEEP_HOME: dir, NORTHKEEP_NO_KEYCHAIN: '1' };
    // The shell ends at once, so the waker has lost its parent before it has loaded.
    spawn('/bin/sh', ['-c', `"${process.execPath}" "${ENTRY}" --team-wake >/dev/null 2>&1 & echo $! > "${out}"`], { stdio: 'ignore', env });
    await expect.poll(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8').trim() !== '', { timeout: 5000 }).toBe(true);
    const pid = Number(fs.readFileSync(out, 'utf8'));
    const alive = (): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
    try {
      await expect.poll(alive, { timeout: 12_000 }).toBe(false);
    } finally {
      if (alive()) process.kill(pid, 'SIGKILL');
    }
  }, 20_000);

  it('stops when NorthKeep is updated, so the new version starts', async () => {
    const dist = path.dirname(ENTRY);
    const fake = path.join(dir, 'mcp-server', 'dist', 'index.js');
    fs.mkdirSync(path.dirname(fake), { recursive: true });
    fs.writeFileSync(fake, `import { startTeamWake } from ${JSON.stringify(path.join(dist, 'team-addon.js'))};\nstartTeamWake(process.argv[1]);\n`);
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    const { exit } = await start(fake);
    fs.utimesSync(fake, new Date(), new Date(Date.now() + 60_000));
    expect(await exit).toBe(0);
  }, 20_000);
});
