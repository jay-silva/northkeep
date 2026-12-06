import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, deriveMasterKey, generateDeviceSecret } from '@northkeep/core';
import {
  hooksStatusAll,
  installHooks,
  runOrientHook,
  uninstallHooks,
} from '../src/hooks.js';

let home: string;
const ENV_KEYS = ['NORTHKEEP_HOME', 'NORTHKEEP_MASTER_KEY', 'NORTHKEEP_REDACT_TIER', 'NORTHKEEP_SCOPES', 'NORTHKEEP_NO_KEYCHAIN'];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-hooks-test-'));
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.NORTHKEEP_HOME = home;
  process.env.NORTHKEEP_NO_KEYCHAIN = '1';
  delete process.env.NORTHKEEP_REDACT_TIER;
  delete process.env.NORTHKEEP_SCOPES;
  delete process.env.NORTHKEEP_MASTER_KEY;
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

describe('Agent hooks installer and runtime orient hook (ADR 0105)', () => {
  it('installs, preserves existing hooks, reports status, and uninstalls cleanly for claude, codex, and cursor', () => {
    const claudeSettingsPath = path.join(home, '.claude', 'settings.json');
    const codexHooksPath = path.join(home, '.codex', 'hooks.json');
    const projectDir = path.join(home, 'repo');

    fs.mkdirSync(path.dirname(claudeSettingsPath), { recursive: true });
    fs.writeFileSync(
      claudeSettingsPath,
      JSON.stringify({
        theme: 'dark',
        hooks: {
          SessionStart: [{ hooks: [{ type: 'command', command: 'echo existing-hook' }] }],
        },
      }),
    );

    const r1 = installHooks('claude', { claudeSettingsPath });
    expect(r1.alreadyInstalled).toBe(false);
    expect(fs.existsSync(`${claudeSettingsPath}.northkeep-bak`)).toBe(true);
    // Idempotent second install
    expect(installHooks('claude', { claudeSettingsPath }).alreadyInstalled).toBe(true);

    installHooks('codex', { codexHooksPath });
    installHooks('cursor', { projectDir });

    const statuses = hooksStatusAll({ claudeSettingsPath, codexHooksPath, projectDir });
    expect(statuses.every((s) => s.installed)).toBe(true);

    // Existing hook + unrelated settings preserved
    const claudeJson = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
    expect(claudeJson.theme).toBe('dark');
    expect(claudeJson.hooks.SessionStart).toHaveLength(2);
    expect(claudeJson.hooks.Stop).toHaveLength(1);

    // Uninstall removes only NorthKeep hooks
    expect(uninstallHooks('claude', { claudeSettingsPath }).removed).toBe(true);
    const afterClaude = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
    expect(afterClaude.theme).toBe('dark');
    expect(afterClaude.hooks.SessionStart).toHaveLength(1);
    expect(afterClaude.hooks.SessionStart[0].hooks[0].command).toBe('echo existing-hook');
    expect(afterClaude.hooks.Stop).toBeUndefined();

    expect(uninstallHooks('codex', { codexHooksPath }).removed).toBe(true);
    expect(uninstallHooks('cursor', { projectDir }).removed).toBe(true);
    expect(hooksStatusAll({ claudeSettingsPath, codexHooksPath, projectDir }).every((s) => !s.installed)).toBe(true);
  });

  it('runOrientHook emits SessionStart context and Stop reminder on unlocked vault, and stays silent when locked or redacted', async () => {
    const vaultPath = path.join(home, 'vault.nkv');

    // Missing vault -> silent
    expect(
      await runOrientHook({
        host: 'claude-code',
        vaultPath,
        cwd: '/tmp/repos/my-app',
        stdin: JSON.stringify({ hook_event_name: 'SessionStart', cwd: '/tmp/repos/my-app' }),
      }),
    ).toBe('');

    const secret = generateDeviceSecret();
    const passphrase = 'hooks-test-passphrase';
    const v = Vault.create({ path: vaultPath, passphrase, deviceSecret: secret, kdf: KDF_INTERACTIVE });
    v.updateProject(
      {
        project: 'my-app',
        expected_revision: null,
        title: 'My App',
        what_why: 'Core app.',
        status: 'Ready for M1.',
        next_actions: '- Run tests',
        draft: true,
      },
      { actor: 'owner' },
    );
    v.save();
    v.close();

    // Locked (no master key) -> silent
    expect(
      await runOrientHook({
        host: 'claude-code',
        vaultPath,
        cwd: '/tmp/repos/my-app',
        stdin: JSON.stringify({ hook_event_name: 'SessionStart', cwd: '/tmp/repos/my-app' }),
      }),
    ).toBe('');

    const header = Vault.readHeader(vaultPath);
    process.env.NORTHKEEP_MASTER_KEY = deriveMasterKey(passphrase, secret, header.salt, header.kdf).toString('hex');

    // SessionStart emits project context for matching repo
    const claudeOut = await runOrientHook({
      host: 'claude-code',
      vaultPath,
      cwd: '/tmp/repos/my-app',
      stdin: JSON.stringify({ hook_event_name: 'SessionStart', cwd: '/tmp/repos/my-app' }),
    });
    const parsedClaude = JSON.parse(claudeOut);
    expect(parsedClaude.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(parsedClaude.hookSpecificOutput.additionalContext).toContain('My App');

    // Cursor uses additional_context field
    const cursorOut = await runOrientHook({
      host: 'cursor',
      vaultPath,
      cwd: '/tmp/repos/my-app',
      stdin: JSON.stringify({ hook_event_name: 'sessionStart', cwd: '/tmp/repos/my-app' }),
    });
    expect(JSON.parse(cursorOut).additional_context).toContain('My App');

    // Stop hook emits project wrap reminder
    const stopOut = await runOrientHook({
      host: 'claude-code',
      vaultPath,
      cwd: '/tmp/repos/my-app',
      stdin: JSON.stringify({ hook_event_name: 'Stop', cwd: '/tmp/repos/my-app' }),
    });
    expect(JSON.parse(stopOut).hookSpecificOutput.additionalContext).toContain('project_wrap');

    // Scoped grant hides ungranted project -> no alerts, silent
    process.env.NORTHKEEP_SCOPES = 'personal';
    const scopedOut = await runOrientHook({
      host: 'claude-code',
      vaultPath,
      cwd: '/tmp/repos/my-app',
      stdin: JSON.stringify({ hook_event_name: 'SessionStart', cwd: '/tmp/repos/my-app' }),
    });
    expect(scopedOut).toBe('');
    delete process.env.NORTHKEEP_SCOPES;

    // Redaction active -> silent
    process.env.NORTHKEEP_REDACT_TIER = '1';
    expect(
      await runOrientHook({
        host: 'claude-code',
        vaultPath,
        cwd: '/tmp/repos/my-app',
        stdin: JSON.stringify({ hook_event_name: 'SessionStart', cwd: '/tmp/repos/my-app' }),
      }),
    ).toBe('');
  });
});
