import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { northkeepHome } from '@northkeep/core';
import { deleteEndpointKey } from '@northkeep/models';

const CONVERSE_CONFIG_FILES = [
  'mcp.json',
  'tools.json',
  'routing.json',
  'permissions.json',
  'budget.json',
] as const;

const MCP_OAUTH_SERVICE = 'northkeep-mcp-oauth';
const BRAVE_KEY_ID = 'brave-search';

export interface CleanupConverseResult {
  removedFiles: string[];
  remoteServerIds: string[];
  braveKeyDeleted: boolean;
  oauthItemsDeleted: string[];
}

export interface CleanupConverseDeps {
  home?: string;
  keychainAvailable?: () => boolean;
  deleteBraveKey?: () => void;
  deleteMcpOAuthItem?: (id: string) => boolean;
}

function defaultKeychainAvailable(): boolean {
  return (
    process.platform === 'darwin' &&
    process.env.NORTHKEEP_NO_KEYCHAIN !== '1' &&
    (typeof process.getuid !== 'function' || process.getuid() !== 0)
  );
}

function deleteGenericKeychainItem(service: string, account: string): boolean {
  try {
    execFileSync('security', ['delete-generic-password', '-s', service, '-a', account], {
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

function readMcpServerIds(mcpJsonPath: string): string[] {
  if (!fs.existsSync(mcpJsonPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(mcpJsonPath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object') return [];
    const servers = (parsed as { servers?: unknown }).servers;
    if (!Array.isArray(servers)) {
      if (servers && typeof servers === 'object') {
        return Object.keys(servers as Record<string, unknown>).filter((id) => id.length > 0);
      }
      return [];
    }
    const ids: string[] = [];
    for (const s of servers) {
      if (s && typeof s === 'object' && typeof (s as { id?: unknown }).id === 'string') {
        const id = (s as { id: string }).id;
        if (id.length > 0) ids.push(id);
      }
    }
    return [...new Set(ids)];
  } catch {
    return [];
  }
}

/**
 * Removes legacy Converse secret stores (`brave-search`, `northkeep-mcp-oauth`)
 * and orphaned config JSONs (`mcp.json`, `tools.json`, `routing.json`,
 * `permissions.json`, `budget.json`), while preserving `providers.json` and
 * model endpoint keys in `northkeep-provider-key` for Mac cloud memory review.
 */
export function cleanupConverse(deps: CleanupConverseDeps = {}): CleanupConverseResult {
  const home = deps.home ?? northkeepHome();
  const canUseKeychain = (deps.keychainAvailable ?? defaultKeychainAvailable)();
  const remoteServerIds = readMcpServerIds(path.join(home, 'mcp.json'));

  let braveKeyDeleted = false;
  const oauthItemsDeleted: string[] = [];

  if (canUseKeychain) {
    if (deps.deleteBraveKey) {
      deps.deleteBraveKey();
    } else {
      deleteEndpointKey(BRAVE_KEY_ID);
    }
    braveKeyDeleted = true;

    const deleteOAuth = deps.deleteMcpOAuthItem ?? ((id: string) => deleteGenericKeychainItem(MCP_OAUTH_SERVICE, id));
    for (const id of remoteServerIds) {
      if (deleteOAuth(id)) oauthItemsDeleted.push(id);
    }
  }

  const removedFiles: string[] = [];
  for (const name of CONVERSE_CONFIG_FILES) {
    const target = path.join(home, name);
    if (fs.existsSync(target)) {
      fs.rmSync(target, { force: true });
      removedFiles.push(target);
    }
  }

  return {
    removedFiles,
    remoteServerIds,
    braveKeyDeleted,
    oauthItemsDeleted,
  };
}
