import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseToml } from 'smol-toml';
import { atomicWrite, backupOnce } from './fs-safe.js';
import { antigravityStatus, connectAntigravity, disconnectAntigravity } from './team-addon.js';

export type ConnectTarget = 'claude-desktop' | 'claude-code' | 'chatgpt' | 'cursor' | 'antigravity';

/** The MCP server name key we own in every target's config. We touch no other. */
export const SERVER_NAME = 'northkeep';

export interface McpCommand {
  command: string;
  args: string[];
}

export interface ConnectResult {
  restartNeeded: true;
  command: string;
  args: string[];
}

export interface ConnectStatus {
  connected: boolean;
  scopes?: string[];
}

/**
 * Derive the command that launches the bundled MCP server, from the *currently
 * running* process. `command` is this process's own binary (the bundled Node in
 * `NorthKeep.app`, or system `node` in a dev checkout). `args[0]` is the sibling
 * `index.js` of THIS module — because `connect.js` ships alongside `index.js` in
 * `mcp-server/dist/`, this resolves correctly in BOTH the signed .app and a dev
 * checkout without assuming any layout.
 *
 * Sanity note: the resolved entry must end with `mcp-server/dist/index.js` — the
 * self-start guard in index.ts keys off exactly that suffix. If it doesn't, we
 * still return it (Connect should not silently fail) but warn on stderr.
 */
export function resolveMcpCommand(): McpCommand {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const entry = path.join(here, 'index.js');
  if (!mcpEntryLooksValid(entry)) {
    console.error(
      `⚠  NorthKeep Connect: the MCP entry resolved to "${entry}", which does not end with ` +
        `"mcp-server/dist/index.js". The server self-start guard keys off that suffix, so the ` +
        `connected app may fail to launch it. Registering it anyway.`,
    );
  }
  return { command: process.execPath, args: [entry] };
}

/** True when the entry path ends with the self-start suffix the server guards on. */
export function mcpEntryLooksValid(entry: string): boolean {
  return entry.split(path.sep).join('/').endsWith('mcp-server/dist/index.js');
}

/**
 * Path to Claude Desktop's config. `override` lets callers inject a path;
 * `NORTHKEEP_CLAUDE_DESKTOP_CONFIG` does the same via the environment (used by
 * the e2e so a full CLI round-trip never touches the real config, and available
 * to power users with a non-standard install).
 */
export function claudeDesktopConfigPath(override?: string): string {
  if (override) return override;
  const fromEnv = process.env.NORTHKEEP_CLAUDE_DESKTOP_CONFIG;
  if (fromEnv) return fromEnv;
  return path.join(
    os.homedir(),
    'Library',
    'Application Support',
    'Claude',
    'claude_desktop_config.json',
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readConfig(file: string): Record<string, unknown> {
  if (!fs.existsSync(file)) return {};
  // P3: strip one leading UTF-8 BOM so an editor-saved file still parses.
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  if (raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw unparseable(file);
  }
  if (!isObject(parsed)) throw unparseable(file);
  return parsed;
}

function mcpServersOrThrow(file: string, config: Record<string, unknown>): Record<string, unknown> {
  if (config.mcpServers === undefined) return {};
  if (!isObject(config.mcpServers)) {
    throw new Error(
      `Refusing to modify ${file}: its "mcpServers" key is not a JSON object. ` +
        `NorthKeep never overwrites configuration it cannot merge into. Fix that key, then reconnect.`,
    );
  }
  return config.mcpServers;
}

function unparseable(file: string): Error {
  return new Error(
    `Refusing to modify ${file}: it exists but is not a valid JSON object. ` +
      `NorthKeep never overwrites a config it cannot parse. Fix or move that file, then reconnect.`,
  );
}

function writeConfig(file: string, config: Record<string, unknown>): void {
  atomicWrite(file, `${JSON.stringify(config, null, 2)}\n`);
}

function normalizeScopes(scopes?: string[]): string[] {
  return (scopes ?? []).map((s) => s.trim()).filter((s) => s.length > 0);
}

export function claudeDesktopStatus(configPathOverride?: string): ConnectStatus {
  const file = claudeDesktopConfigPath(configPathOverride);
  let config: Record<string, unknown>;
  try {
    config = readConfig(file);
  } catch {
    return { connected: false };
  }
  const servers = isObject(config.mcpServers) ? config.mcpServers : undefined;
  const entry = servers && isObject(servers[SERVER_NAME]) ? servers[SERVER_NAME] : undefined;
  if (!isObject(entry)) return { connected: false };
  const env = isObject(entry.env) ? entry.env : undefined;
  const raw = env && typeof env.NORTHKEEP_SCOPES === 'string' ? env.NORTHKEEP_SCOPES : undefined;
  const scopes = raw
    ? raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
    : undefined;
  return scopes ? { connected: true, scopes } : { connected: true };
}

/**
 * Register the bundled MCP server in Claude Desktop's config. MERGES: reads the
 * existing config (refusing an unparseable one), backs it up once, and sets ONLY
 * `mcpServers.northkeep`, preserving every other key. Scopes, when given, become
 * the `env.NORTHKEEP_SCOPES` allowlist the M4 server enforces fail-closed.
 */
export function connectClaudeDesktop(
  opts: { scopes?: string[] } = {},
  configPathOverride?: string,
): ConnectResult {
  const file = claudeDesktopConfigPath(configPathOverride);
  const config = readConfig(file);
  const servers = mcpServersOrThrow(file, config);
  const { command, args } = resolveMcpCommand();
  const scopes = normalizeScopes(opts.scopes);

  backupOnce(file);

  servers[SERVER_NAME] = {
    command,
    args,
    ...(scopes.length ? { env: { NORTHKEEP_SCOPES: scopes.join(',') } } : {}),
  };
  config.mcpServers = servers;
  writeConfig(file, config);

  return { restartNeeded: true, command, args };
}

/** Remove ONLY `mcpServers.northkeep`; leave every other key (and an empty
 * `mcpServers` object) exactly as found. Refuses an unparseable config. */
export function disconnectClaudeDesktop(configPathOverride?: string): { removed: boolean } {
  const file = claudeDesktopConfigPath(configPathOverride);
  if (!fs.existsSync(file)) return { removed: false };
  const config = readConfig(file);
  const servers = isObject(config.mcpServers) ? config.mcpServers : undefined;
  if (!servers || !(SERVER_NAME in servers)) return { removed: false };
  backupOnce(file);
  delete servers[SERVER_NAME];
  writeConfig(file, config);
  return { removed: true };
}

/** Is the `claude` CLI on PATH? */
export function claudeCodeAvailable(): boolean {
  try {
    execFileSync('which', ['claude'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function claude(args: string[]): string {
  return execFileSync('claude', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Best-effort: is `northkeep` registered in Claude Code? `claude mcp get`
 * exits non-zero when the server is absent. Per-connection scopes are not
 * reliably reported by the CLI, so `scopes` is left undefined here. */
export function claudeCodeStatus(): ConnectStatus {
  if (!claudeCodeAvailable()) return { connected: false };
  try {
    execFileSync('claude', ['mcp', 'get', SERVER_NAME], { stdio: 'ignore' });
    return { connected: true };
  } catch {
    return { connected: false };
  }
}

const STATUS_TIMEOUT_MS = 5000;

function exitsCleanly(file: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: STATUS_TIMEOUT_MS }, (err) => resolve(!err));
  });
}

/** claudeCodeAvailable without blocking the event loop, for the app server. */
export function claudeCodeAvailableAsync(): Promise<boolean> {
  return exitsCleanly('which', ['claude']);
}

/** claudeCodeStatus without blocking the event loop, for the app server. */
export async function claudeCodeStatusAsync(): Promise<ConnectStatus> {
  if (!(await claudeCodeAvailableAsync())) return { connected: false };
  return { connected: await exitsCleanly('claude', ['mcp', 'get', SERVER_NAME]) };
}

/** ADR 0113: the per-chat team server. The desktop app shares one `northkeep` process between all its chats. */
const TEAM_SERVER_NAME = 'northkeep-team';

/** The `claude` arguments that register each server, by name. */
export function claudeCodeRegistrations({ command, args }: McpCommand, scopes: readonly string[]): Array<{ name: string; add: string[] }> {
  const env = scopes.length ? ['--env', `NORTHKEEP_SCOPES=${scopes.join(',')}`] : [];
  // The main server last: the app shows it as connected, so nothing may fail after it.
  return [{ name: TEAM_SERVER_NAME, extra: ['--team'] }, { name: SERVER_NAME, extra: [] as string[] }].map(({ name, extra }) => ({
    name, add: ['mcp', 'add', name, '--scope', 'user', ...env, '--', command, ...args, ...extra],
  }));
}

function removeFromClaudeCode(name: string): boolean {
  try {
    claude(['mcp', 'remove', name, '--scope', 'user']);
    return true;
  } catch {
    return false;
  }
}

/**
 * Register the bundled server via `claude mcp add northkeep --scope user
 * [--env NORTHKEEP_SCOPES=…] -- <command> <args…>`. Removes any prior
 * user-scope registration first so reconnect is idempotent (add rejects a
 * duplicate name). The `--` separates our subprocess argv from claude's flags.
 */
export function connectClaudeCode(opts: { scopes?: string[] } = {}): ConnectResult {
  if (!claudeCodeAvailable()) {
    throw new Error(
      'The `claude` CLI was not found on your PATH. Install Claude Code, or connect Claude Desktop instead.',
    );
  }
  const { command, args } = resolveMcpCommand();
  const scopes = normalizeScopes(opts.scopes);

  for (const { name, add } of claudeCodeRegistrations({ command, args }, scopes)) {
    removeFromClaudeCode(name);
    claude(add);
  }

  return { restartNeeded: true, command, args };
}

/** Remove both user-scope registrations from Claude Code. */
export function disconnectClaudeCode(): { removed: boolean } {
  if (!claudeCodeAvailable()) return { removed: false };
  removeFromClaudeCode(TEAM_SERVER_NAME);
  return { removed: removeFromClaudeCode(SERVER_NAME) };
}

// ChatGPT desktop (ADR 0021) — the consumer ChatGPT app reads local stdio MCP
// servers from Codex's shared config at ~/.codex/config.toml (also used by the
// Codex CLI and IDE extension). It is TOML, not JSON, and — unlike Claude
// Desktop's machine-managed JSON — it is routinely hand-edited with comments and
// can hold OTHER MCP servers' secrets in their `env` tables. So we NEVER
// round-trip the whole file (that would drop comments and reorder keys).
// Instead we preserve the file text verbatim and rewrite ONLY our own
// `[mcp_servers.northkeep]` table (and its `.env` subtable), by:
//   1. parsing with a real TOML reader to REFUSE an unparseable file,
//   2. text-stripping our canonical table block(s) — leaving everything else
//      byte-for-byte,
//   3. refusing if `mcp_servers.northkeep` was declared in an inline/dotted form
//      we can't rewrite safely (fail closed, never mangle),
//   4. appending our freshly-built table, then
//   5. re-parsing the result and verifying our entry decoded to exactly what we
//      intended before any bytes hit disk.

/**
 * Path to Codex's config (shared by the ChatGPT desktop app). `override` /
 * `NORTHKEEP_CODEX_CONFIG` mirror the Claude Desktop hooks so the e2e never
 * touches a real config and power users with a non-standard install can point us
 * at theirs.
 */
export function codexConfigPath(override?: string): string {
  if (override) return override;
  const fromEnv = process.env.NORTHKEEP_CODEX_CONFIG;
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), '.codex', 'config.toml');
}

function readText(file: string): string {
  if (!fs.existsSync(file)) return '';
  return fs.readFileSync(file, 'utf8');
}

function parseTomlOrThrow(file: string, text: string): Record<string, unknown> {
  if (text.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = parseToml(text);
  } catch {
    throw unparseable(file);
  }
  if (!isObject(parsed)) throw unparseable(file);
  return parsed;
}

function hasNorthkeepServer(parsed: Record<string, unknown>): boolean {
  const servers = isObject(parsed.mcp_servers) ? parsed.mcp_servers : undefined;
  return !!servers && SERVER_NAME in servers;
}

function stripNorthkeepTables(text: string): string {
  const headerRe = /^\s*\[\s*([^[\]]+?)\s*\]\s*(#.*)?$/;
  const arrayHeaderRe = /^\s*\[\[/;
  const kept: string[] = [];
  let inNorthkeep = false;
  for (const line of text.split('\n')) {
    if (arrayHeaderRe.test(line)) {
      inNorthkeep = false;
      kept.push(line);
      continue;
    }
    const m = headerRe.exec(line);
    if (m) {
      const dotted = m[1]!
        .split('.')
        .map((seg) => seg.trim().replace(/^["']|["']$/g, ''))
        .join('.');
      inNorthkeep = dotted === `mcp_servers.${SERVER_NAME}` || dotted.startsWith(`mcp_servers.${SERVER_NAME}.`);
      if (inNorthkeep) continue;
      kept.push(line);
      continue;
    }
    if (inNorthkeep) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

const tstr = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

function northkeepTomlBlock(command: string, args: string[], scopes: string[]): string {
  let block =
    `[mcp_servers.${SERVER_NAME}]\n` +
    `command = ${tstr(command)}\n` +
    `args = [${args.map(tstr).join(', ')}]\n`;
  if (scopes.length) {
    block += `\n[mcp_servers.${SERVER_NAME}.env]\nNORTHKEEP_SCOPES = ${tstr(scopes.join(','))}\n`;
  }
  return block;
}

function inlineFormRefusal(file: string): Error {
  return new Error(
    `Refusing to modify ${file}: a "mcp_servers.${SERVER_NAME}" entry is defined in an ` +
      `inline or dotted-key form NorthKeep does not rewrite. Remove that entry from your ` +
      `Codex config (it is the one named "${SERVER_NAME}"), then reconnect.`,
  );
}

function reparseStripped(file: string, stripped: string): Record<string, unknown> {
  try {
    return parseTomlOrThrow(file, stripped);
  } catch {
    throw new Error(
      `Refusing to modify ${file}: NorthKeep could not safely edit it. Remove the ` +
        `"mcp_servers.${SERVER_NAME}" entry manually, then reconnect.`,
    );
  }
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

function otherServersSnapshot(parsed: Record<string, unknown>): string {
  const servers = isObject(parsed.mcp_servers) ? parsed.mcp_servers : {};
  const others: Record<string, unknown> = {};
  for (const k of Object.keys(servers)) if (k !== SERVER_NAME) others[k] = servers[k];
  return stableStringify(others);
}

function assertOnlyOursTouched(
  file: string,
  origParsed: Record<string, unknown>,
  strippedParsed: Record<string, unknown>,
): void {
  if (otherServersSnapshot(origParsed) !== otherServersSnapshot(strippedParsed)) {
    throw new Error(
      `Refusing to modify ${file}: editing NorthKeep's entry would have changed another ` +
        `MCP server's configuration (this happens when another server's name begins with ` +
        `"${SERVER_NAME}."). Rename or remove that entry, then reconnect.`,
    );
  }
}

/** ChatGPT lets go of a chat about 3 hours after the user leaves it. Codex then unloads it 60 s later, and nothing can wake it. */
export const CODEX_KEEP_LOADED_SECS = 86_400;
const KEEP_LOADED_KEY = 'thread_unload_delay_secs';
const KEEP_LOADED_LINE = `${KEEP_LOADED_KEY} = ${CODEX_KEEP_LOADED_SECS} # NorthKeep: keeps chats loaded so team messages can wake them`;

/** Removes only the exact line NorthKeep wrote. One the user wrote or changed is theirs. */
function stripKeepLoaded(file: string, text: string): string {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const lines = text.slice(bom.length).split('\n');
  const at = lines.findIndex((line) => line.replace(/\r$/, '') === KEEP_LOADED_LINE);
  if (at === -1) return text;
  const next = bom + [...lines.slice(0, at), ...lines.slice(at + 1)].join('\n');
  const { [KEEP_LOADED_KEY]: _ours, ...expected } = parseTomlOrThrow(file, text);
  return stableStringify(parseTomlOrThrow(file, next)) === stableStringify(expected) ? next : text;
}

/** First in the file, because a top-level key placed after a table would belong to that table. */
function addKeepLoaded(file: string, text: string): string {
  if (KEEP_LOADED_KEY in parseTomlOrThrow(file, text)) return text;
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  return `${bom}${KEEP_LOADED_LINE}\n${text.slice(bom.length)}`;
}

/** Connected before NorthKeep wrote the setting, so chats still get unloaded. A number the user set is their choice. */
export function chatgptNeedsKeepLoaded(configPathOverride?: string): boolean {
  const file = codexConfigPath(configPathOverride);
  try {
    const parsed = parseTomlOrThrow(file, readText(file));
    return hasNorthkeepServer(parsed) && !(KEEP_LOADED_KEY in parsed);
  } catch {
    return false;
  }
}

function writeText(file: string, text: string): void {
  atomicWrite(file, text);
}

export function chatgptStatus(configPathOverride?: string): ConnectStatus {
  const file = codexConfigPath(configPathOverride);
  let parsed: Record<string, unknown>;
  try {
    parsed = parseTomlOrThrow(file, readText(file));
  } catch {
    return { connected: false };
  }
  const servers = isObject(parsed.mcp_servers) ? parsed.mcp_servers : undefined;
  const entry = servers && isObject(servers[SERVER_NAME]) ? servers[SERVER_NAME] : undefined;
  if (!isObject(entry)) return { connected: false };
  const env = isObject(entry.env) ? entry.env : undefined;
  const raw = env && typeof env.NORTHKEEP_SCOPES === 'string' ? env.NORTHKEEP_SCOPES : undefined;
  const scopes = raw
    ? raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
    : undefined;
  return scopes ? { connected: true, scopes } : { connected: true };
}

/**
 * Register the bundled MCP server in Codex/ChatGPT's config.toml. Rewrites ONLY
 * our own table, preserving the rest of the file verbatim, and verifies the
 * result before writing (see the section header for the full procedure).
 */
export function connectChatgpt(
  opts: { scopes?: string[] } = {},
  configPathOverride?: string,
): ConnectResult {
  const file = codexConfigPath(configPathOverride);
  const text = readText(file);
  const origParsed = parseTomlOrThrow(file, text);
  const { command, args } = resolveMcpCommand();
  const scopes = normalizeScopes(opts.scopes);

  const stripped = stripNorthkeepTables(text);
  const strippedParsed = reparseStripped(file, stripped);
  if (hasNorthkeepServer(strippedParsed)) throw inlineFormRefusal(file);
  assertOnlyOursTouched(file, origParsed, strippedParsed);

  const base = stripped.replace(/\s*$/, '');
  const finalText = addKeepLoaded(file, (base === '' ? '' : `${base}\n\n`) + northkeepTomlBlock(command, args, scopes));

  const verify = parseTomlOrThrow(file, finalText);
  if (!(KEEP_LOADED_KEY in verify)) {
    throw new Error(`Internal error writing ${file}: setting verification failed; nothing was written.`);
  }
  const vServers = isObject(verify.mcp_servers) ? verify.mcp_servers : {};
  const vEntry = isObject(vServers[SERVER_NAME]) ? vServers[SERVER_NAME] : undefined;
  const argsMatch =
    !!vEntry &&
    Array.isArray(vEntry.args) &&
    (vEntry.args as unknown[]).length === args.length &&
    (vEntry.args as unknown[]).every((a, i) => a === args[i]);
  if (!vEntry || vEntry.command !== command || !argsMatch) {
    throw new Error(`Internal error writing ${file}: NorthKeep entry verification failed; nothing was written.`);
  }
  if (scopes.length) {
    const vEnv = isObject(vEntry.env) ? vEntry.env : undefined;
    if (!vEnv || vEnv.NORTHKEEP_SCOPES !== scopes.join(',')) {
      throw new Error(`Internal error writing ${file}: scope verification failed; nothing was written.`);
    }
  }

  backupOnce(file);
  writeText(file, finalText);
  return { restartNeeded: true, command, args };
}

/** Remove ONLY our `[mcp_servers.northkeep]` table(s) from Codex/ChatGPT's
 * config, preserving everything else verbatim. Refuses an unparseable config or
 * an inline-form northkeep entry (never mangles). */
export function disconnectChatgpt(configPathOverride?: string): { removed: boolean } {
  const file = codexConfigPath(configPathOverride);
  if (!fs.existsSync(file)) return { removed: false };
  const text = readText(file);
  const origParsed = parseTomlOrThrow(file, text);
  if (!hasNorthkeepServer(origParsed)) {
    // The entry was taken out by hand or by Codex itself; our setting must not outlive it.
    const rest = stripKeepLoaded(file, text);
    if (rest === text) return { removed: false };
    backupOnce(file);
    writeText(file, rest);
    return { removed: true };
  }

  const stripped = stripNorthkeepTables(text);
  const strippedParsed = reparseStripped(file, stripped);
  if (hasNorthkeepServer(strippedParsed)) throw inlineFormRefusal(file);
  assertOnlyOursTouched(file, origParsed, strippedParsed);

  const base = stripKeepLoaded(file, stripped).replace(/\s*$/, '');
  backupOnce(file);
  writeText(file, base === '' ? '' : `${base}\n`);
  return { removed: true };
}

/**
 * Path to Cursor's user-global MCP config. `override` / `NORTHKEEP_CURSOR_CONFIG`
 * mirror the Claude Desktop hooks so tests never touch the real file and power
 * users with a non-standard install can point us at theirs. The default is
 * homedir-absolute; we never write a project-level `.cursor/mcp.json`.
 */
export function cursorConfigPath(override?: string): string {
  if (override) return override;
  const fromEnv = process.env.NORTHKEEP_CURSOR_CONFIG;
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), '.cursor', 'mcp.json');
}

export function cursorStatus(configPathOverride?: string): ConnectStatus {
  const file = cursorConfigPath(configPathOverride);
  let config: Record<string, unknown>;
  try {
    config = readConfig(file);
  } catch {
    return { connected: false };
  }
  const servers = isObject(config.mcpServers) ? config.mcpServers : undefined;
  const entry = servers && isObject(servers[SERVER_NAME]) ? servers[SERVER_NAME] : undefined;
  // `type` is optional: a hand-written stdio entry without it still counts.
  if (!isObject(entry)) return { connected: false };
  const env = isObject(entry.env) ? entry.env : undefined;
  const raw = env && typeof env.NORTHKEEP_SCOPES === 'string' ? env.NORTHKEEP_SCOPES : undefined;
  const scopes = raw
    ? raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
    : undefined;
  return scopes ? { connected: true, scopes } : { connected: true };
}

function remoteNorthkeepRefusal(file: string): Error {
  return new Error(
    `Refusing to modify ${file}: the existing "northkeep" entry is a remote MCP server (it has a "url"). ` +
      `That is likely the hosted NorthKeep connector, a different product surface. ` +
      `Remove or rename that entry in Cursor's MCP settings, then reconnect.`,
  );
}

/**
 * Register the bundled MCP server in Cursor's user-global mcp.json. MERGES:
 * read → mcpServersOrThrow → P2 remote-url guard → backupOnce → write only
 * `mcpServers.northkeep` with `{ type: "stdio", command, args, env? }`.
 */
export function connectCursor(
  opts: { scopes?: string[] } = {},
  configPathOverride?: string,
): ConnectResult {
  const file = cursorConfigPath(configPathOverride);
  const config = readConfig(file);
  const servers = mcpServersOrThrow(file, config);
  const existing = servers[SERVER_NAME];
  if (isObject(existing) && 'url' in existing) {
    throw remoteNorthkeepRefusal(file);
  }
  const { command, args } = resolveMcpCommand();
  const scopes = normalizeScopes(opts.scopes);

  backupOnce(file);

  servers[SERVER_NAME] = {
    type: 'stdio',
    command,
    args,
    ...(scopes.length ? { env: { NORTHKEEP_SCOPES: scopes.join(',') } } : {}),
  };
  config.mcpServers = servers;
  writeConfig(file, config);

  return { restartNeeded: true, command, args };
}

/** Remove ONLY `mcpServers.northkeep` (including a remote url-entry); leave
 * every other key. Refuses an unparseable config. No-write when mcpServers is
 * a non-object. */
export function disconnectCursor(configPathOverride?: string): { removed: boolean } {
  const file = cursorConfigPath(configPathOverride);
  if (!fs.existsSync(file)) return { removed: false };
  const config = readConfig(file);
  const servers = isObject(config.mcpServers) ? config.mcpServers : undefined;
  if (!servers || !(SERVER_NAME in servers)) return { removed: false };
  backupOnce(file);
  delete servers[SERVER_NAME];
  writeConfig(file, config);
  return { removed: true };
}

export function connect(
  target: ConnectTarget,
  opts: { scopes?: string[] } = {},
): ConnectResult {
  switch (target) {
    case 'claude-desktop':
      return connectClaudeDesktop(opts);
    case 'claude-code':
      return connectClaudeCode(opts);
    case 'chatgpt':
      return connectChatgpt(opts);
    case 'cursor':
      return connectCursor(opts);
    case 'antigravity': {
      const entry = resolveMcpCommand();
      connectAntigravity(entry, normalizeScopes(opts.scopes));
      return { restartNeeded: true, ...entry };
    }
    default: {
      const _exhaustive: never = target;
      throw new Error(`Unhandled Connect target: ${String(_exhaustive)}`);
    }
  }
}

export function disconnect(target: ConnectTarget): { removed: boolean } {
  switch (target) {
    case 'claude-desktop':
      return disconnectClaudeDesktop();
    case 'claude-code':
      return disconnectClaudeCode();
    case 'chatgpt':
      return disconnectChatgpt();
    case 'cursor':
      return disconnectCursor();
    case 'antigravity':
      return disconnectAntigravity();
    default: {
      const _exhaustive: never = target;
      throw new Error(`Unhandled Connect target: ${String(_exhaustive)}`);
    }
  }
}

/** connectStatus with the Claude Code check off the event loop. */
export function connectStatusAsync(target: ConnectTarget): Promise<ConnectStatus> {
  return target === 'claude-code' ? claudeCodeStatusAsync() : Promise.resolve(connectStatus(target));
}

export function connectStatus(target: ConnectTarget): ConnectStatus {
  switch (target) {
    case 'claude-desktop':
      return claudeDesktopStatus();
    case 'claude-code':
      return claudeCodeStatus();
    case 'chatgpt':
      return chatgptStatus();
    case 'cursor':
      return cursorStatus();
    case 'antigravity':
      return antigravityStatus();
    default: {
      const _exhaustive: never = target;
      throw new Error(`Unhandled Connect target: ${String(_exhaustive)}`);
    }
  }
}
