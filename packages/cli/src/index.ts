#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, Option } from 'commander';
import {
  MEMORY_TYPES,
  Vault,
  VaultAuthError,
  defaultVaultPath,
  deriveMasterKey,
  deviceSecretPath,
  ensureDeviceSecret,
  loadDeviceSecret,
  memzero,
  devicePhrase,
  northkeepHome,
  projectWorkingMemoryMessage,
  ollamaStartCommand,
  setPlatform,
  withFileLock,
  type MemoryEntry,
  type MemoryType,
  CONFIRMED_METADATA_KEY,
  confirmationLevel,
} from '@northkeep/core';
import { nodePlatform } from '@northkeep/platform-node';
import {
  auditAsCsv,
  auditAsJson,
  describeMasterKeyStore,
  keychainDeleteMasterKey,
  keychainSetMasterKey,
  masterKeyLockApplies,
  masterKeyStoreAvailable,
  notesOwnerRelease,
  notesOwnerView,
  readCallLog,
  resolveMasterKey,
  runNotesHook,
  startServer,
} from '@northkeep/mcp-server';
import { redact, restore, type Replacement } from '@northkeep/redact';
import { autoPushAfterWrite, trackSaves } from './autoPush.js';
import { createOllamaEmbedder } from '@northkeep/librarian';
import {
  addEndpoint,
  classifyEndpoint,
  createOpenAICompatibleProvider,
  getDefaultEndpoint,
  listEndpoints,
  removeEndpoint,
  setDefaultEndpoint,
} from '@northkeep/models';
import { cleanupConverse } from './cleanupConverse.js';
import { getPassphrase, promptLine } from './prompt.js';
import { PASTE_PROMPT, prepareImport, writeApproved, type ImportCmdOptions } from './importCmd.js';
import { modelsAdd, modelsInstall, modelsList } from './modelsCmd.js';
import {
  syncBilling,
  syncConfig,
  syncId,
  syncPull,
  syncPush,
  syncStatusCmd,
  syncSubscribe,
} from './syncCmd.js';
import {
  shareAddCmd,
  shareAutoCmd,
  shareCodeCmd,
  shareConflictsCmd,
  shareIdCmd,
  sharePushCmd,
  shareRemoveCmd,
  shareResolveCmd,
  shareServerCmd,
  shareStatusCmd,
  shareSyncCmd,
  type ShareDeps,
  type WithVault,
} from './shareCmd.js';
import { loadConnectorConfig, unshareScope } from '@northkeep/sync';
import {
  projectsCompactCmd,
  projectsDeleteCmd,
  projectsExportCmd,
  projectsImportCmd,
  projectsBoardCmd,
  projectsHistoryCmd,
  projectsRestoreCmd,
  projectsUpdateCmd,
  promptOnceRunner,
  type ExportCmdOptions,
  type MirrorDeps,
} from './projectsCmd.js';
import { collectScopes, connectCmd, connectStatusCmd, disconnectCmd } from './connectCmd.js';
import {
  contractInstallCmd,
  contractPrintCmd,
  contractStatusCmd,
  contractUninstallCmd,
} from './contractCmd.js';
import {
  reviewAccept,
  reviewForget,
  reviewKeep,
  reviewReject,
  reviewRejectRemaining,
  reviewRun,
  reviewShow,
} from './reviewCmd.js';
import { runLauncher } from './launcher.js';
import { projectsMcpConfirmCmd, projectsMilestonesCmd, projectsPassCmd } from './milestonesCmd.js';
import {
  pagesAcceptProposalCmd,
  pagesCompileCmd,
  pagesDismissProposalCmd,
  pagesListCmd,
  pagesProposalsCmd,
} from './pagesCmd.js';
import {
  hooksInstallCmd,
  hooksRunCmd,
  hooksStatusCmd,
  hooksUninstallCmd,
  orientCmd,
} from './hooksCmd.js';
import { captureCmd } from './captureCmd.js';
import { gardenerCmd } from './gardenerCmd.js';
import {
  brainApproveCmd,
  brainCreateCmd,
  brainInviteCmd,
  brainJoinCmd,
  brainListCmd,
  brainRevokeCmd,
  brainSyncCmd,
} from './brainCmd.js';

// Register the Node platform adapters (crypto/sqlite/storage) exactly once,
// before any vault or crypto operation runs (ADR 0018 platform seam).
setPlatform(nodePlatform());

const cliPackagePath = path.resolve(
  path.dirname(fs.realpathSync(fileURLToPath(import.meta.url))),
  '../package.json',
);
const cliVersion = (JSON.parse(fs.readFileSync(cliPackagePath, 'utf8')) as { version: string }).version;

const program = new Command();

program
  .name('northkeep')
  .description('NorthKeep: your AI memory, in a vault you own.')
  .version(cliVersion)
  .option('--vault <path>', 'vault file path', defaultVaultPath())
  // Bare `northkeep` (no subcommand) opens the branded launcher (M9a).
  .action(async () => {
    await runLauncher(vaultPathOpt());
  });

program
  .command('init')
  .description('Create a new encrypted vault')
  .action(async () => {
    const vaultPath = vaultPathOpt();
    if (fs.existsSync(vaultPath)) {
      fail(`A vault already exists at ${vaultPath}. Refusing to overwrite it.`);
    }
    const passphrase = await getPassphrase('Choose a passphrase (min 8 characters): ');
    if (passphrase.length < 8) {
      fail('Passphrase must be at least 8 characters.');
    }
    if (process.env.NORTHKEEP_PASSPHRASE === undefined) {
      const confirmed = await getPassphrase('Confirm passphrase: ');
      if (confirmed !== passphrase) fail('Passphrases do not match.');
    }
    const { secret, created } = ensureDeviceSecret();
    const vault = Vault.create({ path: vaultPath, passphrase, deviceSecret: secret });
    vault.close();
    console.log(`✓ Vault created at ${vaultPath}`);
    console.log(`✓ Device secret ${created ? 'generated' : 'already present'} at ${deviceSecretPath()}`);
    console.log('');
    console.log('⚠  BACK UP YOUR DEVICE SECRET NOW.');
    console.log(`   Copy ${deviceSecretPath()} somewhere safe (password manager, printed copy).`);
    console.log('   Opening this vault requires BOTH your passphrase AND that file.');
    console.log('   If you lose either one, your vault is unrecoverable, by design.');
  });

program
  .command('unlock')
  .description('Grant background access by parking the derived vault key in the macOS Keychain or the Linux secret store')
  .option('--allow-key-file', 'Linux with no keyring: keep the key in an unencrypted private file instead')
  .action(async (options: { allowKeyFile?: boolean }) => {
    const allowFile = options.allowKeyFile === true;
    if (!masterKeyStoreAvailable() && !(allowFile && describeMasterKeyStore().file_opt_in)) {
      fail(
        describeMasterKeyStore().file_opt_in
          ? 'No keyring is running, so background unlock is off. Start your keyring (gnome-keyring or KeePassXC) and run "northkeep unlock" again. ' +
              'Or, to keep the vault key in an unencrypted file only your account can read, run: northkeep unlock --allow-key-file'
          : 'Background unlock needs the macOS Keychain or, on Linux, the Secret Service. Use the NORTHKEEP_PASSPHRASE environment variable instead.',
      );
    }
    const vaultPath = vaultPathOpt();
    const passphrase = await getPassphrase('Passphrase: ');
    const header = Vault.readHeader(vaultPath);
    const key = deriveMasterKey(passphrase, loadDeviceSecret(), header.salt, header.kdf);
    try {
      // Verify against the real vault before storing anything (openWithKey
      // consumes the buffer it is given, so hand it a copy). Under the file
      // lock: opening can trigger a schema migration, which writes.
      await withFileLock(vaultPath, () => {
        Vault.openWithKey(vaultPath, Buffer.from(key)).close();
      });
      keychainSetMasterKey(key.toString('hex'), { allowFile });
    } finally {
      key.fill(0);
    }
    const store = describeMasterKeyStore();
    switch (store.backend) {
      case 'macos-keychain':
        console.log('✓ Vault unlocked for background access via your macOS Keychain.');
        console.log('  Claude Desktop (and this CLI) can now open the vault without a passphrase.');
        console.log('  Anyone using your logged-in Mac session has the same access, the same');
        console.log('  trust level as your saved browser passwords.');
        break;
      case 'secret-service':
        console.log('✓ Vault unlocked for background access via the Secret Service.');
        console.log('  Apps on this machine can now open the vault without a passphrase.');
        console.log('  Anyone using your logged-in session has the same access, the same');
        console.log('  trust level as your saved browser passwords.');
        break;
      case 'file':
        console.log('✓ Vault unlocked for background access.');
        console.warn(`⚠  ${store.warning ?? 'The vault key is stored in a private file.'}`);
        break;
      case 'none':
        fail('No vault key store is available.');
        break;
      default: {
        const unexpected: never = store.backend;
        fail(`No vault key store is available (${String(unexpected)}).`);
      }
    }
    console.log('  Revoke anytime: northkeep lock');
  });

program
  .command('lock')
  .description('Revoke background access (remove the stored vault key)')
  .action(() => {
    if (!masterKeyLockApplies()) {
      fail('No vault key store is in use on this system; nothing to lock.');
    }
    const outcome = keychainDeleteMasterKey();
    if (outcome === 'keyring-unreachable') {
      console.error(
        '⚠  The keyring is not running, so NorthKeep could not check it. If you unlocked while it was running, ' +
          'the vault key is still there. Start the keyring, then run "northkeep lock" again.',
      );
      process.exitCode = 1;
    } else {
      console.log(
        outcome === 'removed' ? '✓ Vault locked. Background access revoked.' : 'Vault was not unlocked.',
      );
    }
    if (process.env.NORTHKEEP_MASTER_KEY || process.env.NORTHKEEP_PASSPHRASE) {
      console.log(
        '⚠  NORTHKEEP_MASTER_KEY / NORTHKEEP_PASSPHRASE is set in this environment. ' +
          'Anything launched with those variables can still open the vault.',
      );
    }
  });

program
  .command('remember')
  .description('Store a memory in the vault. A working memory cannot be saved into a project scope; that row is the project document.')
  .argument('<content>', 'the memory, in natural language')
  .requiredOption('--type <type>', `memory type: ${MEMORY_TYPES.join(' | ')}`)
  .option('--scope <scope>', 'scope tag (personal, work, client:x, ...)', 'personal')
  .option('--source <source>', 'origin of this memory', 'cli')
  .option('--source-model <model>', 'model that produced this memory, if any')
  .option('--confidence <n>', 'confidence 0.0–1.0', parseConfidence, 1.0)
  .option('--confirmed', 'mark it as a fact you have checked, so it ranks first in search')
  .action(async (content: string, options: RememberOptions & { confirmed?: boolean }) => {
    const projectWorking = projectWorkingMemoryMessage(options.type, options.scope);
    if (projectWorking !== null) fail(projectWorking);
    await withVault(async (vault) => {
      const entry = vault.remember({
        content,
        type: options.type as MemoryType, // validated inside remember()
        scope: options.scope,
        source: options.source,
        sourceModel: options.sourceModel ?? null,
        confidence: options.confidence,
        metadata: options.confirmed === true ? { [CONFIRMED_METADATA_KEY]: { by: 'user', at: new Date().toISOString() } } : null,
      });
      vault.save();
      console.log(`✓ Remembered [${entry.type} / ${entry.scope}]${options.confirmed === true ? ' confirmed' : ''} ${entry.id}`);
    });
  });

program
  .command('confirm')
  .description('Mark a memory as a fact you have checked, so search ranks it above unchecked ones (full id or unique prefix)')
  .argument('<id>', 'memory id from "northkeep list" or "northkeep search"')
  .action(async (id: string) => {
    await withVault(async (vault) => {
      const entry = vault.confirmMemory(id);
      vault.save();
      console.log(`✓ Confirmed ${entry.id}`);
    });
  });

program
  .command('undo-answer')
  .description('Undo an answer an AI app reported and NorthKeep accepted: the retired memory comes back and the mark goes (ADR 0092)')
  .argument('<record>', 'answer record id, q_ and 16 hex, from "northkeep export"')
  .action(async (record: string) => {
    await withVault(async (vault) => {
      const undone = vault.undoAnswer(record.trim());
      vault.save();
      console.log(`✓ Undone ${undone.id}`);
    });
  });

program
  .command('unmark')
  .description('Remove the "confirmed in chat" mark an AI app\'s reported answer gave a memory; your own confirmations stay')
  .argument('<id>', 'memory id from "northkeep list"')
  .action(async (id: string) => {
    await withVault(async (vault) => {
      const entry = vault.removeMark(id.trim(), 'chat');
      vault.save();
      console.log(`✓ Unmarked; the memory is now ${entry.id}`);
    });
  });

program
  .command('mark-archive')
  .description('Mark old project paperwork saved as a memory so search skips it; it stays readable by id and in exports')
  .argument('<id>', 'memory id from "northkeep list"')
  .action(async (id: string) => {
    await withVault(async (vault) => {
      const entry = vault.markArchive(id);
      vault.save();
      console.log(`✓ Marked as archive ${entry.id}; search now skips it`);
    });
  });

program
  .command('forget')
  .description('Remove the content of a memory from the vault (full id or unique prefix); plaintext files outside the vault, such as a memory review report, keep their copy')
  .argument('<id>', 'memory id from "northkeep list"')
  .action(async (id: string) => {
    await withVault(async (vault) => {
      const tombstone = vault.forget(id, { actor: 'owner' });
      vault.save();
      console.log(`✓ Forgot ${tombstone.id} (content removed; deletion recorded ${tombstone.forgotten_at})`);
      console.log('  Note: the previous vault state remains in vault.nkv.bak until the next write.');
      console.log('  Files outside the vault, such as a memory review report, the projects mirror or an export, may still hold a copy.');
    });
  });

program
  .command('rescope')
  .description('Move a memory to a different scope (full id or unique prefix)')
  .argument('<id>', 'memory id from "northkeep list"')
  .argument('<scope>', 'new scope tag (personal, work, client:x, ...)')
  .action(async (id: string, scope: string) => {
    await withVault(async (vault) => {
      const moved = vault.rescope(id, scope);
      vault.save();
      console.log(`✓ [${moved.type}] memory is now in scope "${moved.scope}" (${moved.id})`);
      console.log('  The previous version is kept as history (superseded), so the chain stays intact.');
    });
  });

program
  .command('edit')
  .description('Edit a memory\'s content, scope, and/or type (full id or unique prefix)')
  .argument('<id>', 'memory id from "northkeep list"')
  .option('--content <text>', 'new content')
  .option('--scope <scope>', 'new scope tag')
  .option('--type <type>', `new type: ${MEMORY_TYPES.join(' | ')}`)
  .action(async (id: string, options: { content?: string; scope?: string; type?: string }) => {
    await withVault(async (vault) => {
      const patch: { content?: string; scope?: string; type?: MemoryType } = {};
      if (options.content !== undefined) patch.content = options.content;
      if (options.scope !== undefined) patch.scope = options.scope;
      if (options.type !== undefined) patch.type = options.type as MemoryType; // validated in editMemory
      const edited = vault.editMemory(id, patch, { actor: 'owner' });
      vault.save();
      console.log(`✓ Edited → [${edited.type} / ${edited.scope}] ${edited.id}`);
      console.log('  The previous version is kept as history (superseded), so the chain stays intact.');
    });
  });

program
  .command('list')
  .description('List memories with provenance')
  .option('--type <type>', 'filter by memory type')
  .option('--scope <scope>', 'filter by scope')
  .action(async (options: { type?: string; scope?: string }) => {
    await withVault(async (vault) => {
      const entries = vault.list({
        type: options.type as MemoryType | undefined,
        scope: options.scope,
      });
      if (entries.length === 0) {
        console.log('No memories found.');
        return;
      }
      for (const entry of entries) {
        printEntry(entry);
      }
      console.log(`${entries.length} memor${entries.length === 1 ? 'y' : 'ies'}.`);
      const chain = vault.verifyChain();
      console.log(chain.ok ? '✓ Provenance chain verified.' : `✗ CHAIN BROKEN: ${chain.error}`);
    });
  });

program
  .command('search')
  .description('Search memories by meaning (local embeddings), with keyword fallback')
  .argument('<query>', 'what to look for')
  .option('--type <type>', 'filter by memory type')
  .option('--scope <scope>', 'filter by scope')
  .option('--limit <n>', 'max results', (v) => parseInt(v, 10), 8)
  .action(async (queryStr: string, options: { type?: string; scope?: string; limit: number }) => {
    await withVault(async (vault) => {
      const r = await vault.searchWithSidecar(queryStr, {
        embedder: createOllamaEmbedder(),
        type: options.type as MemoryType | undefined,
        scope: options.scope,
        limit: options.limit,
        skipProjectPaperwork: true,
      });
      // Degrade loudly (invariant #6): say plainly when semantic wasn't available.
      console.log(
        r.mode === 'semantic'
          ? '✦ semantic search (ranked by meaning)'
          : `⚠ semantic unavailable, using keyword search (${r.reason}). Start Ollama + pull nomic-embed-text for meaning-based search.`,
      );
      if (r.results.length === 0) {
        console.log('No memories found.');
        return;
      }
      for (const s of r.results) printEntry(s.entry);
      console.log(`${r.results.length} result${r.results.length === 1 ? '' : 's'}.`);
    });
  });

program
  .command('export')
  .description('Export the vault as human-readable JSON per SPEC/memory-schema.md')
  .option('--out <file>', 'write to a file instead of stdout')
  .action(async (options: { out?: string }) => {
    await withVault(async (vault) => {
      const chain = vault.verifyChain();
      if (!chain.ok) fail(`Refusing to export a broken chain: ${chain.error}`);
      const json = JSON.stringify(vault.export(), null, 2);
      if (options.out) {
        fs.writeFileSync(path.resolve(options.out), `${json}\n`, { mode: 0o600 });
        console.error(`✓ Exported to ${options.out}`);
      } else {
        console.log(json);
      }
    });
  });

program
  .command('import')
  .description('Import memories from ChatGPT/Claude exports or a paste-prompt file')
  .argument('<source>', 'chatgpt | claude | paste | prompt')
  .argument('[file]', 'export ZIP / JSON / text file')
  .option('--scope <scope>', 'scope for imported memories', 'personal')
  .option('--yes', 'skip the review step and import everything', false)
  .option('--dry-run', 'extract and show candidates without writing anything', false)
  .option('--limit <n>', 'process at most N conversations', (v: string) => Number(v) || 0)
  .action(async (source: string, file: string | undefined, options: ImportCmdOptions) => {
    if (source === 'prompt') {
      console.log(PASTE_PROMPT);
      return;
    }
    // Phase 1: brief locked read to snapshot existing entries for dedupe.
    let existing: MemoryEntry[] = [];
    await withVault((vault) => {
      existing = vault.list({ includeForgotten: true });
    });
    // Phases 2–3: parse, extract (minutes), review (human time) — UNLOCKED.
    const outcome = await prepareImport(source, file, existing, options);
    if (outcome === null) return;
    // Phase 4: short locked write.
    await withVault((vault) => {
      const written = writeApproved(vault, outcome, options.scope);
      console.log(`✓ Imported ${written} memories into scope "${options.scope}".`);
      const chain = vault.verifyChain();
      console.log(chain.ok ? '✓ Provenance chain verified.' : `✗ CHAIN BROKEN: ${chain.error}`);
    });
    console.log('Inspect with: northkeep list   (remove any with: northkeep forget <id>)');
  });

program
  .command('redact')
  .description('Mask secrets (and optionally pseudonymize names) in text before you paste it into any AI')
  .argument('[text]', 'text to redact; omit to read stdin')
  .option('--tier <n>', '1 = known-prefix keys, cards, SSNs, emails, phones and similar identifiers; 2 = also pseudonymize names/orgs (needs Ollama); 3 = also every date to the year and listed names', '1')
  .option('--map <file>', 'write the restore map here (needed by "northkeep restore")')
  .action(async (text: string | undefined, options: { tier: string; map?: string }) => {
    const input = text ?? (await readStdin());
    if (!input.trim()) fail('Nothing to redact. Pass text or pipe it in.');
    // A tier that is not 1 to 3 is refused, never read as 1 (invariant 6).
    if (!['1', '2', '3'].includes(options.tier)) fail(`--tier ${options.tier} is not 1, 2 or 3.`);
    const tier = Number(options.tier) as 1 | 2 | 3;
    const result = await redact(input, { tier });
    if (result.tier2Degraded && tier === 3) {
      console.error('Warning: the local name model is unavailable. Tier 3 ran its built-in date and name lists only; names outside those lists were NOT masked.');
    } else if (result.tier2Degraded) {
      console.error('Warning: Tier 2 unavailable (no Ollama). Names were NOT pseudonymized, only Tier 1 identifiers masked.');
      console.error('   Start Ollama for name pseudonymization: ' + ollamaStartCommand(process.platform));
    }
    process.stdout.write(result.redacted + (result.redacted.endsWith('\n') ? '' : '\n'));
    if (options.map) {
      // ONLY restorable (Tier-2 pseudonym) entries go to the map. Tier-1 secrets
      // (SSN/card/API-key/JWT) are one-way and restore() never reads them, so
      // writing them would leak real plaintext secrets to disk for nothing
      // (code review 2026-07-21; never write secrets to files).
      const restorable = result.replacements.filter((r) => r.restorable);
      fs.writeFileSync(path.resolve(options.map), JSON.stringify(restorable, null, 2), { mode: 0o600 });
      console.error(`✓ Restore map written to ${options.map} (${restorable.length} pseudonyms, tier ${result.tierApplied}).`);
    } else if (result.replacements.some((r) => r.restorable)) {
      console.error('Tip: pass --map <file> to save the mapping so "northkeep restore" can put names back.');
    }
  });

program
  .command('restore')
  .description('Restore an AI response by putting real names back (reverses "northkeep redact --tier 2")')
  .argument('[text]', 'the AI response; omit to read stdin')
  .requiredOption('--map <file>', 'the restore map from "northkeep redact --map"')
  .action(async (text: string | undefined, options: { map: string }) => {
    const input = text ?? (await readStdin());
    let replacements: Replacement[];
    try {
      replacements = JSON.parse(fs.readFileSync(path.resolve(options.map), 'utf8')) as Replacement[];
    } catch {
      fail(`Could not read the restore map at ${options.map}.`);
    }
    process.stdout.write(restore(input, replacements!).replace(/\n?$/, '\n'));
  });

program
  .command('log')
  .description('Show the MCP call log (what AI apps asked of your vault, never content)')
  .option('-n, --count <n>', 'show the last N calls', '20')
  .action((options: { count: string }) => {
    const entries = readCallLog(Number(options.count) || 20);
    if (entries.length === 0) {
      console.log('No MCP calls logged yet.');
      return;
    }
    for (const entry of entries) {
      const status = entry.ok ? '✓' : entry.outcome === 'unknown' ? '?' : entry.outcome_label ? '…' : '✗';
      const params = Object.entries(entry.params)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(' ');
      const outcome = entry.ok
        ? entry.result_count !== undefined
          ? `${entry.result_count} result${entry.result_count === 1 ? '' : 's'}`
          : (entry.result_id?.slice(0, 8) ?? 'ok')
        : entry.outcome_label
          ? entry.outcome_label
          : entry.denied
            ? 'denied'
            : entry.outcome === 'unknown'
              ? 'outcome unknown (cancelled while running; it may still have completed)'
            : `error: ${entry.error}`;
      console.log(`${status} ${entry.ts}  ${entry.tool}  ${params}  → ${outcome}`);
      if (entry.result_ids && entry.result_ids.length > 0) {
        console.log(`    disclosed: ${entry.result_ids.map((id) => id.slice(0, 8)).join(' ')}`);
      }
      if (entry.tool_call) {
        const t = entry.tool_call;
        console.log(
          `    ${t.name}${t.domain !== undefined ? ` ${t.domain}` : ''} · ${t.decision}` +
            (t.scope !== undefined && t.scope !== 'once' ? ` (${t.scope})` : '') +
            (t.url_hash !== undefined ? ` · url#${t.url_hash.slice(0, 12)}` : '') +
            ` · args#${t.args_hash.slice(0, 12)} (${t.arg_chars} chars)` +
            (t.result_bytes !== undefined ? ` · ${t.result_bytes} B` : '') +
            (t.outcome === 'unknown' ? ' · outcome unknown (cancelled while running)' : ''),
        );
        // Screen flags get their own line — an exfil block should not be
        // easy to miss when auditing (content-free descriptors only).
        if (t.screen !== undefined && t.screen.length > 0) {
          console.log(`      ⚠ screened: ${t.screen.join('  ')}`);
        }
      }
    }
  });

program
  .command('audit')
  .description('Export the audit trail: who asked what of your vault, under which scope grant')
  .option('--format <fmt>', 'csv | json', 'csv')
  .option('--out <file>', 'write to a file instead of stdout')
  .option('-n, --count <n>', 'only the last N calls', (v: string) => Number(v) || undefined)
  .action((options: { format: string; out?: string; count?: number }) => {
    const output =
      options.format === 'json'
        ? JSON.stringify(auditAsJson(options.count), null, 2) + '\n'
        : auditAsCsv(options.count);
    if (options.out) {
      fs.writeFileSync(path.resolve(options.out), output, { mode: 0o600 });
      console.error(`✓ Audit exported to ${options.out} (${options.format}).`);
    } else {
      process.stdout.write(output);
    }
  });

program
  .command('scopes')
  .description('List the scopes in your vault, and what this session is granted')
  .action(async () => {
    await withVault((vault) => {
      const scopes = vault.scopes();
      console.log(scopes.length ? `Scopes in vault: ${scopes.join(', ')}` : 'No scopes yet.');
      const granted = process.env.NORTHKEEP_SCOPES;
      console.log(
        granted
          ? `This session is GRANTED: ${granted}`
          : 'This session has FULL access (you are the vault owner).',
      );
    });
  });

program
  .command('notes')
  .description('Notes and claims between AI apps on this machine: show them, release a stuck claim, or feed a Claude Code, Codex or Cursor hook')
  .requiredOption('--project <slug>', 'project slug')
  .option('--release <claim-id>', 'release any claim, such as one whose app is gone')
  .option('--hook', 'hook mode for Claude Code, Codex or Cursor: reads the hook input on stdin, prints context or nothing, never prompts')
  .option('--host <name>', 'hook mode: the app this hook runs in: claude-code, codex or cursor', 'claude-code')
  .option('--min-interval <seconds>', 'hook mode: skip if notes were shown this many seconds ago')
  .action(async (opts: { project: string; release?: string; hook?: boolean; host: string; minInterval?: string }) => {
    const vaultPath = vaultPathOpt();
    if (opts.hook) {
      let stdin = '';
      try { stdin = fs.readFileSync(0, 'utf8'); } catch { /* no input: print nothing */ }
      const interval = opts.minInterval === undefined ? undefined : Number(opts.minInterval);
      const out = runNotesHook({
        vaultPath, project: opts.project, host: opts.host, stdin,
        ...(interval !== undefined && Number.isFinite(interval) && interval > 0 ? { minIntervalSeconds: interval } : {}),
      });
      if (out) process.stdout.write(`${out}\n`);
      return;
    }
    const resolved = resolveMasterKey(vaultPath);
    if (resolved === null) {
      console.error('Notes need background access. Run "northkeep unlock" first.');
      process.exitCode = 1;
      return;
    }
    try {
      // Prove the key against the vault before reading the notes file.
      Vault.openWithKey(vaultPath, Buffer.from(resolved.key)).close();
      console.log(opts.release
        ? notesOwnerRelease(vaultPath, opts.project, opts.release, resolved.key)
        : notesOwnerView(vaultPath, opts.project, resolved.key));
    } finally {
      memzero(resolved.key);
    }
  });

const providers = program
  .command('providers')
  .description(process.platform === 'darwin'
    ? 'Manage model endpoints for memory review (base URL + model + optional Keychain key)'
    : 'Manage model endpoints for memory review (base URL + model)');

providers
  .command('list', { isDefault: true })
  .description('List configured endpoints with their privacy badges')
  .action(() => {
    const endpoints = listEndpoints();
    if (endpoints.length === 0) {
      console.log('No endpoints configured yet. Add one:');
      console.log('  northkeep providers add --label "Local" --base-url http://127.0.0.1:11434 --model llama3.2:3b');
      return;
    }
    const defaultId = getDefaultEndpoint()?.id;
    for (const ep of endpoints) {
      const { tier } = classifyEndpoint(ep.baseUrl);
      const badge = tier === 'private' ? '\x1b[32mprivate\x1b[0m' : '\x1b[33mbounded\x1b[0m';
      console.log(
        `${ep.id === defaultId ? '*' : ' '} ${ep.id}  ${ep.label}  ${ep.baseUrl}  ${ep.model}  [${badge}]${ep.hasKey ? '  key: stored' : ''}`,
      );
    }
    console.log('\n(* = default. Set with: northkeep providers default <id>)');
  });

providers
  .command('add')
  .description(process.platform === 'darwin'
    ? 'Add an endpoint. Any OpenAI-compatible runtime or API works; keys go to the macOS Keychain.'
    : 'Add an endpoint. Any OpenAI-compatible runtime or API works. API keys are not saved on this computer.')
  .requiredOption('--label <label>', 'a name you will recognize')
  .requiredOption('--base-url <url>', 'e.g. http://127.0.0.1:11434 or https://api.deepseek.com')
  .option('--model <model>', 'model id; omit to list what the endpoint offers')
  .option('--kind <kind>', 'openai-compatible | anthropic', 'openai-compatible')
  .option('--api-key-stdin', 'read an API key from stdin (never from an argument, which lands in shell history)', false)
  .action(async (options: { label: string; baseUrl: string; model?: string; kind: string; apiKeyStdin: boolean }) => {
    if (options.kind !== 'openai-compatible' && options.kind !== 'anthropic') {
      fail('kind must be openai-compatible or anthropic.');
    }
    if (!options.model) {
      const probe = createOpenAICompatibleProvider({ baseUrl: options.baseUrl });
      try {
        const models = await probe.listModels();
        console.log('Models offered by that endpoint:');
        for (const id of models) console.log(`  ${id}`);
        console.log('\nRe-run with --model <id> to add it.');
      } catch {
        fail('Could not list models from that endpoint. Is it running? Pass --model explicitly if you know it.');
      }
      return;
    }
    let apiKey: string | undefined;
    if (options.apiKeyStdin) {
      apiKey = (await readStdin()).trim();
      if (!apiKey) fail('No API key on stdin. Pipe it in: echo "$KEY" | northkeep providers add --api-key-stdin ...');
    }
    const endpoint = addEndpoint({
      label: options.label,
      baseUrl: options.baseUrl,
      model: options.model,
      kind: options.kind as 'openai-compatible' | 'anthropic',
      ...(apiKey ? { apiKey } : {}),
    });
    const { tier, reason } = classifyEndpoint(endpoint.baseUrl);
    console.log(`✓ Added ${endpoint.id}: ${endpoint.label} (${endpoint.model})`);
    console.log(`  Privacy: ${tier} (${reason})${endpoint.hasKey ? ' · key stored in Keychain' : ''}`);
  });

providers
  .command('remove')
  .description(process.platform === 'darwin'
    ? 'Remove an endpoint (and its Keychain key, if any)'
    : 'Remove an endpoint')
  .argument('<id>', 'endpoint id from "northkeep providers list"')
  .action((id: string) => {
    if (!removeEndpoint(id)) fail(`No endpoint "${id}".`);
    console.log(`✓ Removed ${id}.`);
  });

providers
  .command('default')
  .description('Set the default endpoint for memory review')
  .argument('<id>', 'endpoint id')
  .action((id: string) => {
    setDefaultEndpoint(id);
    console.log(`✓ Default endpoint: ${id}`);
  });

program
  .command('cleanup-converse')
  .description('Remove retired Converse tokens and config files while keeping configured model endpoints')
  .action(() => {
    const res = cleanupConverse();
    console.log(
      `✓ Legacy Converse cleanup complete: removed ${res.removedFiles.length} config file(s), ` +
        `${res.braveKeyDeleted ? 'checked brave-search key, ' : 'skipped Keychain, '}` +
        `removed ${res.oauthItemsDeleted.length} remote OAuth Keychain item(s).`,
    );
    console.log('  Model endpoints in providers.json and model API keys were preserved.');
    if (res.remoteServerIds.length > 0) {
      console.log(
        `  Reminder: revoke standing OAuth grants directly at your remote provider(s) (${res.remoteServerIds.join(', ')}).`,
      );
    }
  });

const models = program
  .command('models')
  .description('Connect and install AI models: guided hosted setup and 1-click local install');

models
  .command('list', { isDefault: true })
  .description('List your connected models, their cost, and local-AI status')
  .action(async () => {
    await modelsList();
  });

models
  .command('add')
  .description(process.platform === 'darwin'
    ? 'Guided setup: pick a provider, paste a key (stored in your Keychain), pick a model'
    : 'Guided setup: pick a provider, paste a key (API keys are not saved on this computer), pick a model')
  .action(async () => {
    await modelsAdd();
  });

models
  .command('install')
  .description('Install a local model on ' + devicePhrase(process.platform) + ' (hardware-matched by default), via Ollama')
  .argument('[tag]', 'Ollama model tag, e.g. llama3.2:3b (omit to use the recommended one)')
  .action(async (tag: string | undefined) => {
    await modelsInstall(tag);
  });

const sync = program
  .command('sync')
  .description('Sync your encrypted vault across machines (the server only ever sees ciphertext)');

sync
  .command('config')
  .description('Point at a sync server (https, or loopback for testing)')
  .requiredOption('--server <url>', 'sync server base URL, e.g. https://your-sync.vercel.app')
  .action(async (options: { server: string }) => {
    await syncConfig(options.server, fail);
  });

sync
  .command('push')
  .description('Upload your vault to the sync server (encrypted; conflict-safe)')
  .action(async () => {
    await syncPush(vaultPathOpt(), fail);
  });

sync
  .command('pull')
  .description('Download the vault from the sync server; shows what would be removed or brought back and asks first')
  .option('--yes', 'pull without asking even when this device would lose something (it stays in vault.nkv.bak only until the next save)')
  .action(async (options: { yes?: boolean }) => {
    await syncPull(vaultPathOpt(), options, fail, askOnTerminal);
  });

sync
  .command('status', { isDefault: true })
  .description('Show whether your vault is in sync, ahead, or behind')
  .action(async () => {
    await syncStatusCmd(vaultPathOpt(), fail);
  });

sync
  .command('subscribe')
  .description('Start a $10/month subscription to sync on a hosted server (Stripe checkout)')
  .action(async () => {
    await syncSubscribe(fail);
  });

sync
  .command('billing')
  .description('Manage your subscription: update card or cancel (Stripe billing portal)')
  .action(async () => {
    await syncBilling(fail);
  });

sync
  .command('id')
  .description('Show your sync id (a second machine needs the same device.secret)')
  .action(() => {
    syncId(fail);
  });

const projects = program
  .command('projects')
  .description('Work with project documents stored in your vault');

projects
  .command('compact')
  .description('Free the space old project revisions take up, keeping the newest few and any a handoff receipt still needs')
  .option('--project <slug>', 'compact one project instead of all of them')
  .option('--keep <n>', 'how many old revisions to keep per project (default 5)')
  .option('--yes', 'actually compact; without it this is a preview')
  .action(async (options: { project?: string; keep?: string; yes?: boolean }) => {
    await projectsCompactCmd(options, withVault, fail);
  });

projects
  .command('update')
  .description('Create a project document, or change sections of an existing one')
  .argument('<slug>', 'project slug: lowercase letters, digits and hyphens')
  .option('--title <text>', 'display title')
  .option('--what-why <text>', 'the What & Why section')
  .option('--status <text>', 'the Current Status section')
  .option('--next-actions <text>', 'the Next Actions section')
  .option('--open-questions <text>', 'the Open Questions section')
  .option('--decision <text>', 'add a dated Decisions entry')
  .option('--log <text>', 'add a dated Log entry')
  .action(async (slug: string, options: { title?: string; whatWhy?: string; status?: string; nextActions?: string; openQuestions?: string; decision?: string; log?: string }) => {
    await projectsUpdateCmd(slug, options, withVault, fail);
  });

projects
  .command('history')
  .description('List the earlier versions of a project document that can be restored')
  .argument('<slug>', 'project slug')
  .action(async (slug: string) => {
    await projectsHistoryCmd(slug, withVault, fail);
  });

projects
  .command('restore')
  .description('Make an earlier version of a project document the current one again (a preview unless --yes)')
  .argument('<slug>', 'project slug')
  .argument('<revision>', 'the version id from "northkeep projects history"')
  .option('--yes', 'actually restore; without it this is a preview')
  .option('--expected-revision <id>', 'refuse unless this is still the current version')
  .action(async (slug: string, revision: string, options: { yes?: boolean; expectedRevision?: string }) => {
    await projectsRestoreCmd(slug, revision, options, withVault, fail);
  });

projects
  .command('board')
  .description('Show what needs you: stale projects, dated items, open sessions, drafts and projects that need repair (read only)')
  .option('--stale-days <n>', 'days without activity before a project counts as stale (default 14)')
  .option('--json', 'print the board as JSON')
  .action(async (options: { staleDays?: string; json?: boolean }) => {
    await projectsBoardCmd(options, withVault, fail);
  });

projects
  .command('milestones')
  .description("Show a project's milestones and their acceptance tests (read only)")
  .argument('<slug>', 'project slug')
  .action(async (slug: string) => {
    await projectsMilestonesCmd(slug, withVault, fail);
  });

projects
  .command('pass')
  .description('Confirm that a milestone passed its acceptance test. You type yes in a terminal; there is no flag that skips it')
  .argument('<slug>', 'project slug')
  .argument('<id>', 'the milestone id, such as M2, from "northkeep projects milestones"')
  .action(async (slug: string, id: string) => {
    // One key for the read and the write, so the passphrase is asked once.
    const { deps, opened } = mirrorDeps();
    const vaultPath = vaultPathOpt();
    const once: WithVault = async (fn) => (await deps.vaultRunner())(fn);
    try {
      const { saved } = await trackSaves(vaultPath, () =>
        projectsPassCmd(slug, id, { withVault: once, fail, isTTY: () => process.stdin.isTTY === true, ask: promptLine }),
      );
      await autoPushAfterWrite({ vaultPath, masterKey: opened()?.keyForPush ?? null, saved });
    } finally {
      opened()?.dispose();
      opened()?.keyForPush?.fill(0);
    }
  });

projects
  .command('mcp-confirm')
  .description('Allow or disallow connected local AI apps from confirming milestones via MCP (on, off, or status)')
  .argument('<mode>', 'on, off, or status')
  .action(async (mode: string) => {
    const { deps, opened } = mirrorDeps();
    const vaultPath = vaultPathOpt();
    const once: WithVault = async (fn) => (await deps.vaultRunner())(fn);
    try {
      const { saved } = await trackSaves(vaultPath, () =>
        projectsMcpConfirmCmd(mode, { withVault: once, fail, isTTY: () => process.stdin.isTTY === true, ask: promptLine }),
      );
      await autoPushAfterWrite({ vaultPath, masterKey: opened()?.keyForPush ?? null, saved });
    } finally {
      opened()?.dispose();
      opened()?.keyForPush?.fill(0);
    }
  });

/** launchd needs the real script, not the npm bin symlink. */
function cliEntryPath(): string {
  const entry = process.argv[1] ?? '';
  try {
    return fs.realpathSync(entry);
  } catch {
    return entry;
  }
}

/** One key per command, so neither the export lock nor import waits on repeated prompts. */
function mirrorDeps(): { deps: MirrorDeps; opened: () => Awaited<ReturnType<typeof promptOnceRunner>> | null } {
  let opened: Awaited<ReturnType<typeof promptOnceRunner>> | null = null;
  const deps: MirrorDeps = {
    home: northkeepHome(),
    vaultPath: vaultPathOpt(),
    vaultRunner: async () => (opened ??= await promptOnceRunner(vaultPathOpt(), getPassphrase)).runner,
    // Test only: NORTHKEEP_LAUNCH_AGENTS_DIR keeps a test's plist out of ~/Library/LaunchAgents.
    schedule: { cliEntry: cliEntryPath(), ...(process.env.NORTHKEEP_LAUNCH_AGENTS_DIR ? { plistDir: process.env.NORTHKEEP_LAUNCH_AGENTS_DIR } : {}) },
  };
  return { deps, opened: () => opened };
}

projects
  .command('export')
  .description('Write every project document into a local git folder NorthKeep owns, and commit it (never pushes)')
  .option('--repo <path>', 'the mirror folder: an empty folder after git init (first run only; recorded)')
  .option('--verify', 'compare the mirror with the vault without changing anything')
  .option('--status', 'show the last export, projects changed since, refusals and remotes')
  .option('--schedule <when>', 'export on a schedule with launchd: hourly, daily or off')
  .option('--at <HH:MM>', 'with --schedule daily: the local time to run (default 03:00)')
  .option('--json', 'print the raw result as JSON')
  .addOption(new Option('--scheduled', 'run by the launchd job; never prompts').hideHelp())
  // Test only, with NORTHKEEP_LAUNCH_AGENTS_DIR: --schedule writes the plist but never runs launchctl.
  .addOption(new Option('--skip-launchctl', 'test only: do not load or unload the launchd job').hideHelp())
  .action(async (options: ExportCmdOptions) => {
    const { deps, opened } = mirrorDeps();
    try {
      process.exitCode = await projectsExportCmd(options, deps);
    } finally {
      opened()?.dispose();
      opened()?.keyForPush?.fill(0);
    }
  });

projects
  .command('delete')
  .description('Forget every entry in a project: its document, log archives and other notes in its scope')
  .argument('<slug>', 'project slug')
  .option('--yes', 'delete without asking (scripting)')
  .action(async (slug: string, options: { yes?: boolean }) => {
    const yes = options.yes === true || process.env.NORTHKEEP_ASSUME_YES === '1';
    // One key for the count and the delete, so the passphrase is asked once.
    const { deps, opened } = mirrorDeps();
    const vaultPath = vaultPathOpt();
    const once: WithVault = async (fn) => (await deps.vaultRunner())(fn);
    try {
      const { saved } = await trackSaves(vaultPath, () =>
        projectsDeleteCmd(slug, { yes }, { withVault: once, fail, ask: askOnTerminal, unshare: unshareOnConnector }),
      );
      // ADR 0044: a command that saved pushes once, when its key came without a prompt.
      await autoPushAfterWrite({ vaultPath, masterKey: opened()?.keyForPush ?? null, saved });
    } finally {
      opened()?.dispose();
      opened()?.keyForPush?.fill(0);
    }
  });

projects
  .command('import')
  .description('Bring a folder of Markdown project files into the vault (a dry run unless --write)')
  .requiredOption('--from <dir>', 'folder holding <slug>.md files; read only, never changed')
  .option('--write', 'import; without it this only reports what would happen')
  .option('--json', 'print the raw result as JSON')
  .action(async (options: { from: string; write?: boolean; json?: boolean }) => {
    const { deps, opened } = mirrorDeps();
    const vaultPath = vaultPathOpt();
    try {
      const { result, saved } = await trackSaves(vaultPath, () => projectsImportCmd(options, deps));
      process.exitCode = result;
      // ADR 0044: a command that saved pushes once, when its key came without a prompt.
      await autoPushAfterWrite({ vaultPath, masterKey: opened()?.keyForPush ?? null, saved });
    } finally {
      opened()?.dispose();
      opened()?.keyForPush?.fill(0);
    }
  });

const pages = program
  .command('pages')
  .description('List and compile Living Pages stored in your vault (ADR 0101)');

pages
  .command('list')
  .description('List Living Pages in the vault')
  .option('--scope <scope>', 'filter to one collection scope')
  .option('--kind <kind>', 'filter by kind: me, person, org, property, topic')
  .option('--stale', 'only show dirty Living Pages needing recompilation')
  .option('--json', 'print the raw result as JSON')
  .action(async (options: { scope?: string; kind?: string; stale?: boolean; json?: boolean }) => {
    await pagesListCmd(options, withVault, fail);
  });

pages
  .command('compile')
  .description('Compile or refresh Living Pages from Layer-1 memories via local Ollama')
  .argument('[page]', 'Living Page key (e.g., me, person:riley)')
  .option('--scope <scope>', 'collection scope (default: personal when creating)')
  .option('--all', 'compile all dirty Living Pages across collections')
  .option('--model <model>', 'override Ollama model')
  .option('--json', 'print the raw result as JSON')
  .action(async (page: string | undefined, options: { scope?: string; all?: boolean; model?: string; json?: boolean }) => {
    await pagesCompileCmd(page, options, withVault, fail);
  });

pages
  .command('proposals')
  .description('List pending Living Page refresh proposals staged by connected AI agents')
  .option('--scope <scope>', 'filter to one collection scope')
  .option('--key <key>', 'filter to one Living Page key')
  .option('--json', 'print the raw result as JSON')
  .action(async (options: { scope?: string; key?: string; json?: boolean }) => {
    await pagesProposalsCmd(options, withVault);
  });

pages
  .command('accept <proposal-id>')
  .description('Accept and apply a pending Living Page refresh proposal')
  .option('--json', 'print the raw result as JSON')
  .action(async (proposalId: string, options: { json?: boolean }) => {
    await pagesAcceptProposalCmd(proposalId, options, withVault, fail);
  });

pages
  .command('dismiss <proposal-id>')
  .description('Dismiss a pending Living Page refresh proposal without changing the live page')
  .option('--json', 'print the raw result as JSON')
  .action(async (proposalId: string, options: { json?: boolean }) => {
    await pagesDismissProposalCmd(proposalId, options, withVault, fail);
  });

program
  .command('orient')
  .description('Show repo-aware project context, Living Pages, and Gardener highlights')
  .option('--repo <dir>', 'repository directory for project matching (default: current directory)')
  .option('--project <slug>', 'explicit project slug')
  .option('--intent <text>', 'session goal to match against Living Pages')
  .option('--budget <tokens>', 'approximate token budget (400-8000, default: 2400)')
  .option('--inbox', 'include unreviewed inbox previews')
  .option('--json', 'print the raw result as JSON')
  .action(async (options: { repo?: string; project?: string; intent?: string; budget?: string; inbox?: boolean; json?: boolean }) => {
    await orientCmd(options, withVault, fail);
  });

program
  .command('capture')
  .description('Capture a local file or note into the unsharable inbox scope (ADR 0102)')
  .argument('[file]', 'optional local text or PDF file to extract')
  .option('--text <text>', 'note text to capture')
  .option('--due <iso>', 'due date (ISO-8601)')
  .option('--expires <iso>', 'expiration date (ISO-8601)')
  .option('--review-after <iso>', 'review-after date (ISO-8601)')
  .option('--type <type>', 'memory type (default: working)')
  .option('--json', 'print the raw result as JSON')
  .action(async (file: string | undefined, options: { text?: string; due?: string; expires?: string; reviewAfter?: string; type?: string; json?: boolean }) => {
    await captureCmd(file, options, withVault, fail);
  });

program
  .command('gardener')
  .description('Read-only maintenance brief: due items, stale projects, open sessions, inbox, questions (ADR 0102)')
  .option('--days <n>', 'lookahead window in days (default: 14)')
  .option('--stale-days <n>', 'days before active projects count as stale (default: 14)')
  .option('--inbox', 'include unreviewed inbox previews')
  .option('--json', 'print the raw result as JSON')
  .action(async (options: { days?: string; staleDays?: string; inbox?: boolean; json?: boolean }) => {
    await gardenerCmd(options, withVault, fail);
  });

program
  .command('brief')
  .description('Alias for northkeep gardener')
  .option('--days <n>', 'lookahead window in days (default: 14)')
  .option('--stale-days <n>', 'days before active projects count as stale (default: 14)')
  .option('--inbox', 'include unreviewed inbox previews')
  .option('--json', 'print the raw result as JSON')
  .action(async (options: { days?: string; staleDays?: string; inbox?: boolean; json?: boolean }) => {
    await gardenerCmd(options, withVault, fail);
  });

const brain = program
  .command('brain')
  .description('Manage E2E encrypted Shared Brains across collaborators (ADR 0103)');

brain
  .command('create <local-scope>')
  .description('Create an owner-managed E2E encrypted Shared Brain bound to a local scope')
  .option('--json', 'print the raw result as JSON')
  .action(async (localScope: string, options: { json?: boolean }) => {
    await brainCreateCmd(localScope, options, withVault, fail);
  });

brain
  .command('list')
  .description('List configured Shared Brains in this vault')
  .option('--json', 'print the raw result as JSON')
  .action(async (options: { json?: boolean }) => {
    await brainListCmd(options, withVault);
  });

brain
  .command('invite <brain-id>')
  .description('Start a SAS pairing invite for a Shared Brain collaborator')
  .option('--json', 'print the raw result as JSON')
  .action(async (brainId: string, options: { json?: boolean }) => {
    await brainInviteCmd(brainId, options, withVault, fail);
  });

brain
  .command('approve <brain-id> <pairing-id>')
  .description('Verify SAS and add a responding collaborator to a Shared Brain')
  .option('--json', 'print the raw result as JSON')
  .action(async (brainId: string, pairingId: string, options: { json?: boolean }) => {
    await brainApproveCmd(brainId, pairingId, options, withVault, fail);
  });

brain
  .command('join <brain-id> <pairing-id> <local-scope>')
  .description('Respond to a pairing invite or complete joining an approved Shared Brain')
  .option('--owner-pk <pk>', 'pinned base64 owner Ed25519 public key')
  .option('--scope-id <id>', 'Shared Brain scope_id if distinct from brain_id')
  .option('--complete', 'complete join after the owner approves and wraps epoch key')
  .option('--json', 'print the raw result as JSON')
  .action(async (brainId: string, pairingId: string, localScope: string, options: { ownerPk?: string; scopeId?: string; complete?: boolean; json?: boolean }) => {
    await brainJoinCmd(brainId, pairingId, localScope, options, withVault, fail);
  });

brain
  .command('revoke <brain-id> <member-id>')
  .description('Revoke a Shared Brain collaborator and rotate to a fresh epoch key')
  .option('--json', 'print the raw result as JSON')
  .action(async (brainId: string, memberId: string, options: { json?: boolean }) => {
    await brainRevokeCmd(brainId, memberId, options, withVault, fail);
  });

brain
  .command('sync <brain-id>')
  .description('Pull owner-signed control updates and bidirectional ops for a Shared Brain')
  .option('--json', 'print the raw result as JSON')
  .action(async (brainId: string, options: { json?: boolean }) => {
    await brainSyncCmd(brainId, options, withVault, fail);
  });

const share = program
  .command('share')
  .description('Share specific scopes with the hosted connector so your cloud AI apps (Claude, ChatGPT) can read them');

share
  .command('server <url>')
  .description('Set the connector server URL (https, or loopback for testing)')
  .action((url: string) => shareServerCmd(url, fail));

share
  .command('add <scope>')
  .description('Mark a scope Shared (stored encrypted on the connector, no key in its database to read it), then push it; private scopes are never shared')
  .option('--yes', 'skip the confirmation prompt (scripting)')
  .action(async (scope: string, options: { yes?: boolean }) => {
    await withShareDeps((deps) => shareAddCmd(scope, options, deps, fail));
  });

share
  .command('remove <scope>')
  .description('Unshare a scope: delete all its memories from the connector server')
  .action(async (scope: string) => {
    await shareRemoveCmd(scope, withVault, fail);
  });

share
  .command('status', { isDefault: true })
  .description('Show the connector server, which scopes are shared, and their counts')
  .action(async () => {
    await shareStatusCmd(withVault);
  });

share
  .command('id')
  .description('Print your connector account id (the hash a connector operator adds to a free/comp allowlist)')
  .action(() => {
    shareIdCmd(fail);
  });

share
  .command('push')
  .description('Re-push your shared scopes to the connector server (syncs the vault first when this device is ahead)')
  .option('--reset-order', 'tell Cloud Connect to take this device as the newest copy (after your sync server was reset)')
  .action(async (options: { resetOrder?: boolean }) => {
    await withShareDeps((deps) => sharePushCmd(options, deps, fail));
  });

share
  .command('code')
  .description('Get a pairing code to connect an AI app to your shared memories')
  .action(async () => {
    await shareCodeCmd(fail);
  });

share
  .command('sync')
  .description('Show what your AI apps changed, ask before replacing or forgetting anything, apply it, then re-push')
  .option('--yes', 'apply project replacements, memory replacements and forgets without asking (scripting)')
  .action(async (options: { yes?: boolean }) => {
    await withShareDeps((deps) => shareSyncCmd(options, deps, fail));
  });

share
  .command('conflicts')
  .description('List cloud project or Living Page versions that were not applied because this device changed too')
  .option('--show <slug>', "show this device's version and the cloud version side by side")
  .option('--scope <scope>', 'scope name when showing a Living Page conflict')
  .action(async (options: { show?: string; scope?: string }) => {
    await withShareDeps((deps) => shareConflictsCmd(options, deps, fail));
  });

share
  .command('resolve')
  .description('Settle a conflict: take the cloud version, or keep this one (the cloud text is saved as a memory)')
  .argument('<slug>', 'project slug or Living Page key')
  .option('--scope <scope>', 'scope name when resolving a Living Page conflict')
  .option('--take-theirs', 'make the cloud version current; this version stays in history')
  .option('--keep-mine', 'keep this version; save the cloud text as a memory in the project or scope')
  .option('--id <server-id>', 'which cloud version, when several are waiting')
  .option('--expected-revision <id>', 'with --take-theirs: refuse unless ' + devicePhrase(process.platform) + "'s version is still this one (from share conflicts --show)")
  .action(async (slug: string, options: { takeTheirs?: boolean; keepMine?: boolean; id?: string; expectedRevision?: string; scope?: string }) => {
    await withShareDeps((deps) => shareResolveCmd(slug, options, deps, fail));
  });

share
  .command('auto')
  .description('Turn automatic updates to Cloud Connect on or off on this device, or show the setting')
  .argument('[setting]', 'on or off')
  .action((setting: string | undefined) => {
    shareAutoCmd(setting, fail);
  });

const connectGroup = program
  .command('connect')
  .description('Connect an AI app to your NorthKeep memory over MCP (Claude Desktop, Claude Code, ChatGPT, Cursor)');

connectGroup
  .command('claude-desktop')
  .description('Register NorthKeep as an MCP server in Claude Desktop')
  .option('--scope <scope>', 'limit disclosure to these scopes (repeatable or comma-separated; omit for full access)', collectScopes, [])
  .action((options: { scope: string[] }) => connectCmd('claude-desktop', options, fail));

connectGroup
  .command('claude-code')
  .description('Register NorthKeep as an MCP server in Claude Code (via the claude CLI)')
  .option('--scope <scope>', 'limit disclosure to these scopes (repeatable or comma-separated; omit for full access)', collectScopes, [])
  .action((options: { scope: string[] }) => connectCmd('claude-code', options, fail));

connectGroup
  .command('chatgpt')
  .description('Register NorthKeep as an MCP server in ChatGPT (via ~/.codex/config.toml)')
  .option('--scope <scope>', 'limit disclosure to these scopes (repeatable or comma-separated; omit for full access)', collectScopes, [])
  .action((options: { scope: string[] }) => connectCmd('chatgpt', options, fail));

connectGroup
  .command('cursor')
  .description('Register NorthKeep as an MCP server in Cursor (via ~/.cursor/mcp.json)')
  .option('--scope <scope>', 'limit disclosure to these scopes (repeatable or comma-separated; omit for full access)', collectScopes, [])
  .action((options: { scope: string[] }) => connectCmd('cursor', options, fail));

connectGroup
  .command('status', { isDefault: true })
  .description('Show which AI apps are connected to your vault')
  .action(() => connectStatusCmd());

const disconnectGroup = program
  .command('disconnect')
  .description('Remove NorthKeep from an AI app (leaves every other setting untouched)');

disconnectGroup
  .command('claude-desktop')
  .description('Remove NorthKeep from Claude Desktop')
  .action(() => disconnectCmd('claude-desktop', fail));

disconnectGroup
  .command('claude-code')
  .description('Remove NorthKeep from Claude Code')
  .action(() => disconnectCmd('claude-code', fail));

disconnectGroup
  .command('chatgpt')
  .description('Remove NorthKeep from ChatGPT (~/.codex/config.toml)')
  .action(() => disconnectCmd('chatgpt', fail));

disconnectGroup
  .command('cursor')
  .description('Remove NorthKeep from Cursor (~/.cursor/mcp.json)')
  .action(() => disconnectCmd('cursor', fail));

const contractGroup = program
  .command('contract')
  .description('Install the standing project instruction into Claude Code, Codex, or a Cursor project');

contractGroup
  .command('install')
  .description('Install the session contract (claude, codex, all, or cursor --project <dir>)')
  .argument('<target>', 'claude | codex | cursor | all')
  .option('--project <dir>', 'project directory (required for cursor)')
  .action((target: string, options: { project?: string }) =>
    contractInstallCmd(target, options, fail),
  );

contractGroup
  .command('uninstall')
  .description('Remove the session contract (claude, codex, or cursor --project <dir>)')
  .argument('<target>', 'claude | codex | cursor')
  .option('--project <dir>', 'project directory (required for cursor)')
  .action((target: string, options: { project?: string }) =>
    contractUninstallCmd(target, options, fail),
  );

contractGroup
  .command('status', { isDefault: true })
  .description('Show whether the session contract is installed, stale (an earlier release), edited by you, absent, or blocked')
  .option('--project <dir>', 'also check a Cursor project rule')
  .action((options: { project?: string }) => contractStatusCmd(options));

const hooksGroup = program
  .command('hooks')
  .description('Install advisory SessionStart orientation and Stop handoff hooks for Claude Code, Codex, and Cursor');

hooksGroup
  .command('install')
  .description('Install NorthKeep session hooks (claude, codex, all, or cursor --project <dir>)')
  .argument('<target>', 'claude | codex | cursor | all')
  .option('--project <dir>', 'project directory (required for cursor)')
  .action((target: string, options: { project?: string }) => hooksInstallCmd(target, options, fail));

hooksGroup
  .command('uninstall')
  .description('Remove NorthKeep session hooks while preserving user hooks')
  .argument('<target>', 'claude | codex | cursor')
  .option('--project <dir>', 'project directory (required for cursor)')
  .action((target: string, options: { project?: string }) => hooksUninstallCmd(target, options, fail));

hooksGroup
  .command('status', { isDefault: true })
  .description('Show whether NorthKeep hooks are installed for Claude Code, Codex, or Cursor')
  .option('--project <dir>', 'also check Cursor project hooks')
  .option('--json', 'print status as JSON')
  .action((options: { project?: string; json?: boolean }) => hooksStatusCmd(options));

hooksGroup
  .command('run')
  .description('Internal entrypoint invoked by Claude Code, Codex, and Cursor hooks')
  .requiredOption('--host <host>', 'claude-code | codex | cursor')
  .option('--cwd <dir>', 'override working directory')
  .action(async (options: { host: string; cwd?: string }) => {
    await hooksRunCmd({ ...options, vaultPath: vaultPathOpt() }, await readStdin(), fail);
  });

contractGroup
  .command('print')
  .description('Print the canonical session contract (for pasting into Cursor User Rules)')
  .action(() => contractPrintCmd());

const reviewGroup = program
  .command('review')
  .description('Run a memory review pass over your vault (local model; you approve every change)');

reviewGroup
  .command('show', { isDefault: true })
  .description('Show the latest review pass report')
  .action(async () => {
    await reviewShow(withVault, vaultPathOpt());
  });

reviewGroup
  .command('run')
  .description('Run a memory review pass (writes a local report; does not change the vault)')
  .action(async () => {
    await reviewRun(withVault, vaultPathOpt());
  });

reviewGroup
  .command('accept')
  .description('Accept a contradiction, undated, or stale proposal (supersedes that memory)')
  .argument('<proposal-id>', 'proposal id from "northkeep review show"')
  .requiredOption('--report <uuid>', 'exact report id from "northkeep review show"')
  .requiredOption('--fingerprint <sha256>', 'exact proposal fingerprint from "northkeep review show"')
  .option('--operation <uuid>', 'reuse this operation id for an exact retry')
  .action(async (proposalId: string, options: { report: string; fingerprint: string; operation?: string }) => {
    await reviewAccept(proposalId, { reportId: options.report, fingerprint: options.fingerprint, operationId: options.operation }, withVault, vaultPathOpt());
  });

reviewGroup
  .command('reject')
  .description('Reject a proposal (vault untouched)')
  .argument('<proposal-id>', 'proposal id from "northkeep review show"')
  .requiredOption('--report <uuid>', 'exact report id from "northkeep review show"')
  .requiredOption('--fingerprint <sha256>', 'exact proposal fingerprint from "northkeep review show"')
  .option('--operation <uuid>', 'reuse this operation id for an exact retry')
  .action(async (proposalId: string, options: { report: string; fingerprint: string; operation?: string }) => {
    await reviewReject(proposalId, { reportId: options.report, fingerprint: options.fingerprint, operationId: options.operation }, withVault, vaultPathOpt());
  });

reviewGroup
  .command('reject-remaining')
  .description('Hides pending proposals; keeps every memory')
  .requiredOption('--report <uuid>', 'exact report id from "northkeep review show"')
  .action(async (options: { report: string }) => {
    await reviewRejectRemaining(options.report, withVault, vaultPathOpt());
  });

reviewGroup
  .command('keep')
  .description('Keep one member of a duplicate cluster (vault untouched)')
  .argument('<proposal-id>', 'proposal id from "northkeep review show"')
  .argument('<entry-id>', 'memory id of the member to keep')
  .requiredOption('--report <uuid>', 'exact report id from "northkeep review show"')
  .requiredOption('--fingerprint <sha256>', 'exact proposal fingerprint from "northkeep review show"')
  .option('--operation <uuid>', 'reuse this operation id for an exact retry')
  .action(async (proposalId: string, entryId: string, options: { report: string; fingerprint: string; operation?: string }) => {
    await reviewKeep(proposalId, entryId, { reportId: options.report, fingerprint: options.fingerprint, operationId: options.operation }, withVault, vaultPathOpt());
  });

reviewGroup
  .command('forget')
  .description('Forget one member of a duplicate cluster')
  .argument('<proposal-id>', 'proposal id from "northkeep review show"')
  .argument('<entry-id>', 'memory id of the member to forget')
  .argument('<survivor-id>', 'memory id of the member that must remain live')
  .requiredOption('--report <uuid>', 'exact report id from "northkeep review show"')
  .requiredOption('--fingerprint <sha256>', 'exact proposal fingerprint from "northkeep review show"')
  .option('--operation <uuid>', 'reuse this operation id for an exact retry')
  .action(async (proposalId: string, entryId: string, survivorId: string, options: { report: string; fingerprint: string; operation?: string }) => {
    await reviewForget(proposalId, entryId, survivorId, { reportId: options.report, fingerprint: options.fingerprint, operationId: options.operation }, withVault, vaultPathOpt());
  });

program
  .command('serve')
  .description('Run the MCP server on stdio (what Claude Desktop launches)')
  .action(async () => {
    await startServer(vaultPathOpt());
  });

program
  .command('ui')
  .description('Open the NorthKeep app in your browser (local only)')
  .option('--no-open', 'print the URL without opening a browser')
  .action(async (options: { open: boolean }) => {
    const { startUiServer } = await import('@northkeep/web');
    const server = await startUiServer({ vaultPath: vaultPathOpt() });
    console.log(`NorthKeep is running (${devicePhrase(process.platform)} only): ${server.url}`);
    console.log('Press Ctrl-C to quit.');
    if (options.open) {
      const { execFile } = await import('node:child_process');
      execFile('open', [server.url], () => {});
    }
  });

interface RememberOptions {
  type: string;
  scope: string;
  source: string;
  sourceModel?: string;
  confidence: number;
}

function vaultPathOpt(): string {
  return program.opts<{ vault: string }>().vault;
}

/** A y/N question on a terminal; null when stdin is not one, so callers refuse rather than guess. */
async function askOnTerminal(question: string): Promise<string | null> {
  return process.stdin.isTTY ? promptLine(question) : null;
}

/** R-S2: delete a shared project's scope from the connector before the local delete. */
async function unshareOnConnector(scope: string): Promise<void> {
  const cfg = loadConnectorConfig();
  // A scope marked shared with no server configured here has nothing this device can reach.
  if (cfg === null) return;
  await unshareScope({ server: cfg.server, deviceSecret: loadDeviceSecret(), scope });
}

/**
 * Share commands open the vault more than once (preview, apply, push) and
 * may need the key for the vault push, so the key is resolved once, with at
 * most one passphrase prompt, and zeroed at the end.
 */
async function withShareDeps(fn: (deps: ShareDeps) => Promise<void>): Promise<void> {
  const vaultPath = vaultPathOpt();
  const held: { opened: Awaited<ReturnType<typeof promptOnceRunner>> | null } = { opened: null };
  const open = async () => (held.opened ??= await promptOnceRunner(vaultPath, getPassphrase));
  try {
    await fn({
      vaultPath,
      withVault: async (inner) => (await open()).runner(inner),
      masterKey: async () => (await open()).key(),
      ask: askOnTerminal,
    });
  } finally {
    held.opened?.dispose();
    held.opened?.keyForPush?.fill(0);
  }
}

function parseConfidence(raw: string): number {
  const value = Number(raw);
  if (Number.isNaN(value)) fail('Confidence must be a number between 0.0 and 1.0.');
  return value;
}

/**
 * Opens the vault under the file lock, preferring an already-derived key
 * (env or Keychain after `northkeep unlock`) and falling back to a
 * passphrase prompt.
 */
async function withVault<T>(fn: (vault: Vault) => Promise<T> | T): Promise<T> {
  const vaultPath = vaultPathOpt();
  const resolved = resolveMasterKey(vaultPath);
  // Prompt BEFORE taking the file lock — a human typing must never hold the
  // lock (a concurrent MCP call would time out waiting on it).
  const passphrase = resolved === null ? await getPassphrase('Passphrase: ') : null;
  // ADR 0044: a command that saves the vault pushes once before it returns,
  // when a key was at hand without prompting. The key copy is taken here
  // because openWithKey takes ownership of (and zeroes) the resolved buffer.
  const keyForPush = resolved !== null ? Buffer.from(resolved.key) : null;
  const { result, saved } = await trackSaves(vaultPath, () => withFileLock(vaultPath, async () => {
    let vault: Vault;
    if (resolved !== null) {
      try {
        vault = Vault.openWithKey(vaultPath, resolved.key);
      } catch (err) {
        if (err instanceof VaultAuthError && resolved.source === 'keychain') {
          throw new VaultAuthError(
            'The stored background-access key no longer matches this vault. ' +
              'Run "northkeep unlock" again (or "northkeep lock" to clear it).',
          );
        }
        throw err;
      }
    } else {
      vault = Vault.open({ path: vaultPath, passphrase: passphrase!, deviceSecret: loadDeviceSecret() });
    }
    try {
      return await fn(vault);
    } finally {
      vault.close();
    }
  }));
  try {
    await autoPushAfterWrite({ vaultPath, masterKey: keyForPush, saved });
  } finally {
    if (keyForPush) memzero(keyForPush);
  }
  return result;
}

function printEntry(entry: MemoryEntry): void {
  const shortId = entry.id.slice(0, 8);
  const superseded = entry.superseded_at ? `  (superseded ${entry.superseded_at})` : '';
  const level = confirmationLevel(entry.metadata);
  const confirmed = level === 2 ? ' confirmed' : level === 1 ? ' confirmed in chat' : '';
  console.log(`[${entry.type}${confirmed}] ${entry.content}`);
  console.log(
    `  id ${shortId}  scope ${entry.scope}  source ${entry.source}` +
      `  confidence ${entry.confidence}  at ${entry.created_at}${superseded}`,
  );
}

function fail(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => (data += chunk));
    process.stdin.on('end', () => resolve(data));
  });
}

program.parseAsync().catch((err: unknown) => {
  if (err instanceof VaultAuthError) {
    fail(err.message);
  }
  const message = err instanceof Error ? err.message : String(err);
  if (process.env.NORTHKEEP_DEBUG === '1' && err instanceof Error) {
    console.error(err.stack);
  }
  fail(message);
});
