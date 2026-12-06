import { buildBrainContext } from '@northkeep/core';
import {
  hooksStatusAll,
  installAllHooks,
  installHooks,
  runOrientHook,
  uninstallHooks,
  type HookHost,
  type HookInstallResult,
  type HookTarget,
} from '@northkeep/mcp-server';
import type { WithVault } from './shareCmd.js';

const HOOK_HOSTS: readonly HookHost[] = ['claude-code', 'codex', 'cursor'];

const TARGET_LABEL: Record<HookTarget, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor (this project)',
};

function parseHookTarget(raw: string, requireCursorDir: string | undefined, fail: (m: string) => never): HookTarget {
  switch (raw) {
    case 'claude':
    case 'codex':
    case 'cursor':
      if (raw === 'cursor' && !requireCursorDir) {
        fail('Cursor hooks install requires --project <dir>.');
      }
      return raw;
    default:
      fail('Target must be claude, codex, cursor, or all.');
  }
}

function printInstallResult(result: HookInstallResult): void {
  if (result.alreadyInstalled) {
    console.log(`✓ NorthKeep hooks are already installed for ${TARGET_LABEL[result.target]} (${result.path}).`);
  } else {
    console.log(`✓ Installed NorthKeep hooks for ${TARGET_LABEL[result.target]} (${result.path}).`);
  }
}

export function hooksInstallCmd(
  rawTarget: string,
  options: { project?: string },
  fail: (m: string) => never,
): void {
  try {
    if (rawTarget === 'all') {
      for (const r of installAllHooks({ projectDir: options.project })) {
        printInstallResult(r);
      }
      return;
    }
    const target = parseHookTarget(rawTarget, options.project, fail);
    printInstallResult(installHooks(target, { projectDir: options.project }));
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

export function hooksUninstallCmd(
  rawTarget: string,
  options: { project?: string },
  fail: (m: string) => never,
): void {
  try {
    const target = parseHookTarget(rawTarget, options.project, fail);
    const res = uninstallHooks(target, { projectDir: options.project });
    if (res.removed) {
      console.log(`✓ Removed NorthKeep hooks from ${TARGET_LABEL[target]} (${res.path}).`);
    } else {
      console.log(`${TARGET_LABEL[target]} had no NorthKeep hooks installed (${res.path}).`);
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

export function hooksStatusCmd(options: { project?: string; json?: boolean }): void {
  const rows = hooksStatusAll({ projectDir: options.project });
  if (options.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  console.log('NorthKeep hooks status');
  for (const row of rows) {
    console.log(`  ${TARGET_LABEL[row.target].padEnd(24)} ${row.installed ? 'installed' : 'absent   '}  ${row.path}`);
  }
  if (!options.project) {
    console.log('  Cursor (this project)    (pass --project <dir> to inspect project hooks)');
  }
}

export async function hooksRunCmd(
  options: { host: string; cwd?: string; vaultPath?: string },
  stdinText: string,
  fail: (m: string) => never,
): Promise<void> {
  if (!(HOOK_HOSTS as readonly string[]).includes(options.host)) {
    fail(`Unknown host "${options.host}". Use: ${HOOK_HOSTS.join(', ')}.`);
  }
  const output = await runOrientHook({
    host: options.host as HookHost,
    stdin: stdinText,
    cwd: options.cwd,
    vaultPath: options.vaultPath,
  });
  if (output) process.stdout.write(`${output}\n`);
}

export async function orientCmd(
  options: { repo?: string; project?: string; intent?: string; budget?: string; inbox?: boolean; json?: boolean },
  withVault: WithVault,
  fail: (m: string) => never,
): Promise<void> {
  let budgetTokens: number | undefined;
  if (options.budget !== undefined) {
    const n = Number(options.budget);
    if (!Number.isFinite(n) || n < 400 || n > 8000) {
      fail('Budget must be a number of tokens between 400 and 8000.');
    }
    budgetTokens = Math.floor(n);
  }
  const result = await withVault((vault) =>
    buildBrainContext(vault, {
      repoPath: options.repo ?? process.cwd(),
      project: options.project,
      intent: options.intent,
      includeInbox: options.inbox === true,
      budgetTokens,
    }),
  );
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(result.context_markdown);
}
