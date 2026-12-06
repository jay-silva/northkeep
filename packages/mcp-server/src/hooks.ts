/**
 * `northkeep hooks` (ADR 0105 D5): automatic SessionStart orientation and Stop
 * handoff reminder hooks for Claude Code, Codex, and Cursor.
 *
 * Security & privacy guarantees:
 * - Never prompts for passphrase.
 * - Prints '' whenever NORTHKEEP_REDACT_TIER is set (>0) or invalid, or when
 *   the vault is missing or locked.
 * - Preserves all non-NorthKeep hooks on install/uninstall and creates a
 *   `<file>.northkeep-bak` before modifying an existing hooks config.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Vault,
  buildBrainContext,
  defaultVaultPath,
  tameOneLine,
  withFileLock,
} from '@northkeep/core';
import { atomicWrite, backupOnce } from './fs-safe.js';
import { resolveMasterKey } from './key.js';
import { appendCallLog, readCallLogStrict } from './log.js';
import type { HookHost } from './notes-cli.js';
import { parseReturnRedactionTier } from './return-mask.js';
import { grantedScopes, inboxAllowed } from './server.js';

export type HookTarget = 'claude' | 'codex' | 'cursor';

export interface HookInstallOpts {
  claudeSettingsPath?: string;
  codexHooksPath?: string;
  projectDir?: string;
}

export interface HookInstallResult {
  target: HookTarget;
  path: string;
  alreadyInstalled: boolean;
}

export interface HookUninstallResult {
  target: HookTarget;
  path: string;
  removed: boolean;
}

export interface HookStatusResult {
  target: HookTarget;
  installed: boolean;
  path: string;
}

export const NORTHKEEP_HOOK_MARKER = 'northkeep hooks run';

function hookCommandFor(host: HookHost): string {
  return `${NORTHKEEP_HOOK_MARKER} --host ${host}`;
}

export function claudeHooksSettingsPath(opts: HookInstallOpts = {}): string {
  return opts.claudeSettingsPath ?? path.join(os.homedir(), '.claude', 'settings.json');
}

export function codexHooksFilePath(opts: HookInstallOpts = {}): string {
  return opts.codexHooksPath ?? path.join(os.homedir(), '.codex', 'hooks.json');
}

export function cursorHooksFilePath(opts: HookInstallOpts = {}): string {
  const dir = opts.projectDir ?? process.cwd();
  return path.join(dir, '.cursor', 'hooks.json');
}

function targetPath(target: HookTarget, opts: HookInstallOpts): string {
  switch (target) {
    case 'claude':
      return claudeHooksSettingsPath(opts);
    case 'codex':
      return codexHooksFilePath(opts);
    case 'cursor':
      return cursorHooksFilePath(opts);
  }
}

function readJsonObject(file: string): Record<string, unknown> {
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected a JSON object in ${file}.`);
  }
  return parsed as Record<string, unknown>;
}

function isNorthKeepHookItem(item: unknown): boolean {
  if (item === null || typeof item !== 'object') return false;
  const rec = item as Record<string, unknown>;
  if (typeof rec.command === 'string' && rec.command.includes(NORTHKEEP_HOOK_MARKER)) {
    return true;
  }
  if (Array.isArray(rec.hooks)) {
    return rec.hooks.some(
      (inner) =>
        inner !== null &&
        typeof inner === 'object' &&
        typeof (inner as Record<string, unknown>).command === 'string' &&
        ((inner as Record<string, unknown>).command as string).includes(NORTHKEEP_HOOK_MARKER),
    );
  }
  return false;
}

function mergeHookEvent(
  hooksObj: Record<string, unknown>,
  eventName: string,
  entry: Record<string, unknown>,
): boolean {
  const current = Array.isArray(hooksObj[eventName]) ? [...(hooksObj[eventName] as unknown[])] : [];
  if (current.some(isNorthKeepHookItem)) return false;
  current.push(entry);
  hooksObj[eventName] = current;
  return true;
}

function removeHookEvent(hooksObj: Record<string, unknown>, eventName: string): boolean {
  const current = hooksObj[eventName];
  if (!Array.isArray(current)) return false;
  const filtered = current.filter((item) => !isNorthKeepHookItem(item));
  const changed = filtered.length !== current.length;
  if (filtered.length === 0) delete hooksObj[eventName];
  else hooksObj[eventName] = filtered;
  return changed;
}

function claudeEntry(host: HookHost): Record<string, unknown> {
  return {
    hooks: [{ type: 'command', command: hookCommandFor(host) }],
  };
}

function flatCommandEntry(host: HookHost): Record<string, unknown> {
  return {
    command: hookCommandFor(host),
  };
}

export function installHooks(target: HookTarget, opts: HookInstallOpts = {}): HookInstallResult {
  const file = targetPath(target, opts);
  const root = readJsonObject(file);
  const hooksObj =
    root.hooks !== undefined && root.hooks !== null && typeof root.hooks === 'object' && !Array.isArray(root.hooks)
      ? ({ ...(root.hooks as Record<string, unknown>) })
      : {};

  let added = false;
  if (target === 'claude') {
    const a = mergeHookEvent(hooksObj, 'SessionStart', claudeEntry('claude-code'));
    const b = mergeHookEvent(hooksObj, 'Stop', claudeEntry('claude-code'));
    added = a || b;
    root.hooks = hooksObj;
  } else if (target === 'codex') {
    added = mergeHookEvent(hooksObj, 'SessionStart', claudeEntry('codex'));
    root.hooks = hooksObj;
  } else {
    if (root.version === undefined) root.version = 1;
    added = mergeHookEvent(hooksObj, 'sessionStart', flatCommandEntry('cursor'));
    root.hooks = hooksObj;
  }

  if (!added) {
    return { target, path: file, alreadyInstalled: true };
  }
  backupOnce(file);
  atomicWrite(file, `${JSON.stringify(root, null, 2)}\n`);
  return { target, path: file, alreadyInstalled: false };
}

export function installAllHooks(opts: HookInstallOpts = {}): HookInstallResult[] {
  const targets: HookTarget[] = ['claude', 'codex'];
  if (opts.projectDir) targets.push('cursor');
  return targets.map((target) => installHooks(target, opts));
}

export function uninstallHooks(target: HookTarget, opts: HookInstallOpts = {}): HookUninstallResult {
  const file = targetPath(target, opts);
  if (!fs.existsSync(file)) return { target, path: file, removed: false };
  const root = readJsonObject(file);
  if (root.hooks === undefined || root.hooks === null || typeof root.hooks !== 'object' || Array.isArray(root.hooks)) {
    return { target, path: file, removed: false };
  }
  const hooksObj = { ...(root.hooks as Record<string, unknown>) };
  let removed = false;
  for (const ev of ['SessionStart', 'Stop', 'SessionEnd', 'sessionStart']) {
    if (removeHookEvent(hooksObj, ev)) removed = true;
  }
  if (!removed) return { target, path: file, removed: false };
  backupOnce(file);
  if (Object.keys(hooksObj).length === 0) delete root.hooks;
  else root.hooks = hooksObj;
  atomicWrite(file, `${JSON.stringify(root, null, 2)}\n`);
  return { target, path: file, removed: true };
}

export function hooksStatusAll(opts: HookInstallOpts = {}): HookStatusResult[] {
  const targets: HookTarget[] = ['claude', 'codex', ...(opts.projectDir ? ['cursor' as const] : [])];
  return targets.map((target) => {
    const file = targetPath(target, opts);
    try {
      if (!fs.existsSync(file)) return { target, installed: false, path: file };
      const root = readJsonObject(file);
      const hooksObj = root.hooks;
      const installed =
        hooksObj !== undefined &&
        hooksObj !== null &&
        typeof hooksObj === 'object' &&
        !Array.isArray(hooksObj) &&
        Object.values(hooksObj as Record<string, unknown>).some(
          (list) => Array.isArray(list) && list.some(isNorthKeepHookItem),
        );
      return { target, installed, path: file };
    } catch {
      return { target, installed: false, path: file };
    }
  });
}

function formatHostHookOutput(host: HookHost, event: string, context: string): string {
  if (host === 'cursor') {
    return JSON.stringify({ additional_context: context });
  }
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: event,
      additionalContext: context,
    },
  });
}

export interface OrientHookOptions {
  host: HookHost;
  stdin: string;
  cwd?: string;
  vaultPath?: string;
  budgetTokens?: number;
  now?: Date;
}

/**
 * Execute one SessionStart / Stop orient hook cleanly and fail-closed.
 * Returns host-formatted JSON string or '' when silent.
 */
export async function runOrientHook(options: OrientHookOptions): Promise<string> {
  try {
    const tier = parseReturnRedactionTier();
    // Never emit unmasked vault data when any redaction tier is active or invalid.
    if (!tier.ok || tier.tier !== 0) return '';

    const vaultPath = options.vaultPath ?? defaultVaultPath();
    if (!fs.existsSync(vaultPath)) return '';

    let payload: Record<string, unknown> = {};
    if (options.stdin.trim()) {
      try {
        const parsed: unknown = JSON.parse(options.stdin);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        } else {
          return '';
        }
      } catch {
        return '';
      }
    }

    const event = typeof payload.hook_event_name === 'string' ? payload.hook_event_name : 'SessionStart';
    if (!['SessionStart', 'sessionStart', 'Stop', 'SessionEnd'].includes(event)) {
      return '';
    }

    const repoPath =
      (typeof payload.cwd === 'string' && payload.cwd.trim()) ||
      options.cwd?.trim() ||
      process.cwd();

    const resolved = resolveMasterKey(vaultPath);
    if (resolved === null) return '';

    const now = options.now ?? new Date();
    const granted = grantedScopes();
    const allowInbox = inboxAllowed(granted);
    const allowedScopes =
      granted === undefined
        ? undefined
        : allowInbox
          ? granted
          : granted.filter((s) => s !== 'inbox');
    const ctxResult = await withFileLock(vaultPath, () => {
      const vault = Vault.openWithKey(vaultPath, resolved.key);
      try {
        return buildBrainContext(vault, {
          repoPath,
          allowedScopes,
          includeInbox: allowInbox,
          budgetTokens: options.budgetTokens ?? 1200,
          now,
        });
      } finally {
        vault.close();
      }
    });

    if (event === 'Stop' || event === 'SessionEnd') {
      if (!ctxResult.matched_project) return '';
      const scope = ctxResult.matched_project.scope;
      try {
        const recent = readCallLogStrict().some(
          (row) =>
            row.ok &&
            (row.tool === 'project_checkpoint' || row.tool === 'project_wrap') &&
            row.params?.scope === scope &&
            now.getTime() - Date.parse(row.ts) < 30 * 60_000,
        );
        if (recent) return '';
      } catch {
        // Proceed with gentle reminder if call log isn't readable.
      }
      const reminder = `NorthKeep reminder: if this session modified project "${ctxResult.matched_project.project}" (${scope}), save a handoff with project_wrap before ending.`;
      return formatHostHookOutput(options.host, event, reminder);
    }

    const hasAlerts =
      ctxResult.matched_project !== null ||
      ctxResult.gardener.temporal_due.length > 0 ||
      ctxResult.gardener.stale_projects.length > 0 ||
      ctxResult.pending_proposals_count > 0;
    if (!hasAlerts) return '';

    const header = ctxResult.matched_project
      ? `NorthKeep context for project "${tameOneLine(ctxResult.matched_project.project, 40)}":\n`
      : 'NorthKeep Second Brain summary:\n';
    const outText = `${header}${ctxResult.context_markdown}`;

    try {
      appendCallLog({
        ts: now.toISOString(),
        tool: 'orient_hook',
        provider: `${options.host}-hook`,
        host: options.host,
        ok: true,
        params: ctxResult.matched_project ? { scope: ctxResult.matched_project.scope } : {},
        result_count: (ctxResult.matched_project ? 1 : 0) + ctxResult.pages.length,
        ...(ctxResult.matched_project ? { disclosed_scopes: [ctxResult.matched_project.scope] } : {}),
      });
    } catch {
      return '';
    }

    return formatHostHookOutput(options.host, event, outText);
  } catch {
    return '';
  }
}
