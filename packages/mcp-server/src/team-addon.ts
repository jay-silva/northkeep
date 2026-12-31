/**
 * The Antigravity add-on (ADR 0113): one plugin folder holding the team tools
 * and a small program, kept running by Antigravity, that wakes Neon's chats.
 * No other Antigravity file is read or changed.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultVaultPath, isTeamChatId, setPlatform } from '@northkeep/core';
import { nodePlatform } from '@northkeep/platform-node';
import { defaultTeamStamps } from './team-store.js';
import { TeamWaker, wakeCodex, type WakeSender } from './team-waker.js';

const FOLDER = 'northkeep';
const MARKER = 'made-by-northkeep.txt';
const MARKER_TEXT = 'NorthKeep made this folder and removes it when you disconnect Antigravity.\n';
const CHECK_MS = 5000;

export function antigravityConfigDir(override?: string): string {
  return override ?? process.env.NORTHKEEP_ANTIGRAVITY_CONFIG_DIR ?? path.join(os.homedir(), '.gemini', 'config');
}

export function antigravityAvailable(configDir?: string): boolean {
  return fs.existsSync(antigravityConfigDir(configDir));
}

function pluginDir(configDir?: string): string {
  return path.join(antigravityConfigDir(configDir), 'plugins', FOLDER);
}

function present(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

/** Only what a Mac or a stopped Connect leaves behind. Anything else, a link, or a folder that cannot be read may be the user's. */
function onlyLeftovers(dir: string): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.every((entry) =>
    entry.isDirectory()
      ? onlyLeftovers(path.join(dir, entry.name))
      : entry.isFile() && (entry.name === '.DS_Store' || entry.name.endsWith('.northkeep-tmp')));
}

/** `none`, ours, or somebody else's folder, which is never written to or removed. */
function folderState(dir: string): 'none' | 'ours' | 'foreign' {
  const stat = present(dir);
  if (stat === null) return 'none';
  if (!stat.isDirectory()) return 'foreign';
  if (present(path.join(dir, MARKER))?.isFile()) return 'ours';
  return onlyLeftovers(dir) ? 'none' : 'foreign';
}

/** False when a folder on the way is a link, which could lead to the user's own files. */
function insideOurs(dir: string, name: string): boolean {
  let at = dir;
  for (const part of path.dirname(name).split('/')) {
    at = path.join(at, part);
    const stat = present(at);
    if (stat !== null && !stat.isDirectory()) return false;
  }
  return true;
}

/** Replaces a link instead of writing through it. */
function writeOurs(dir: string, name: string, text: string): void {
  const file = path.join(dir, name);
  const tmp = `${file}.${randomUUID()}.northkeep-tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Every file in the add-on, with plugin.json last: Antigravity sees no plugin until it is there. */
export function antigravityAddonFiles({ command, args }: { command: string; args: string[] }, scopes: readonly string[] = []): Array<[name: string, text: string]> {
  const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
  return [
    [MARKER, MARKER_TEXT],
    // No `tools` setting here: with one, Antigravity (2026-12-30) turned the tools off.
    ['mcp_config.json', json({
      mcpServers: {
        'northkeep-team': {
          command,
          args: [...args, '--team'],
          ...(scopes.length ? { env: { NORTHKEEP_SCOPES: scopes.join(',') } } : {}),
        },
      },
    })],
    ['sidecars/messages/sidecar.json', json({
      display_name: 'NorthKeep messages',
      description: 'Tells a chat on one of your NorthKeep teams when a message is waiting for it.',
      command,
      args: [...args, '--team-wake'],
      restart_policy: 'always',
    })],
    ['plugin.json', json({
      name: FOLDER,
      displayName: 'NorthKeep team messages',
      version: '1.0.0',
      description: 'Lets the chats you choose send messages to your Claude and Codex chats on this Mac.',
      author: { name: 'NorthKeep', url: 'https://northkeep.ai' },
    })],
  ];
}

export function connectAntigravity(entry: { command: string; args: string[] }, scopes: readonly string[] = [], configDir?: string): void {
  if (!antigravityAvailable(configDir)) throw new Error('Antigravity was not found on this Mac. Open it once, then connect again.');
  const dir = pluginDir(configDir);
  if (folderState(dir) === 'foreign') {
    throw new Error(`Antigravity already has an add-on folder called "${FOLDER}" with files that NorthKeep did not make, so nothing was changed. Move that folder out of ${path.dirname(dir)}, then connect again.`);
  }
  const files = antigravityAddonFiles(entry, scopes);
  if (!files.every(([name]) => insideOurs(dir, name))) {
    throw new Error(`The "${FOLDER}" add-on folder in Antigravity holds a link to another folder, so nothing was changed. Disconnect Antigravity, remove that link, then connect again.`);
  }
  for (const [name, text] of files) writeOurs(dir, name, text);
}

export function antigravityStatus(configDir?: string): { connected: boolean } {
  const dir = pluginDir(configDir);
  return { connected: folderState(dir) === 'ours' && fs.existsSync(path.join(dir, 'plugin.json')) };
}

/** Removes only the files NorthKeep wrote. Anything else in the folder stays, and so does the folder. */
export function disconnectAntigravity(configDir?: string): { removed: boolean } {
  const dir = pluginDir(configDir);
  if (folderState(dir) !== 'ours') return { removed: false };
  const names = antigravityAddonFiles({ command: '', args: [] }).map(([name]) => name).reverse();
  for (const name of names) if (insideOurs(dir, name)) fs.rmSync(path.join(dir, name), { force: true });
  for (const sub of ['sidecars/messages', 'sidecars', '.']) {
    try {
      fs.rmdirSync(path.join(dir, sub));
    } catch { /* Not empty, or already gone. */ }
  }
  return { removed: true };
}

/** Antigravity puts `agentapi` on this program's path, with what it needs to reach the app. */
function agentapi(args: string[]): Promise<boolean> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(?:ANTIGRAVITY_|AGY_)/.test(name) || ['HOME', 'USER', 'LOGNAME', 'PATH', 'TMPDIR', 'LANG'].includes(name)));
  return new Promise((resolve) => {
    execFile('agentapi', args, { env, timeout: 5000, killSignal: 'SIGKILL' }, (error) => resolve(error === null));
  });
}

/** Sending to a deleted chat reports success, so ask whether the chat exists first. */
export const wakeAntigravity: WakeSender = async (chatId, text) =>
  isTeamChatId(chatId) && await agentapi(['get-conversation-metadata', chatId]) && agentapi(['send-message', chatId, text]);

function modified(file: string): number | null {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Runs until Antigravity stops it or goes away. After a NorthKeep update it
 * exits too, and Antigravity starts the new version.
 */
export function startTeamWake(entry: string, vaultPath: string = defaultVaultPath()): void {
  setPlatform(nodePlatform());
  const waker = new TeamWaker({
    vaultPath, stamps: () => defaultTeamStamps(vaultPath), serverId: randomUUID(),
    senders: { antigravity: wakeAntigravity, codex: wakeCodex }, beatsFor: 'antigravity',
  });
  // 1 means Antigravity was already gone when this program had loaded.
  const parent = process.ppid;
  if (parent === 1) process.exit(0);
  const version = modified(entry);
  const stop = (): void => {
    waker.stop();
    process.exit(0);
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, stop);
  // This timer also keeps the program running: the waker's own does not.
  setInterval(() => {
    const now = modified(entry);
    if (process.ppid !== parent || (now !== null && now !== version)) stop();
  }, CHECK_MS);
  waker.start();
  console.error('northkeep team messages ready');
}
