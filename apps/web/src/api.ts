import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Vault,
  VaultAuthError,
  deviceSecretPath,
  ensureDeviceSecret,
  isMemoryType,
  MEMORY_TYPES,
  loadDeviceSecret,
  memzero,
  northkeepHome,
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
  deriveSyncCreds,
  LocalChangedError,
  loadSyncConfig,
  portalUrl,
  previewPull,
  pushVault,
  RemoteChangedError,
  type PullPreview,
  setSyncServer,
  subscriptionStatus,
  AlreadySubscribedError,
  SubscriptionRequiredError,
  syncAge,
  syncState,
  vaultSizeReport,
  // Hosted connector / sharing (ADR 0019). These CALL the already-exported
  // @northkeep/sync client — the connector token is derived from the device
  // secret inside them and is never returned to the page.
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
  setConnectorServer,
  startPairing,
  unshareScope,
  UNSHARE_FAILED_MESSAGE,
  UNSHARE_LOCAL_SAVE_FAILED_MESSAGE,
  LAPSED_UNSHARE_HINT,
  ConnectorOversizeError,
  type OversizeSharedEntry,
} from '@northkeep/sync';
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
  isRoutingRule,
  KNOWN_PROVIDERS,
  listEndpoints,
  loadMcpConfig,
  isHttpServer,
  hasRemoteTokens,
  addRemoteServer,
  endpointOrigin,
  remoteUrlRefusal,
  startRemoteConnect,
  type PendingConnect,
  getServer as getMcpServer,
  removeServer as removeMcpServer,
  setSafeRead,
  setServerTrusted,
  setToolsPin,
  addServer,
  allowedGuiRoots,
  connectServer,
  getMcpCatalogEntry,
  isBundledVaultLaunch,
  isUnderAllowedRoot,
  listMcpCatalog,
  sanitizeServerText,
  loadRoutingPolicy,
  lookupModel,
  recommendLocalModel,
  removeEndpoint,
  saveRoutingPolicy,
  setDefaultEndpoint,
  getDefaultEndpoint,
} from '@northkeep/converse';
import { devicePhrase } from './device-phrase.js';
import { hostStatus, localModelLabel } from './host-copy.js';
import { LockedError, type UiSession } from './session.js';
import { handleCurationApi } from './curationApi.js';
import { handleTidyApi } from './tidyApi.js';
import { handleProjectsApi } from './projectsApi.js';
import { handleLocalSearchApi, type LocalSearchStatus } from './local-search.js';
import { handleKeepWatchApi } from './keep-watch.js';
import { createSearchWarmer, type SearchWarmer } from './search-warm.js';

// One process-wide embedding memo for Memories search. session.withVault opens
// the vault fresh per request, so the vault's own embedding table never
// survives between searches; without this every query re-embeds every
// candidate (~20 s on an 859-memory vault). RAM only; cleared on lock.
const searchEmbedder = createCachedEmbedder(createOllamaEmbedder());

// Warm that cache when NorthKeep opens (owner decision 2026-09-12): once the
// vault is unlocked, bring the local runtime up through the gated start route
// and embed every searchable memory OUTSIDE the vault lock. One warmer per
// session; poked from /api/status, reset on lock.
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

// The shipped app version, shown in Settings → About and compared against the
// latest GitHub release by the manual update check (ADR 0017). MUST be bumped
// to match apps/desktop/src-tauri/tauri.conf.json on every release, or the
// check will misreport. Kept as a constant (not read from a package.json) to
// avoid bundle-path fragility.
const APP_VERSION = '0.32.0';
const RELEASES_LATEST_API = 'https://api.github.com/repos/jay-silva/northkeep/releases/latest';
const RELEASES_PAGE = 'https://github.com/jay-silva/northkeep/releases/latest';

/** Semver core of a tag, ignoring a leading `v` and any `-m9`-style suffix. */
function versionCore(s: string): [number, number, number] {
  const core = String(s).replace(/^v/i, '').split('-')[0] ?? '';
  const p = core.split('.').map((n) => Number.parseInt(n, 10) || 0);
  return [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0];
}
/** True when `latest` is a higher version than `current`. */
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

/** Evict old jobs so extracted plaintext candidates don't linger in memory. */
function evictStaleJobs(): void {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.createdAt > JOB_TTL_MS) {
      job.candidates = [];
      jobs.delete(id);
    }
  }
}

// --- Local-model pull jobs (M9c). Same fire-and-forget + poll shape as the
// import jobs above: POST starts a background Ollama pull, the client polls
// progress, and on success the model is auto-added as a loopback endpoint. No
// secrets flow through these jobs (a local Ollama pull needs no API key).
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

/**
 * Where a review run is, for the page's progress bar. Phase names and counts
 * only: the page polls this, so it must never hold memory text or scope names.
 * `done` on a batch phase counts finished batches; the one in flight is done + 1.
 */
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
  /** The latest status note from the pass (counts only, never memory text). */
  progress?: string;
  /** Set once when names could not be masked by the model; kept for the whole run (invariant 6). */
  degraded?: string;
  /** Finished, but something the user should know (for example an incomplete log row). */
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

/**
 * Sign-ins waiting for the user to confirm the destination. Keyed by server id,
 * held only in memory, and dropped the moment /proceed or /cancel runs — a
 * pending entry owns a bound loopback port, so it must never outlive the
 * question it is waiting on.
 */
const pendingConnects = new Map<string, PendingConnect>();

function evictStalePullJobs(): void {
  const now = Date.now();
  for (const [id, job] of pullJobs) {
    if (now - job.createdAt > JOB_TTL_MS) pullJobs.delete(id);
  }
}

export interface ApiResponse {
  status: number;
  body: unknown;
  /** When set (e.g. text/csv), body is sent as a raw string, not JSON. */
  contentType?: string;
}

function ok(body: unknown): ApiResponse {
  return { status: 200, body };
}

function bad(status: number, message: string): ApiResponse {
  return { status, body: { error: message } };
}

// Backup gate for first-run setup (ADR 0070). A file, not a vault field, so the
// sync-config check works while locked. It names the vault it was written for;
// no file, or another vault's file, counts as confirmed.
export const SYNC_NEEDS_BACKUP_MESSAGE =
  'Back up your device key before turning on sync. Finish the backup step in setup, then try again.';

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
    return false; // a damaged file asks again rather than skipping the backup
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
    if (err instanceof SubscriptionRequiredError)
      return bad(402, 'A $10/month subscription is required to sync on this server.');
    if (err instanceof ConnectorTombstoneError) return bad(412, err.message);
    // ADR 0063 D5: Cloud Connect holds a newer copy, or this Mac must sync first. Nothing was sent.
    if (err instanceof ConnectorStalePushError) return { status: 428, body: { error: err.message, code: 'stale_push', reset_route: '/api/share/push' } };
    if (err instanceof ConnectorPushBlockedError) return { status: 409, body: { error: err.message, code: 'sync_first' } };
    if (err instanceof ConnectorOversizeError) return { status: 413, body: { error: err.message, code: 'oversize', oversize: err.entries[0] } };
    if (route.startsWith('/api/review/') && err instanceof Error) {
      // In particular, EIO after the vault save is uncertain, not a malformed request.
      // The client must keep its operation ID for an idempotent retry.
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
  const curation = await handleCurationApi(session, method, route, body);
  if (curation !== null) return curation;
  const tidy = await handleTidyApi(session, method, route, query, body);
  if (tidy !== null) return tidy;
  const localSearch = await handleLocalSearchApi(session, method, route, body);
  if (localSearch !== null) return localSearch;
  const keepWatch = await handleKeepWatchApi(method, route, body);
  if (keepWatch !== null) return keepWatch;
  if (method === 'GET' && route === '/api/status') {
    const unlocked = session.isUnlocked();
    let counts: Record<string, number> = {};
    let total = 0;
    let memoryTotal = 0;
    if (unlocked) {
      await session.withVault((vault) => {
        for (const entry of vault.list()) {
          counts[entry.type] = (counts[entry.type] ?? 0) + 1;
          total += 1;
          if (!entry.scope.startsWith('project:')) memoryTotal += 1;
        }
      });
    }
    const ollama = await createOllamaClient().available().catch(() => false);
    if (unlocked) searchWarmerFor(session).poke();
    return ok({
      unlocked,
      total,
      memory_total: memoryTotal,
      counts,
      // First-run detection (M7d): no vault on disk → the page shows the
      // setup wizard instead of the unlock dialog.
      vault_exists: fs.existsSync(session.vaultPath),
      vault_path: session.vaultPath,
      // The page reopens setup on the backup step until this is true.
      backup_confirmed: fs.existsSync(session.vaultPath) && backupConfirmed(session.vaultPath),
      device_secret_path: deviceSecretPath(),
      ollama_available: ollama,
      extract_model: EXTRACT_MODEL,
      keychain_available: keychainAvailable(),
      key_store: describeMasterKeyStore(),
      env_grant: session.hasEnvGrant(),
      // Running inside the Tauri desktop shell? The web UI needs to know so it
      // opens external links via /api/open (WKWebView can't open a real new
      // browser tab); in plain-browser mode it keeps native target=_blank.
      desktop: process.env.NORTHKEEP_DESKTOP === '1',
      // Where the vault lives, for the welcome and unlock dialogs. The page
      // must not say "this Mac" on Linux or Windows.
      platform: process.platform,
      device_phrase: devicePhrase(process.platform),
      ...hostStatus(process.platform),
      version: APP_VERSION,
      // ADR 0044: the automatic sync engine's view, so the header pill can say
      // "Synced 2 min ago" or "Sync failed" without a second request.
      sync_auto: autoSyncStatus(session),
    });
  }

  // ADR 0044: the engine's status alone (no vault open, no network), for the
  // page's periodic pill refresh.
  if (method === 'GET' && route === '/api/sync/auto') {
    return ok(autoSyncStatus(session));
  }

  // ADR 0044 Decision 2: the page reports launch, unlock and return-to-
  // foreground here. One status request; a fast-forward pull only when this
  // Mac has nothing unsynced; a push when it is the one ahead. The engine
  // itself refuses everything else, so this route has no policy of its own.
  if (method === 'POST' && route === '/api/sync/wake') {
    if (!loadSyncConfig()) return ok({ ...autoSyncStatus(session), pulled: false });
    if (!session.isUnlocked()) return bad(423, 'Unlock the vault before syncing (needed to verify a download).');
    const pullsBefore = session.pullCount();
    await session.autoSync.wake();
    return ok({ ...autoSyncStatus(session), pulled: session.pullCount() > pullsBefore });
  }

  // Manual, user-initiated update check (ADR 0017). Fires ONLY when the user
  // clicks "Check for updates" — never on a schedule, never in the background.
  // A single GET to the public GitHub releases API; sends no vault data and no
  // identifiers (just the request IP and a static User-Agent, like any HTTP
  // call). Downloads/installs nothing; on an update it points the user at the
  // release page. This is the only sanctioned outbound host besides the model
  // provider the user chose and their own sync server.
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

  // Open an external URL in the user's real browser. Only meaningful in the
  // desktop shell, where target=_blank / window.open silently no-op inside the
  // WKWebView. https only, opened with `open` via execFile (no shell), so a URL
  // can never be interpreted as a command or flag.
  if (method === 'POST' && route === '/api/open') {
    if (process.env.NORTHKEEP_DESKTOP !== '1') {
      return bad(400, 'Only available in the desktop app.');
    }
    const { url } = parseJson<{ url?: string }>(body);
    if (typeof url !== 'string' || !/^https:\/\/[^\s]+$/i.test(url) || /\s/.test(url)) {
      return bad(400, 'A https:// URL is required.');
    }
    // The desktop app is macOS-only today and `open` is the macOS launcher.
    // Guard the platform so a future non-Mac build reports honestly instead of
    // silently claiming success (a cross-platform opener would be future work).
    if (process.platform !== 'darwin') {
      return bad(400, 'Opening links from the app is only supported on macOS right now.');
    }
    // Best-effort fire-and-forget: `open` returns fast and we don't block the
    // UI on it. execFile is async, so a failing `open` surfaces in the ignored
    // callback rather than throwing here; that's acceptable for opening a link
    // (the worst case is nothing happens, and the user can copy the URL).
    execFile('/usr/bin/open', [url], { timeout: 5000 }, () => {});
    return ok({ opened: true });
  }

  // The provider-agnostic "tell me what you know about me" prompt, for importing
  // memory from AIs without a conversation export (Gemini, Grok, …).
  if (method === 'GET' && route === '/api/paste-prompt') {
    return ok({ prompt: PASTE_PROMPT });
  }

  // Extract text from an uploaded file so the Chat composer can attach it. Runs
  // entirely on this Mac (unpdf is local, no network); the returned text is then
  // sent through /api/converse where the active redaction tier masks it before
  // it reaches any model. No vault access — this is pure local text extraction.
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

  // --- First-run setup (M7d). Creates the device secret + vault exactly the
  // way `northkeep init` does, then unlocks the session via the same derive-
  // and-verify path as POST /api/unlock. Refuses when a vault already exists,
  // so this route can never overwrite or re-key anything. The passphrase and
  // derived key are never returned or logged.
  if (method === 'POST' && route === '/api/setup/create') {
    if (fs.existsSync(session.vaultPath)) {
      return bad(409, 'A vault already exists. Unlock it instead.');
    }
    const { passphrase, confirm } = parseJson<{ passphrase?: string; confirm?: string }>(body);
    if (typeof passphrase !== 'string' || passphrase.length < 8) {
      return bad(400, 'Passphrase must be at least 8 characters.');
    }
    if (confirm !== undefined && confirm !== passphrase) {
      return bad(400, 'Passphrases do not match.');
    }
    // Written before the vault, so a crash in between can never leave a new
    // vault that reads as already backed up.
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

  // The person ticked "I saved a copy somewhere other than this computer".
  // Unlocked only, so the step after unlock is the only way to reach it.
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

  if (method === 'POST' && route === '/api/unlock') {
    const { passphrase, remember } = parseJson<{ passphrase?: string; remember?: boolean }>(body);
    if (!passphrase) return bad(400, 'Passphrase required.');
    await session.unlock(passphrase);
    const store = describeMasterKeyStore();
    if (remember === true && store.backend !== 'none') {
      keychainSetMasterKey(session.keyHex());
    }
    // Unlock is a wake (ADR 0044). Not awaited: the dialog must close at once,
    // and the page asks /api/sync/wake for the outcome anyway.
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
    searchEmbedder.clear(); // vectors derive from plaintext; nothing outlives the unlocked session
    searchWarmerFor(session).reset();
    let keychainCleared = false;
    let keyringUnreachable = false;
    if (forgetKeychain === true && masterKeyLockApplies()) {
      const outcome = keychainDeleteMasterKey();
      keychainCleared = outcome === 'removed';
      keyringUnreachable = outcome === 'keyring-unreachable';
    }
    // Report the TRUE post-lock state, not a hardcoded value. An env-var grant
    // the in-app lock cannot revoke keeps the vault open — say so.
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
          // Semantic search when the local embedder is up; retrieveSemantic
          // degrades to keyword on its own and tells us which happened, so the
          // UI can say so (invariant #6 — never silently worse).
          const r = await vault.retrieveSemantic(q, searchEmbedder, {
            type,
            scope,
            allowedScopes,
            limit: 50,
          });
          return {
            search_mode: r.mode,
            ...(r.mode === 'keyword' ? { semantic_reason: r.reason } : {}),
            memories: r.results.map((s) => ({
              ...publicEntry(s.entry),
              relevance: Number(s.score.toFixed(3)),
            })),
          };
        }
        return { memories: vault.list({ type, scope, allowedScopes }).map(publicEntry).reverse() };
      }),
    );
  }

  // Add a memory straight from the GUI. Scope is an EXPLICIT label the user
  // sets here — never inferred — so it's validated against the same charset the
  // import/converse routes use. Requires the vault unlocked (withVault throws
  // LockedError → 423). source is 'manual' to distinguish it from cli/import.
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
    const { id } = parseJson<{ id?: string }>(body);
    if (!id || !/^[0-9a-f-]{8,36}$/i.test(id)) return bad(400, 'A memory id is required.');
    return ok(
      await session.withVault((vault) => {
        const tombstone = vault.forget(id, { actor: 'owner' });
        vault.save();
        return { forgotten: tombstone.id, forgotten_at: tombstone.forgotten_at };
      }),
    );
  }

  // Edit a memory's scope. The vault is append-only, so this supersedes the
  // entry with a copy in the new scope rather than mutating it in place — the
  // new memory carries a new id, which the client swaps in. Scope is validated
  // against the same charset as add/import.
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

  // Edit a memory's content / scope / type. Append-only supersession (like
  // rescope) — the edited memory carries a new id, which the client swaps in.
  // Send only the fields to change.
  if (method === 'POST' && route === '/api/memories/edit') {
    const { id, content, scope, type } = parseJson<{
      id?: string;
      content?: string;
      scope?: string;
      type?: string;
    }>(body);
    if (!id || !/^[0-9a-f-]{8,36}$/i.test(id)) return bad(400, 'A memory id is required.');
    const patch: { content?: string; scope?: string; type?: MemoryType } = {};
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
    if (patch.content === undefined && patch.scope === undefined && patch.type === undefined) {
      return bad(400, 'Provide at least one of content, scope, or type to edit.');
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

  // Redaction is stateless and doesn't touch the vault — no unlock required.
  if (method === 'POST' && route === '/api/redact') {
    const { text, tier } = parseJson<{ text?: string; tier?: unknown }>(body);
    if (typeof text !== 'string' || text.length === 0) return bad(400, 'Text required.');
    if (text.length > 100_000) return bad(413, 'Text too large (100 KB max).');
    // 1 when omitted; anything other than 1, 2 or 3 is refused, never read as 1.
    const wanted = tier === undefined ? 1 : tier;
    if (wanted !== 1 && wanted !== 2 && wanted !== 3) return bad(400, 'tier must be 1, 2 or 3.');
    const result = await redact(text, { tier: wanted });
    return ok(result);
  }

  if (method === 'POST' && route === '/api/restore') {
    const { text, replacements } = parseJson<{ text?: string; replacements?: Replacement[] }>(body);
    if (typeof text !== 'string') return bad(400, 'Text required.');
    if (!Array.isArray(replacements)) return bad(400, 'replacements required.');
    return ok({ restored: restore(text, replacements) });
  }

  if (method === 'GET' && route === '/api/export') {
    const doc = await session.withVault((vault) => {
      const chain = vault.verifyChain();
      if (!chain.ok) throw new Error(`Refusing to export a broken chain: ${chain.error}`);
      return vault.export();
    });
    return ok(doc);
  }

  // --- Sync (M5). Outbound runs here in Node (the page CSP is connect-src
  // 'self'). The sync token is derived from the device secret on demand and
  // NEVER returned; the server only ever receives ciphertext. ---

  if (method === 'GET' && route === '/api/sync/status') {
    const deviceSecret = deviceSecretOrError();
    const config = loadSyncConfig();
    if (!config) {
      // The Sync page shows size before a server is set, so the limit is no surprise later.
      const bytes = fs.existsSync(session.vaultPath) ? fs.statSync(session.vaultPath).size : null;
      return ok({ configured: false, size: bytes === null ? null : vaultSizeReport(bytes) });
    }
    const s = await syncState({ vaultPath: session.vaultPath, deviceSecret });
    return ok({ configured: true, server_url: config.serverUrl, ...s });
  }

  if (method === 'POST' && route === '/api/sync/config') {
    const { server_url } = parseJson<{ server_url?: string }>(body);
    if (!server_url?.trim()) return bad(400, 'server_url is required.');
    if (fs.existsSync(session.vaultPath) && !backupConfirmed(session.vaultPath)) return bad(409, SYNC_NEEDS_BACKUP_MESSAGE);
    const deviceSecret = deviceSecretOrError();
    const { accountId } = deriveSyncCreds(deviceSecret);
    let config;
    try {
      config = setSyncServer(server_url, accountId); // throws on non-https/non-loopback
    } catch (err) {
      throw new SyncRequestError(err instanceof Error ? err.message : 'Invalid sync server URL.');
    }
    // A server change is an explicit user action: lift any 402/403 pause.
    session.autoSync.resume();
    return ok({ server_url: config.serverUrl, account_id: accountId });
  }

  if (method === 'POST' && route === '/api/sync/push') {
    const deviceSecret = deviceSecretOrError();
    if (!loadSyncConfig()) return bad(400, 'Sync is not configured.');
    if (!session.isUnlocked()) {
      return bad(423, 'Unlock the vault before pushing (needed to stamp the sync generation).');
    }
    const masterKey = Buffer.from(session.keyHex(), 'hex');
    try {
      // Through the engine (ADR 0044): its own generation-bump save is not a
      // new write to push, and a 402/403 pause lifts because the user acted.
      const result = await session.autoSync.runManual(() =>
        pushVault({ vaultPath: session.vaultPath, deviceSecret, masterKey }),
      );
      return ok(result);
    } finally {
      memzero(masterKey);
    }
  }

  // ADR 0063 D6: a pull reports what it would remove or undo on this device.
  // Nothing to lose: it installs straight away. Otherwise 409 with the report,
  // and it installs only on { confirm: true, version, sha256 } naming the dry
  // pass the user saw, re-checked against the server, installing the held bytes.
  if (method === 'POST' && route === '/api/sync/pull') {
    const deviceSecret = deviceSecretOrError();
    if (!loadSyncConfig()) return bad(400, 'Sync is not configured.');
    // A local vault always exists here → the pulled blob must open with the
    // held key before it can replace it, so the session must be unlocked.
    if (!session.isUnlocked()) return bad(423, 'Unlock the vault before pulling (needed to verify the download).');
    const input = parseJson<{ confirm?: unknown; version?: unknown; sha256?: unknown }>(body);
    const masterKey = Buffer.from(session.keyHex(), 'hex');
    const vaultPath = session.vaultPath;
    const review = (preview: Extract<PullPreview, { ok: true }>, code: string, message: string): ApiResponse => ({
      status: 409,
      body: { error: message, code, version: preview.version, sha256: preview.sha256, report: preview.report, backup_file: `${path.basename(vaultPath)}.bak`, review_command: 'northkeep sync pull' },
    });
    try {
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

  // --- Billing (M5b). The web server calls the sync server in Node and returns
  // only the Stripe-hosted URL; the card is entered on Stripe, never here. A
  // server without billing simply reports inactive / errors on checkout. ---

  if (method === 'GET' && route === '/api/sync/subscription') {
    const deviceSecret = deviceSecretOrError();
    if (!loadSyncConfig()) return ok({ configured: false });
    try {
      const sub = await subscriptionStatus({ deviceSecret });
      return ok({ configured: true, ...sub });
    } catch {
      // Older/self-hosted servers may not expose the endpoint → billing off.
      return ok({ configured: true, billing: false, active: false, status: 'none', currentPeriodEnd: null });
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

  // --- Sharing / hosted connector (ADR 0019, phase C5). The opt-in, per-scope,
  // plaintext connector. UNLIKE sync, the connector server CAN read the scopes
  // the user marks Shared — so private is the default, sharing is explicit and
  // loudly confirmed in the GUI, badge-visible, and reversible with server-side
  // deletion. The connector token is derived from the device secret inside
  // @northkeep/sync and is NEVER returned here; entitlement is forwarded to the
  // billing gate exactly as the CLI does. ---

  if (method === 'GET' && route === '/api/share/status') {
    const config = loadConnectorConfig();
    const unlocked = session.isUnlocked();
    // The shared list lives IN THE VAULT (ADR 0038), so it is only readable
    // while unlocked. Locked returns shared_scopes: null — "unknown", which the
    // GUI renders as an unlock prompt — never [] ("nothing shared"), because
    // claiming private while unable to check would be the dishonest direction.
    let vaultScopes: string[] = [];
    let sharedScopes: string[] | null = null;
    const counts: Record<string, number> = {};
    if (unlocked) {
      await session.withVault((vault) => {
        foldSidecarScopesIntoVault(vault); // saves the vault itself when it folds
        sharedScopes = vault.sharedScopes();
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
      counts,
      unlocked,
      // A paired device may sync with nothing shared: that sync is how a project
      // created in a connected app first arrives (ADR 0050 Decision 5).
      paired: connectorPaired(),
      // When this Mac last pushed its shared scopes (null if never, or only before the release that records it).
      last_pushed_at: connectorLastPushedAt(),
      // ADR 0063 D5: the automatic-push switch and why it is or is not pushing.
      auto_push: session.connectorAutoPush.status(),
      // The URL the user pastes into Claude/ChatGPT to add the connector (the MCP
      // mount is /mcp on the connector server — apps/connector-server).
      mcp_url: config ? mcpUrl(config.server) : null,
    });
  }

  if (method === 'POST' && route === '/api/share/server') {
    const { server_url } = parseJson<{ server_url?: string }>(body);
    if (!server_url?.trim()) return bad(400, 'server_url is required.');
    let config;
    try {
      config = setConnectorServer(server_url); // throws on non-https / non-loopback
    } catch (err) {
      throw new ShareRequestError(err instanceof Error ? err.message : 'Invalid connector server URL.');
    }
    return ok({ server: config.server, mcp_url: mcpUrl(config.server) });
  }

  // Mark a scope Shared and push its live entries. The GUI shows the loud
  // confirmation BEFORE calling this; reaching here means the user confirmed.
  // ADR 0063 D5: a device behind its other devices is refused before the mark,
  // and the push sends the vault to the sync server first when this Mac is ahead.
  if (method === 'POST' && route === '/api/share/add') {
    const { scope } = parseJson<{ scope?: string }>(body);
    const targetScope = typeof scope === 'string' ? scope.trim() : '';
    if (!/^[a-z0-9:_.-]{1,64}$/i.test(targetScope)) return bad(400, 'Invalid scope.');
    const config = loadConnectorConfig();
    if (!config) return bad(400, 'Set a connector server first.');
    const deviceSecret = deviceSecretOrError();
    if (!session.isUnlocked()) throw new LockedError();
    await assertDeviceCanPush({ vaultPath: session.vaultPath, deviceSecret });
    const entitlement = await maybeEntitlement(deviceSecret);
    const wasShared = await session.withVault((vault) => {
      foldSidecarScopesIntoVault(vault);
      const was = vault.sharedScopes().includes(targetScope);
      vault.setScopeShared(targetScope, true);
      vault.save();
      return was;
    });
    try {
      const result = await manualPush(session, config.server, deviceSecret, entitlement);
      return ok({ shared: targetScope, pushed: result?.pushed ?? 0, scopes: result?.scopes ?? [] });
    } catch (err) {
      // The push did not land (offline, over the sharing caps, the billing gate
      // refused, or Cloud Connect holds a newer copy). Roll the mark back,
      // unless it was already shared before this call, so a scope the server
      // never accepted can't wear a phantom SHARED badge.
      if (!wasShared) {
        await session.withVault((vault) => {
          vault.setScopeShared(targetScope, false);
          vault.save();
        });
      }
      if (err instanceof ConnectorTombstoneError) return bad(412, err.message);
      if (err instanceof ConnectorStalePushError || err instanceof ConnectorPushBlockedError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (/HTTP 402/.test(msg)) {
        return bad(402, `The connector server requires an active subscription to share. ${LAPSED_UNSHARE_HINT}`);
      }
      return bad(400, msg);
    }
  }

  // Unshare: delete the scope's rows server-side, THEN drop it locally. If the
  // server delete fails we do not touch the local mark (it stays Shared, honest).
  if (method === 'POST' && route === '/api/share/remove') {
    const { scope } = parseJson<{ scope?: string }>(body);
    const targetScope = typeof scope === 'string' ? scope.trim() : '';
    if (!targetScope) return bad(400, 'A scope is required.');
    const config = loadConnectorConfig();
    if (!config) return bad(400, 'Set a connector server first.');
    const deviceSecret = deviceSecretOrError();
    // Unsharing now needs the vault open: the mark lives there (ADR 0038). The
    // server delete still runs FIRST, so a failure leaves the mark honestly in
    // place — never a vault claiming private while the server holds rows.
    let deleted: number;
    let serverDone = false;
    try {
      deleted = await session.withVault(async (vault) => {
        foldSidecarScopesIntoVault(vault);
        const res = await unshareScope({ server: config.server, deviceSecret, scope: targetScope });
        serverDone = true;
        vault.setScopeShared(targetScope, false);
        vault.save();
        return res.deleted;
      });
    } catch (err) {
      if (err instanceof LockedError) throw err; // → 423, prompts unlock
      // ADR 0061: say what is true, never a raw status or sales copy. The
      // server may have deleted already while the local save failed.
      return bad(serverDone ? 500 : 502, serverDone ? UNSHARE_LOCAL_SAVE_FAILED_MESSAGE : UNSHARE_FAILED_MESSAGE);
    }
    return ok({ unshared: targetScope, deleted });
  }

  // Start pairing: return the single-use code the user types on the AI app's
  // OAuth consent page, plus the /mcp URL they paste to add the connector.
  if (method === 'POST' && route === '/api/share/pair') {
    const config = loadConnectorConfig();
    if (!config) return bad(400, 'Set a connector server first.');
    const deviceSecret = deviceSecretOrError();
    const entitlement = await maybeEntitlement(deviceSecret);
    const code = await startPairing({ server: config.server, deviceSecret, entitlement });
    // This device now has an account on that server, which is what lets a later
    // sync fold from an empty shared list (ADR 0050 Decision 5).
    markConnectorPaired();
    return ok({ code, mcp_url: mcpUrl(config.server), expires_in_seconds: 600 });
  }

  // Sync now (ADR 0063 D3). Preview by default: what the connected apps
  // changed, with no vault write. { dry_run: false, approve } applies the
  // additions plus only the replacements (server_ids), forgets (forget_ids)
  // and memory updates from apps (replace_ids, ADR 0085 D4) the user approved,
  // then pushes. Conflicts are never applied here.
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
      foldSidecarScopesIntoVault(vault); // saves the vault itself when it folds
      return vault.sharedScopes();
    });
    // ADR 0050 Decision 5: a hosted project arrives only through the fold,
    // which marks its scope. A device that never paired makes no call; a
    // pre-0.22 sidecar counts as paired (see connectorPaired).
    if (before.length === 0 && !connectorPaired()) return bad(400, 'No scopes are shared yet.');
    const entitlement = await maybeEntitlement(deviceSecret);
    const conn = { server: config.server, deviceSecret, ...(entitlement ? { entitlement } : {}) };
    if (input.dry_run !== false) {
      const pending = await fetchPending(conn);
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
      // ADR 0095 section 5: when this vault syncs through a server, a replace is acknowledged only after the vault push
      // below lands. Any other vault is never pushed from here, so holding would never be released.
      holdReplaceAcks: loadSyncConfig() !== null && isAutoSyncVault(session.vaultPath),
    }));
    const after = await session.withVault((vault) => vault.sharedScopes());
    // The apply is saved either way; a failed push must not hide what it did.
    let push: PushSharedResult | null = null;
    let pushError: string | null = null;
    let pushOversize: OversizeSharedEntry | null = null;
    try {
      push = await manualPush(session, config.server, deviceSecret, entitlement, false, async () => {
        await ackHeldAfterPush({ ...conn, held: down });
      });
      // Not acknowledged: the next sync finds the change here and acknowledges it then.
      await ackTidiesAfterPush({ ...conn, held: down }).catch(() => 0);
    } catch (err) {
      pushError = err instanceof Error ? err.message : String(err);
      if (err instanceof ConnectorOversizeError) pushOversize = err.entries[0] ?? null;
    }
    const review = down.needs_review.replacements.length + down.needs_review.forgets.length + down.needs_review.cloud_replaces.length;
    const reviewParts: string[] = [];
    if (review > 0) reviewParts.push(`${review} change${review === 1 ? '' : 's'} need${review === 1 ? 's' : ''} your review before ${review === 1 ? 'it is' : 'they are'} applied. Run: northkeep share sync`);
    for (const c of down.conflicts) reviewParts.push(`Project ${c.project} has a cloud version that was not applied. Run: northkeep share conflicts --show ${c.project}`);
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
      // ADR 0076 D3: names the memory for Compact it; never its text.
      ...(pushOversize !== null ? { push_oversize: pushOversize } : {}),
      // Scopes the fold marked Shared in this run (ADR 0050): the GUI says so.
      newly_shared: after.filter((s) => !before.includes(s)),
    });
  }

  // ADR 0063 D1: the cloud versions held as conflicts, with both texts, for the conflict view.
  // Same gate as Sync now: a device that never paired and shares nothing makes
  // no call, because fetching pending rows can create an account on the server.
  if (method === 'GET' && route === '/api/share/conflicts') {
    const config = loadConnectorConfig();
    if (!config) return bad(400, 'Set a connector server first.');
    const deviceSecret = deviceSecretOrError();
    const shared = await session.withVault((vault) => vault.sharedScopes());
    if (shared.length === 0 && !connectorPaired()) return ok({ conflicts: [], local: {} });
    const entitlement = await maybeEntitlement(deviceSecret);
    const pending = await fetchPending({ server: config.server, deviceSecret, ...(entitlement ? { entitlement } : {}) });
    return ok(await session.withVault((vault) => {
      const conflicts = planDownSync({ vault, pending }).conflicts;
      const times = revisionTimes(vault, conflicts.map((c) => c.scope));
      const local: Record<string, { revision: string; content: string; updated_at: string; writer: { host: string; host_version: string | null } | null } | null> = {};
      const history = new Map<string, string[]>();
      for (const c of conflicts) {
        if (c.project in local) continue;
        const rows = vault.list({ scope: c.scope, type: 'working', includeSuperseded: true });
        const heads = rows.filter((r) => r.superseded_at === null);
        const head = heads.length === 1 ? heads[0]! : null;
        const writer = head ? readProjectProvenance(head) : null;
        local[c.project] = head ? { revision: head.id, content: head.content, updated_at: head.created_at, writer: writer ? { host: writer.host, host_version: writer.host_version } : null } : null;
        history.set(c.project, rows.filter((r) => r.superseded_at !== null).map((r) => r.content));
      }
      return {
        conflicts: conflicts.map((c) => ({ ...c, base_updated_at: baseTime(times, c.base_revision), in_history: history.get(c.project)?.includes(c.content) ?? false })),
        local,
      };
    }));
  }

  // ADR 0063 D1: take theirs (revision-bound) or keep mine (cloud text saved as a memory first), then push.
  if (method === 'POST' && route === '/api/share/resolve') {
    const config = loadConnectorConfig();
    if (!config) return bad(400, 'Set a connector server first.');
    const input = parseJson<{ project?: unknown; choice?: unknown; server_id?: unknown; expected_revision?: unknown }>(body);
    if (typeof input.project !== 'string' || !/^[a-z0-9-]{1,40}$/.test(input.project)) return bad(400, 'project must be a project name.');
    if (input.choice !== 'take-theirs' && input.choice !== 'keep-mine') return bad(400, 'choice must be take-theirs or keep-mine.');
    if (input.server_id !== undefined && typeof input.server_id !== 'string') return bad(400, 'server_id must be a string.');
    if (input.expected_revision !== undefined && input.expected_revision !== null && typeof input.expected_revision !== 'string') return bad(400, 'expected_revision must be a string.');
    const deviceSecret = deviceSecretOrError();
    await assertDeviceCanPush({ vaultPath: session.vaultPath, deviceSecret });
    const entitlement = await maybeEntitlement(deviceSecret);
    const project = input.project;
    const choice = input.choice;
    let resolved;
    try {
      resolved = await session.withVault((vault) =>
        resolveConflict({
          server: config.server,
          deviceSecret,
          vault,
          project,
          choice,
          ...(entitlement ? { entitlement } : {}),
          ...(typeof input.server_id === 'string' ? { server_id: input.server_id } : {}),
          ...(input.expected_revision !== undefined ? { expected_revision: input.expected_revision as string | null } : {}),
        }),
      );
    } catch (err) {
      if (err instanceof ProjectHandoffError) return { status: 409, body: { error: err.message, code: err.code } };
      throw err;
    }
    try {
      const push = await manualPush(session, config.server, deviceSecret, entitlement);
      return ok({ ...resolved, pushed: push?.pushed ?? 0 });
    } catch (err) {
      // Resolved here either way; say that Cloud Connect is behind rather than failing the whole request.
      const oversize = err instanceof ConnectorOversizeError ? { push_oversize: err.entries[0] } : {};
      return ok({ ...resolved, pushed: 0, push_error: err instanceof Error ? err.message : String(err), ...oversize });
    }
  }

  // ADR 0063 D5: a manual push to Cloud Connect. reset_order is the GUI's
  // version of `northkeep share push --reset-order` (recheck R-428d).
  if (method === 'POST' && route === '/api/share/push') {
    const config = loadConnectorConfig();
    if (!config) return bad(400, 'Set a connector server first.');
    const input = parseJson<{ reset_order?: unknown }>(body);
    if (input.reset_order !== undefined && typeof input.reset_order !== 'boolean') return bad(400, 'reset_order must be true or false.');
    const deviceSecret = deviceSecretOrError();
    const entitlement = await maybeEntitlement(deviceSecret);
    const push = await manualPush(session, config.server, deviceSecret, entitlement, input.reset_order === true);
    if (push === null) return bad(400, 'No scopes are shared yet.');
    return ok(push);
  }

  // ADR 0063 D5: the automatic-push switch (device-local) and why it is or is not pushing.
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

  // --- MCP servers (M11, ADR 0033). REVIEW surface, not an add surface. ---
  //
  // The GUI lists configured servers, sees exactly what each advertises,
  // accepts those definitions, marks tools read-only, removes a server, and
  // (since ADR 0034) ADDS one under two gates: a catalog add carries only a
  // catalog id, so the command comes from our template and never from the
  // request; a free-form path needs the vault passphrase AND must sit under an
  // allowed root. ADR 0033 Decision 6 holds throughout: no model can reach any
  // of this.

  if (method === 'GET' && route === '/api/mcp') {
    // Make the sanctioned directory real so it is discoverable in Finder and
    // usable as a link target. Cheap, idempotent, and never fatal.
    try {
      fs.mkdirSync(path.join(os.homedir(), '.northkeep', 'mcp-servers'), { recursive: true });
    } catch {
      // A read-only or unusual home is not a reason to fail listing servers.
    }
    const servers = loadMcpConfig().servers.map((s) => ({
      id: s.id,
      transport: s.transport,
      // A remote server has no command to show; showing its origin instead is
      // the point — that origin IS its identity (ADR 0035 Decision 2), the way
      // the command path is a local server's.
      ...(isHttpServer(s)
        ? { url: s.url, connected: hasRemoteTokens(s.id) }
        : { command: s.command, args: s.args }),
      trust: s.trust,
      // Offer "This is my NorthKeep vault" only for the exact bundled launch
      // with no env and no cwd (ADR 0060 Decision 4, F8).
      vault_trust_offer: s.trust !== 'trusted' && isBundledVaultLaunch(s),
      safe_read: s.safeRead,
      reviewed: s.toolsPin !== undefined,
      added_at: s.addedAt,
    }));
    return ok({ servers });
  }

  /*
   * "This is my NorthKeep vault": stop masking what this server is asked to
   * save (ADR 0060 Decision 4, Jay: one click). Only for the exact bundled
   * launch with no env and no cwd. No passphrase: adding the vault from the
   * catalog, one click with the same session, already yields this entry.
   */
  if (method === 'POST' && route === '/api/mcp/trust-vault') {
    const { id } = parseJson<{ id?: unknown }>(body);
    if (typeof id !== 'string') return bad(400, 'id is required.');
    const server = getMcpServer(id);
    if (server === undefined) return bad(404, `No such MCP server: ${id}`);
    if (!isBundledVaultLaunch(server)) {
      return bad(400, 'Only the NorthKeep vault server, launched exactly as NorthKeep installs it with no extra settings, can be marked as your vault.');
    }
    setServerTrusted(id);
    return ok({ id, trust: 'trusted' });
  }

  // Connect and report what a server advertises RIGHT NOW, plus whether that
  // matches what was approved. Never executes a tool: enforcePin is off so the
  // user can SEE a changed definition, and only reading happens here.
  if (method === 'GET' && route === '/api/mcp/catalog') {
    return ok({ entries: listMcpCatalog() });
  }

  /**
   * Add a server (ADR 0034). Two shapes, two very different gates.
   *
   * A CATALOG add carries only an id: the command comes from OUR template, so
   * the route cannot be talked into spawning something of the caller's
   * choosing, and no extra proof is required.
   *
   * A CUSTOM add names a program, so it requires the PASSPHRASE and the path
   * must sit under an allowed root. That combination is what keeps ADR 0034's
   * property true: an automated caller holding a session token — a leaked
   * token, an SSRF bypass, a prompt-injected model — still cannot cause a
   * program to be spawned.
   */
  if (method === 'POST' && route === '/api/mcp/add') {
    const { id, catalogId, command, args, passphrase } = parseJson<{
      id?: unknown;
      catalogId?: unknown;
      command?: unknown;
      args?: unknown;
      passphrase?: unknown;
    }>(body);
    if (typeof id !== 'string') return bad(400, 'id is required.');

    if (typeof catalogId === 'string') {
      const entry = getMcpCatalogEntry(catalogId);
      if (entry === undefined) return bad(404, `No such catalog entry: ${catalogId}`);
      if (!entry.available) {
        return bad(400, entry.unavailableReason ?? 'That server is not available on ' + devicePhrase(process.platform) + '.');
      }
      try {
        const server = addServer({
          id,
          command: entry.command!,
          args: entry.args!,
          safeRead: entry.safeRead,
          trust: entry.trust,
        });
        return ok({ id: server.id, reviewed: false });
      } catch (err) {
        return bad(400, err instanceof Error ? err.message : String(err));
      }
    }

    if (typeof command !== 'string') return bad(400, 'command or catalogId is required.');
    if (args !== undefined && (!Array.isArray(args) || args.some((a) => typeof a !== 'string'))) {
      return bad(400, 'args must be an array of strings.');
    }
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      return bad(401, 'Adding a server by path needs your passphrase.');
    }
    // Verified WITHOUT touching session state: proving is not unlocking.
    if (!(await session.verifyPassphrase(passphrase))) {
      return bad(401, 'That passphrase is not right.');
    }
    // The allowlist is checked AFTER the passphrase so a wrong passphrase
    // cannot be used to probe which paths exist on the machine.
    if (!isUnderAllowedRoot(command, allowedGuiRoots(os.homedir()))) {
      // Actionable, not merely correct. Most MCP servers install through npm,
      // whose global prefix is often somewhere this list does not cover
      // (~/.local is common when npm is configured to avoid sudo), so naming
      // the sanctioned directory and the exact way to get there matters more
      // than reciting the roots.
      return bad(
        400,
        'From the app, a server has to live under ~/.northkeep/mcp-servers (the place for this), ' +
          '/usr/local, /opt/homebrew, or the NorthKeep installation. If you installed it with npm, ' +
          'link it into the first one: ln -s "$(readlink -f "$(which <the-server-command>)")" ' +
          '~/.northkeep/mcp-servers/<name>. Or add it from a terminal, where there is no ' +
          'restriction: northkeep mcp add',
      );
    }
    try {
      // No env from the GUI (ADR 0034 Decision 4): those values are stored in
      // plain text, and a browser form invites putting a secret in one.
      const server = addServer({ id, command, args: (args as string[]) ?? [] });
      return ok({ id: server.id, reviewed: false });
    } catch (err) {
      return bad(400, err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Add a REMOTE server (ADR 0035). No passphrase, and that is deliberate
   * rather than an oversight: this route stores an address. It spawns nothing,
   * contacts nothing, and lists nothing, so the property ADR 0034 protects —
   * that a token-holding automated caller cannot cause a program to run — is
   * not in play. The passphrase gate sits on /connect below, which is the
   * route that first contacts the server and puts its tools in front of the
   * model.
   */
  if (method === 'POST' && route === '/api/mcp/add-remote') {
    const { id, url, clientId } = parseJson<{ id?: unknown; url?: unknown; clientId?: unknown }>(body);
    if (typeof id !== 'string') return bad(400, 'id is required.');
    if (typeof url !== 'string') return bad(400, 'url is required.');
    if (clientId !== undefined && typeof clientId !== 'string') return bad(400, 'clientId must be a string.');
    const checked = remoteUrlRefusal(url);
    if (!checked.ok) return bad(400, checked.reason);
    try {
      const server = addRemoteServer({
        id,
        url,
        ...(typeof clientId === 'string' && clientId.length > 0 ? { clientId } : {}),
      });
      return ok({ id: server.id, url: server.url, origin: endpointOrigin(server.url), connected: false });
    } catch (err) {
      return bad(400, err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Begin a sign-in. Requires the passphrase (ADR 0035 Decision 7), and stops
   * BEFORE opening a browser so the page can show where the server wants to
   * send the user. A server names its own authorization address and nothing
   * constrains it to the server's own origin, so this is a destination a human
   * has to look at, not a redirect to follow.
   */
  if (method === 'POST' && route === '/api/mcp/connect/begin') {
    const { id, passphrase, clientSecret, scope } = parseJson<{
      id?: unknown;
      passphrase?: unknown;
      clientSecret?: unknown;
      scope?: unknown;
    }>(body);
    if (typeof id !== 'string') return bad(400, 'id is required.');
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      return bad(401, 'Connecting a server needs your passphrase.');
    }
    if (!(await session.verifyPassphrase(passphrase))) return bad(401, 'That passphrase is not right.');
    const server = getMcpServer(id);
    if (server === undefined) return bad(404, `No such MCP server: ${id}`);
    if (!isHttpServer(server)) return bad(400, `"${id}" is a local server; there is nothing to sign in to.`);
    // A pending attempt for this id is replaced, never stacked: two live
    // listeners on one port is a failure mode, and an abandoned attempt should
    // not keep a port bound.
    pendingConnects.get(id)?.cancel();
    pendingConnects.delete(id);
    let pending;
    try {
      pending = await startRemoteConnect(server, {
        ...(typeof clientSecret === 'string' && clientSecret.length > 0 ? { clientSecret } : {}),
        ...(typeof scope === 'string' && scope.length > 0 ? { scope } : {}),
      });
    } catch (err) {
      // A remote server's own failure text is ITS text. Sanitized and labelled.
      return bad(400, sanitizeServerText(err instanceof Error ? err.message : String(err), 300));
    }
    pendingConnects.set(id, pending);
    return ok({
      id,
      server_origin: endpointOrigin(server.url),
      auth_origin: pending.authOrigin,
      same_origin: pending.sameOrigin,
      redirect_uri: pending.redirectUri,
    });
  }

  /** Open the browser and wait. Only reachable after /begin showed the origin. */
  if (method === 'POST' && route === '/api/mcp/connect/proceed') {
    const { id } = parseJson<{ id?: unknown }>(body);
    if (typeof id !== 'string') return bad(400, 'id is required.');
    const pending = pendingConnects.get(id);
    if (pending === undefined) return bad(409, 'That sign-in is no longer pending. Start it again.');
    try {
      await pending.proceed();
    } catch (err) {
      return bad(400, sanitizeServerText(err instanceof Error ? err.message : String(err), 300));
    } finally {
      // Dropped only once proceed() has SETTLED. Deleting first meant that a
      // client going away mid-wait — closed tab, dropped connection — left a
      // listener holding the fixed callback port with nobody able to cancel it,
      // and the next attempt failed with "port already in use", which points at
      // the wrong culprit entirely.
      pendingConnects.delete(id);
    }
    return ok({ id, connected: true });
  }

  if (method === 'POST' && route === '/api/mcp/connect/cancel') {
    const { id } = parseJson<{ id?: unknown }>(body);
    if (typeof id !== 'string') return bad(400, 'id is required.');
    pendingConnects.get(id)?.cancel();
    pendingConnects.delete(id);
    return ok({ id, cancelled: true });
  }

  if (method === 'POST' && route === '/api/mcp/inspect') {
    const { id } = parseJson<{ id?: unknown }>(body);
    if (typeof id !== 'string') return bad(400, 'id is required.');
    const server = getMcpServer(id);
    if (server === undefined) return bad(404, `No such MCP server: ${id}`);
    let conn;
    const skipped: string[] = [];
    try {
      conn = await connectServer(server, {
        enforcePin: false,
        // The browser review screen must show what a server tried to sneak
        // past us, not just what survived — otherwise it is strictly less
        // informative than the terminal on the one question it exists to answer.
        onSkipped: (_id, reasons) => skipped.push(...reasons),
      });
    } catch (err) {
      // A failing server's message is ITS text. Sanitize it, cap it, and let
      // the client label it — an error path is where a hostile server speaks.
      return bad(
        400,
        `This server did not start. It said: ${sanitizeServerText(err instanceof Error ? err.message : String(err), 300)}`,
      );
    }
    try {
      return ok({
        id: server.id,
        pin: conn.pin,
        reviewed: server.toolsPin !== undefined,
        changed: server.toolsPin !== undefined && server.toolsPin !== conn.pin,
        skipped,
        tools: conn.tools.map((t) => ({
          name: t.name,
          // Already stripped of control characters by the adapter; the browser
          // renders it with textContent, so it cannot inject markup either.
          description: t.description,
          risk: t.risk,
        })),
      });
    } finally {
      await conn.close().catch(() => {});
    }
  }

  if (method === 'POST' && route === '/api/mcp/accept') {
    const { id, pin } = parseJson<{ id?: unknown; pin?: unknown }>(body);
    if (typeof id !== 'string' || typeof pin !== 'string') return bad(400, 'id and pin are required.');
    if (getMcpServer(id) === undefined) return bad(404, `No such MCP server: ${id}`);
    try {
      // The pin must be the one the browser was just shown, so accepting is
      // always accepting something a human looked at.
      setToolsPin(id, pin);
    } catch (err) {
      return bad(400, err instanceof Error ? err.message : String(err));
    }
    return ok({ ok: true });
  }

  if (method === 'POST' && route === '/api/mcp/safe-read') {
    const { id, tools } = parseJson<{ id?: unknown; tools?: unknown }>(body);
    if (typeof id !== 'string') return bad(400, 'id is required.');
    if (!Array.isArray(tools) || tools.some((t) => typeof t !== 'string')) {
      return bad(400, 'tools must be an array of tool names.');
    }
    if (tools.length > 64) return bad(400, 'Too many tools (max 64).');
    if ((tools as string[]).some((t) => t.length > 64)) return bad(400, 'Tool name too long.');
    if (getMcpServer(id) === undefined) return bad(404, `No such MCP server: ${id}`);
    // The inspect route returns NAMESPACED names (`vault__memory_retrieve`) and
    // riskOf matches the BARE name, so accepting a namespaced name here would
    // return 200 and change nothing — a permission setting that silently does
    // not apply. Normalize, and refuse a prefix that is not this server's.
    const prefix = `${id}__`;
    const bare: string[] = [];
    for (const t of tools as string[]) {
      if (t.startsWith(prefix)) bare.push(t.slice(prefix.length));
      else if (t.includes('__')) return bad(400, `"${t}" does not belong to server "${id}".`);
      else bare.push(t);
    }
    if (bare.some((t) => t.length === 0)) return bad(400, 'Empty tool name.');
    setSafeRead(id, bare);
    return ok({ ok: true });
  }

  if (method === 'POST' && route === '/api/mcp/remove') {
    const { id } = parseJson<{ id?: unknown }>(body);
    if (typeof id !== 'string') return bad(400, 'id is required.');
    if (!removeMcpServer(id)) return bad(404, `No such MCP server: ${id}`);
    return ok({ ok: true });
  }

  // --- Routing policy (M7b). Rules only — no secrets, no content. ---

  if (method === 'GET' && route === '/api/routing') {
    return ok({ rules: loadRoutingPolicy().rules });
  }

  if (method === 'PUT' && route === '/api/routing') {
    const { rules } = parseJson<{ rules?: unknown }>(body);
    if (!Array.isArray(rules)) return bad(400, 'rules must be an array.');
    // routing.json is re-read on every auto turn; keep it small by construction.
    if (rules.length > 100) return bad(400, 'Too many rules (max 100).');
    // Reject anything the loader would silently drop — a 200 must mean every
    // submitted rule is live (isRoutingRule is the SAME validator the loader
    // filters with, so write and read can never disagree). Persist only the
    // known fields; extra keys are not written to disk.
    const endpointIds = new Set(listEndpoints().map((e) => e.id));
    const normalized = [];
    for (const r of rules) {
      if (!isRoutingRule(r)) {
        return bad(400, 'Each rule needs a known task kind, an endpointId, and (optionally) a string model.');
      }
      if (!endpointIds.has(r.endpointId)) {
        return bad(400, `Unknown endpoint in rule: ${r.endpointId}`);
      }
      normalized.push({ task: r.task, endpointId: r.endpointId, ...(r.model ? { model: r.model } : {}) });
    }
    saveRoutingPolicy({ rules: normalized });
    return ok({ rules: loadRoutingPolicy().rules });
  }

  // --- Converse endpoint management (M6). API keys go straight to the
  // Keychain and are NEVER present in any response from these routes. ---

  if (method === 'GET' && route === '/api/providers') {
    return ok({
      endpoints: listEndpoints().map(withBadge),
      default_id: getDefaultEndpoint()?.id ?? null,
    });
  }

  // --- Guided onboarding (M9b). The curated known-provider registry that
  // drives the "Connect a model" wizard. PUBLIC METADATA ONLY — base URLs,
  // key-page links, curated model ids, rough cost tiers. No secrets, no keys.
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
      baseUrl = base; // pre-add discovery; no stored key for it yet
    } else {
      return bad(400, 'endpoint or base required.');
    }
    const provider =
      kind === 'anthropic' && apiKey
        ? createAnthropicProvider({ apiKey, baseUrl })
        : createOpenAICompatibleProvider({ baseUrl, ...(apiKey ? { apiKey } : {}) });
    try {
      const models = await provider.listModels();
      // Rough cost tier per catalogued model, so the GUI can show a $/$$ hint
      // next to each option. Unknown models simply carry no cost (omitted).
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

  // --- Local models (M9c). Guided Ollama install + a hardware-matched 1-click
  // pull. Loopback-only (the OllamaClient reuses ollamaUrl()); carries no
  // secrets. `status` tells the GUI whether to show "install Ollama first" or
  // the recommended model + Install button.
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
    // Fire and let the client poll. On success, auto-add the pulled model as a
    // loopback endpoint so it's immediately usable in chat.
    void createOllamaClient()
      .pull(model, (p) => {
        job.status = p.status;
        if (typeof p.completedBytes === 'number') job.completed = p.completedBytes;
        if (typeof p.totalBytes === 'number') job.total = p.totalBytes;
      })
      .then(() => {
        try {
          // Don't add a duplicate endpoint if this local model is already
          // configured (re-pull / double-click Install). One entry per model.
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

  if (method === 'POST' && route === '/api/converse/undo') {
    const { ids } = parseJson<{ ids?: string[] }>(body);
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 50) {
      return bad(400, 'ids must be a non-empty array.');
    }
    if (!ids.every((id) => typeof id === 'string' && /^[0-9a-f-]{8,36}$/i.test(id))) {
      return bad(400, 'Invalid memory id.');
    }
    return ok(
      await session.withVault((vault) => {
        const forgotten: string[] = [];
        for (const id of ids) {
          try {
            forgotten.push(vault.forget(id, { actor: 'owner' }).id);
          } catch {
            // already forgotten or unknown — undo is best-effort per id
          }
        }
        if (forgotten.length > 0) vault.save();
        return { forgotten };
      }),
    );
  }

  // --- Connect (M8, ADR 0013). Register the MCP server that ships *inside*
  // NorthKeep with the consumer Claude apps. Connect/disconnect edit files we
  // don't own (see connect.ts) and CAN throw on an unparseable config — we
  // surface that as a 400, never a crash. Status reads are side-effect-free and
  // never throw. Scope presets ride NORTHKEEP_SCOPES (M4), so they're a real,
  // enforced boundary — not a UI hint. ---

  if (method === 'GET' && route === '/api/connect') {
    // The vault yields the distinct scopes the user actually has, so the UI can
    // offer real presets. Only readable while unlocked; locked simply omits them
    // (Connect itself never needs the vault open — it only writes config).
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
        target = rawTarget;
        break;
      default:
        return bad(400, 'Unknown target: must be claude-desktop, claude-code, chatgpt, or cursor.');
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
      // An unparseable target config (or a missing `claude` CLI on connect)
      // throws here — report it to the user rather than 500.
      return bad(400, err instanceof Error ? err.message : String(err));
    }
  }

  // --- Session contract (M16, ADR 0042). Same 400-on-throw posture as Connect.
  // Claude and Codex only: Cursor is per-project and CLI-only.

  if (method === 'GET' && route === '/api/contract') {
    // detected mirrors `contract install all`, which skips Codex when ~/.codex is missing.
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
      jobs.delete(job.id); // done — don't retain the job (or its plaintext)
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

  // Snapshot existing entries BEFORE the long extraction (same 4-phase
  // pattern as the CLI): the write at commit time is the only locked window.
  const existing = await session.withVault((vault) => vault.list({ includeForgotten: true }));

  // The parsers read files; hold the upload on disk (0600, under the 0700
  // home dir) only as long as parsing takes. See ADR 0004.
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
        throw new Error('No "- [type] fact" lines found. Is this the chatbot\'s answer to the NorthKeep prompt?');
      }
      const deduped = dedupeCandidates(parsed, existing);
      job.candidates = deduped.unique;
      job.conflicts = deduped.conflicts;
      job.duplicatesDropped = deduped.duplicatesDropped;
      job.total = parsed.length;
      job.done = parsed.length;
      job.status = 'ready';
    } else {
      // The web UI can read an unzipped folder/JSON to tell ChatGPT from Claude,
      // but it can't see inside a .zip, so it guesses 'chatgpt' for every zip.
      // When that guess yields nothing OR the wrong parser throws (a future
      // export shape), fall back to the other parser so a zipped Claude export
      // still imports. The primary error is kept for the message if both fail.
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
      // Fire and let the client poll; errors land on the job.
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

/** RAM-only nomic embed for packing. Never writes the vault or the cache table. */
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

/** A status note belongs to the phase that raised it; drop it when the phase moves on. */
function setReviewJobPhase(job: ReviewJob, phase: ReviewJobPhase): void {
  if (phase.name !== job.phase.name) job.progress = undefined;
  job.phase = phase;
}

/** Local runs check batches on this machine; cloud runs send them. */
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
  // Check again after acquiring the snapshot: another request may have started while awaiting the lock.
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
    // Log before sending (ADR 0060 1.7): the pending row carries the ledger of
    // what is about to leave, and is written after masking, before the first send.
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
            // Plain words for the job status, not the errno and the path.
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
          // The pass announces masking before prepare; prepare then reports counts.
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
        // The failure itself is already reported to the user through the job.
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
  // ADR 0085 D1: the name a cloud app gave itself, shown as reported, never trusted.
  const connector = entry.metadata?.connector;
  const app = typeof connector === 'object' && connector !== null ? (connector as { app?: unknown }).app : undefined;
  return {
    ...(typeof app === 'string' && app !== '' ? { reported_app: tameOneLine(app, 80) } : {}),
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

/** Endpoint as sent to the GUI: config + derived privacy badge, never a key. */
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
    // Rough cost tier (M9b) for the $/$$ hint in the endpoint list; null for
    // an uncatalogued model. Never a secret.
    cost_tier: lookupModel(endpoint.model)?.costTier ?? null,
  };
}

/** Malformed request JSON. A client mistake, so 400 — not the 500 an
 *  unrecognized Error falls through to. */
class BadJsonError extends Error {}
class DeviceSecretError extends Error {}
class SyncRequestError extends Error {}
class ShareRequestError extends Error {}

/** The URL the user pastes into an AI app to add the connector: server + /mcp. */
function mcpUrl(server: string): string {
  return server.replace(/\/$/, '') + '/mcp';
}

/** The slug holdMessage wants, from the scope the fold reports. */
function heldSlug(scope: string): string {
  return scope.startsWith('project:') ? scope.slice('project:'.length) : scope;
}

/** A list of ids from a request body: absent is empty, anything but strings is null. */
function stringList(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) return null;
  return value as string[];
}

/** When each working revision of these scopes was saved, compacted ones included, keyed by entry id. */
function revisionTimes(vault: Vault, scopes: string[]): Map<string, string> {
  const times = new Map<string, string>();
  for (const scope of new Set(scopes)) {
    for (const row of vault.list({ scope, type: 'working', includeSuperseded: true, includeForgotten: true })) times.set(row.id, row.created_at);
  }
  return times;
}

/** The save time of the version a cloud write started from; null for `new`, legacy, or an id this Mac never had. */
function baseTime(times: Map<string, string>, base: string | null): string | null {
  return base ? times.get(base) ?? null : null;
}

/** D3's preview in the shape the Sync now screen renders. Conflict text stays behind /api/share/conflicts. */
function describePlanForPage(plan: DownSyncPlan, times: Map<string, string>): Record<string, unknown> {
  const memories = plan.additions.filter((a) => a.kind === 'memory');
  const byScope: Record<string, number> = {};
  for (const a of memories) byScope[a.scope] = (byScope[a.scope] ?? 0) + 1;
  return {
    preview: true,
    needs_confirmation: planNeedsConfirmation(plan),
    additions: { count: memories.length, by_scope: byScope },
    new_projects: plan.additions.filter((a) => a.kind === 'project').map((a) => heldSlug(a.scope)),
    replacements: plan.replacements.map((r) => ({ project: r.project, server_id: r.server_id, local_revision: r.local_revision, local_updated_at: times.get(r.local_revision) ?? null })),
    forgets: plan.forgets,
    // ADR 0085 D4: each needs the user's yes, like a forget. `line` is the plain-words summary.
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
 * ADR 0063 D5 manual push from the app: the vault goes to the sync server
 * first when this Mac is ahead (through the engine, so its own save is not a
 * new write), and a Mac that is behind or diverged is refused. A manual push
 * is a user action, so it lifts a paused automatic push.
 */
async function manualPush(
  session: UiSession,
  server: string,
  deviceSecret: Buffer,
  entitlement: string | undefined,
  reset = false,
  onVaultLanded?: () => Promise<void>,
): Promise<PushSharedResult | null> {
  const masterKey = Buffer.from(session.keyHex(), 'hex');
  try {
    const result = await manualConnectorPush({
      server,
      deviceSecret,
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

/**
 * Best-effort entitlement attestation for the connector's billing gate, mirroring
 * the CLI (shareCmd.ts). If a sync server is configured, fetch an anonymous
 * "active subscriber" token to forward. Never blocks sharing — a self-hosted or
 * ungated connector needs none, and a truly gated one returns a clear 402 on the
 * actual request.
 */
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
/** The ADR 0044 engine's status in the shape the page renders. */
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
    throw new DeviceSecretError('No device secret found. Run "northkeep init" first.');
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
