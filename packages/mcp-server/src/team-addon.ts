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
import { atomicWrite } from './fs-safe.js';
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

/** `none`, ours, or somebody else's folder, which is never written to or removed. */
function folderState(dir: string): 'none' | 'ours' | 'foreign' {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    return 'none';
  }
  if (!stat.isDirectory()) return 'foreign';
  try {
    return fs.lstatSync(path.join(dir, MARKER)).isFile() ? 'ours' : 'foreign';
  } catch {
    return fs.readdirSync(dir).length === 0 ? 'none' : 'foreign';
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
    throw new Error(`Antigravity already has an add-on called "${FOLDER}" that NorthKeep did not make, so nothing was changed. Remove it in Antigravity, then connect again.`);
  }
  for (const [name, text] of antigravityAddonFiles(entry, scopes)) atomicWrite(path.join(dir, name), text);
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
  for (const name of names) fs.rmSync(path.join(dir, name), { force: true });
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
    execFile('agentapi', args, { env, timeout: 5000 }, (error) => resolve(error === null));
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
    vaultPath, stamps: defaultTeamStamps(vaultPath), serverId: randomUUID(),
    senders: { antigravity: wakeAntigravity, codex: wakeCodex }, beatsFor: 'antigravity',
  });
  const parent = process.ppid;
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
