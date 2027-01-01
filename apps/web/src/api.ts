import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Vault,
  VaultAuthError,
  FileLockTimeoutError,
  deviceSecretPath,
  ensureDeviceSecret,
  extractLivingPageMeta,
  isLivingPageProposal,
  isMemoryType,
  isShareableScopeName,
  isProjectScope,
  LivingPageError,
  MEMORY_TYPES,
  SHARED_ENTRIES_MAX,
  SHARED_TOTAL_MAX_BYTES,
  ShareListChangedError,
  type ShareMark,
  type ShareableScopes,
  loadDeviceSecret,
  memzero,
  northkeepHome,
  parseLivingPageKey,
  ProjectHandoffError,
  ProjectWorkingMemoryError,
  projectWorkingMemoryMessage,
  PROJECT_WORKING_MEMORY_MESSAGE,
  readProjectProvenance,
  type MemoryEntry,
  type MemoryType,
  tameOneLine,
} from '@northkeep/core';
import {
  checkoutUrl,
  confirmPull,
  connectorBearer,
  deriveConnectorToken,
  deriveSyncCreds,
  isV2MigratedVault,
  LocalChangedError,
  loadSyncConfig,
  portalUrl,
  previewPull,
  pushVault,
  RemoteChangedError,
  type PullPreview,
  saveSyncConfig,
  setSyncServer,
  subscriptionStatus,
  AlreadySubscribedError,
  SubscriptionRequiredError,
  syncAge,
  syncPersonalV2Cycle,
  syncState,
  tokenHash,
  v2GetStatus,
  vaultSizeReport,
  foldSidecarScopesIntoVault,
  connectorPaired,
  ackHeldAfterPush,
  ackTidiesAfterPush,
  applyDownSync,
  isAutoSyncVault,
  assertDeviceCanPush,
  cloudReplaceLine,
  ConnectorPushBlockedError,
  ConnectorStalePushError,
  ConnectorPushUnknownError,
  marksToUndo,
  fetchEntitlement,
  fetchPending,
  holdMessage,
  loadConnectorConfig,
  manualConnectorPush,
  markConnectorPaired,
  planDownSync,
  planNeedsConfirmation,
  resolveConflict,
  setConnectorAutoPush,
  ConnectorTombstoneError,
  connectorLastPushedAt,
  type DownSyncPlan,
  type PushSharedResult,
  connectorMcpUrl,
  setConnectorServer,
  startPairing,
  unshareScope,
  UNSHARE_FAILED_MESSAGE,
  UNSHARE_LOCAL_SAVE_FAILED_MESSAGE,
  LAPSED_UNSHARE_HINT,
  ConnectorOversizeError,
  type OversizeSharedEntry,
  UpgradeRequiredError,
  HostedDataDeletedError,
  ConnectorMovedError,
  closeOldConnector,
  connectorStanding,
  keyNeedsPassword,
  keyPage,
  loadHostedRecord,
  putOffSaferKey,
  forgetConnectorPush,
  saferKeyPutOff,
  sameServer,
  startAgainConnector,
  swapConnector,
} from '@northkeep/sync';
import { handleHostedApi } from './hostedApi.js';
import { handleSecondBrainApi, SecondBrainRequestError } from './secondBrainApi.js';
import {
  PASTE_PROMPT,
  parseChatgptExport,
  parseClaudeExport,
  parsePasteFile,
  type ImportedConversation,
  type MemoryCandidate,
} from '@northkeep/importers';
import { extractText, ExtractionError, UnsupportedFileTypeError } from '@northkeep/extract';
import {
  EXTRACT_MODEL,
  EMBED_MODEL,
  assertReportVault,
  applyReviewAction,
  recordReviewDecision,
  assembleReviewReport,
  createCachedEmbedder,
  createOllamaClient,
  createOllamaEmbedder,
  dedupeCandidates,
  hasOllamaModel,
  loadReviewReport,
  proposalFingerprint,
  operationFingerprint,
  reconcileReviewOperations,
  ollamaState,
  rejectRemaining,
  resolveReviewModel,
  runImport,
  runReviewPass,
  saveReviewReport,
  restoreReviewOperation,
  selectReviewEntries,
  type ReviewPassPhase,
  type ReviewPassResult,
  type ReviewReport,
} from '@northkeep/librarian';
import {
  auditAsCsv,
  claudeCodeAvailableAsync,
  CONTRACT_TEXT,
  connect,
  antigravityAvailable,
  connectStatusAsync,
  contractStatus,
  disconnect,
  installContract,
  isCodexDetected,
  describeMasterKeyStore,
  keychainAvailable,
  keychainDeleteMasterKey,
  keychainSetMasterKey,
  masterKeyLockApplies,
  appendCallLog,
  readCallLog,
  uninstallContract,
  type ConnectTarget,
  type ContractTarget,
} from '@northkeep/mcp-server';
import { redact, restore, type Replacement } from '@northkeep/redact';
import {
  addEndpoint,
  EndpointExistsError,
  classifyEndpoint,
  createAnthropicProvider,
  createOpenAICompatibleProvider,
  createReviewApiGenerator,
  ReviewApiRefusal,
  REVIEW_MODEL_FLOOR_MESSAGE,
  claudeModelRefusedForReview,
  type ReviewPrepareSummary,
  listReviewApiEndpoints,
  reviewSelectionFingerprint,
  detectHardware,
  getEndpoint,
  getEndpointKey,
  KNOWN_PROVIDERS,
  listEndpoints,
  lookupModel,
  recommendLocalModel,
  removeEndpoint,
  setDefaultEndpoint,
  getDefaultEndpoint,
} from '@northkeep/models';
import { devicePhrase } from './device-phrase.js';
import { hostStatus, localModelLabel } from './host-copy.js';
import { LockedError, type UiSession } from './session.js';
import { handleCurationApi } from './curationApi.js';
import { handleTidyApi } from './tidyApi.js';
import { handleProjectsApi } from './projectsApi.js';
import { handleMessagesApi } from './teamApi.js';
import { handleLocalSearchApi, type LocalSearchStatus } from './local-search.js';
import { handleKeepWatchApi } from './keep-watch.js';
import { isLook, writeLook } from './look.js';
import { encodeDeviceLinkQr } from './qr.js';
import { createSearchWarmer, type SearchWarmer } from './search-warm.js';

const searchEmbedder = createCachedEmbedder(createOllamaEmbedder());

const warmers = new WeakMap<UiSession, SearchWarmer>();
function searchWarmerFor(session: UiSession): SearchWarmer {
  let warmer = warmers.get(session);
  if (warmer) return warmer;
  const localSearch = async (method: 'GET' | 'POST', route: string): Promise<LocalSearchStatus> => {
    const r = await handleLocalSearchApi(session, method, route, Buffer.alloc(0));
    if (!r || r.status !== 200) throw new Error(`local search ${route} refused`);
    return r.body as LocalSearchStatus;
  };
  warmer = createSearchWarmer({
    isUnlocked: () => session.isUnlocked(),
    status: () => localSearch('GET', '/api/local/search/status'),
    start: async () => { await localSearch('POST', '/api/local/search/start'); },
    listContents: () =>
      session.withVault((vault) =>
        vault
          .list({ allowedScopes: vault.scopes().filter((s) => !s.startsWith('project:')) })
          .filter((entry) => entry.superseded_at === null)
          .map((entry) => entry.content),
      ),
    embed: (text) => searchEmbedder.embed(text),
    now: () => Date.now(),
    retryAfterMs: 60_000,
  });
  warmers.set(session, warmer);
  return warmer;
}

const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

const APP_VERSION = '0.36.0';
const RELEASES_LATEST_API = 'https://api.github.com/repos/jay-silva/northkeep/releases/latest';
const RELEASES_PAGE = 'https://github.com/jay-silva/northkeep/releases/latest';

function versionCore(s: string): [number, number, number] {
  const core = String(s).replace(/^v/i, '').split('-')[0] ?? '';
  const p = core.split('.').map((n) => Number.parseInt(n, 10) || 0);
  return [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0];
}
function isNewerVersion(latest: string, current: string): boolean {
  const a = versionCore(latest);
  const b = versionCore(current);
  for (let i = 0; i < 3; i++) {
    if (a[i]! > b[i]!) return true;
    if (a[i]! < b[i]!) return false;
  }
  return false;
}

interface ImportJob {
  id: string;
  createdAt: number;
  source: 'chatgpt' | 'claude' | 'paste';
  status: 'extracting' | 'ready' | 'committed' | 'failed';
  total: number;
  done: number;
  degraded: boolean;
  error?: string;
  candidates: MemoryCandidate[];
  conflicts: Array<{ candidate: string; existing: string }>;
  duplicatesDropped: number;
}

const jobs = new Map<string, ImportJob>();
const JOB_TTL_MS = 30 * 60 * 1000;

function evictStaleJobs(): void {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.createdAt > JOB_TTL_MS) {
      job.candidates = [];
      jobs.delete(id);
    }
  }
}

interface PullJob {
  id: string;
  createdAt: number;
  model: string;
  status: string;
  completed: number;
  total: number;
  done: boolean;
  error?: string;
}
const pullJobs = new Map<string, PullJob>();

export type ReviewJobPhase =
  | { name: 'starting' }
  | { name: 'comparing'; done: number; total: number }
  | { name: 'masking'; done?: number; total?: number }
  | { name: 'sending' | 'checking'; done: number; total: number; failed: number }
  | { name: 'saving' }
  | { name: 'done'; suggestions: number; batches: number; failed: number }
  | { name: 'failed' };

interface ReviewJob {
  id: string;
  createdAt: number;
  status: 'running' | 'done' | 'failed';
  phase: ReviewJobPhase;
  error?: string;
  progress?: string;
  degraded?: string;
  warning?: string;
  vaultPath: string;
}
const reviewJobs = new Map<string, ReviewJob>();
const activeReviewVaults = new Set<string>();

function evictStaleReviewJobs(): void {
  const now = Date.now();
  for (const [id, job] of reviewJobs) {
    if (now - job.createdAt > JOB_TTL_MS) reviewJobs.delete(id);
  }
}

function requireV2Report(vaultPath: string): ReviewReport {
  const report = loadReviewReport(vaultPath);
  if (report === null) throw new BadJsonError('No valid review report.');
  if (report.schema !== 'northkeep-review-report/2') throw new BadJsonError('This report is read-only. Run a fresh review.');
  return report;
}

function evictStalePullJobs(): void {
  const now = Date.now();
  for (const [id, job] of pullJobs) {
    if (now - job.createdAt > JOB_TTL_MS) pullJobs.delete(id);
  }
}

export interface ApiResponse {
  status: number;
  body: unknown;
  contentType?: string;
}

function ok(body: unknown): ApiResponse {
  return { status: 200, body };
}

function bad(status: number, message: string): ApiResponse {
  return { status, body: { error: message } };
}

/** Writes a new owner-only file in Downloads. Never replaces one that exists. */
function saveToDownloads(stem: string, ext: string, text: string): string {
  const dir = path.join(os.homedir(), 'Downloads');
  fs.mkdirSync(dir, { recursive: true });
  const day = new Date().toLocaleDateString('en-CA');
  for (let n = 1; n < 1000; n += 1) {
    const name = `${stem}-${day}${n === 1 ? '' : `-${n}`}.${ext}`;
    try {
      fs.writeFileSync(path.join(dir, name), text, { flag: 'wx', mode: 0o600 });
      return name;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  throw new Error('Could not find a free file name in Downloads.');
}

/** ADR 0114 D5: the exact file another computer uses, in its own new folder. */
function saveRecoveryKeyFile(): string {
  const downloads = path.join(os.homedir(), 'Downloads');
  const bytes = fs.readFileSync(deviceSecretPath());
  try {
    fs.mkdirSync(downloads, { recursive: true });
    for (let n = 1; n < 1000; n += 1) {
      const folder = `NorthKeep recovery key${n === 1 ? '' : ` ${n}`}`;
      try {
        fs.mkdirSync(path.join(downloads, folder), { mode: 0o700 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw err;
      }
      fs.writeFileSync(path.join(downloads, folder, 'device.secret'), bytes, { flag: 'wx', mode: 0o600 });
      return folder;
    }
  } catch {
    throw new DeviceSecretError('We couldn\u2019t save to your Downloads folder. Try again, or print the key.');
  } finally {
    memzero(bytes);
  }
  throw new DeviceSecretError('Downloads has too many recovery key folders. Move some out, then try again.');
}

export const SYNC_NEEDS_BACKUP_MESSAGE = 'Finish setting up first. Close NorthKeep, open it again, and save your recovery key.';

function setupStatePath(): string {
  return path.join(northkeepHome(), 'setup.json');
}

export function backupConfirmed(vaultPath: string): boolean {
  let raw: string;
  try {
    raw = fs.readFileSync(setupStatePath(), 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
  let state: { backup_confirmed?: unknown; vault_path?: unknown };
  try {
    state = JSON.parse(raw) as typeof state;
  } catch {
    return false;
  }
  if (typeof state.vault_path === 'string' && path.resolve(state.vault_path) !== path.resolve(vaultPath)) return true;
  return state.backup_confirmed === true;
}

function writeBackupConfirmed(vaultPath: string, confirmed: boolean): void {
  const target = setupStatePath();
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.setup.json.tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmp, `${JSON.stringify({ backup_confirmed: confirmed, vault_path: path.resolve(vaultPath) }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, target);
}

export async function handleApi(
  session: UiSession,
  method: string,
  route: string,
  query: URLSearchParams,
  body: Buffer,
): Promise<ApiResponse> {
  try {
    return await dispatch(session, method, route, query, body);
  } catch (err) {
    if (err instanceof LockedError) return bad(423, 'Vault is locked.');
    if (err instanceof ProjectWorkingMemoryError) return bad(400, err.message);
    if (err instanceof VaultAuthError) return bad(401, err.message);
    if (err instanceof FileLockTimeoutError) return bad(503, 'Another app is using your memories right now. Try again in a moment.');
    if (err instanceof SubscriptionRequiredError)
      return bad(402, 'A $10/month subscription is required to sync on this server.');
    if (err instanceof UpgradeRequiredError)
      return { status: 426, body: { error: err.message, code: 'upgrade_required' } };
    if (err instanceof HostedDataDeletedError) return { status: 403, body: { error: err.message, code: 'deleted' } };
    if (err instanceof Error && /HTTP 402 on account/.test(err.message)) return needsSubscription();
    if (err instanceof ConnectorMovedError) return { status: 409, body: { error: err.message, code: 'moved' } };
    if (err instanceof SecondBrainRequestError) return bad(err.status, err.message);
    if (err instanceof LivingPageError) {
      if (err.code === 'not_found') return bad(404, err.message);
      if (err.code === 'scope_denied') return bad(403, err.message);
      if (err.code === 'stale_page' || err.code === 'page_conflict') {
        return {
          status: 409,
          body: {
            error: err.message,
            code: err.code,
            ...(err.current !== undefined ? { current: err.current } : {}),
          },
        };
      }
      return bad(400, err.message);
    }
    if (err instanceof ConnectorTombstoneError) return bad(412, err.message);
    if (err instanceof ConnectorStalePushError) return { status: 428, body: { error: err.message, code: 'stale_push', reset_route: '/api/share/push' } };
    if (err instanceof ConnectorPushBlockedError) return { status: 409, body: { error: err.message, code: 'sync_first' } };
    if (err instanceof ConnectorOversizeError) return { status: 413, body: { error: err.message, code: 'oversize', oversize: err.entries[0] } };
    if (route.startsWith('/api/review/') && err instanceof Error) {
      if (typeof (err as NodeJS.ErrnoException).code === 'string') return bad(500, err.message);
      if (/changed|obsolete|stale|different vault|interrupted|reconcil|not pending|corrupt|strict validation|already (?:used|restored|been restored|running)/i.test(err.message)) return bad(409, err.message);
      if (err instanceof BadJsonError || /must be|must name|must change|required|cannot be accepted|only (?:duplicate|a question)|no (?:restorable|review proposal|current review)|read-only|full .*id/i.test(err.message)) return bad(400, err.message);
      return bad(500, err.message);
    }
    if (
      err instanceof BadJsonError ||
      err instanceof DeviceSecretError ||
      err instanceof SyncRequestError ||
      err instanceof ShareRequestError
    )
      return bad(400, err.message);
    return bad(500, err instanceof Error ? err.message : String(err));
  }
}

async function dispatch(
  session: UiSession,
  method: string,
  route: string,
  query: URLSearchParams,
  body: Buffer,
): Promise<ApiResponse> {
  const projects = await handleProjectsApi(session, method, route, body);
  if (projects !== null) return projects;
  const messages = await handleMessagesApi(session, method, route, body);
  if (messages !== null) return messages;
  const curation = await handleCurationApi(session, method, route, body);
  if (curation !== null) return curation;
  const tidy = await handleTidyApi(session, method, route, query, body);
  if (tidy !== null) return tidy;
  const localSearch = await handleLocalSearchApi(session, method, route, body);
  if (localSearch !== null) return localSearch;
  const keepWatch = await handleKeepWatchApi(method, route, body);
  if (keepWatch !== null) return keepWatch;
  const secondBrain = await handleSecondBrainApi(session, method, route, query, body);
  if (secondBrain !== null) return secondBrain;
  const hosted = await handleHostedApi(session, method, route, body);
  if (hosted !== null) return hosted;
  if (method === 'GET' && route === '/api/status') {
    const unlocked = session.isUnlocked();
    let counts: Record<string, number> = {};
    let total = 0;
    let memoryTotal = 0;
    let allowMcpMilestoneConfirm = false;
    if (unlocked) {
      await session.withVault((vault) => {
        for (const entry of vault.list()) {
          counts[entry.type] = (counts[entry.type] ?? 0) + 1;
          total += 1;
          if (!entry.scope.startsWith('project:')) memoryTotal += 1;
        }
        allowMcpMilestoneConfirm = vault.allowMcpMilestoneConfirm();
      });
    }
    const ollama = await createOllamaClient().available().catch(() => false);
    if (unlocked) searchWarmerFor(session).poke();
    return ok({
      unlocked,
      total,
      memory_total: memoryTotal,
      counts,
      allow_mcp_milestone_confirm: allowMcpMilestoneConfirm,
      vault_exists: fs.existsSync(session.vaultPath),
      vault_path: session.vaultPath,
      backup_confirmed: fs.existsSync(session.vaultPath) && backupConfirmed(session.vaultPath),
      device_secret_path: deviceSecretPath(),
      ollama_available: ollama,
      extract_model: EXTRACT_MODEL,
      keychain_available: keychainAvailable(),
      key_store: describeMasterKeyStore(),
      env_grant: session.hasEnvGrant(),
      desktop: process.env.NORTHKEEP_DESKTOP === '1',
      platform: process.platform,
      device_phrase: devicePhrase(process.platform),
      ...hostStatus(process.platform),
      version: APP_VERSION,
      sync_auto: autoSyncStatus(session),
    });
  }

  if (method === 'GET' && route === '/api/sync/auto') {
    return ok(autoSyncStatus(session));
  }

  if (method === 'POST' && route === '/api/sync/wake') {
    if (!loadSyncConfig()) return ok({ ...autoSyncStatus(session), pulled: false });
    if (!session.isUnlocked()) return bad(423, 'Unlock the vault before syncing (needed to verify a download).');
    const pullsBefore = session.pullCount();
    await session.autoSync.wake();
    return ok({ ...autoSyncStatus(session), pulled: session.pullCount() > pullsBefore });
  }

  if (method === 'GET' && route === '/api/check-update') {
    try {
      const res = await fetch(RELEASES_LATEST_API, {
        headers: { 'User-Agent': 'NorthKeep-UpdateCheck', Accept: 'application/vnd.github+json' },
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return bad(502, 'Could not reach the update service. Try again later.');
      const data = (await res.json()) as { tag_name?: unknown; html_url?: unknown; published_at?: unknown };
      const latest = String(data.tag_name ?? '').replace(/^v/i, '');
      if (!latest) return bad(502, 'The update service returned an unexpected response.');
      const url =
        typeof data.html_url === 'string' && /^https:\/\/github\.com\//.test(data.html_url)
          ? data.html_url
          : RELEASES_PAGE;
      return ok({
        current: APP_VERSION,
        latest,
        updateAvailable: isNewerVersion(latest, APP_VERSION),
        url,
        publishedAt: typeof data.published_at === 'string' ? data.published_at : null,
      });
    } catch {
      return bad(502, 'Could not reach the update service. Check your connection and try again.');
    }
  }

  // target=_blank and window.open silently no-op inside WKWebView.
  if (method === 'POST' && route === '/api/open') {
    if (process.env.NORTHKEEP_DESKTOP !== '1') {
      return bad(400, 'Only available in the desktop app.');
    }
    const { url } = parseJson<{ url?: string }>(body);
    if (typeof url !== 'string' || !/^https:\/\/[^\s]+$/i.test(url) || /\s/.test(url)) {
      return bad(400, 'A https:// URL is required.');
    }
    if (process.platform !== 'darwin') {
      return bad(400, 'Opening links from the app is only supported on macOS right now.');
    }
    execFile('/usr/bin/open', [url], { timeout: 5000 }, () => {});
    return ok({ opened: true });
  }

  if (method === 'GET' && route === '/api/paste-prompt') {
    return ok({ prompt: PASTE_PROMPT });
  }

  if (method === 'POST' && route === '/api/extract') {
    if (body.length === 0) return bad(400, 'Empty file.');
    if (body.length > 20 * 1024 * 1024) return bad(413, 'File too large (20 MB max for a chat attachment).');
    const filename = (query.get('filename') ?? 'file').slice(0, 200);
    try {
      const result = await extractText(body, filename);
      return ok({ text: result.text, kind: result.kind, truncatedFrom: result.truncatedFrom ?? null });
    } catch (err) {
      if (err instanceof UnsupportedFileTypeError) return bad(415, err.message);
      if (err instanceof ExtractionError) return bad(422, err.message);
      return bad(500, 'Could not read that file.');
    }
  }

  if (method === 'POST' && route === '/api/setup/create') {
    if (fs.existsSync(session.vaultPath)) {
      return bad(409, 'A vault already exists. Unlock it instead.');
    }
    const { passphrase, confirm } = parseJson<{ passphrase?: string; confirm?: string }>(body);
    if (typeof passphrase !== 'string' || passphrase.length < 8) {
      return bad(400, 'Use at least 8 characters.');
    }
    if (confirm !== undefined && confirm !== passphrase) {
      return bad(400, 'Those two don\u2019t match.');
    }
    writeBackupConfirmed(session.vaultPath, false);
    const { secret, created } = ensureDeviceSecret();
    Vault.create({ path: session.vaultPath, passphrase, deviceSecret: secret }).close();
    await session.unlock(passphrase);
    return ok({
      created: true,
      unlocked: true,
      vault_path: session.vaultPath,
      device_secret_path: deviceSecretPath(),
      device_secret_created: created,
    });
  }

  if (method === 'POST' && route === '/api/setup/backup-confirmed') {
    if (!fs.existsSync(session.vaultPath)) return bad(409, 'There is no vault to back up yet.');
    if (!session.isUnlocked()) return bad(423, 'Vault is locked.');
    const { confirmed } = parseJson<{ confirmed?: unknown }>(body);
    if (confirmed !== true) {
      return bad(400, 'Tick the box to confirm you saved a copy somewhere other than this computer.');
    }
    writeBackupConfirmed(session.vaultPath, true);
    return ok({ backup_confirmed: true });
  }

  // ADR 0114 D5. Behind the session token, an unlocked vault and the password typed again.
  if (method === 'POST' && route === '/api/recovery-key') {
    if (!fs.existsSync(session.vaultPath)) return bad(400, 'Create a vault first.');
    if (!session.isUnlocked()) return bad(423, 'Vault is locked.');
    const { passphrase, what } = parseJson<{ passphrase?: unknown; what?: unknown }>(body);
    if (what !== 'save' && what !== 'print') return bad(400, 'Choose save or print.');
    if (typeof passphrase !== 'string' || passphrase.length === 0) return bad(400, 'Type your password first.');
    const deviceSecret = deviceSecretOrError(); // refuses a missing or damaged key file before it is copied
    try {
      if (!(await session.verifyPassphrase(passphrase))) return bad(401, 'That password didn\u2019t work.');
      if (!session.isUnlocked()) return bad(423, 'Vault is locked.'); // it can lock while the password is checked
      return ok(what === 'save' ? { folder: saveRecoveryKeyFile() } : { key: deviceSecret.toString('hex') });
    } finally {
      memzero(deviceSecret);
    }
  }

  if (method === 'POST' && route === '/api/unlock') {
    const { passphrase, remember } = parseJson<{ passphrase?: string; remember?: boolean }>(body);
    if (!passphrase) return bad(400, 'Type your password first.');
    await session.unlock(passphrase);
    const store = describeMasterKeyStore();
    if (remember === true && store.backend !== 'none') {
      keychainSetMasterKey(session.keyHex());
    }
    session.autoSync.wake().catch(() => {});
    return ok({
      unlocked: true,
      key_backend: store.backend,
      key_warning: remember === true ? store.warning : null,
    });
  }

  if (method === 'POST' && route === '/api/lock') {
    const { forgetKeychain } = parseJson<{ forgetKeychain?: boolean }>(body);
    session.lock();
    searchEmbedder.clear();
    searchWarmerFor(session).reset();
    let keychainCleared = false;
    let keyringUnreachable = false;
    if (forgetKeychain === true && masterKeyLockApplies()) {
      const outcome = keychainDeleteMasterKey();
      keychainCleared = outcome === 'removed';
      keyringUnreachable = outcome === 'keyring-unreachable';
    }
    return ok({ unlocked: session.isUnlocked(), keychainCleared, keyringUnreachable, envGrant: session.hasEnvGrant() });
  }

  if (method === 'GET' && route === '/api/memories') {
    const q = query.get('q')?.trim() ?? '';
    const typeParam = query.get('type') ?? undefined;
    const type = typeParam && isMemoryType(typeParam) ? (typeParam as MemoryType) : undefined;
    const scope = query.get('scope') ?? undefined;
    const excludeProjects = query.get('exclude_projects') === '1';
    return ok(
      await session.withVault(async (vault) => {
        const allowedScopes = excludeProjects
          ? vault.scopes().filter((candidate) => !candidate.startsWith('project:'))
          : undefined;
        if (q.length > 0) {
          const r = await vault.searchWithSidecar(q, {
            type,
            scope,
            allowedScopes,
            limit: 50,
            embedder: searchEmbedder,
          });
          return {
            search_mode: r.mode,
            ...(r.mode === 'keyword' ? { semantic_reason: r.reason } : {}),
            ...(r.sidecarStatus !== undefined ? { sidecar_status: r.sidecarStatus } : {}),
            memories: r.results.filter((s) => !isLivingPageProposal(s.entry)).map((s) => ({
              ...publicEntry(s.entry),
              relevance: Number(s.score.toFixed(3)),
            })),
          };
        }
        // A suggested summary change waits in Review. It is not a memory.
        return { memories: vault.list({ type, scope, allowedScopes }).filter((m) => !isLivingPageProposal(m)).map(publicEntry).reverse() };
      }),
    );
  }

  if (method === 'POST' && route === '/api/memories') {
    const { content, type, scope } = parseJson<{ content?: string; type?: string; scope?: string }>(body);
    const trimmed = typeof content === 'string' ? content.trim() : '';
    if (trimmed.length === 0) return bad(400, 'Memory content must not be empty.');
    if (trimmed.length > 8000) return bad(400, 'Memory content is too long (8000 characters max).');
    if (typeof type !== 'string' || !isMemoryType(type)) {
      return bad(400, `type must be one of: ${MEMORY_TYPES.join(', ')}.`);
    }
    const targetScope = (scope ?? 'personal').trim() || 'personal';
    if (!/^[a-z0-9:_.-]{1,64}$/i.test(targetScope)) return bad(400, 'Invalid scope.');
    const projectWorking = projectWorkingMemoryMessage(type, targetScope);
    if (projectWorking !== null) return bad(400, projectWorking);
    return ok(
      await session.withVault((vault) => {
        const entry = vault.remember({
          content: trimmed,
          type,
          scope: targetScope,
          source: 'manual',
          sourceModel: null,
          confidence: 1.0,
        });
        vault.save();
        return { memory: publicEntry(entry) };
      }),
    );
  }

  if (method === 'GET' && route === '/api/scopes') {
    return ok(
      await session.withVault((vault) => {
        const scopes = new Set<string>();
        for (const entry of vault.list()) scopes.add(entry.scope);
        return { scopes: [...scopes].sort() };
      }),
    );
  }

  if (method === 'POST' && route === '/api/forget') {
    const { id, ids } = parseJson<{ id?: string; ids?: unknown }>(body);
    if (ids !== undefined) {
      if (!Array.isArray(ids) || ids.length === 0 || !ids.every((one) => typeof one === 'string' && /^[0-9a-f-]{36}$/i.test(one))) return bad(400, 'ids must be a list of memory ids.');
      return ok(
        await session.withVault((vault) => {
          const gone = vault.forgetAll(ids as string[], { actor: 'owner' });
          if (gone.length > 0) vault.save();
          return { forgotten: gone };
        }),
      );
    }
    if (!id || !/^[0-9a-f-]{8,36}$/i.test(id)) return bad(400, 'A memory id is required.');
    return ok(
      await session.withVault((vault) => {
        const tombstone = vault.forget(id, { actor: 'owner' });
        vault.save();
        return { forgotten: tombstone.id, forgotten_at: tombstone.forgotten_at };
      }),
    );
  }

  if (method === 'POST' && route === '/api/memories/rescope') {
    const { id, scope } = parseJson<{ id?: string; scope?: string }>(body);
    if (!id || !/^[0-9a-f-]{8,36}$/i.test(id)) return bad(400, 'A memory id is required.');
    const targetScope = typeof scope === 'string' ? scope.trim() : '';
    if (!/^[a-z0-9:_.-]{1,64}$/i.test(targetScope)) return bad(400, 'Invalid scope.');
    return ok(
      await session.withVault((vault) => {
        const moved = vault.rescope(id, targetScope);
        vault.save();
        return { memory: publicEntry(moved) };
      }),
    );
  }

  if (method === 'POST' && route === '/api/memories/edit') {
    const { id, content, scope, type, due_at: dueAt } = parseJson<{
      id?: string;
      content?: string;
      scope?: string;
      type?: string;
      due_at?: null;
    }>(body);
    if (!id || !/^[0-9a-f-]{8,36}$/i.test(id)) return bad(400, 'A memory id is required.');
    const patch: { content?: string; scope?: string; type?: MemoryType; dueAt?: null } = {};
    // Review's Done clears a reminder. Setting a date has its own route.
    if (dueAt !== undefined) {
      if (dueAt !== null) return bad(400, 'due_at can only be cleared here.');
      patch.dueAt = null;
    }
    if (content !== undefined) {
      const trimmed = typeof content === 'string' ? content.trim() : '';
      if (trimmed.length === 0) return bad(400, 'Memory content must not be empty.');
      if (trimmed.length > 8000) return bad(400, 'Memory content is too long (8000 characters max).');
      patch.content = trimmed;
    }
    if (scope !== undefined) {
      const s = typeof scope === 'string' ? scope.trim() : '';
      if (!/^[a-z0-9:_.-]{1,64}$/i.test(s)) return bad(400, 'Invalid scope.');
      patch.scope = s;
    }
    if (type !== undefined) {
      if (typeof type !== 'string' || !isMemoryType(type)) {
        return bad(400, `type must be one of: ${MEMORY_TYPES.join(', ')}.`);
      }
      patch.type = type;
    }
    if (Object.keys(patch).length === 0) {
      return bad(400, 'Provide at least one of content, scope, type, or due_at to edit.');
    }
    return ok(
      await session.withVault((vault) => {
        const edited = vault.editMemory(id, patch, { actor: 'owner' });
        vault.save();
        return { memory: publicEntry(edited) };
      }),
    );
  }

  if (method === 'GET' && route === '/api/log') {
    return ok({ calls: readCallLog(200).reverse() });
  }

  if (method === 'GET' && route === '/api/audit.csv') {
    return { status: 200, body: auditAsCsv(), contentType: 'text/csv' };
  }

  if (method === 'GET' && route === '/api/export') {
    const doc = await session.withVault((vault) => {
      const chain = vault.verifyChain();
      if (!chain.ok) throw new Error(`Refusing to export a broken chain: ${chain.error}`);
      return vault.export();
    });
    return ok(doc);
  }

  // The desktop window drops page downloads. Same session-token
  // gate as the download routes above; the file goes to this user's Downloads.
  if (method === 'POST' && route === '/api/save-file') {
    const { what } = parseJson<{ what?: unknown }>(body);
    let file: { stem: string; ext: string; text: string };
    if (what === 'memories') {
      const doc = await session.withVault((vault) => {
        const chain = vault.verifyChain();
        if (!chain.ok) throw new Error(`Refusing to export a broken chain: ${chain.error}`);
        return vault.export();
      });
      file = { stem: 'northkeep-memories', ext: 'json', text: JSON.stringify(doc, null, 2) };
    } else if (what === 'activity-csv') {
      file = { stem: 'northkeep-activity', ext: 'csv', text: auditAsCsv() };
    } else if (what === 'activity-json') {
      file = { stem: 'northkeep-activity', ext: 'json', text: JSON.stringify(readCallLog(), null, 2) };
    } else {
      return bad(400, 'Unknown file.');
    }
    return ok({ name: saveToDownloads(file.stem, file.ext, file.text) });
  }

  if (method === 'GET' && route === '/api/sync/status') {
    const deviceSecret = deviceSecretOrError();
    const config = loadSyncConfig();
    if (!config) {
      const bytes = fs.existsSync(session.vaultPath) ? fs.statSync(session.vaultPath).size : null;
      return ok({ configured: false, size: bytes === null ? null : vaultSizeReport(bytes) });
    }
    let v2Info: { targetId: string; cursor: number; pending: number } | null = null;
    if (session.isUnlocked()) {
      v2Info = await session.withVault((vault) => {
        if (!isV2MigratedVault(vault)) return null;
        const targetId = vault.getSyncMeta('oplog_v2_target_id')!;
        const cursor = Number.parseInt(vault.getSyncMeta('oplog_v2_cursor') ?? '0', 10) || 0;
        const pending = vault.listOplogPending(targetId).length;
        return { targetId, cursor, pending };
      });
    }
    if (v2Info) {
      const { token } = deriveSyncCreds(deviceSecret);
      const v2 = await v2GetStatus({ serverUrl: config.serverUrl, token }, v2Info.targetId);
      const localBytes = fs.existsSync(session.vaultPath) ? fs.readFileSync(session.vaultPath) : Buffer.alloc(0);
      const localSha = localBytes.length > 0 ? createHash('sha256').update(localBytes).digest('hex') : null;
      const size = localBytes.length > 0 ? vaultSizeReport(localBytes.length, v2.cap_bytes) : null;
      const localChanged = v2Info.pending > 0 || (config.lastSha !== null && localSha !== null && config.lastSha !== localSha);
      const state =
        v2Info.cursor === v2.latest_seq && !localChanged
          ? 'in-sync'
          : v2Info.cursor < v2.latest_seq && localChanged
            ? 'diverged'
            : v2Info.cursor < v2.latest_seq
              ? 'behind'
              : 'ahead';
      if (config.protocol !== 'v2' && isAutoSyncVault(session.vaultPath)) {
        saveSyncConfig({
          ...config,
          protocol: 'v2',
          lastVersion: v2Info.cursor,
          lastSha: config.lastSha ?? localSha,
        });
      }
      return ok({
        configured: true,
        server_url: config.serverUrl,
        protocol: 'v2',
        state,
        localVersion: v2Info.cursor,
        remoteVersion: v2.latest_seq,
        localChanged,
        baselineKnown: true,
        localSha,
        remoteSha: null,
        size,
      });
    }
    const s = await syncState({ vaultPath: session.vaultPath, deviceSecret });
    return ok({ configured: true, server_url: config.serverUrl, ...s });
  }

  if (method === 'POST' && route === '/api/sync/config') {
    const { server_url } = parseJson<{ server_url?: string }>(body);
    if (!server_url?.trim()) return bad(400, 'server_url is required.');
    if (fs.existsSync(session.vaultPath) && !backupConfirmed(session.vaultPath)) return bad(409, SYNC_NEEDS_BACKUP_MESSAGE);
    const deviceSecret = deviceSecretOrError();
    const { accountId, token } = deriveSyncCreds(deviceSecret);
    let config;
    try {
      config = setSyncServer(server_url, accountId);
    } catch (err) {
      throw new SyncRequestError(err instanceof Error ? err.message : 'Invalid sync server URL.');
    }
    session.autoSync.resume();
    return ok({ server_url: config.serverUrl, account_id: tokenHash(token) });
  }

  if (method === 'POST' && route === '/api/sync/link-device') {
    if (!fs.existsSync(session.vaultPath)) return bad(400, 'Create a vault first.');
    if (!session.isUnlocked()) {
      return bad(423, 'Unlock your vault before linking a mobile device.');
    }
    const { passphrase } = parseJson<{ passphrase?: unknown }>(body);
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      return bad(400, 'Type your password first.');
    }
    const matched = await session.verifyPassphrase(passphrase);
    if (!matched) {
      return bad(401, 'That password didn\u2019t work.');
    }
    const deviceSecret = deviceSecretOrError();
    try {
      const qr = encodeDeviceLinkQr(deviceSecret);
      return ok({ size: qr.size, modules: qr.modules, expires_in_ms: 90_000 });
    } finally {
      memzero(deviceSecret);
    }
  }

  if (method === 'POST' && route === '/api/sync/push') {
    const deviceSecret = deviceSecretOrError();
    const cfg = loadSyncConfig();
    if (!cfg) return bad(400, 'Sync is not configured.');
    if (!session.isUnlocked()) {
      return bad(423, 'Unlock the vault before pushing (needed to stamp the sync generation).');
    }
    const masterKey = Buffer.from(session.keyHex(), 'hex');
    try {
      if (await session.withVault((v) => isV2MigratedVault(v))) {
        const res = await session.autoSync.runManual(() =>
          syncPersonalV2Cycle({
            vaultPath: session.vaultPath,
            masterKey,
            deviceSecret,
            serverUrl: cfg.serverUrl,
          }),
        );
        const bytes = fs.existsSync(session.vaultPath) ? fs.statSync(session.vaultPath).size : null;
        return ok({
          ok: true,
          protocol: 'v2',
          version: res.latestSeq,
          pulled: res.pulledCount,
          pushed: res.pushedCount,
          rebased: res.rebased,
          size: bytes === null ? null : vaultSizeReport(bytes),
        });
      }
      const result = await session.autoSync.runManual(() =>
        pushVault({ vaultPath: session.vaultPath, deviceSecret, masterKey }),
      );
      return ok(result);
    } finally {
      memzero(masterKey);
    }
  }

  if (method === 'POST' && route === '/api/sync/pull') {
    const deviceSecret = deviceSecretOrError();
    const cfg = loadSyncConfig();
    if (!cfg) return bad(400, 'Sync is not configured.');
    if (!session.isUnlocked()) return bad(423, 'Unlock the vault before pulling (needed to verify the download).');
    const input = parseJson<{ confirm?: unknown; version?: unknown; sha256?: unknown }>(body);
    const masterKey = Buffer.from(session.keyHex(), 'hex');
    const vaultPath = session.vaultPath;
    const review = (preview: Extract<PullPreview, { ok: true }>, code: string, message: string): ApiResponse => ({
      status: 409,
      body: { error: message, code, version: preview.version, sha256: preview.sha256, report: preview.report, backup_file: `${path.basename(vaultPath)}.bak`, review_command: 'northkeep sync pull' },
    });
    try {
      if (await session.withVault((v) => isV2MigratedVault(v))) {
        const res = await session.autoSync.runManual(() =>
          syncPersonalV2Cycle({
            vaultPath: session.vaultPath,
            masterKey,
            deviceSecret,
            serverUrl: cfg.serverUrl,
          }),
        );
        return ok({
          ok: true,
          protocol: 'v2',
          wroteVault: res.pulledCount > 0 || res.rebased,
          version: res.latestSeq,
          pulled: res.pulledCount,
          pushed: res.pushedCount,
          rebased: res.rebased,
        });
      }
      return await session.autoSync.runManual(async () => {
        if (input.confirm === true) {
          if (typeof input.version !== 'number' || typeof input.sha256 !== 'string') return bad(400, 'confirm needs the version and sha256 of the report you reviewed.');
          try {
            return ok(await confirmPull({ vaultPath, deviceSecret, masterKey, version: input.version, sha256: input.sha256 }));
          } catch (err) {
            if (err instanceof LocalChangedError) return { status: 409, body: { error: err.message, code: 'local_changed' } };
            if (!(err instanceof RemoteChangedError)) throw err;
            const again = await previewPull({ vaultPath, deviceSecret, masterKey });
            if (!again.ok) return ok(again);
            return review(again, 'remote_changed', err.message);
          }
        }
        const preview = await previewPull({ vaultPath, deviceSecret, masterKey });
        if (!preview.ok) return ok(preview);
        if (preview.wouldDrop) {
          const count = preview.report.only_here.length + preview.report.restored_deletes.length;
          return review(preview, 'pull_would_drop', `This pull would remove or bring back ${count} item${count === 1 ? '' : 's'} on ${devicePhrase(process.platform)}. Review it with: northkeep sync pull`);
        }
        return ok(await confirmPull({ vaultPath, deviceSecret, masterKey, version: preview.version, sha256: preview.sha256 }));
      });
    } finally {
      memzero(masterKey);
    }
  }

  if (method === 'GET' && route === '/api/sync/subscription') {
    const deviceSecret = deviceSecretOrError();
    if (!loadSyncConfig()) return ok({ configured: false });
    const access_ids = {
      sync: tokenHash(deriveSyncCreds(deviceSecret).token),
      cloud: tokenHash(deriveConnectorToken(deviceSecret)),
    };
    try {
      const sub = await subscriptionStatus({ deviceSecret });
      return ok({ configured: true, ...sub, access_ids });
    } catch {
      return ok({ configured: true, unreachable: true, billing: false, active: false, status: 'none', currentPeriodEnd: null, access_ids });
    }
  }

  if (method === 'POST' && route === '/api/sync/subscribe') {
    const deviceSecret = deviceSecretOrError();
    if (!loadSyncConfig()) return bad(400, 'Sync is not configured.');
    try {
      const url = await checkoutUrl({ deviceSecret });
      return ok({ url });
    } catch (err) {
      if (err instanceof AlreadySubscribedError) {
        return bad(409, 'You already have a subscription. Use Manage billing to change or cancel it.');
      }
      return bad(400, err instanceof Error ? err.message : 'Could not start a checkout.');
    }
  }

  if (method === 'POST' && route === '/api/sync/billing') {
    const deviceSecret = deviceSecretOrError();
    if (!loadSyncConfig()) return bad(400, 'Sync is not configured.');
    try {
      const url = await portalUrl({ deviceSecret });
      if (!url) return bad(404, 'No subscription found for this account.');
      return ok({ url });
    } catch {
      return bad(400, 'This sync server does not offer subscriptions.');
    }
  }

  if (method === 'GET' && route === '/api/share/status') {
    const config = loadConnectorConfig();
    const unlocked = session.isUnlocked();
    let vaultScopes: string[] = [];
    let sharedScopes: string[] | null = null;
    const counts: Record<string, number> = {};
    let shareable: ShareableScopes | null = null;
    if (unlocked) {
      await session.withVault((vault) => {
        foldSidecarScopesIntoVault(vault);
        sharedScopes = vault.sharedScopes();
        shareable = vault.shareableScopes();
        for (const entry of vault.list()) {
          counts[entry.scope] = (counts[entry.scope] ?? 0) + 1;
        }
      });
      vaultScopes = Object.keys(counts).sort();
    }
    return ok({
      configured: Boolean(config),
      server: config?.server ?? null,
      shared_scopes: sharedScopes,
      vault_scopes: vaultScopes,
      shareable,
      share_limits: { count: SHARED_ENTRIES_MAX, bytes: SHARED_TOTAL_MAX_BYTES },
      counts,
      unlocked,
      paired: connectorPaired(),
      last_pushed_at: connectorLastPushedAt(),
      auto_push: session.connectorAutoPush.status(),
      mcp_url: config ? connectorMcpUrl(config.server) : null,
    });
  }

  if (method === 'POST' && route === '/api/share/server') {
    const { server_url } = parseJson<{ server_url?: string }>(body);
    if (!server_url?.trim()) return bad(400, 'server_url is required.');
    let config;
    try {
      config = setConnectorServer(server_url);
    } catch (err) {
      throw new ShareRequestError(err instanceof Error ? err.message : 'Invalid connector server URL.');
    }
    return ok({ server: config.server, mcp_url: connectorMcpUrl(config.server) });
  }

  if (method === 'POST' && route === '/api/share/add') {
    const { scope } = parseJson<{ scope?: string }>(body);
    const targetScope = typeof scope === 'string' ? scope.trim() : '';
    if (!isShareableScopeName(targetScope)) return bad(400, 'Invalid scope.');
    return shareScopes(session, (vault) => vault.markScopesShared([targetScope]));
  }

  // ADR 0111: the scopes ticked in the Share all list, each with the count it showed.
  if (method === 'POST' && route === '/api/share/add-listed') {
    const { scopes } = parseJson<{ scopes?: unknown }>(body);
    if (!Array.isArray(scopes) || scopes.length === 0) return bad(400, 'Choose at least one scope.');
    const listed: Array<{ scope: string; count: number }> = [];
    for (const raw of scopes) {
      const { scope, count } = (raw ?? {}) as { scope?: unknown; count?: unknown };
      if (typeof scope !== 'string' || !isShareableScopeName(scope) || typeof count !== 'number' || !Number.isInteger(count)) {
        return bad(400, 'Each scope needs a name and the count that was shown.');
      }
      listed.push({ scope, count });
    }
    return shareScopes(session, (vault) => vault.shareListed(listed));
  }

  if (method === 'POST' && route === '/api/share/remove') {
    const { scope } = parseJson<{ scope?: string }>(body);
    const targetScope = typeof scope === 'string' ? scope.trim() : '';
    if (!targetScope) return bad(400, 'A scope is required.');
    const config = loadConnectorConfig();
    if (!config) return bad(400, 'Set a connector server first.');
    const deviceSecret = deviceSecretOrError();
    let deleted: number;
    let serverDone = false;
    try {
      deleted = await session.withVault(async (vault) => {
        foldSidecarScopesIntoVault(vault);
        const res = await unshareScope({ server: config.server, deviceSecret, bearer: await bearerFor(session, config.server, deviceSecret), scope: targetScope });
        serverDone = true;
        vault.setScopeShared(targetScope, false);
        vault.save();
        return res.deleted;
      });
    } catch (err) {
      if (err instanceof LockedError || err instanceof ConnectorMovedError) throw err;
      return bad(serverDone ? 500 : 502, serverDone ? UNSHARE_LOCAL_SAVE_FAILED_MESSAGE : UNSHARE_FAILED_MESSAGE);
    }
    return ok({ unshared: targetScope, deleted });
  }

  // ADR 0116. Where this vault stands with its online copy, and which of the four pages to show.
  if (method === 'GET' && route === '/api/share/key') {
    const config = loadConnectorConfig();
    if (!config) return ok({ page: null });
    if (!session.isUnlocked()) throw new LockedError();
    const sharing = (await session.withVault((vault) => vault.sharedScopes())).length > 0;
    // Nothing is asked of the server for someone who never shared, unless it has just refused them.
    if (!sharing && !connectorPaired() && query.get('refused') !== '1') return ok({ page: null });
    if (closedHere(config.server)) return ok({ page: null });
    const standing = await connectorStanding({ server: config.server, deviceSecret: deviceSecretOrError(), masterKey: () => session.masterKeyCopy() });
    const page = keyPage(standing, sharing);
    // Another device may have moved to a new copy since the automatic push stopped.
    if (standing.kind === 'ready') void session.connectorAutoPush.wake();
    const needs_password = keyNeedsPassword(standing, config.server, loadHostedRecord());
    return ok(page === 'safer' ? { page, needs_password, put_off: saferKeyPutOff() } : { page, needs_password, ...(standing.kind === 'ready' ? { old_open: standing.old_open } : {}) });
  }

  if (method === 'POST' && route === '/api/share/key') {
    const { action, url } = parseJson<{ action?: unknown; url?: unknown }>(body);
    const config = loadConnectorConfig();
    if (action === 'close_old') {
      // Also offered after "Delete my online copy", which forgets the saved address.
      const known = [...(config ? [config.server] : []), ...loadHostedRecord().closed.filter((c) => c.service === 'cloud').map((c) => c.url)];
      const server = url === undefined ? known[0] : known.find((k) => typeof url === 'string' && sameServer({ service: 'cloud', url: k }, { service: 'cloud', url }));
      if (server === undefined) return bad(404, 'That server is not on the list.');
      if (!session.isUnlocked()) throw new LockedError();
      return ok({ closed: await closeOldConnector({ server, deviceSecret: deviceSecretOrError(), masterKey: () => session.masterKeyCopy() }) });
    }
    if (!config) return bad(400, 'Set a connector server first.');
    if (action === 'later') {
      putOffSaferKey();
      return ok({});
    }
    if (!session.isUnlocked()) throw new LockedError();
    const deviceSecret = deviceSecretOrError();
    const access = { server: config.server, deviceSecret, masterKey: () => session.masterKeyCopy() };
    if (closedHere(config.server)) throw new HostedDataDeletedError();
    if (action === 'safer') {
      const result = await swapConnector(access);
      session.connectorAutoPush.resume();
      return ok({ page: result === 'done' ? 'done' : result === 'not_needed' ? null : 'moved' });
    }
    if (action === 'start_again') {
      const entitlement = await maybeEntitlement(deviceSecret);
      // First, so a new copy whose answer is lost is still filled by the next automatic push.
      forgetConnectorPush();
      session.connectorAutoPush.resume();
      const { bearer, old_open } = await startAgainConnector({ ...access, ...(entitlement ? { entitlement } : {}) });
      // Again: an automatic push may have met the old answer while the request was out.
      session.connectorAutoPush.resume();
      try {
        const push = await manualPush(session, config.server, deviceSecret, bearer, entitlement);
        return ok({ old_open, pushed: push?.pushed ?? 0 });
      } catch (err) {
        return ok({ old_open, pushed: 0, push_error: err instanceof Error ? err.message : String(err) });
      }
    }
    return bad(400, 'action must be "safer", "later", "start_again" or "close_old".');
  }

  if (method === 'POST' && route === '/api/share/pair') {
    const config = loadConnectorConfig();
    if (!config) return bad(400, 'Set a connector server first.');
    const deviceSecret = deviceSecretOrError();
    const entitlement = await maybeEntitlement(deviceSecret);
    const bearer = await bearerFor(session, config.server, deviceSecret, entitlement, true);
    const code = await startPairing({ server: config.server, deviceSecret, bearer, entitlement });
    markConnectorPaired();
    return ok({ code, mcp_url: connectorMcpUrl(config.server), expires_in_seconds: 600 });
  }

  if (method === 'POST' && route === '/api/share/sync') {
    const config = loadConnectorConfig();
    if (!config) return bad(400, 'Set a connector server first.');
    const input = parseJson<{ dry_run?: unknown; approve?: { server_ids?: unknown; forget_ids?: unknown; replace_ids?: unknown } }>(body);
    if (input.dry_run !== undefined && typeof input.dry_run !== 'boolean') return bad(400, 'dry_run must be true or false.');
    const approve = {
      server_ids: stringList(input.approve?.server_ids),
      forget_ids: stringList(input.approve?.forget_ids),
      replace_ids: stringList(input.approve?.replace_ids),
    };
    if (approve.server_ids === null || approve.forget_ids === null || approve.replace_ids === null) {
      return bad(400, 'approve.server_ids, approve.forget_ids and approve.replace_ids must be lists of ids.');
    }
    const deviceSecret = deviceSecretOrError();
    const before = await session.withVault((vault) => {
      foldSidecarScopesIntoVault(vault);
      return vault.sharedScopes();
    });
    if (before.length === 0 && !connectorPaired()) return bad(400, 'No scopes are shared yet.');
    const entitlement = await maybeEntitlement(deviceSecret);
    const bearer = await bearerFor(session, config.server, deviceSecret, entitlement, before.length > 0);
    const conn = { server: config.server, deviceSecret, bearer, ...(entitlement ? { entitlement } : {}) };
    if (input.dry_run !== false) {
      const pending = await fetchPending({ ...conn, replaces: true, answers: true, tidies: true, pages: true });
      return ok(await session.withVault((vault) => {
        const plan = planDownSync({ vault, pending });
        return describePlanForPage(plan, revisionTimes(vault, [...plan.replacements, ...plan.conflicts].map((r) => r.scope)));
      }));
    }
    await assertDeviceCanPush({ vaultPath: session.vaultPath, deviceSecret });
    const down = await session.withVault((vault) => applyDownSync({
      ...conn,
      vault,
      approve: { server_ids: approve.server_ids!, forget_ids: approve.forget_ids!, replace_ids: approve.replace_ids! },
      holdReplaceAcks: loadSyncConfig() !== null && isAutoSyncVault(session.vaultPath),
    }));
    const after = await session.withVault((vault) => vault.sharedScopes());
    let push: PushSharedResult | null = null;
    let pushError: string | null = null;
    let pushOversize: OversizeSharedEntry | null = null;
    try {
      push = await manualPush(session, config.server, deviceSecret, bearer, entitlement, false, async () => {
        await ackHeldAfterPush({ ...conn, held: down });
      });
      await ackTidiesAfterPush({ ...conn, held: down }).catch(() => 0);
    } catch (err) {
      pushError = err instanceof Error ? err.message : String(err);
      if (err instanceof ConnectorOversizeError) pushOversize = err.entries[0] ?? null;
    }
    const review = down.needs_review.replacements.length + down.needs_review.forgets.length + down.needs_review.cloud_replaces.length;
    const reviewParts: string[] = [];
    if (review > 0) reviewParts.push(`${review} change${review === 1 ? '' : 's'} need${review === 1 ? 's' : ''} your review before ${review === 1 ? 'it is' : 'they are'} applied. Run: northkeep share sync`);
    for (const c of down.conflicts) {
      reviewParts.push(
        c.kind === 'page'
          ? `Living Page ${c.page_key ?? c.project} (${c.scope}) has a cloud version that was not applied. Run: northkeep share conflicts --show ${c.page_key ?? c.project}`
          : `Project ${c.project} has a cloud version that was not applied. Run: northkeep share conflicts --show ${c.project}`,
      );
    }
    return ok({
      added: down.added,
      replaced: down.replaced,
      forgotten: down.forgotten,
      cloud_replaced: down.cloud_replaced,
      cloud_answers: down.cloud_answers,
      cloud_tidies: down.cloud_tidies,
      deduped: down.deduped,
      discarded: down.discarded,
      held: down.held,
      held_scopes: down.held_scopes,
      held_messages: down.held_scopes.map((s) => holdMessage(heldSlug(s))),
      skipped: down.skipped,
      conflicts: down.conflicts.map(({ content: _content, ...c }) => c),
      needs_review: down.needs_review,
      review_messages: reviewParts,
      pushed: push?.pushed ?? 0,
      scopes: push?.scopes ?? [],
      ...(pushError !== null ? { push_error: pushError } : {}),
      ...(pushOversize !== null ? { push_oversize: pushOversize } : {}),
      newly_shared: after.filter((s) => !before.includes(s)),
    });
  }

  if (method === 'GET' && route === '/api/share/conflicts') {
    const config = loadConnectorConfig();
    if (!config) return bad(400, 'Set a connector server first.');
    const deviceSecret = deviceSecretOrError();
    const shared = await session.withVault((vault) => vault.sharedScopes());
    if (shared.length === 0 && !connectorPaired()) return ok({ conflicts: [], local: {} });
    const entitlement = await maybeEntitlement(deviceSecret);
    const bearer = await bearerFor(session, config.server, deviceSecret, entitlement);
    const pending = await fetchPending({ server: config.server, deviceSecret, bearer, ...(entitlement ? { entitlement } : {}), replaces: true, answers: true, tidies: true, pages: true });
    return ok(await session.withVault((vault) => {
      const conflicts = planDownSync({ vault, pending }).conflicts;
      const times = revisionTimes(vault, conflicts.map((c) => c.scope));
      const local: Record<string, { revision: string; content: string; updated_at: string; writer: { host: string; host_version: string | null } | null } | null> = {};
      const history = new Map<string, string[]>();
      const conflictDocKey = (c: { kind?: 'project' | 'page'; scope: string; project: string; page_key?: string }) =>
        c.kind === 'page' ? `${c.scope}\0${c.page_key ?? c.project}` : c.project;
      for (const c of conflicts) {
        const key = conflictDocKey(c);
        if (key in local) continue;
        const workingRows = vault.list({ scope: c.scope, type: 'working', includeSuperseded: true });
        const rows =
          c.kind === 'page'
            ? workingRows.filter((r) => extractLivingPageMeta(r)?.key === (c.page_key ?? c.project))
            : workingRows;
        const heads = rows.filter((r) => r.superseded_at === null);
        const head = heads.length === 1 ? heads[0]! : null;
        const writer = head ? readProjectProvenance(head) : null;
        const entry = head ? { revision: head.id, content: head.content, updated_at: head.created_at, writer: writer ? { host: writer.host, host_version: writer.host_version } : null } : null;
        local[key] = entry;
        if (!(c.project in local)) local[c.project] = entry;
        history.set(key, rows.filter((r) => r.superseded_at !== null).map((r) => r.content));
      }
      return {
        conflicts: conflicts.map((c) => ({ ...c, base_updated_at: baseTime(times, c.base_revision), in_history: history.get(conflictDocKey(c))?.includes(c.content) ?? false })),
        local,
      };
    }));
  }

  if (method === 'POST' && route === '/api/share/resolve') {
    const config = loadConnectorConfig();
    if (!config) return bad(400, 'Set a connector server first.');
    const input = parseJson<{ kind?: unknown; project?: unknown; page?: unknown; scope?: unknown; choice?: unknown; server_id?: unknown; server_ids?: unknown; expected_revision?: unknown }>(body);
    const rawScope = input.scope === undefined ? undefined : typeof input.scope === 'string' ? input.scope.trim() : null;
    if (rawScope === null || (rawScope !== undefined && (rawScope.length === 0 || isProjectScope(rawScope)))) {
      return bad(400, 'scope must be a collection scope name.');
    }
    const isPage =
      input.kind === 'page' ||
      input.page !== undefined ||
      rawScope !== undefined ||
      (typeof input.project === 'string' && parseLivingPageKey(input.project) !== null && input.project.includes(':'));
    const pageKey = typeof input.page === 'string' ? input.page : typeof input.project === 'string' ? input.project : '';
    if (isPage) {
      if (!parseLivingPageKey(pageKey)) return bad(400, 'page must be a valid Living Page key.');
    } else if (typeof input.project !== 'string' || !/^[a-z0-9-]{1,40}$/.test(input.project)) {
      return bad(400, 'project must be a project name.');
    }
    if (input.choice !== 'take-theirs' && input.choice !== 'keep-mine') return bad(400, 'choice must be take-theirs or keep-mine.');
    if (input.server_id !== undefined && typeof input.server_id !== 'string') return bad(400, 'server_id must be a string.');
    const shownIds = input.server_ids;
    if (shownIds !== undefined && (input.choice !== 'keep-mine' || !Array.isArray(shownIds) || shownIds.length === 0 || !shownIds.every((one) => typeof one === 'string'))) return bad(400, 'server_ids must be a list of ids, and only with keep-mine.');
    if (input.expected_revision !== undefined && input.expected_revision !== null && typeof input.expected_revision !== 'string') return bad(400, 'expected_revision must be a string.');
    const deviceSecret = deviceSecretOrError();
    await assertDeviceCanPush({ vaultPath: session.vaultPath, deviceSecret });
    const entitlement = await maybeEntitlement(deviceSecret);
    const bearer = await bearerFor(session, config.server, deviceSecret, entitlement);
    const choice = input.choice;
    let resolved;
    try {
      resolved = await session.withVault((vault) =>
        resolveConflict({
          server: config.server,
          deviceSecret,
          bearer,
          vault,
          ...(isPage ? { kind: 'page' as const, page: pageKey, ...(rawScope ? { scope: rawScope } : {}) } : { project: input.project as string }),
          choice,
          ...(entitlement ? { entitlement } : {}),
          ...(typeof input.server_id === 'string' ? { server_id: input.server_id } : {}),
          ...(shownIds !== undefined ? { server_ids: shownIds as string[] } : {}),
          ...(input.expected_revision !== undefined ? { expected_revision: input.expected_revision as string | null } : {}),
        }),
      );
    } catch (err) {
      if (err instanceof ProjectHandoffError || err instanceof LivingPageError) return { status: 409, body: { error: err.message, code: err.code } };
      throw err;
    }
    try {
      const push = await manualPush(session, config.server, deviceSecret, bearer, entitlement);
      return ok({ ...resolved, pushed: push?.pushed ?? 0 });
    } catch (err) {
      const oversize = err instanceof ConnectorOversizeError ? { push_oversize: err.entries[0] } : {};
      return ok({ ...resolved, pushed: 0, push_error: err instanceof Error ? err.message : String(err), ...oversize });
    }
  }

  if (method === 'POST' && route === '/api/share/push') {
    const config = loadConnectorConfig();
    if (!config) return bad(400, 'Set a connector server first.');
    const input = parseJson<{ reset_order?: unknown }>(body);
    if (input.reset_order !== undefined && typeof input.reset_order !== 'boolean') return bad(400, 'reset_order must be true or false.');
    const deviceSecret = deviceSecretOrError();
    const entitlement = await maybeEntitlement(deviceSecret);
    if (!session.isUnlocked()) throw new LockedError();
    const bearer = await bearerFor(session, config.server, deviceSecret, entitlement, true);
    const push = await manualPush(session, config.server, deviceSecret, bearer, entitlement, input.reset_order === true);
    if (push === null) return bad(400, 'No scopes are shared yet.');
    return ok(push);
  }

  if (method === 'GET' && route === '/api/share/auto-push') {
    return ok(session.connectorAutoPush.status());
  }
  if (method === 'POST' && route === '/api/share/auto-push') {
    const input = parseJson<{ enabled?: unknown }>(body);
    if (typeof input.enabled !== 'boolean') return bad(400, 'enabled must be true or false.');
    if (!loadConnectorConfig()) return bad(400, 'Set a connector server first.');
    setConnectorAutoPush(input.enabled);
    session.connectorAutoPush.resume();
    if (input.enabled) await session.connectorAutoPush.wake();
    return ok(session.connectorAutoPush.status());
  }

  if (method === 'POST' && route === '/api/settings/look') {
    const { look } = parseJson<{ look?: unknown }>(body);
    if (!isLook(look)) return bad(400, 'look must be light, dark or match.');
    writeLook(look);
    return ok({ look });
  }

  if (method === 'POST' && route === '/api/settings/mcp-milestone-confirm') {
    const input = parseJson<{ enabled?: unknown }>(body);
    if (typeof input.enabled !== 'boolean') return bad(400, 'enabled must be true or false.');
    const enabled = input.enabled;
    await session.withVault((vault) => {
      vault.setAllowMcpMilestoneConfirm(enabled);
      vault.save();
    });
    return ok({ allow_mcp_milestone_confirm: enabled });
  }

  if (method === 'GET' && route === '/api/providers') {
    return ok({
      endpoints: listEndpoints().map(withBadge),
      default_id: getDefaultEndpoint()?.id ?? null,
    });
  }

  if (method === 'GET' && route === '/api/provider-catalog') {
    return ok({ providers: KNOWN_PROVIDERS });
  }

  if (method === 'POST' && route === '/api/providers') {
    const { label, base_url, model, api_key, kind } = parseJson<{
      label?: string;
      base_url?: string;
      model?: string;
      api_key?: string;
      kind?: string;
    }>(body);
    if (!label?.trim() || !base_url?.trim() || !model?.trim()) {
      return bad(400, 'label, base_url, and model are required.');
    }
    if (kind !== undefined && kind !== 'openai-compatible' && kind !== 'anthropic') {
      return bad(400, 'kind must be openai-compatible or anthropic.');
    }
    let endpoint;
    try {
      endpoint = addEndpoint({
        label,
        baseUrl: base_url,
        model,
        ...(kind ? { kind } : {}),
        ...(api_key ? { apiKey: api_key } : {}),
      });
    } catch (err) {
      if (err instanceof EndpointExistsError) return bad(409, err.message);
      throw err;
    }
    return ok({ endpoint: withBadge(endpoint) });
  }

  const providerMatch = /^\/api\/providers\/([a-z0-9-]{1,40})(\/default)?$/.exec(route);
  if (providerMatch) {
    const id = providerMatch[1]!;
    if (method === 'DELETE' && !providerMatch[2]) {
      return removeEndpoint(id) ? ok({ removed: id }) : bad(404, 'Unknown endpoint.');
    }
    if (method === 'POST' && providerMatch[2]) {
      setDefaultEndpoint(id);
      return ok({ default_id: id });
    }
  }

  if (method === 'GET' && route === '/api/models') {
    const endpointId = query.get('endpoint');
    const base = query.get('base');
    let baseUrl: string;
    let apiKey: string | undefined;
    let kind = 'openai-compatible';
    if (endpointId) {
      const endpoint = getEndpoint(endpointId);
      if (!endpoint) return bad(404, 'Unknown endpoint.');
      baseUrl = endpoint.baseUrl;
      kind = endpoint.kind;
      apiKey = getEndpointKey(endpointId) ?? undefined;
    } else if (base) {
      baseUrl = base;
    } else {
      return bad(400, 'endpoint or base required.');
    }
    const provider =
      kind === 'anthropic' && apiKey
        ? createAnthropicProvider({ apiKey, baseUrl })
        : createOpenAICompatibleProvider({ baseUrl, ...(apiKey ? { apiKey } : {}) });
    try {
      const models = await provider.listModels();
      const costs: Record<string, string> = {};
      for (const m of models) {
        const tier = lookupModel(m)?.costTier;
        if (tier) costs[m] = tier;
      }
      return ok({ models, tier: classifyEndpoint(baseUrl).tier, costs });
    } catch {
      return bad(502, 'Could not list models from that endpoint. Is it running?');
    }
  }

  if (method === 'GET' && route === '/api/local/status') {
    const state = await ollamaState().catch(() => 'not-installed' as const);
    return ok({ state, recommended: recommendLocalModel(), hardware: detectHardware() });
  }

  if (method === 'POST' && route === '/api/local/pull') {
    const { model } = parseJson<{ model?: string }>(body);
    if (typeof model !== 'string' || !/^[a-z0-9._:-]{1,64}$/i.test(model)) {
      return bad(400, 'A valid Ollama model tag is required.');
    }
    evictStalePullJobs();
    const job: PullJob = {
      id: randomUUID(),
      createdAt: Date.now(),
      model,
      status: 'starting',
      completed: 0,
      total: 0,
      done: false,
    };
    pullJobs.set(job.id, job);
    void createOllamaClient()
      .pull(model, (p) => {
        job.status = p.status;
        if (typeof p.completedBytes === 'number') job.completed = p.completedBytes;
        if (typeof p.totalBytes === 'number') job.total = p.totalBytes;
      })
      .then(() => {
        try {
          const already = listEndpoints().some(
            (e) => e.model === model && e.baseUrl === 'http://127.0.0.1:11434',
          );
          if (!already) {
            addEndpoint({
              label: localModelLabel(process.platform, model),
              baseUrl: 'http://127.0.0.1:11434',
              model,
              kind: 'openai-compatible',
            });
          }
          job.status = 'success';
        } catch (err) {
          job.error = 'Model pulled, but adding the endpoint failed: ' + (err instanceof Error ? err.message : String(err));
        }
        job.done = true;
      })
      .catch((err: unknown) => {
        job.status = 'failed';
        job.error = err instanceof Error ? err.message : String(err);
        job.done = true;
      });
    return ok({ job_id: job.id });
  }

  const pullMatch = /^\/api\/local\/pull\/([0-9a-f-]{36})\/progress$/.exec(route);
  if (method === 'GET' && pullMatch) {
    const job = pullJobs.get(pullMatch[1]!);
    if (!job) return bad(404, 'Unknown pull job.');
    return ok({
      status: job.status,
      completed: job.completed,
      total: job.total,
      done: job.done,
      error: job.error,
    });
  }

  if (method === 'GET' && route === '/api/connect') {
    const scopesInVault = session.isUnlocked()
      ? await session.withVault((vault) => vault.scopes())
      : [];
    // Async: `claude mcp get` can take seconds and must not stall other requests.
    const target = async (id: ConnectTarget, label: string, available: boolean | Promise<boolean>) => {
      const [status, isAvailable] = await Promise.all([connectStatusAsync(id), available]);
      return { id, label, available: isAvailable, connected: status.connected, scopes: status.scopes ?? null };
    };
    return ok({
      targets: await Promise.all([
        target('claude-desktop', 'Claude Desktop', true),
        target('claude-code', 'Claude Code', claudeCodeAvailableAsync()),
        target('chatgpt', 'ChatGPT', true),
        target('cursor', 'Cursor', true),
        target('antigravity', 'Antigravity', antigravityAvailable()),
      ]),
      scopes_in_vault: scopesInVault,
    });
  }

  const connectMatch = /^\/api\/(connect|disconnect)\/([a-z-]+)$/.exec(route);
  if (method === 'POST' && connectMatch) {
    const rawTarget = connectMatch[2];
    let target: ConnectTarget;
    switch (rawTarget) {
      case 'claude-desktop':
      case 'claude-code':
      case 'chatgpt':
      case 'cursor':
      case 'antigravity':
        target = rawTarget;
        break;
      default:
        return bad(400, 'Unknown target: must be claude-desktop, claude-code, chatgpt, cursor, or antigravity.');
    }
    try {
      if (connectMatch[1] === 'connect') {
        const { scopes } = parseJson<{ scopes?: string[] }>(body);
        if (scopes !== undefined && (!Array.isArray(scopes) || !scopes.every((s) => typeof s === 'string'))) {
          return bad(400, 'scopes must be an array of strings.');
        }
        return ok(connect(target, { scopes }));
      }
      return ok(disconnect(target));
    } catch (err) {
      return bad(400, err instanceof Error ? err.message : String(err));
    }
  }

  if (method === 'GET' && route === '/api/contract') {
    const row = (id: 'claude' | 'codex', label: string, detected: boolean) => {
      const s = contractStatus(id);
      return { id, label, status: s.status, path: s.path, message: s.message ?? null, detected };
    };
    return ok({
      contract_text: CONTRACT_TEXT,
      targets: [
        row('claude', 'Claude Code', true),
        row('codex', 'Codex', isCodexDetected()),
      ],
    });
  }

  const contractMatch = /^\/api\/contract\/(install|uninstall)\/([a-z-]+)$/.exec(route);
  if (method === 'POST' && contractMatch) {
    const rawTarget = contractMatch[2];
    let target: ContractTarget;
    switch (rawTarget) {
      case 'claude':
      case 'codex':
        target = rawTarget;
        break;
      default:
        return bad(400, 'Unknown target: must be claude or codex.');
    }
    try {
      if (contractMatch[1] === 'install') {
        return ok(installContract(target));
      }
      return ok(uninstallContract(target));
    } catch (err) {
      return bad(400, err instanceof Error ? err.message : String(err));
    }
  }

  if (method === 'GET' && route === '/api/review/api-options') {
    const endpoints = listReviewApiEndpoints().map((e) => ({
      id: e.id,
      label: e.label,
      host: new URL(e.baseUrl).host,
      model: e.model,
    }));
    return ok({ endpoints });
  }

  if (method === 'POST' && route === '/api/review/preflight') {
    return reviewPreflight(session, body);
  }

  if (method === 'POST' && route === '/api/review/run') {
    return startReviewRun(session, body);
  }

  if (method === 'GET' && route === '/api/review/collections') {
    return ok(await session.withVault((vault) => {
      const entries = selectReviewEntries(vault.list());
      const shared = new Set(vault.sharedScopes());
      const counts = new Map<string, number>();
      for (const entry of entries) counts.set(entry.scope, (counts.get(entry.scope) ?? 0) + 1);
      return {
        vault_id: vault.getVaultId(),
        collections: [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([scope, count]) => ({ scope, count, shared: shared.has(scope) })),
        project_docs_excluded: true,
      };
    }));
  }

  if (method === 'GET' && route === '/api/review/report') {
    const payload = await session.withVault((vault) => {
        const report = loadReviewReport(session.vaultPath);
        if (report === null) return null;
        if (report.schema !== 'northkeep-review-report/2') return { ...report, read_only: true };
        assertReportVault(report, session.vaultPath, vault.getVaultId());
        reconcileReviewOperations(vault, report, session.vaultPath);
        const live = vault.list({ includeForgotten: true, includeSuperseded: true });
        const byId = new Map(live.map((e) => [e.id, e]));
        return {
          ...report,
          proposals: report.proposals.map((proposal) => ({ ...proposal, proposal_fingerprint: proposalFingerprint(proposal) })),
          live_entries: Object.fromEntries(
            [...new Set(report.proposals.flatMap((p) => p.entry_ids))]
              .map((id) => {
                const e = byId.get(id);
                return [
                  id,
                  e
                    ? { ...e }
                    : { id, content: '', scope: '', type: '', created_at: '', missing: true },
                ];
              }),
          ),
        };
      });
    return payload === null ? bad(404, 'No review pass report yet.') : ok(payload);
  }

  if (method === 'GET' && route === '/api/review/history') {
    return ok(await session.withVault((vault) => {
      const report = loadReviewReport(session.vaultPath);
      if (report === null || report.schema !== 'northkeep-review-report/2') throw new BadJsonError('No current review history.');
      assertReportVault(report, session.vaultPath, vault.getVaultId());
      reconcileReviewOperations(vault, report, session.vaultPath);
      return { report_id: report.report_id, operations: report.operations.filter((op) => op.status === 'committed') };
    }));
  }

  if (method === 'POST' && route === '/api/review/restore') {
    const request = parseJson<{report_id?:string;operation_id?:string;receipt_id?:string;expected_head_id?:string;expected_content?:string}>(body);
    return ok(await session.withVault((vault) => {
      const report = requireV2Report(session.vaultPath);
      assertReportVault(report, session.vaultPath, vault.getVaultId());
      reconcileReviewOperations(vault, report, session.vaultPath);
      const receipt = restoreReviewOperation(vault, report, session.vaultPath, vault.getVaultId(), request as Parameters<typeof restoreReviewOperation>[4]);
      return { ok: true, receipt };
    }));
  }

  const reviewJobMatch = /^\/api\/review\/(?:job|progress)\/([0-9a-f-]{36})$/.exec(route);
  if (method === 'GET' && reviewJobMatch) {
    if (!session.isUnlocked()) return bad(423, 'Vault is locked.');
    const job = reviewJobs.get(reviewJobMatch[1]!);
    if (!job || path.resolve(job.vaultPath) !== path.resolve(session.vaultPath)) return bad(404, 'Unknown review job.');
    return ok({
      status: job.status,
      phase: job.phase,
      done: job.status !== 'running',
      error: job.error,
      progress: job.progress,
      degraded: job.degraded,
      warning: job.warning,
    });
  }

  const reviewAct = /^\/api\/review\/([0-9a-f]{8})\/(accept|reject|keep|forget|unresolved)$/.exec(route);
  if (method === 'POST' && reviewAct) {
    const proposalId = reviewAct[1]!;
    const action = reviewAct[2]!;
    const request = parseJson<Record<string, unknown>>(body) as unknown as Parameters<typeof applyReviewAction>[6];
    return ok(await session.withVault((vault) => {
      const report = requireV2Report(session.vaultPath);
      assertReportVault(report, session.vaultPath, vault.getVaultId());
      reconcileReviewOperations(vault, report, session.vaultPath);
      const proposal = report.proposals.find((p) => p.id === proposalId);
      if (!proposal) throw new BadJsonError('Unknown proposal.');
      if (request.report_id !== report.report_id || request.proposal_fingerprint !== proposalFingerprint(proposal)) throw new BadJsonError('Obsolete or changed review action.');
      if (action === 'accept' || action === 'forget') {
        const receipt = applyReviewAction(vault, report, session.vaultPath, vault.getVaultId(), proposalId, action, request);
        return { ok: true, receipt };
      }
      const receipt = recordReviewDecision(vault, report, session.vaultPath, vault.getVaultId(), proposalId, action as 'reject' | 'keep' | 'unresolved', request);
      return { ok: true, receipt };
    }));
  }

  if (method === 'POST' && route === '/api/import/upload') {
    return startImport(session, query, body);
  }

  const jobMatch = /^\/api\/import\/([0-9a-f-]{36})\/(progress|candidates|commit)$/.exec(route);
  if (jobMatch) {
    const job = jobs.get(jobMatch[1]!);
    if (!job) return bad(404, 'Unknown import job.');
    if (method === 'GET' && jobMatch[2] === 'progress') {
      return ok({
        status: job.status,
        done: job.done,
        total: job.total,
        degraded: job.degraded,
        error: job.error,
        candidate_count: job.candidates.length,
      });
    }
    if (method === 'GET' && jobMatch[2] === 'candidates') {
      if (job.status !== 'ready') return bad(409, `Job is ${job.status}.`);
      return ok({
        candidates: job.candidates.map((c, index) => ({
          index,
          type: c.type,
          content: c.content,
          confidence: c.confidence,
          conversation_title: c.origin.conversation_title ?? null,
        })),
        conflicts: job.conflicts.slice(0, 25),
        duplicates_dropped: job.duplicatesDropped,
        degraded: job.degraded,
      });
    }
    if (method === 'POST' && jobMatch[2] === 'commit') {
      if (job.status !== 'ready') return bad(409, `Job is ${job.status}.`);
      const { approved, scope } = parseJson<{ approved?: number[]; scope?: string }>(body);
      if (!Array.isArray(approved)) return bad(400, 'approved must be an array of candidate indexes.');
      const targetScope = (scope ?? 'personal').trim() || 'personal';
      if (!/^[a-z0-9:_.-]{1,64}$/i.test(targetScope)) return bad(400, 'Invalid scope.');
      const chosen = approved
        .filter((i): i is number => Number.isInteger(i) && i >= 0 && i < job.candidates.length)
        .map((i) => job.candidates[i]!);
      if (chosen.some((candidate) => projectWorkingMemoryMessage(candidate.type, targetScope) !== null)) {
        return bad(400, PROJECT_WORKING_MEMORY_MESSAGE);
      }
      const written = await session.withVault((vault) => {
        for (const candidate of chosen) {
          vault.remember({
            content: candidate.content,
            type: candidate.type,
            scope: targetScope,
            source: `import:${job.source}`,
            sourceModel: job.degraded ? 'heuristic' : EXTRACT_MODEL,
            confidence: candidate.confidence,
            metadata:
              candidate.origin.conversation_title !== undefined
                ? {
                    conversation_id: candidate.origin.conversation_id,
                    conversation_title: candidate.origin.conversation_title,
                  }
                : null,
          });
        }
        vault.save();
        return chosen.length;
      });
      job.candidates = [];
      jobs.delete(job.id);
      return ok({ imported: written });
    }
  }

  return bad(404, 'Not found.');
}

async function startImport(
  session: UiSession,
  query: URLSearchParams,
  body: Buffer,
): Promise<ApiResponse> {
  const source = query.get('source');
  if (source !== 'chatgpt' && source !== 'claude' && source !== 'paste') {
    return bad(400, 'source must be chatgpt | claude | paste.');
  }
  const filename = (query.get('filename') ?? 'upload').replace(/[^a-zA-Z0-9._-]/g, '_');
  if (body.length === 0) return bad(400, 'Empty upload.');
  if (body.length > MAX_UPLOAD_BYTES) return bad(413, 'Upload too large (512 MB max).');

  const existing = await session.withVault((vault) => vault.list({ includeForgotten: true }));

  const tempPath = path.join(northkeepHome(), `.upload-${randomUUID()}-${filename}`);
  fs.mkdirSync(northkeepHome(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(tempPath, body, { mode: 0o600 });

  evictStaleJobs();
  const job: ImportJob = {
    id: randomUUID(),
    createdAt: Date.now(),
    source,
    status: 'extracting',
    total: 0,
    done: 0,
    degraded: false,
    candidates: [],
    conflicts: [],
    duplicatesDropped: 0,
  };
  jobs.set(job.id, job);

  try {
    if (source === 'paste') {
      const parsed = parsePasteFile(tempPath);
      if (parsed.length === 0) {
        throw new Error('That doesn\'t look like the app\'s answer. Send it the text from step 1, then copy its whole reply.');
      }
      const deduped = dedupeCandidates(parsed, existing);
      job.candidates = deduped.unique;
      job.conflicts = deduped.conflicts;
      job.duplicatesDropped = deduped.duplicatesDropped;
      job.total = parsed.length;
      job.done = parsed.length;
      job.status = 'ready';
    } else {
      const parseWith = (s: 'chatgpt' | 'claude'): ImportedConversation[] =>
        s === 'chatgpt' ? parseChatgptExport(tempPath) : parseClaudeExport(tempPath);
      const alt: 'chatgpt' | 'claude' = source === 'chatgpt' ? 'claude' : 'chatgpt';
      let conversations: ImportedConversation[] = [];
      let primaryErr: unknown;
      try {
        conversations = parseWith(source);
      } catch (e) {
        primaryErr = e;
      }
      if (conversations.length === 0) {
        try {
          const altConversations = parseWith(alt);
          if (altConversations.length > 0) {
            conversations = altConversations;
            job.source = alt;
          }
        } catch {
          /* keep primaryErr for the message below */
        }
      }
      if (conversations.length === 0) {
        throw primaryErr instanceof Error ? primaryErr : new Error('No conversations found in that file.');
      }
      job.total = conversations.length;
      void runImport(conversations, {
        existing,
        onProgress: (done, _total, mode) => {
          job.done = done;
          if (mode === 'heuristic') job.degraded = true;
        },
      })
        .then((result) => {
          job.candidates = result.candidates;
          job.conflicts = result.conflicts;
          job.duplicatesDropped = result.duplicatesDropped;
          job.degraded = result.degraded;
          job.status = 'ready';
        })
        .catch((err: unknown) => {
          job.status = 'failed';
          job.error = err instanceof Error ? err.message : String(err);
        });
    }
  } catch (err) {
    job.status = 'failed';
    job.error = err instanceof Error ? err.message : String(err);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
  return ok({ job_id: job.id, total: job.total, status: job.status, error: job.error });
}

function reviewApiHost(baseUrl: string): string {
  return new URL(baseUrl).host;
}

function snapshotReviewSelection(
  entries: MemoryEntry[],
  shared: string[],
): {
  selected: MemoryEntry[];
  scopes: Array<{ scope: string; count: number; shared: boolean }>;
  memory_count: number;
  selection_fingerprint: string;
} {
  const selected = selectReviewEntries(entries);
  const counts = new Map<string, number>();
  for (const e of selected) {
    counts.set(e.scope, (counts.get(e.scope) ?? 0) + 1);
  }
  const sharedSet = new Set(shared);
  const scopes = [...counts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([scope, count]) => ({ scope, count, shared: sharedSet.has(scope) }));
  return {
    selected,
    scopes,
    memory_count: selected.length,
    selection_fingerprint: reviewSelectionFingerprint(scopes, selected.length),
  };
}

function requireBoundedReviewEndpoint(endpointId: string):
  | { ok: true; endpoint: NonNullable<ReturnType<typeof getEndpoint>>; host: string }
  | { ok: false; response: ApiResponse } {
  if (endpointId.length === 0) {
    return { ok: false, response: bad(400, 'endpoint_id is required.') };
  }
  const endpoint = getEndpoint(endpointId);
  if (!endpoint) {
    return { ok: false, response: bad(400, 'Unknown endpoint.') };
  }
  let tier: ReturnType<typeof classifyEndpoint>['tier'];
  try {
    tier = classifyEndpoint(endpoint.baseUrl).tier;
  } catch {
    return { ok: false, response: bad(400, 'That endpoint is local. Use Review pass for on-device models.') };
  }
  if (tier !== 'bounded') {
    return { ok: false, response: bad(400, 'That endpoint is local. Use Review pass for on-device models.') };
  }
  if (claudeModelRefusedForReview(endpoint.model)) {
    return { ok: false, response: bad(400, REVIEW_MODEL_FLOOR_MESSAGE) };
  }
  return { ok: true, endpoint, host: reviewApiHost(endpoint.baseUrl) };
}

async function reviewPreflight(session: UiSession, body: Buffer): Promise<ApiResponse> {
  const { endpoint_id, scopes, tier } = parseJson<{ endpoint_id?: string; scopes?: string[]; tier?: unknown }>(body);
  if (typeof endpoint_id !== 'string' || endpoint_id.length === 0) {
    return bad(400, 'endpoint_id is required.');
  }
  const checked = requireBoundedReviewEndpoint(endpoint_id);
  if (!checked.ok) return checked.response;
  if (!isReviewTier(tier)) return bad(400, 'tier must be 1, 2 or 3.');
  const snapshot = await session.withVault((vault) => ({
    entries: vault.list(),
    shared: vault.sharedScopes(),
    vault_id: vault.getVaultId(),
  }));
  const selection = snapshotReviewSelection(snapshot.entries, snapshot.shared);
  if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every((s) => typeof s === 'string') || new Set(scopes).size !== scopes.length) return bad(400, 'scopes must be a non-empty array of unique collection names.');
  const available = new Set(selection.selected.map((e) => e.scope));
  if (scopes.some((scope) => !available.has(scope))) return bad(400, 'A selected collection does not exist or cannot be reviewed.');
  const selected = selection.selected.filter((e) => scopes.includes(e.scope));
  return ok({
    endpoint: {
      id: checked.endpoint.id,
      label: checked.endpoint.label,
      host: checked.host,
      model: checked.endpoint.model,
    },
    memory_count: selected.length,
    scopes: selection.scopes.filter((item) => scopes.includes(item.scope)),
    selection_fingerprint: operationFingerprint({vault_id:snapshot.vault_id,scopes:[...scopes].sort(),entries:selected,endpoint:checked.endpoint,tier}),
    tier,
    project_docs_excluded: true,
  });
}

function isReviewTier(value: unknown): value is 1 | 2 | 3 {
  return value === 1 || value === 2 || value === 3;
}

async function ramReviewEmbed(
  client: { embed: (text: string) => Promise<number[]> },
): Promise<((text: string) => Promise<ArrayLike<number>>) | undefined> {
  if (!(await hasOllamaModel(EMBED_MODEL))) return undefined;
  const cache = new Map<string, number[]>();
  return async (text: string) => {
    const hit = cache.get(text);
    if (hit) return hit;
    const vec = await client.embed(text);
    cache.set(text, vec);
    return vec;
  };
}

function setReviewJobPhase(job: ReviewJob, phase: ReviewJobPhase): void {
  if (phase.name !== job.phase.name) job.progress = undefined;
  job.phase = phase;
}

function reviewJobPhase(phase: ReviewPassPhase, batchVerb: 'sending' | 'checking'): ReviewJobPhase {
  switch (phase.phase) {
    case 'comparing': return { name: 'comparing', done: phase.done, total: phase.total };
    case 'masking': return { name: 'masking' };
    case 'batch': return { name: batchVerb, done: phase.done, total: phase.total, failed: phase.failed };
  }
}

function finishedPhase(result: ReviewPassResult): ReviewJobPhase {
  return { name: 'done', suggestions: result.proposals.length, batches: result.batches, failed: result.failedBatches };
}

async function startReviewRun(session: UiSession, body: Buffer): Promise<ApiResponse> {
  const parsed = parseJson<{
    mode?: string;
    endpoint_id?: string;
    selection_fingerprint?: string;
    scopes?: string[];
  }>(body);
  if (parsed.mode === 'api') {
    return startReviewApiRun(session, parsed);
  }
  evictStaleReviewJobs();
  if (!Array.isArray(parsed.scopes) || parsed.scopes.length === 0 || !parsed.scopes.every((s) => typeof s === 'string') || new Set(parsed.scopes).size !== parsed.scopes.length) return bad(400, 'scopes must be a non-empty array of unique collection names.');
  const vaultKey = path.resolve(session.vaultPath);
  if (activeReviewVaults.has(vaultKey)) return bad(409, 'A review is already running for this vault.');
  const started_at = new Date().toISOString();
  const snapshot = await session.withVault((vault) => {
    const previous = loadReviewReport(session.vaultPath);
    if (previous?.schema === 'northkeep-review-report/2') reconcileReviewOperations(vault, previous, session.vaultPath);
    return { entries: vault.list(), vault_id: vault.getVaultId(), report_id: previous?.schema === 'northkeep-review-report/2' ? previous.report_id : null };
  });
  const available = new Set(selectReviewEntries(snapshot.entries).map((e) => e.scope));
  if (parsed.scopes.some((scope) => !available.has(scope))) return bad(400, 'A selected collection does not exist or cannot be reviewed.');
  const selected = selectReviewEntries(snapshot.entries).filter((e) => parsed.scopes!.includes(e.scope));
  if (activeReviewVaults.has(vaultKey)) return bad(409, 'A review is already running for this vault.');
  activeReviewVaults.add(vaultKey);
  const job: ReviewJob = {
    id: randomUUID(),
    createdAt: Date.now(),
    status: 'running',
    phase: { name: 'starting' },
    vaultPath: session.vaultPath,
  };
  reviewJobs.set(job.id, job);

  void (async () => {
    try {
      const model = await resolveReviewModel();
      const ollama = createOllamaClient();
      const embed = await ramReviewEmbed(ollama);
      const result = await runReviewPass(selected, ollama, {
        model,
        embed,
        onPhase: (phase) => { setReviewJobPhase(job, reviewJobPhase(phase, 'checking')); },
        onStatus: (msg) => {
          job.progress = msg;
        },
      });
      job.phase = { name: 'saving' };
      await session.withVault((vault) => {
        if (reviewJobs.get(job.id) !== job || job.vaultPath !== session.vaultPath) throw new Error('Review job no longer owns this vault.');
        const current = selectReviewEntries(vault.list()).filter((entry) => parsed.scopes!.includes(entry.scope));
        if (vault.getVaultId() !== snapshot.vault_id || operationFingerprint(current) !== operationFingerprint(selected)) throw new Error('Vault changed while review was running.');
        const previous = loadReviewReport(session.vaultPath);
        if ((previous?.schema === 'northkeep-review-report/2' ? previous.report_id : null) !== snapshot.report_id) throw new Error('Review report changed while review was running.');
        if (previous?.schema === 'northkeep-review-report/2') reconcileReviewOperations(vault, previous, session.vaultPath);
        const report = assembleReviewReport({
        model: result.model,
        started_at,
        finished_at: new Date().toISOString(),
        entry_count: selected.length,
        drops: result.drops,
        proposals: result.proposals,
        previous,
        vault_id: snapshot.vault_id,
        vault_path: session.vaultPath,
        selected_scopes: parsed.scopes,
        source_entries: selected,
        coverage: result.coverage,
      });
        saveReviewReport(report, session.vaultPath);
      });
      job.phase = finishedPhase(result);
      job.status = 'done';
    } catch (err: unknown) {
      job.phase = { name: 'failed' };
      job.status = 'failed';
      job.error = err instanceof Error ? err.message : String(err);
    } finally {
      activeReviewVaults.delete(vaultKey);
    }
  })();

  return ok({ job_id: job.id, status: job.status });
}

async function startReviewApiRun(
  session: UiSession,
  parsed: { endpoint_id?: string; selection_fingerprint?: string; scopes?: string[]; tier?: unknown },
): Promise<ApiResponse> {
  const tier = parsed.tier;
  if (typeof parsed.endpoint_id !== 'string' || parsed.endpoint_id.length === 0) {
    return bad(400, 'endpoint_id is required.');
  }
  if (typeof parsed.selection_fingerprint !== 'string' || parsed.selection_fingerprint.length === 0) {
    return bad(400, 'selection_fingerprint is required.');
  }
  if (!Array.isArray(parsed.scopes) || parsed.scopes.length === 0 || !parsed.scopes.every((s) => typeof s === 'string') || new Set(parsed.scopes).size !== parsed.scopes.length) return bad(400, 'scopes must be a non-empty array of unique collection names.');
  const checked = requireBoundedReviewEndpoint(parsed.endpoint_id);
  if (!checked.ok) return checked.response;
  if (!isReviewTier(tier)) return bad(400, 'tier must be 1, 2 or 3.');
  const snapshot = await session.withVault((vault) => {
    const previous = loadReviewReport(session.vaultPath);
    if (previous?.schema === 'northkeep-review-report/2') reconcileReviewOperations(vault, previous, session.vaultPath);
    return {
      entries: vault.list(), shared: vault.sharedScopes(), vault_id: vault.getVaultId(),
      report_id: previous?.schema === 'northkeep-review-report/2' ? previous.report_id : null,
    };
  });
  const baseSelection = snapshotReviewSelection(snapshot.entries, snapshot.shared);
  const available = new Set(baseSelection.selected.map((e) => e.scope));
  if (parsed.scopes.some((scope) => !available.has(scope))) return bad(400, 'A selected collection does not exist or cannot be reviewed.');
  const selected = baseSelection.selected.filter((e) => parsed.scopes!.includes(e.scope));
  const boundFingerprint = operationFingerprint({vault_id:snapshot.vault_id,scopes:[...parsed.scopes].sort(),entries:selected,endpoint:checked.endpoint,tier});
  if (boundFingerprint !== parsed.selection_fingerprint) {
    return bad(409, 'Vault changed since you reviewed the consent panel. Open it again.');
  }

  evictStaleReviewJobs();
  const vaultKey = path.resolve(session.vaultPath);
  if (activeReviewVaults.has(vaultKey)) return bad(409, 'A review is already running for this vault.');
  activeReviewVaults.add(vaultKey);
  const started_at = new Date().toISOString();
  const job: ReviewJob = {
    id: randomUUID(),
    createdAt: Date.now(),
    status: 'running',
    phase: { name: 'starting' },
    vaultPath: session.vaultPath,
  };
  reviewJobs.set(job.id, job);

  void (async () => {
    const callId = randomUUID();
    const audit = {
      ts: started_at, tool: 'review_api', call_id: callId, endpoint_host: checked.host,
      model: checked.endpoint.model, privacy: 'bounded' as const, params: { scope: undefined },
    };
    let summary: ReviewPrepareSummary | null = null;
    let pendingWritten = false;
    try {
      const generator = createReviewApiGenerator(checked.endpoint, {
        tier,
        beforeSend: (prepared) => {
          summary = prepared;
          try {
            appendCallLog({
              ...audit, phase: 'pending', ok: false, error: 'pending',
              redaction_tier: prepared.tier, redaction_degraded: prepared.degraded,
              result_count: prepared.total, result_ids: prepared.ids, disclosed_scopes: prepared.scopes,
            });
          } catch {
            throw new Error('NorthKeep could not write its call log, so nothing was sent.');
          }
          pendingWritten = true;
        },
        onDegraded: (message) => { job.degraded = message; job.progress = message; },
        onMaskProgress: (done, total) => { job.phase = { name: 'masking', done, total }; },
      });
      const embed = await ramReviewEmbed(createOllamaClient());
      const result = await runReviewPass(selected, generator, {
        model: checked.endpoint.model,
        embed,
        onPhase: (phase) => {
          if (phase.phase === 'masking' && job.phase.name === 'masking') return;
          setReviewJobPhase(job, reviewJobPhase(phase, 'sending'));
        },
        onStatus: (msg) => {
          job.progress = msg;
        },
      });
      job.phase = { name: 'saving' };
      const sent = summary as ReviewPrepareSummary | null;
      await session.withVault((vault) => {
        if (reviewJobs.get(job.id) !== job || job.vaultPath !== session.vaultPath) throw new Error('Review job no longer owns this vault.');
        const current = selectReviewEntries(vault.list()).filter((entry) => parsed.scopes!.includes(entry.scope));
        if (vault.getVaultId() !== snapshot.vault_id || operationFingerprint(current) !== operationFingerprint(selected)) throw new Error('Vault changed while review was running.');
        const previous = loadReviewReport(session.vaultPath);
        if ((previous?.schema === 'northkeep-review-report/2' ? previous.report_id : null) !== snapshot.report_id) throw new Error('Review report changed while review was running.');
        if (previous?.schema === 'northkeep-review-report/2') reconcileReviewOperations(vault, previous, session.vaultPath);
        const report = assembleReviewReport({
        model: checked.endpoint.model,
        started_at,
        finished_at: new Date().toISOString(),
        entry_count: selected.length,
        drops: result.drops,
        proposals: result.proposals,
        previous,
        sent_to: {
          label: checked.endpoint.label, host: checked.host, endpoint_id: checked.endpoint.id, model: checked.endpoint.model,
          tier, degraded: sent?.degraded ?? false,
        },
        vault_id:snapshot.vault_id,vault_path:session.vaultPath,selected_scopes:parsed.scopes,source_entries:selected,coverage:result.coverage,
      });
        saveReviewReport(report,session.vaultPath);
      });
      if (sent?.degraded) job.progress = `Tier 3, deterministic only (name model offline for ${sent.degradedCount} of ${sent.total} memories)`;
      try {
        if (pendingWritten) {
          appendCallLog({
            ...audit, phase: 'done', ok: true, completed_at: new Date().toISOString(),
            redaction_tier: tier, redaction_degraded: sent?.degraded ?? false,
            result_count: sent?.total, result_ids: sent?.ids, disclosed_scopes: sent?.scopes,
          });
        }
      } catch {
        job.warning = 'The review finished, but its log entry could not be completed.';
      }
      job.phase = finishedPhase(result);
      job.status = 'done';
    } catch (err: unknown) {
      job.phase = { name: 'failed' };
      job.status = 'failed';
      job.error = err instanceof Error ? err.message : String(err);
      try {
        appendCallLog({
          ...audit, phase: 'done', ok: false, completed_at: new Date().toISOString(),
          redaction_tier: tier,
          error: err instanceof ReviewApiRefusal ? err.code : pendingWritten ? 'review_failed' : 'not_sent',
        });
      } catch {
      }
    } finally {
      activeReviewVaults.delete(vaultKey);
    }
  })();

  return ok({ job_id: job.id, status: job.status });
}

function publicEntry(entry: {
  id: string;
  type: string;
  content: string;
  scope: string;
  source: string;
  source_model: string | null;
  confidence: number;
  created_at: string;
  metadata?: Record<string, unknown> | null;
}): Record<string, unknown> {
  const connector = entry.metadata?.connector;
  const app = typeof connector === 'object' && connector !== null ? (connector as { app?: unknown }).app : undefined;
  const pageMeta = extractLivingPageMeta({ type: entry.type as MemoryType, metadata: entry.metadata ?? null });
  return {
    ...(typeof app === 'string' && app !== '' ? { reported_app: tameOneLine(app, 80) } : {}),
    ...(pageMeta ? { living_page: { key: pageMeta.key, kind: pageMeta.kind, title: pageMeta.title, dirty: pageMeta.dirty_since !== null || pageMeta.needs_rebuild } } : {}),
    id: entry.id,
    type: entry.type,
    content: entry.content,
    scope: entry.scope,
    source: entry.source,
    source_model: entry.source_model,
    confidence: entry.confidence,
    created_at: entry.created_at,
  };
}

function withBadge(endpoint: {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  kind: string;
  hasKey: boolean;
}): Record<string, unknown> {
  return {
    id: endpoint.id,
    label: endpoint.label,
    base_url: endpoint.baseUrl,
    model: endpoint.model,
    kind: endpoint.kind,
    has_key: endpoint.hasKey,
    tier: classifyEndpoint(endpoint.baseUrl).tier,
    cost_tier: lookupModel(endpoint.model)?.costTier ?? null,
  };
}

class BadJsonError extends Error {}
class DeviceSecretError extends Error {}
class SyncRequestError extends Error {}
class ShareRequestError extends Error {}

function heldSlug(scope: string): string {
  return scope.startsWith('project:') ? scope.slice('project:'.length) : scope;
}

function stringList(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) return null;
  return value as string[];
}

function revisionTimes(vault: Vault, scopes: string[]): Map<string, string> {
  const times = new Map<string, string>();
  for (const scope of new Set(scopes)) {
    for (const row of vault.list({ scope, type: 'working', includeSuperseded: true, includeForgotten: true })) times.set(row.id, row.created_at);
  }
  return times;
}

function baseTime(times: Map<string, string>, base: string | null): string | null {
  return base ? times.get(base) ?? null : null;
}

function describePlanForPage(plan: DownSyncPlan, times: Map<string, string>): Record<string, unknown> {
  const memories = plan.additions.filter((a) => a.kind === 'memory');
  const byScope: Record<string, number> = {};
  for (const a of memories) byScope[a.scope] = (byScope[a.scope] ?? 0) + 1;
  return {
    preview: true,
    needs_confirmation: planNeedsConfirmation(plan),
    additions: { count: memories.length, by_scope: byScope },
    new_projects: plan.additions.filter((a) => a.kind === 'project').map((a) => heldSlug(a.scope)),
    new_pages: plan.additions.filter((a) => a.kind === 'page').map((a) => ({ scope: a.scope, key: a.page?.key ?? a.scope })),
    replacements: plan.replacements.map((r) => ({
      project: r.project,
      ...(r.kind === 'page' ? { kind: 'page' as const, page_key: r.page?.key, scope: r.scope } : {}),
      server_id: r.server_id,
      local_revision: r.local_revision,
      local_updated_at: times.get(r.local_revision) ?? null,
    })),
    forgets: plan.forgets,
    cloud_replaces: (plan.cloud_replaces ?? []).map((r) => ({
      replace_id: r.replace_id,
      scope: r.scope,
      old_first_line: r.old_first_line,
      new_first_line: r.new_first_line,
      line: cloudReplaceLine(r),
    })),
    conflicts: plan.conflicts.map(({ content: _content, ...c }) => ({
      ...c,
      base_updated_at: baseTime(times, c.base_revision),
      local_updated_at: c.local_revision ? times.get(c.local_revision) ?? null : null,
    })),
    held_scopes: plan.held_scopes,
    held_messages: plan.held_scopes.map((s) => holdMessage(heldSlug(s))),
    skipped: plan.skipped,
  };
}

/**
 * Mark scopes Shared, push once, and on a refusal take back only the marks
 * this call added and Cloud Connect does not hold (ADR 0111 D4). `mark` runs
 * under the vault lock and returns the scopes it newly marked.
 */
async function shareScopes(session: UiSession, mark: (vault: Vault) => ShareMark[]): Promise<ApiResponse> {
  const config = loadConnectorConfig();
  if (!config) return bad(400, 'Set a connector server first.');
  const deviceSecret = deviceSecretOrError();
  if (!session.isUnlocked()) throw new LockedError();
  await assertDeviceCanPush({ vaultPath: session.vaultPath, deviceSecret });
  const entitlement = await maybeEntitlement(deviceSecret);
  let bearer: string | null;
  try {
    bearer = await bearerFor(session, config.server, deviceSecret, entitlement, true);
  } catch (err) {
    if (err instanceof LockedError || err instanceof HostedDataDeletedError || err instanceof ConnectorMovedError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    return /HTTP 402/.test(msg) ? needsSubscription() : bad(400, msg);
  }
  let marks: ShareMark[];
  try {
    marks = await session.withVault((vault) => {
      foldSidecarScopesIntoVault(vault);
      const marked = mark(vault);
      vault.save();
      return marked;
    });
  } catch (err) {
    if (err instanceof ShareListChangedError) return bad(409, err.message);
    throw err;
  }
  const added = marks.map((m) => m.scope);
  try {
    const result = await manualPush(session, config.server, deviceSecret, bearer, entitlement);
    return ok({ shared: added, pushed: result?.pushed ?? 0, scopes: result?.scopes ?? [] });
  } catch (err) {
    const undo = await marksToUndo({ server: config.server, deviceSecret, bearer, ...(entitlement ? { entitlement } : {}), error: err, added });
    if (undo.length > 0) {
      await session.withVault((vault) => {
        vault.undoShareMarks(marks.filter((m) => undo.includes(m.scope)));
        vault.save();
      });
    }
    if (err instanceof ConnectorPushUnknownError) return { status: 502, body: { error: err.message, code: 'push_unknown' } };
    if (err instanceof ConnectorTombstoneError) return bad(412, err.message);
    if (err instanceof ConnectorStalePushError) {
      return { status: 428, body: { error: `${err.message} What you just shared stays marked Shared.`, code: 'stale_push', reset_route: '/api/share/push' } };
    }
    if (err instanceof ConnectorPushBlockedError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (/HTTP 402/.test(msg)) {
      return needsSubscription();
    }
    return bad(400, msg);
  }
}

const needsSubscription = (): ApiResponse => bad(402, `The connector server requires an active subscription to share. ${LAPSED_UNSHARE_HINT}`);

async function manualPush(
  session: UiSession,
  server: string,
  deviceSecret: Buffer,
  bearer: string | null,
  entitlement: string | undefined,
  reset = false,
  onVaultLanded?: () => Promise<void>,
): Promise<PushSharedResult | null> {
  const masterKey = Buffer.from(session.keyHex(), 'hex');
  try {
    const result = await manualConnectorPush({
      server,
      deviceSecret,
      bearer,
      vaultPath: session.vaultPath,
      masterKey,
      withVault: (fn) => session.withVault(fn),
      runVaultPush: (push) => session.autoSync.runManual(push),
      ...(entitlement ? { entitlement } : {}),
      ...(reset ? { reset: true } : {}),
      ...(onVaultLanded ? { onVaultLanded } : {}),
    });
    session.connectorAutoPush.resume();
    return result;
  } finally {
    memzero(masterKey);
  }
}

/** True when the person deleted the online copy from this device, so nothing offers a new one. */
function closedHere(server: string): boolean {
  return loadHostedRecord().closed.some((c) => sameServer(c, { service: 'cloud', url: server }));
}

/** The credential to use with this server now (ADR 0116). `open`: this work may start an online copy. */
export function bearerFor(session: UiSession, server: string, deviceSecret: Buffer, entitlement?: string, open = false): Promise<string | null> {
  return connectorBearer({ server, deviceSecret, masterKey: () => session.masterKeyCopy(), open, ...(entitlement ? { entitlement } : {}) });
}

async function maybeEntitlement(deviceSecret: Buffer): Promise<string | undefined> {
  const sync = loadSyncConfig();
  if (!sync) return undefined;
  try {
    const { token } = deriveSyncCreds(deviceSecret);
    return (await fetchEntitlement({ syncServer: sync.serverUrl, syncToken: token })) ?? undefined;
  } catch {
    return undefined;
  }
}
function autoSyncStatus(session: UiSession): {
  phase: string;
  lastSyncedAt: string | null;
  age: string | null;
  state: string | null;
  message: string | null;
  pausedReason: string | null;
  lastPull: { version: number; backupPath: string; at: string } | null;
} {
  const st = session.autoSync.status();
  return {
    phase: st.phase,
    lastSyncedAt: st.lastSyncedAt,
    age: syncAge(st.lastSyncedAt),
    state: st.state,
    message: st.message,
    pausedReason: st.pausedReason,
    lastPull: st.lastPull,
  };
}

function deviceSecretOrError(): Buffer {
  try {
    return loadDeviceSecret();
  } catch {
    throw new DeviceSecretError('Your recovery key file is missing or damaged. Put your saved device.secret back in the .northkeep folder.');
  }
}

function parseJson<T>(body: Buffer): T {
  if (body.length === 0) return {} as T;
  try {
    return JSON.parse(body.toString('utf8')) as T;
  } catch {
    throw new BadJsonError('Invalid JSON body.');
  }
}
