#!/usr/bin/env node
import { startServer, startTeamServer } from './server.js';
import { startTeamWake } from './team-addon.js';

export { createServer, createTeamServer, startServer, startTeamServer, grantedScopes, inboxAllowed } from './server.js';
export { openSessions, type OpenSession } from './open-sessions.js';
export { auditAsCsv, auditAsJson } from './audit.js';
export {
  describeMasterKeyStore,
  keychainAvailable,
  keychainDeleteMasterKey,
  keychainGetMasterKey,
  keychainSetMasterKey,
  masterKeyFilePath,
  masterKeyLockApplies,
  masterKeyStoreAvailable,
  resetMasterKeyStoreProbe,
  type MasterKeyBackend,
  type MasterKeyDeleteOutcome,
  type MasterKeyStoreDescription,
} from './keychain.js';
export { LOCKED_MESSAGE, resolveMasterKey } from './key.js';
export {
  appendCallLog,
  foldCallLog,
  readCallLog,
  readCallLogStrict,
  type CallLogEntry,
  type CallOutcomeLabel,
  type FoldedCallLogEntry,
} from './log.js';
export {
  HANDLE_KEYS,
  DATE_KEYS,
  TIER2_FAILED_MESSAGE,
  TIER3_DEGRADED_NOTE,
  contentWriteRefusal,
  maskReturnPayload,
  parseReturnRedactionTier,
  type ReturnTier,
} from './return-mask.js';
export { BOARD_CALL_LOG_UNREADABLE, collectBoard, type BoardRunOptions, type BoardRunResult } from './project-board-run.js';
export { PROJECT_IDENTIFIER_KEYS, maskProjectFields } from './project-mask.js';
export {
  SERVER_NAME,
  chatgptStatus,
  claudeCodeAvailable,
  claudeCodeAvailableAsync,
  claudeCodeStatus,
  claudeCodeStatusAsync,
  claudeDesktopConfigPath,
  claudeDesktopStatus,
  codexConfigPath,
  connect,
  chatgptNeedsKeepLoaded,
  connectChatgpt,
  connectClaudeCode,
  connectClaudeDesktop,
  connectCursor,
  connectStatus,
  connectStatusAsync,
  cursorConfigPath,
  cursorStatus,
  disconnect,
  disconnectChatgpt,
  disconnectClaudeCode,
  disconnectClaudeDesktop,
  disconnectCursor,
  mcpEntryLooksValid,
  resolveMcpCommand,
  type ConnectResult,
  type ConnectStatus,
  type ConnectTarget,
  type McpCommand,
} from './connect.js';
export { antigravityAvailable, antigravityStatus } from './team-addon.js';
export {
  CONTRACT_GRACEFUL_DEGRADATION,
  CONTRACT_TEXT,
  claudeRulesPath,
  codexAgentsPath,
  codexHomePath,
  contractStatus,
  contractStatusAll,
  cursorGitVisibilityNote,
  cursorRulePath,
  installAll,
  installContract,
  isCodexDetected,
  renderContract,
  uninstallContract,
  type ContractOpts,
  type ContractStatusKind,
  type ContractStatusResult,
  type ContractTarget,
  type InstallResult,
  type ReplacedContract,
  type UninstallResult,
} from './contract.js';
export {
  RENDER_FAILED,
  SCHEDULE_LABEL,
  classifyTarget,
  defaultVaultRunner,
  exportProjects,
  importProjects,
  installSchedule,
  parseScheduleTime,
  readExportSettings,
  readExportState,
  readMirrorSummary,
  removeSchedule,
  schedulePlistPath,
  snapshotMirror,
  verifyMirror,
  type ExportRunOptions,
  type ExportRunResult,
  type ExportSettings,
  type ExportState,
  type ImportFileReport,
  type ImportRunResult,
  type MirrorSnapshot,
  type ScheduleOptions,
  type TargetClass,
  type VaultRunner,
  type VerifyResult,
  type VerifyStatus,
} from './project-export-run.js';
export { ExportRefusal, GitCommandError, INDEX_NOT_REFRESHED, readRemotes, type RemoteInfo } from './git-plumbing.js';

if (process.argv[1]?.endsWith('mcp-server/dist/index.js')) {
  const run = process.argv.includes('--team-wake') ? async () => startTeamWake(process.argv[1]!)
    : process.argv.includes('--team') ? startTeamServer : startServer;
  run().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
export { NotesFile, NotesKeyMismatchError, notesFilePath } from './notes-store.js';
export { notesOwnerRelease, notesOwnerView, runNotesHook, type NotesHookOptions, type HookHost } from './notes-cli.js';
export {
  NORTHKEEP_HOOK_MARKER,
  claudeHooksSettingsPath,
  codexHooksFilePath,
  cursorHooksFilePath,
  hooksStatusAll,
  installAllHooks,
  installHooks,
  runOrientHook,
  uninstallHooks,
  type HookInstallOpts,
  type HookInstallResult,
  type HookStatusResult,
  type HookTarget,
  type HookUninstallResult,
  type OrientHookOptions,
} from './hooks.js';
export { TeamFile, TeamKeyMismatchError, isDamaged, defaultTeamStamps, forgetTeam, teamFilePath, type PendingRequest, type SentItem } from './team-store.js';
export type { TeamStamps } from './team-stamps.js';
