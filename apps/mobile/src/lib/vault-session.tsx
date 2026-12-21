import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import * as LocalAuthentication from 'expo-local-authentication';
import {
  KDF_INTERACTIVE,
  Vault,
  deriveMasterKey,
  generateDeviceSecret,
  getPlatform,
  memzero,
  type BrainIdentityRecord,
  type ListLivingPagesOptions,
  type ListLivingPagesResult,
  type LivingPageProposalView,
  type LivingPageView,
  type MemoryEntry,
  type RememberInput,
  type RetrieveOptions,
  type ScoredEntry,
  type ShareableScopes,
  type ShareMark,
} from '@northkeep/core';
import {
  acceptMobileLivingPageProposal,
  buildMobileGardenerBrief,
  dismissMobileLivingPageProposal,
  getMobileLivingPage,
  listMobileLivingPageProposals,
  listMobileLivingPages,
  listMobileSharedBrains,
  promoteInboxItem,
  saveMobileLivingPage,
  type MobileGardenerSummary,
  type MobileSavePageInput,
} from './second-brain';
import {
  ackPending,
  applyDownSync,
  applyAnswerToVault,
  applyUndoToVault,
  applyYesToVault,
  declineCloudRequest,
  deriveSyncCreds,
  fetchEntitlement,
  fetchPending,
  listAccepted,
  listNeedsYes,
  marksToUndo,
  pushSharedScopes,
  startPairing,
  undoAnswerInVault,
  unshareScope,
  UpgradeRequiredError,
  HostedDataDeletedError,
  hostedDone,
  sameServer,
  v2GetStatus,
  type AcceptedLine,
  type DeletionPorts,
  type DownSyncResult,
  type NeedsYesItem,
  type VaultStamp,
} from '@northkeep/sync';
import { setAppBadge } from './app-badge';
import { DEFAULT_CONNECTOR_SERVER_URL, allowlistHashFromToken, phoneVaultStamp, vaultServerHashForPhone } from './connect-flow';
import {
  noReview,
  notNowReview,
  refreshReview,
  reviewCount as countReview,
  undoReview,
  yesReview,
  type ReviewPorts,
  type ReviewResult,
  type ReviewView,
} from './review-flow';
import { clearReviewState, loadReviewState, saveReviewState } from './review-store';
import { DEMO_PASSPHRASE, seedDemoVault } from './demo-vault';
import { deleteIfExists, demoVaultPath, recoverVaultFileIfMissing, vaultPath, vaultSidecarPaths } from './paths';
import {
  biometricUnlockEnabled,
  cacheMasterKeyHex,
  clearServerSettings,
  clearCachedMasterKey,
  clearLegacyConnectorSharedScopes,
  loadConnectorServerUrl,
  loadDeviceSecretHex,
  loadHostedRecord,
  loadConnectorPairedAt,
  loadLegacyConnectorSharedScopes,
  loadLastSyncSha,
  loadLastSyncVersion,
  loadLastSyncedAt,
  loadLocalDirty,
  loadSyncBaseline,
  loadSyncServerUrl,
  readCachedMasterKeyHex,
  saveConnectorPairedAt,
  saveDeviceSecretHex,
  saveHostedRecord,
  saveLastSyncedAt,
  saveLocalDirty,
  saveSyncBaseline,
  wipeAllSecrets,
} from './secure-store';
import {
  LocalChangedError,
  fetchRemoteBlob,
  fetchRemoteStatus,
  preparePushMobile,
  pullVaultMobile,
  pushVaultMobile,
  stashRecoverableBak,
  uploadPreparedMobile,
  verifyBlobOpensWithKey,
  hashBytes,
  hashVaultFile,
  type VerifiedRemoteBlob,
} from './sync';
import {
  adoptV2OnPhoneMobile,
  bootstrapFreshV2OnPhoneMobile,
  isVaultOnV2,
  syncVaultV2Mobile,
  upgradeVaultToV2OnPhoneMobile,
} from './sync-v2';
import { SYNC_OFF_DELETED, classifySyncError } from './sync-errors';
import {
  NEEDS_PULL_MESSAGE,
  conflictDisplacedOwnUpload,
  decideRepair,
  decideWakeAction,
  establishBaseVersion,
  hasUnpushedBytes,
  initialSyncState,
  reduceSync,
  runSyncAfterSave,
  vaultUnchangedSinceSync,
  type SyncEvent,
  type SyncState,
} from './sync-flow';
import { vaultGate } from './vault-gate';

/**
 * The unlock-session state machine for M6-1 (link, unlock, browse). Holds the
 * open Vault, an in-memory copy of the master key (needed for pull-verify and
 * the optional biometric cache), and the decrypted entry list.
 *
 * Key hygiene: the session key copy is zeroed via memzero on every lock;
 * Vault.close() zeroes the vault's own key. The device secret is loaded from
 * SecureStore per operation and zeroed after use, never held across renders.
 *
 * NEEDS ON-DEVICE VALIDATION: the synchronous Argon2id derive (MODERATE, 256
 * MiB) blocks the JS thread for the duration of unlock; acceptable for M6-1,
 * profiled in M6-5. Biometric availability/enrollment paths are device-only.
 */

export type SessionStatus = 'loading' | 'unlinked' | 'locked' | 'unlocked';

export interface VaultSession {
  status: SessionStatus;
  /** Live entries, newest first (mirrors the web GUI's list().reverse()). */
  entries: MemoryEntry[];
  /** True when a biometric-gated cached key exists for the unlock screen to offer. */
  biometricCacheEnabled: boolean;
  /** Short account id derived from the device secret (Settings display). */
  accountIdShort: string | null;
  /**
   * M6-2b demo mode. True while a synthetic, throwaway demo vault is open (the
   * "Try a demo" path). Deliberately NOT a SessionStatus value: status stays
   * 'unlinked' so the index router and lock-on-background never treat the demo
   * as a real vault. The /demo screen drives itself off this flag.
   */
  isDemo: boolean;
  linkDevice(deviceSecretHex: string): Promise<void>;
  /**
   * M6-2b create-on-phone: no Mac required. Generates a device secret ON DEVICE
   * (core generateDeviceSecret = randomBytes(32) via the platform crypto
   * provider), stores it in SecureStore, creates a brand-new empty encrypted
   * vault via core Vault.create (same logic as desktop `northkeep init`), then
   * unlocks it into the session. Mirrors the desktop init: create then open.
   */
  createVault(passphrase: string, opts?: { enableBiometricCache?: boolean }): Promise<void>;
  /**
   * One-shot in-session flag: true from the moment createVault succeeds until
   * the backup-secret screen's mandatory confirm completes (it calls
   * consumeJustCreatedVault from the confirm buttons). This is the ONLY thing
   * that puts backup-secret in onboarding mode (no auth prompt, back disabled,
   * mandatory confirm). URL params are never trusted for that decision: the
   * northkeep:// scheme deep-links any route, so a ?from=create param would
   * let a cold deep link skip the auth gate on the recovery secret. In-memory
   * only on purpose; it cannot survive a relaunch, so a deep link can never
   * arrive with it set.
   */
  justCreatedVault: boolean;
  /** Clear the one-shot flag above (called when the backup confirm completes). */
  consumeJustCreatedVault(): void;
  /**
   * M6-2b: open a built-in SAMPLE vault with synthetic memories, instantly, with
   * no passphrase, no Mac, no network. Isolated from any real vault (separate
   * cache path, ephemeral non-persisted device secret). Never syncs.
   */
  startDemo(): Promise<void>;
  /** Tear down the demo vault and delete its throwaway file. */
  exitDemo(): Promise<void>;
  unlockWithPassphrase(passphrase: string, opts?: { enableBiometricCache?: boolean }): Promise<void>;
  /** Returns false if there is no cached key or the biometric prompt was refused. */
  unlockWithBiometrics(): Promise<'unlocked' | 'refused' | 'gone'>;
  /** clearBiometricCache: the explicit "Lock vault" action also deletes the cached key. */
  lock(opts?: { clearBiometricCache?: boolean }): Promise<void>;
  /** Pull from sync and reload; requires unlocked (the key verifies the download). */
  pullAndReload(): Promise<{ pulled: boolean; version?: number }>;
  /**
   * Hand this to importVaultFile as its `afterInstall` (ADR 0044, seventh
   * review kill shot). It runs INSIDE the vault gate, between the imported
   * bytes landing and the first chance a queued save gets, and closes the
   * Vault instance opened from the PREVIOUS file so it cannot save its own
   * content back over the import. It then tries to reopen with the key already
   * held: an import of the same vault (a newer copy AirDropped from the Mac)
   * comes straight back unlocked, and a foreign one simply leaves the phone
   * locked so the user unlocks it with its own passphrase. Never takes the
   * gate (it is not reentrant) and never throws.
   */
  reopenAfterImport(): Promise<void>;
  /**
   * ADR 0044 (fourth review): does this phone hold bytes the server has never
   * accepted? A manual pull REPLACES the vault, so the screen that offers one
   * (pull-to-refresh on Memories) asks first when this is true. An absent
   * baseline counts as unpushed: that is the upgrade path, which is exactly
   * where a silent replace buried a pre-0044 edit.
   */
  hasUnpushedChanges(): Promise<boolean>;
  /**
   * ADR 0044: ISO time of the last push or pull that landed on this phone,
   * persisted beside the synced version. Null until the first sync. The
   * screens turn it into "Synced 2 min ago" / "Last synced 6 days ago" with
   * syncAgeLine (src/lib/sync-flow.ts).
   */
  lastSyncedAt: string | null;
  /**
   * Phase A enable-sync: run the save-then-push sequence NOW (same plumbing as
   * pushAfterSave) and return the terminal event. Throws when no device secret
   * or server URL is set, and rethrows transport errors (402/403/network) so
   * the enable-sync flow (src/lib/sync-setup-flow.ts) can classify them; the
   * loud syncState indicator is updated either way.
   */
  pushNow(): Promise<SyncEvent>;
  /** Loud sync-state indicator (M6-2, invariant #6 style): idle / syncing / synced / conflict-recovered / error. */
  syncState: SyncState;
  /**
   * M6-2 chain-correct edits. Each mutates the open Vault (remember / editMemory /
   * forget preserve the append-only hash chain), writes with save() (serialize ->
   * encrypt -> atomic write + .bak), reloads the list, then pushes with
   * X-Base-Version optimistic concurrency (409 -> last-writer-wins conflict
   * recovery). The local save always succeeds; a sync failure is surfaced via
   * syncState, never lost silently.
   */
  addMemory(input: RememberInput): Promise<MemoryEntry>;
  editMemory(id: string, patch: { content?: string; scope?: string; type?: MemoryEntry['type'] }): Promise<MemoryEntry>;
  forgetMemory(id: string): Promise<MemoryEntry>;
  reloadEntries(): void;
  /**
   * Scored keyword retrieval over the open vault (M6-3 Converse context).
   * Delegates to the core Vault.retrieve (term overlap + recency + type
   * priority); returns [] when locked. Read-only — never mutates or syncs.
   */
  retrieve(query: string, options?: RetrieveOptions): ScoredEntry[];
  /** ADR 0107: what "Delete my hosted data" reads and changes on this phone. Every step refuses the demo vault. */
  deletionPorts: DeletionPorts;
  /** Wipes SecureStore and the local vault file; returns to onboarding. */
  signOutWipe(): Promise<void>;
  getMemory(id: string): MemoryEntry | undefined;
  /**
   * Phase B Cloud Connect (ADR 0019 on the phone). These four wrap the
   * @northkeep/sync connector client with the session's open vault, the
   * SecureStore device secret, the configured (or default) connector server,
   * and a best-effort entitlement attestation, mirroring how pushNow wires the
   * sync transport. They THROW raw transport errors (402/401/network); the
   * Sharing screen classifies them via src/lib/connect-flow.ts. The
   * shared-scope LIST lives in the vault's scopes table (ADR 0038) and is
   * reached through connectorScopeStore below.
   */
  /**
   * ADR 0063 D5: the stamp for a share push, read before any write. Throws
   * PhoneNotInSyncError unless this phone's vault file is exactly the copy a
   * live sync-server status reports; undefined with no sync server.
   */
  connectorShareStamp(): Promise<VaultStamp | undefined>;
  /** ADR 0111: what the Share all list offers; null while locked. */
  connectorShareable(): ShareableScopes | null;
  /** Mark scopes Shared in one gated step, on this phone only. `change` returns the marks it added. */
  connectorMarkShared(change: (vault: Vault) => ShareMark[]): Promise<{ added: ShareMark[]; shared: string[] }>;
  /** Take back exactly these marks, then run the normal push after a save. */
  connectorUnmarkShared(marks: ShareMark[]): Promise<void>;
  /** Which added marks a refused push may take back (@northkeep/sync marksToUndo). */
  connectorMarksToUndo(error: unknown, added: string[]): Promise<string[]>;
  /** "Make these scopes match exactly": PUT the real plaintext entries of every listed scope, with the stamp read first. */
  connectorPushScopes(scopes: string[], stamp: VaultStamp | undefined): Promise<{ pushed: number }>;
  /** The normal push after a save, for the share mark once Cloud Connect accepted it. */
  connectorSyncVault(): Promise<void>;
  /** Server-side DELETE of one scope's rows. */
  connectorUnshareScope(scope: string): Promise<{ deleted: number }>;
  /**
   * The shared-scope list, backed by the open vault (ADR 0038): load() returns
   * vault.sharedScopes() (after a one-time fold-in of the pre-0038 SecureStore
   * list), save() diffs the marks, saves the vault, and runs push-after-save so
   * the change syncs to every other device. load() is [] while locked (screens
   * redirect anyway); save() throws while locked. saveLocal() saves the
   * marks without the push, for a share that pushes the vault only after
   * Cloud Connect accepted it.
   */
  connectorScopeStore: { load(): Promise<string[]>; save(scopes: string[]): Promise<void> };
  /**
   * Apply app-written additions to the open vault (ADR 0063 D1: never a
   * replace or a forget), refresh the entry list, and run the normal
   * push-after-save so the vault change reaches the SYNC server. It never
   * pushes to Cloud Connect.
   */
  connectorDownSync(): Promise<DownSyncResult>;
  /** POST /pair/start: the 8-char single-use code for the AI app's consent page. */
  connectorStartPairing(): Promise<string>;
  /**
   * ADR 0095: how many things need a yes and are not hidden by "Not now", as of
   * the last read. Drives the Review tab's red count and the app icon.
   */
  reviewCount: number;
  /**
   * ADR 0095, the Review tab. `refresh` reads Cloud Connect's queues and the
   * vault and writes to neither. `yes` and `undo` change the vault only when
   * this phone is in sync and the item is what was shown. `notNow` never
   * touches the vault; `no` does only for an answer an app reported (ADR 0092).
   */
  review: {
    refresh(opts?: { looked?: boolean }): Promise<ReviewView>;
    yes(item: NeedsYesItem, opened: boolean): Promise<ReviewResult>;
    undo(line: AcceptedLine): Promise<ReviewResult>;
    no(item: NeedsYesItem): Promise<ReviewResult>;
    notNow(item: NeedsYesItem): Promise<void>;
  };
  listLivingPages(opts?: ListLivingPagesOptions): ListLivingPagesResult;
  getLivingPage(key: string, scope?: string): LivingPageView;
  saveLivingPage(input: MobileSavePageInput): Promise<LivingPageView>;
  listLivingPageProposals(): LivingPageProposalView[];
  acceptLivingPageProposal(id: string): Promise<LivingPageView>;
  dismissLivingPageProposal(id: string): Promise<{ id: string; dismissed: boolean }>;
  promoteInbox(id: string, targetScope: string): Promise<MemoryEntry>;
  getGardenerBrief(): MobileGardenerSummary | null;
  listSharedBrains(): BrainIdentityRecord[];
  syncProtocol: 'v1' | 'v2';
  upgradeToV2Sync(): Promise<void>;
}

function isUpgradeRequiredError(err: unknown): boolean {
  if (err instanceof UpgradeRequiredError) return true;
  if (err instanceof Error) {
    if (err.name === 'UpgradeRequiredError') return true;
    if ((err as { status?: unknown }).status === 426) return true;
    if (/\bHTTP 426\b/i.test(err.message)) return true;
  }
  return false;
}

const SessionContext = createContext<VaultSession | null>(null);

export function useVaultSession(): VaultSession {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useVaultSession must be used inside <VaultSessionProvider>.');
  return ctx;
}

async function syncOffError(): Promise<Error> {
  return new Error(hostedDone(await loadHostedRecord()) ? SYNC_OFF_DELETED : 'No sync server configured. Set one in Settings.');
}

export function VaultSessionProvider({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = useState<SessionStatus>('loading');
  const [entries, setEntries] = useState<MemoryEntry[]>([]);
  const [biometricCacheEnabled, setBiometricCacheEnabled] = useState(false);
  const [accountIdShort, setAccountIdShort] = useState<string | null>(null);
  const [syncState, setSyncState] = useState<SyncState>(() => initialSyncState());
  const [syncProtocol, setSyncProtocol] = useState<'v1' | 'v2'>('v1');
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [isDemo, setIsDemo] = useState(false);
  // One-shot onboarding flag for backup-secret; see the interface doc. Survives
  // lock-on-background on purpose (backgrounding mid-backup must not lock a
  // fresh creator out of their own secret) and is cleared by signOutWipe.
  const [justCreatedVault, setJustCreatedVault] = useState(false);
  const vaultRef = useRef<Vault | null>(null);
  const masterKeyRef = useRef<Buffer | null>(null);
  // Ref mirror of isDemo so the memoized callbacks (lock, pushAfterSave) can read
  // the current value without being re-created on every demo toggle.
  const isDemoRef = useRef(false);
  // Ref mirror of syncState for the wake runner (a memoized callback must read
  // the current pill state without re-subscribing AppState on every tick).
  const syncStateRef = useRef<SyncState>(syncState);
  useEffect(() => {
    syncStateRef.current = syncState;
  }, [syncState]);

  /** Record "a sync landed now" in SecureStore and in the context (ADR 0044). */
  const markSyncedNow = useCallback(async () => {
    const iso = new Date().toISOString();
    await saveLastSyncedAt(iso);
    setLastSyncedAt(iso);
  }, []);

  // Bootstrap: linked or not?
  useEffect(() => {
    let alive = true;
    (async () => {
      const secretHex = await loadDeviceSecretHex();
      const bio = await biometricUnlockEnabled();
      const syncedAt = await loadLastSyncedAt();
      if (!alive) return;
      setLastSyncedAt(syncedAt);
      if (secretHex) {
        setAccountIdShort(shortAccountId(secretHex));
        setStatus('locked');
      } else {
        setStatus('unlinked');
      }
      setBiometricCacheEnabled(bio);
    })().catch(() => {
      if (alive) setStatus('unlinked');
    });
    return () => {
      alive = false;
    };
  }, []);

  const closeSession = useCallback(() => {
    vaultRef.current?.close();
    vaultRef.current = null;
    if (masterKeyRef.current) {
      memzero(masterKeyRef.current);
      masterKeyRef.current = null;
    }
    setEntries([]);
    setSyncProtocol('v1');
  }, []);

  const reloadEntries = useCallback(() => {
    const vault = vaultRef.current;
    if (!vault) return;
    setEntries(vault.list().reverse());
  }, []);

  /**
   * Persist the post-sync baseline after a v2 sync, adopt, upgrade, or bootstrap.
   * Callers MUST already hold vaultGate (vaultGate is non-reentrant).
   */
  const recordV2SyncedBaselineUnlocked = useCallback(
    async (latestSeq: number) => {
      const sha = await hashVaultFile(vaultPath());
      await saveLocalDirty(false);
      await saveSyncBaseline({
        version: latestSeq,
        sha,
        generation: null,
        pendingStampSha: null,
      });
      await markSyncedNow();
      setSyncProtocol('v2');
      reloadEntries();
    },
    [markSyncedNow, reloadEntries],
  );

  const openWithSessionKey = useCallback(
    (key: Buffer) => {
      // openWithKey takes ownership of (and zeroes) the buffer it gets, so the
      // session keeps its own copy for pull-verify / biometric caching.
      const sessionCopy = Buffer.from(key);
      let vault: Vault;
      try {
        vault = Vault.openWithKey(vaultPath(), key);
      } catch (err) {
        memzero(sessionCopy);
        throw err;
      }
      vaultRef.current = vault;
      masterKeyRef.current = sessionCopy;
      setSyncProtocol(isVaultOnV2(vault) ? 'v2' : 'v1');
      setEntries(vault.list().reverse());
      setStatus('unlocked');
    },
    [],
  );

  const linkDevice = useCallback(async (deviceSecretHex: string) => {
    await saveDeviceSecretHex(deviceSecretHex);
    setAccountIdShort(shortAccountId(deviceSecretHex));
    setStatus('locked');
  }, []);

  const unlockWithPassphrase = useCallback(
    async (passphrase: string, opts?: { enableBiometricCache?: boolean }) => {
      const platform = getPlatform();
      const secretHex = await loadDeviceSecretHex();
      if (!secretHex) throw new Error('This phone is not linked yet. Scan the link code from your computer first.');

      // Crash-recovery for the non-atomic mobile save window (ADR 0023 item 3):
      // if a prior save was interrupted the vault may be at .tmp/.bak, not the
      // canonical path. Restore it before deciding whether to pull.
      recoverVaultFileIfMissing();

      const path = vaultPath();
      if (!platform.storage.exists(path)) {
        // Fresh phone: pull the vault down first. No local vault exists, so no
        // key verification is needed (nothing to protect; matches desktop pullVault).
        const serverUrl = await loadSyncServerUrl();
        if (!serverUrl) {
          throw new Error(
            'No vault on this phone yet. Set your sync server in Settings, or import a vault file.',
          );
        }
        // The baseline bookkeeping is inside pullVaultMobile now, under the
        // vault gate with the install and written as ONE value (ADR 0044,
        // sixth review): no pull path can record it in pieces, and no pull
        // path can forget it.
        let pulled: Awaited<ReturnType<typeof pullVaultMobile>>;
        try {
          pulled = await pullVaultMobile({
            serverUrl,
            deviceSecretHex: secretHex,
            vaultPath: path,
          });
        } catch (err) {
          if (!isUpgradeRequiredError(err)) throw err;
          // Server account has upgraded to v2 delta sync: bootstrap straight from NK2K snapshot + tail ops.
          const bootstrapped = await bootstrapFreshV2OnPhoneMobile({
            vaultPath: path,
            passphrase,
            deviceSecretHex: secretHex,
            serverUrl,
          });
          vaultRef.current = bootstrapped.vault;
          masterKeyRef.current = bootstrapped.masterKey;
          setStatus('unlocked');
          await recordV2SyncedBaselineUnlocked(bootstrapped.latestSeq);
          setSyncState((s) => reduceSync(s, { type: 'synced', version: bootstrapped.latestSeq }));
          if (opts?.enableBiometricCache && masterKeyRef.current) {
            const hardware = await LocalAuthentication.hasHardwareAsync();
            const enrolled = await LocalAuthentication.isEnrolledAsync();
            if (hardware && enrolled) {
              await cacheMasterKeyHex(masterKeyRef.current.toString('hex'));
              setBiometricCacheEnabled(true);
            }
          }
          return;
        }
        if (!pulled.ok) {
          throw new Error(
            'Your sync account has no vault yet. Sync from your computer first, or import a vault file.',
          );
        }
      }

      const secret = Buffer.from(secretHex, 'hex');
      let key: Buffer;
      try {
        const header = Vault.readHeader(path);
        // Argon2id runs with the params from the vault header (bounds-checked
        // in readHeader). Synchronous and heavy; see the module note.
        key = deriveMasterKey(passphrase, secret, header.salt, header.kdf);
      } finally {
        memzero(secret);
      }
      openWithSessionKey(key); // wrong passphrase throws VaultAuthError from here

      if (opts?.enableBiometricCache && masterKeyRef.current) {
        const hardware = await LocalAuthentication.hasHardwareAsync();
        const enrolled = await LocalAuthentication.isEnrolledAsync();
        if (hardware && enrolled) {
          await cacheMasterKeyHex(masterKeyRef.current.toString('hex'));
          setBiometricCacheEnabled(true);
        }
      }
    },
    [openWithSessionKey, recordV2SyncedBaselineUnlocked],
  );

  const unlockWithBiometrics = useCallback(async (): Promise<'unlocked' | 'refused' | 'gone'> => {
    const cached = await readCachedMasterKeyHex(); // OS biometric prompt happens here
    if (cached.status === 'gone') {
      await clearCachedMasterKey();
      setBiometricCacheEnabled(false);
    }
    if (cached.status !== 'ok') return cached.status;
    openWithSessionKey(Buffer.from(cached.hex, 'hex'));
    return 'unlocked';
  }, [openWithSessionKey]);

  const lock = useCallback(
    async (opts?: { clearBiometricCache?: boolean }) => {
      // The demo vault holds no secrets and no key to zero, and lock-on-background
      // calls this on every background transition. Leave the demo open so it
      // survives an app-switch; exitDemo() is the only teardown for it.
      if (isDemoRef.current) return;
      closeSession();
      if (opts?.clearBiometricCache) {
        await clearCachedMasterKey();
        setBiometricCacheEnabled(false);
      }
      setStatus((prev) => (prev === 'unlocked' ? 'locked' : prev));
    },
    [closeSession],
  );

  /**
   * M6-2b create-on-phone. Mirrors desktop `northkeep init` through the mobile
   * platform seam: generate the device secret on device, persist it to
   * SecureStore, create the empty encrypted vault with core Vault.create (fresh
   * salt -> deriveMasterKey -> platform.sqlite.createEmpty -> save via
   * storage.writeAtomic), then unlock it into the session with the existing
   * passphrase path. No hand-rolled crypto (invariant #3): every key operation
   * runs inside core.
   */
  const createVault = useCallback(
    async (passphrase: string, opts?: { enableBiometricCache?: boolean }) => {
      const platform = getPlatform();
      // A prior interrupted save may have left the vault at .tmp/.bak; restore it
      // so the "already exists" guard sees the real state before we create.
      recoverVaultFileIfMissing();
      const path = vaultPath();
      if (platform.storage.exists(path)) {
        throw new Error(
          'A vault already exists on this phone. Unlock it instead, or wipe this phone in Settings to start over.',
        );
      }
      // randomBytes(32) from the platform crypto provider (core helper).
      const secret = generateDeviceSecret(platform.crypto);
      const secretHex = secret.toString('hex');
      try {
        // Same call the desktop init uses; defaults to KDF_MODERATE. create()
        // derives the key, builds the empty schema, and writes the .nkv.
        const vault = Vault.create({ path, passphrase, deviceSecret: secret });
        vault.close();
      } finally {
        memzero(secret);
      }
      // Device secret lives only in SecureStore (WHEN_UNLOCKED_THIS_DEVICE_ONLY),
      // never in the vault blob, never logged.
      await saveDeviceSecretHex(secretHex);
      setAccountIdShort(shortAccountId(secretHex));
      setStatus('locked');
      // Re-derive and open into the session via the verified unlock path. This is
      // a second Argon2id derive; a one-time onboarding cost (see module note).
      await unlockWithPassphrase(passphrase, opts);
      // Arm backup-secret's onboarding mode. Set ONLY here, after the vault
      // truly exists and unlocked; consumed when the backup confirm completes.
      setJustCreatedVault(true);
    },
    [unlockWithPassphrase],
  );

  const consumeJustCreatedVault = useCallback(() => setJustCreatedVault(false), []);

  /**
   * M6-2b demo. Builds a synthetic vault in the cache directory under an
   * ephemeral device secret that is NEVER written to SecureStore, seeds it with
   * the sample memories, and opens it read-only into the session. Uses
   * KDF_INTERACTIVE so it opens near-instantly (the demo is throwaway; the heavy
   * MODERATE cost only protects real vaults). Never persists a device secret and
   * never sets a sync server, so bootstrap stays 'unlinked' and nothing syncs.
   */
  const startDemo = useCallback(async () => {
    const platform = getPlatform();
    const path = demoVaultPath();
    // A prior demo may have left files behind; Vault.create refuses to overwrite.
    deleteIfExists(path);
    deleteIfExists(`${path}.bak`);
    deleteIfExists(`${path}.tmp`);
    const secret = generateDeviceSecret(platform.crypto); // ephemeral, in-memory only
    let vault: Vault;
    try {
      vault = Vault.create({
        path,
        passphrase: DEMO_PASSPHRASE,
        deviceSecret: secret,
        kdf: KDF_INTERACTIVE,
      });
    } finally {
      memzero(secret);
    }
    seedDemoVault(vault);
    vault.save();
    // Drop any prior session state (there should be none coming from onboarding).
    closeSession();
    vaultRef.current = vault;
    masterKeyRef.current = null; // no key retained for the demo
    isDemoRef.current = true;
    setIsDemo(true);
    setEntries(vault.list().reverse());
  }, [closeSession]);

  const exitDemo = useCallback(async () => {
    isDemoRef.current = false;
    setIsDemo(false);
    vaultRef.current?.close();
    vaultRef.current = null;
    setEntries([]);
    const path = demoVaultPath();
    deleteIfExists(path);
    deleteIfExists(`${path}.bak`);
    deleteIfExists(`${path}.tmp`);
  }, []);

  /**
   * The session half of an import (ADR 0044, seventh review kill shot). Called
   * by importVaultFile from inside the vault gate, right after the write.
   *
   * The old Vault instance points at bytes that are no longer on disk, so it
   * is closed FIRST, unconditionally: leaving it open is the fourth review's
   * second phone wound (its next save writes pre-import content back over the
   * import). Reopening with the held key is best effort, and a failure is the
   * EXPECTED path rather than an error: a vault from another lineage does not
   * open with the key derived for this one, and the phone should just sit
   * locked. MUST NOT take the vault gate (not reentrant) and must not throw.
   */
  const reopenAfterImport = useCallback(async (): Promise<void> => {
    if (!vaultRef.current) return; // nothing open (fresh-phone import): nothing to close
    // closeSession zeroes the session key, so take a copy before it runs.
    // openWithSessionKey takes ownership of the buffer it is handed.
    const keyCopy = masterKeyRef.current ? Buffer.from(masterKeyRef.current) : null;
    closeSession();
    setStatus((prev) => (prev === 'unlocked' ? 'locked' : prev));
    if (!keyCopy) return;
    try {
      openWithSessionKey(keyCopy); // sets the vault, the key and status 'unlocked'
    } catch {
      // A different vault: stay locked, key already zeroed by openWithSessionKey.
      // The imported file is intact on disk; the user unlocks it normally.
    }
  }, [closeSession, openWithSessionKey]);

  const pullAndReload = useCallback(async (expectLocalSha?: string, keepDisplacedCopy?: boolean): Promise<{ pulled: boolean; version?: number }> => {
    const key = masterKeyRef.current;
    if (!vaultRef.current || !key) throw new Error('Unlock the vault before syncing.');
    const secretHex = await loadDeviceSecretHex();
    const serverUrl = await loadSyncServerUrl();
    if (!secretHex) throw new Error('This phone is not linked.');
    if (!serverUrl) throw await syncOffError();
    if (isVaultOnV2(vaultRef.current)) {
      const latestSeq = await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock the vault before syncing.');
        const res = await syncVaultV2Mobile({
          vault,
          masterKey: key,
          deviceSecretHex: secretHex,
          serverUrl,
          onVaultReplaced: (next) => {
            vaultRef.current = next;
          },
        });
        vaultRef.current = res.vault;
        await recordV2SyncedBaselineUnlocked(res.latestSeq);
        return res.latestSeq;
      });
      return { pulled: true, version: latestSeq };
    }
    let result: Awaited<ReturnType<typeof pullVaultMobile>>;
    try {
      result = await pullVaultMobile({
        serverUrl,
        deviceSecretHex: secretHex,
        vaultPath: vaultPath(),
        masterKey: key,
        expectLocalSha,
        // Only an AUTOMATIC pull keeps the durable `.auto-pull.bak` copy (ADR
        // 0044, seventh review). The wake's pull and its repair fast-forward
        // pass true; the manual pull-to-refresh (memories.tsx, which calls this
        // with no arguments) keeps today's behaviour, because the user asked for
        // the replacement and was warned when anything was unpushed.
        keepDisplacedCopy,
        // Runs INSIDE the vault gate, between the write and the first chance any
        // queued save gets to run. That is what closes the fourth review's second
        // phone wound: the OLD Vault instance can no longer save pre-pull content
        // over the file we just installed, because the reopen happens before the
        // save is let through. The baseline itself is written by the install
        // (one value, one call, under this same gate), so a save can never see
        // "installed file, stale baseline" and no half-written baseline can
        // exist at all. Nothing in here may take the gate again (not reentrant).
        afterInstall: async () => {
          await markSyncedNow();
          // Reopen from the freshly written file with the held key.
          vaultRef.current?.close();
          vaultRef.current = null;
          try {
            const reopenKey = Buffer.from(key);
            vaultRef.current = Vault.openWithKey(vaultPath(), reopenKey);
          } catch (err) {
            // The vault is already closed and nulled by this point, so a throw
            // here (a native sqlite failure, a bad header, a migration error)
            // would strand the session at status 'unlocked' with no vault: the UI
            // keeps claiming unlocked while every action fails with "Unlock the
            // vault first", and there is no route back because the lock screen
            // never shows. Drop to locked so the user can simply unlock again.
            // The vault file on disk is intact either way (the previous image is
            // at .bak).
            closeSession();
            setStatus('locked');
            throw err;
          }
        },
      });
    } catch (err) {
      if (!isUpgradeRequiredError(err)) throw err;
      const latestSeq = await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock the vault before syncing.');
        const res = await adoptV2OnPhoneMobile({
          vault,
          masterKey: key,
          deviceSecretHex: secretHex,
          serverUrl,
          onVaultReplaced: (next) => {
            vaultRef.current = next;
          },
        });
        vaultRef.current = res.vault;
        await recordV2SyncedBaselineUnlocked(res.latestSeq);
        return res.latestSeq;
      });
      return { pulled: true, version: latestSeq };
    }
    if (!result.ok) return { pulled: false };
    reloadEntries();
    return { pulled: true, version: result.version };
  }, [reloadEntries, closeSession, markSyncedNow, recordV2SyncedBaselineUnlocked]);

  /**
   * The unpushed-bytes test for the manual pull's confirmation. Bytes and the
   * persisted dirty flag, the same two signals the wake decides on.
   */
  const hasUnpushedChanges = useCallback(async (): Promise<boolean> => {
    if (vaultRef.current && isVaultOnV2(vaultRef.current)) return false;
    // With sync off there is no server copy to warn about.
    if ((await loadSyncServerUrl()) === null) return false;
    return hasUnpushedBytes({
      localDirty: await loadLocalDirty(),
      lastSyncSha: await loadLastSyncSha(),
      currentSha: await hashVaultFile(vaultPath()),
    });
  }, []);

  /**
   * Push the just-saved local vault, resolving a two-sided conflict with the
   * last-writer-wins policy (07-MOBILE-LAUNCH-PLAN.md M6-2; see src/lib/sync-flow.ts
   * for the decision rules and the pure unit tests). The local save has already
   * happened by the time this runs, so a sync failure never loses the edit; it
   * only leaves syncState in 'error' with a recoverable local vault.
   *
   * NEEDS ON-DEVICE VALIDATION: the whole network sequence (push, the 409 branch,
   * fetch+verify+stash, re-push) has never run against a real sync server; only
   * the sync-flow decision logic is unit-tested.
   */
  /**
   * The save-then-push sequence against a known server, shared by pushAfterSave
   * (every mutation) and pushNow (the enable-sync first push). Returns the
   * terminal event; transport errors (network, 402, 403, unexpected HTTP)
   * propagate to the caller.
   */
  /**
   * How many pushes are in flight (a counter, not a flag, so the entry points
   * can nest: pushAfterSave wraps runPushSequence, which pushNow also uses).
   *
   * A wake must never START a push while one is running. The refused-install
   * re-decision used to force `status: 'idle'` and could fire a second
   * runSyncAfterSave alongside the save's own push: six PUTs for one edit, a
   * double stash, a stored sha that no longer matched disk, and a false
   * "another device is syncing" line (ADR 0044, fourth review). syncStateRef is
   * not enough on its own, because it lags React's batching; this ref is set
   * synchronously, before the first await.
   */
  const pushInFlightRef = useRef(0);
  const trackPush = useCallback(async <T,>(fn: () => Promise<T>): Promise<T> => {
    pushInFlightRef.current += 1;
    try {
      return await fn();
    } finally {
      pushInFlightRef.current -= 1;
    }
  }, []);

  const executeV2Locked = useCallback(
    async (mode: 'sync' | 'adopt', serverUrl: string, secretHex: string): Promise<number> =>
      vaultGate.run(async () => {
        const key = masterKeyRef.current;
        const vault = vaultRef.current;
        if (!vault || !key) throw new Error('Unlock the vault before syncing.');
        const fn = mode === 'adopt' ? adoptV2OnPhoneMobile : syncVaultV2Mobile;
        const res = await fn({
          vault,
          masterKey: key,
          deviceSecretHex: secretHex,
          serverUrl,
          onVaultReplaced: (next) => {
            vaultRef.current = next;
          },
        });
        vaultRef.current = res.vault;
        await recordV2SyncedBaselineUnlocked(res.latestSeq);
        return res.latestSeq;
      }),
    [recordV2SyncedBaselineUnlocked],
  );

  const runPushSequence = useCallback(
    async (serverUrl: string, secretHex: string): Promise<SyncEvent> =>
      trackPush(async () => {
        if (vaultRef.current && isVaultOnV2(vaultRef.current)) {
          const latestSeq = await executeV2Locked('sync', serverUrl, secretHex);
          return { type: 'synced', version: latestSeq };
        }
        const path = vaultPath();
        // The remote fetched during conflict recovery, held so verify + stash act on
        // the SAME verified blob the fetch port returned.
        let pendingRemote: VerifiedRemoteBlob | null = null;
        let pendingRemoteGen = 0;
        try {
          return await runSyncAfterSave({
            hasMasterKey: () => masterKeyRef.current !== null,
            loadBaseVersion: () => loadLastSyncVersion(),
            push: async (baseVersion, opts) => {
              const key = masterKeyRef.current;
              if (!key) throw new Error('Unlock the vault before pushing.');
              // Prepare-then-upload, explicitly, so the gate scope is visible right
              // here: the stamp-and-read runs under the vault gate and the gate is
              // RELEASED before the PUT. A save queued behind this push proceeds as
              // soon as the bytes are read, not after the network round trip.
              const prepared = await preparePushMobile({
                vaultPath: path,
                baseVersion,
                masterKey: key,
                skipGenerationBump: opts?.skipGenerationBump,
              });
              // Adopt the stamped generation now rather than after the upload: it
              // shrinks the window in which the session's own save could write the
              // pre-bump value back from "a network round trip" to one microtask.
              if (prepared.generation !== undefined) vaultRef.current?.setSyncGeneration(prepared.generation);
              return uploadPreparedMobile({ serverUrl, deviceSecretHex: secretHex, prepared });
            },
            fetchRemote: async () => {
              pendingRemote = await fetchRemoteBlob({ serverUrl, deviceSecretHex: secretHex });
              return pendingRemote === null ? null : { version: pendingRemote.version };
            },
            verifyRemoteOpens: () => {
              const key = masterKeyRef.current;
              if (pendingRemote === null || key === null) return false;
              const opened = verifyBlobOpensWithKey(pendingRemote.blob, key);
              if (!opened.ok) return false;
              pendingRemoteGen = opened.syncGeneration;
              return true;
            },
            remoteSyncGeneration: () => pendingRemoteGen,
            // Reads the vault FILE, so it takes the gate: an install must not be
            // half-written underneath it.
            localSyncGeneration: () =>
              vaultGate.run(() => {
                const key = masterKeyRef.current;
                if (!key) throw new Error('Unlock the vault before pushing.');
                const opened = Vault.openWithKey(path, Buffer.from(key), getPlatform());
                try {
                  return opened.getSyncGeneration();
                } finally {
                  opened.close();
                }
              }),
            // A vault WRITE, so it belongs to the gate. runSyncAfterSave awaits it,
            // and the gate is FIFO, so the re-push's preparePushMobile (which takes
            // the gate again, after this section) always reads the stamped file.
            applyConflictRepushGeneration: (nextGeneration) =>
              vaultGate.run(() => {
                const vault = vaultRef.current;
                if (!vault) throw new Error('Unlock the vault before pushing.');
                vault.setSyncGeneration(nextGeneration);
                vault.save();
              }),
            stashRemote: () => {
              if (pendingRemote !== null) stashRecoverableBak(path, pendingRemote.blob);
            },
            // Wording only (ADR 0044, fifth review): a re-push that displaces
            // THIS PHONE's own earlier upload (typically its establish push)
            // must not be reported as another device changing the vault. The
            // stored sha is still the one the last accepted push wrote, because
            // saveBaseVersion has not run for the re-push yet.
            displacedRemoteWasOwnUpload: async () => {
              if (pendingRemote === null) return false;
              return conflictDisplacedOwnUpload(await hashBytes(pendingRemote.blob), await loadLastSyncSha());
            },
            adoptGeneration: (generation) => {
              // The transport stamped this on disk in its own Vault instance; the
              // session's open vault must carry it, or its next save writes the
              // old value back and the phone's generation never rises.
              vaultRef.current?.setSyncGeneration(generation);
            },
            saveBaseVersion: async (version, sha256, generation) => {
              // NOTE: a save that queued behind this push's stamp-and-read (the
              // gate is released before the PUT) has already rewritten the file,
              // so this stored hash can be older than disk. That is intentional:
              // a wake then sees the dirty flag that save set AND moved bytes,
              // which is the one combination that pushes. It only holds because
              // the flag write below refuses to clear a flag that belongs to
              // that save.
              //
              // Under the gate, and in this order (ADR 0044, sixth review): the
              // dirty flag first, then ONE baseline write. If the baseline write
              // fails, the next wake sees "bytes moved, user wrote nothing" and
              // repairs from the server (the server holds exactly these bytes,
              // so the repair records the baseline with no network write). The
              // old three-key write could tear and leave the sha naming bytes
              // the server had never seen.
              await vaultGate.run(async () => {
                const fileSha = await hashVaultFile(path);
                const sha = sha256 ?? fileSha;
                // THE FLAG IS CLEARED ONLY IF THE ACCEPTED BYTES ARE STILL THE
                // BYTES ON DISK. The gate is released before the PUT, so a save
                // can land while it is in flight: that save set the flag under
                // the gate before writing, and clearing it here would erase the
                // one signal that says its bytes are unpushed. The wake would
                // then see moved bytes with nothing dirty, call it a torn
                // baseline, and fast-forward the server's copy over the save.
                // A transport that reports no sha cannot be checked, so the flag
                // simply stays set; the next wake clears it with no network once
                // the file hashes to the baseline.
                if (sha256 !== undefined && fileSha === sha256) await saveLocalDirty(false);
                await saveSyncBaseline({
                  version,
                  sha,
                  // The generation sealed in the bytes the server just accepted.
                  // The next push bumps against it (one bump per logical push)
                  // and the next pull's replay check compares to it. Recorded
                  // ONLY on acceptance: writing it on an attempt would make the
                  // phone refuse honest blobs.
                  generation: generation ?? (await loadSyncBaseline())?.generation ?? null,
                  // The push landed, so nothing is stamped-but-unlanded.
                  pendingStampSha: null,
                });
              });
              await markSyncedNow();
            },
          });
        } catch (err) {
          if (!isUpgradeRequiredError(err)) throw err;
          const latestSeq = await executeV2Locked('adopt', serverUrl, secretHex);
          return { type: 'synced', version: latestSeq };
        }
      }),
    [executeV2Locked, markSyncedNow, trackPush],
  );

  const pushAfterSave = useCallback(async (): Promise<void> =>
    trackPush(async () => {
      // Hard guarantee: the demo never touches the network. It has no persisted
      // device secret anyway, but guard explicitly so no future demo edit path can
      // reach the sync server.
      if (isDemoRef.current) return;
      // Persisted BEFORE anything else, including the "no server yet" return:
      // a save made before sync is configured is still an unpushed edit, and
      // the first wake after the server is set must push it, not pull over it
      // (second adversarial review, 2026-09-03). Cleared only by saveBaseVersion
      // or by a pull that installs the server's copy.
      await saveLocalDirty(true);
      const secretHex = await loadDeviceSecretHex();
      const serverUrl = await loadSyncServerUrl();
      if (!secretHex || !serverUrl) {
        // Saved locally; there is simply nowhere to push yet. Say so, don't error loudly.
        setSyncState((s) =>
          reduceSync(s, {
            type: 'error',
            message: 'Saved on this phone. Turn on sync in Settings to push it to your other devices.',
          }),
        );
        return;
      }
      setSyncState((s) => reduceSync(s, { type: 'start' }));
      try {
        const event = await runPushSequence(serverUrl, secretHex);
        setSyncState((s) => reduceSync(s, event));
      } catch (err) {
        // A thrown transport error (network, 402, unexpected HTTP): the local
        // save already succeeded, so surface it without losing the edit.
        // classifySyncError keeps the server's CLI-flavored 402 copy off the
        // screen (WS4) and tags the kind for distinct presentation.
        const friendly = classifySyncError(err);
        setSyncState((s) => reduceSync(s, { type: 'error', message: friendly.message, kind: friendly.kind }));
      }
    }),
  [runPushSequence, trackPush]);

  /** Phase A enable-sync first push. See the VaultSession interface doc. */
  const pushNow = useCallback(async (): Promise<SyncEvent> =>
    trackPush(async () => {
      if (isDemoRef.current) throw new Error('The demo vault never syncs.');
      const secretHex = await loadDeviceSecretHex();
      const serverUrl = await loadSyncServerUrl();
      if (!secretHex) throw new Error('No device secret on this phone yet. Create or link a vault first.');
      if (!serverUrl) throw new Error('No sync server configured yet.');
      setSyncState((s) => reduceSync(s, { type: 'start' }));
      try {
        const event = await runPushSequence(serverUrl, secretHex);
        setSyncState((s) => reduceSync(s, event));
        return event;
      } catch (err) {
        const friendly = classifySyncError(err);
        setSyncState((s) => reduceSync(s, { type: 'error', message: friendly.message, kind: friendly.kind }));
        // Rethrow the RAW error: the enable-sync flow classifies it itself and
        // must distinguish 402 from 403 from network.
        throw err;
      }
    }),
  [runPushSequence, trackPush]);

  /**
   * A phone that synced before the post-sync hash existed has no baseline.
   * When the server is exactly where this phone last synced, our bytes extend
   * the server's, so one push establishes the baseline safely. It runs
   * WITHOUT the M6-2 conflict recovery: a 409 here means the server moved in
   * the meantime and last-writer-wins would roll the other device back, so it
   * is reported and the user pulls (third adversarial review, 2026-09-03).
   */
  const establishBaseline = useCallback(
    async (serverUrl: string, secretHex: string, baseVersion: number): Promise<void> =>
      trackPush(async () => {
        const key = masterKeyRef.current;
        if (!key || !vaultRef.current) return;
        setSyncState((s) => reduceSync(s, { type: 'start' }));
        const path = vaultPath();
        // NOT marked dirty: establish runs only when nothing is unpushed. If the
        // server refuses (it moved meanwhile) the baseline simply stays unknown
        // and the next wake says so again; marking dirty here would turn that
        // next wake into a retry-push with conflict recovery, the exact path
        // establish exists to avoid.
        //
        // baseVersion comes from establishBaseVersion at the call site: an
        // EMPTY server is base 0, not our stored version (fourth review).
        // pushVaultMobile is prepare-then-upload, so the stamp-and-read here
        // runs under the vault gate and the PUT does not.
        const result = await pushVaultMobile({
          serverUrl,
          deviceSecretHex: secretHex,
          vaultPath: path,
          baseVersion,
          masterKey: key,
        });
        if (!result.ok) {
          setSyncState((s) => reduceSync(s, { type: 'error', message: NEEDS_PULL_MESSAGE, kind: 'other' }));
          return;
        }
        // Re-read the handle: an install during the upload closes the old
        // instance, and stamping a closed vault is the stale-handle bug.
        if (result.generation !== undefined) vaultRef.current?.setSyncGeneration(result.generation);
        // The same gated, dirty-then-one-baseline-write the ordinary push runs.
        // The establish push is the one that most needed a baseline and never
        // set one: without this the stamp inflated on every retry, the wake
        // kept saying "pull to catch up", and the pull refused every honest
        // blob as a replay (ADR 0044, fifth review kill shot).
        await vaultGate.run(async () => {
          const fileSha = await hashVaultFile(path);
          const sha = result.sha256 ?? fileSha;
          // Same rule as the ordinary push (see saveBaseVersion): establish
          // never sets the flag itself, so anything it cleared would be a save
          // that landed during the upload.
          if (result.sha256 !== undefined && fileSha === result.sha256) await saveLocalDirty(false);
          await saveSyncBaseline({
            version: result.version,
            sha,
            generation: result.generation ?? (await loadSyncBaseline())?.generation ?? null,
            pendingStampSha: null,
          });
        });
        await markSyncedNow();
        setSyncState((s) => reduceSync(s, { type: 'synced', version: result.version }));
      }),
    [markSyncedNow, trackPush],
  );

  /**
   * ADR 0044 wake: on unlock, and on return to the foreground while unlocked.
   * One status request, then a FAST-FORWARD pull when the server is ahead and
   * nothing local is unpushed, a retry of the push when something is, and
   * nothing at all on a paywall or a private server. Decision rules live in
   * decideWakeAction (pure, tested); this only gathers the inputs and wires
   * the existing pullAndReload / pushNow. Errors land in the loud pill via
   * classifySyncError, never as a crash. The ref keeps one wake in flight.
   *
   * NEEDS ON-DEVICE VALIDATION: the AppState transition and the real status
   * round-trip have only been exercised through the pure decision tests.
   */
  const wakeInFlightRef = useRef(false);
  const runWake = useCallback(async (): Promise<void> => {
    if (wakeInFlightRef.current || isDemoRef.current) return;
    wakeInFlightRef.current = true;
    try {
      const unlocked = vaultRef.current !== null && masterKeyRef.current !== null;
      const secretHex = await loadDeviceSecretHex();
      const serverUrl = await loadSyncServerUrl();
      const configured = Boolean(secretHex && serverUrl);
      if (unlocked && configured && vaultRef.current && isVaultOnV2(vaultRef.current)) {
        if (pushInFlightRef.current > 0) return;
        setSyncState((s) => reduceSync(s, { type: 'start' }));
        const latestSeq = await executeV2Locked('sync', serverUrl as string, secretHex as string);
        setSyncState((s) => reduceSync(s, { type: 'synced', version: latestSeq }));
        return;
      }
      const lastSyncedVersion = await loadLastSyncVersion();
      // Everything that can change while a request is in flight is read
      // here, and read AGAIN after the status request (third review: a save
      // during the wake was buried because the inputs were captured once).
      const gather = async (remoteVersion: number | null) => {
        const lastSha = await loadLastSyncSha();
        const currentSha = await hashVaultFile(vaultPath());
        const current = syncStateRef.current;
        return {
          currentSha,
          input: {
            unlocked,
            configured,
            status: current.status,
            errorKind: current.errorKind,
            localDirty: await loadLocalDirty(),
            localChanged: !vaultUnchangedSinceSync(lastSha, currentSha),
            baselineKnown: lastSha !== null,
            lastSyncedVersion,
            remoteVersion,
          },
        };
      };
      let { currentSha, input } = await gather(null);
      let action = decideWakeAction(input);
      // The status request said the account has NO vault on the server. The
      // decision inputs cannot carry that (gather substitutes our own version
      // so an unknown baseline can establish itself), but the establish push
      // must know: base = our stored version is refused forever against an
      // empty server, and the user is then told to pull something that is not
      // there (ADR 0044, fourth review). Kept as its own flag.
      let remoteAbsent = false;
      if (action === 'check') {
        const remote = await fetchRemoteStatus({ serverUrl: serverUrl as string, deviceSecretHex: secretHex as string });
        remoteAbsent = remote === null;
        // No vault on the server: nothing to fast-forward to, and an unknown
        // baseline may establish itself against it.
        ({ currentSha, input } = await gather(remote === null ? lastSyncedVersion : remote.version));
        action = decideWakeAction(input);
      }
      // An empty server is base 0, the same base a fresh phone's first push sends.
      const establishBase = establishBaseVersion(remoteAbsent ? null : input.remoteVersion, lastSyncedVersion);
      if (action === 'pull') {
        setSyncState((s) => reduceSync(s, { type: 'start' }));
        let result: { pulled: boolean; version?: number };
        try {
          result = await pullAndReload(currentSha ?? undefined, true);
        } catch (err) {
          if (!(err instanceof LocalChangedError)) throw err;
          // A save landed during the download. Decide once more from the new
          // bytes: a dirty or changed vault pushes; nothing is ever buried.
          ({ input } = await gather(input.remoteVersion));
          const next = decideWakeAction({ ...input, status: 'idle' });
          // Forcing status 'idle' above is what let this branch start a SECOND
          // push beside the save's own: six PUTs for one edit (fourth review).
          // A push already in flight owns the pill; this wake adds nothing.
          if (pushInFlightRef.current > 0) return;
          if (next === 'retry-push') {
            await pushNow().catch(() => undefined);
          } else if (next === 'establish') {
            await establishBaseline(serverUrl as string, secretHex as string, establishBase);
          } else if (next === 'needs-pull') {
            setSyncState((s) => reduceSync(s, { type: 'error', message: NEEDS_PULL_MESSAGE, kind: 'other' }));
          } else {
            setSyncState((s) => reduceSync(s, { type: 'synced', version: lastSyncedVersion }));
          }
          return;
        }
        setSyncState((s) =>
          reduceSync(s, result.pulled ? { type: 'synced', version: result.version ?? lastSyncedVersion } : { type: 'synced', version: lastSyncedVersion }),
        );
      } else if (action === 'retry-push') {
        // Never start a push from a wake while one is in flight: the running
        // push is already carrying these bytes, and a second one duplicates
        // the PUTs and the conflict stash (fourth review). Leave the pill to it.
        if (pushInFlightRef.current > 0) return;
        // pushNow updates the pill itself and rethrows the raw error; the
        // wake has nothing further to do with it.
        await pushNow().catch(() => undefined);
      } else if (action === 'establish') {
        if (pushInFlightRef.current > 0) return;
        await establishBaseline(serverUrl as string, secretHex as string, establishBase);
      } else if (action === 'needs-pull') {
        // Unknown baseline and the server is not where we last synced: say
        // so, loudly, and let the user pull. Never push, never auto-pull.
        setSyncState((s) => reduceSync(s, { type: 'error', message: NEEDS_PULL_MESSAGE, kind: 'other' }));
      } else if (action === 'clear-dirty') {
        // The flag says a save is unpushed, but the file hashes to the
        // baseline: the push landed and only the flag write failed. Clear it,
        // under the gate (a save landing meanwhile must not have its flag
        // erased) and only after re-checking the hash inside the section. No
        // network (ADR 0044, sixth review).
        await vaultGate.run(async () => {
          const baseline = await loadSyncBaseline();
          const sha = await hashVaultFile(vaultPath());
          if (vaultUnchangedSinceSync(baseline?.sha ?? null, sha)) await saveLocalDirty(false);
        });
      } else if (action === 'repair') {
        // A TORN BASELINE (ADR 0044, sixth review kill shot): the bytes on disk
        // are not the ones the baseline names, and the user wrote none of them.
        // Nothing here is unpushed, so nothing can be lost either way, and a
        // push here is the exact move that rolled the other device's write off
        // the server. Repair from the server instead.
        if (pushInFlightRef.current > 0) return;
        const remote = await fetchRemoteStatus({
          serverUrl: serverUrl as string,
          deviceSecretHex: secretHex as string,
        });
        // Re-read the file under the gate: the status round trip is a window,
        // and a save inside it makes this a real edit rather than a tear.
        const repaired = await vaultGate.run(
          async (): Promise<{ plan: 'edited' | 'no-remote' | 'fast-forward' | 'recorded'; sha: string | null }> => {
          const sha = await hashVaultFile(vaultPath());
          // A save landed during the status round trip: this is a real edit
          // after all, and its own push is already on its way. Leave it.
          if (await loadLocalDirty()) return { plan: 'edited', sha };
          // The account has no vault on the server: there is nothing to
          // fast-forward to and nothing to record a baseline from. Do nothing
          // rather than push bytes the user did not write. The next wake costs
          // one status request, the same as an ordinary check.
          if (remote === null) return { plan: 'no-remote', sha };
          if (decideRepair(remote.sha256.toLowerCase(), sha) === 'fast-forward') {
            return { plan: 'fast-forward', sha };
          }
          // The server holds exactly these bytes: record the baseline and stop.
          // No network write, nothing overwritten. The generation is read off a
          // COPY of the file (verifyBlobOpensWithKey writes a scratch file and
          // opens THAT), never by opening the live one: openWithKey can
          // migrate, and a migration would move the bytes out from under the
          // sha we are about to record and leave the phone repairing forever.
          const key = masterKeyRef.current;
          let generation: number | null = null;
          if (key !== null) {
            try {
              const opened = verifyBlobOpensWithKey(getPlatform().storage.readBytes(vaultPath()), key);
              if (opened.ok) generation = opened.syncGeneration;
            } catch {
              generation = null; // an unreadable stamp is "no baseline", never a wrong one
            }
          }
          await saveSyncBaseline({ version: remote.version, sha, generation, pendingStampSha: null });
          return { plan: 'recorded', sha };
        },
        );
        if (repaired.plan === 'recorded') {
          await markSyncedNow();
          setSyncState((s) => reduceSync(s, { type: 'synced', version: remote?.version ?? lastSyncedVersion }));
        } else if (repaired.plan === 'fast-forward') {
          // Nothing is unpushed, so the ordinary fast-forward pull is safe: it
          // installs the server's copy and records the baseline itself. The
          // hash is passed so a save landing during the download still aborts
          // the install (LocalChangedError), exactly like the wake pull.
          setSyncState((s) => reduceSync(s, { type: 'start' }));
          try {
            const result = await pullAndReload(repaired.sha ?? undefined, true);
            setSyncState((s) =>
              reduceSync(s, { type: 'synced', version: result.version ?? remote?.version ?? lastSyncedVersion }),
            );
          } catch (err) {
            if (!(err instanceof LocalChangedError)) throw err;
            // A save landed mid-download; nothing was written. Its own push
            // carries it, and the next wake re-decides from the new bytes.
          }
        }
      }
    } catch (err) {
      if (isUpgradeRequiredError(err) && vaultRef.current && masterKeyRef.current && pushInFlightRef.current === 0) {
        try {
          const secretHex = await loadDeviceSecretHex();
          const serverUrl = await loadSyncServerUrl();
          if (secretHex && serverUrl) {
            setSyncState((s) => reduceSync(s, { type: 'start' }));
            const latestSeq = await executeV2Locked('adopt', serverUrl, secretHex);
            setSyncState((s) => reduceSync(s, { type: 'synced', version: latestSeq }));
            return;
          }
        } catch (adoptErr) {
          const friendly = classifySyncError(adoptErr);
          setSyncState((s) => reduceSync(s, { type: 'error', message: friendly.message, kind: friendly.kind }));
          return;
        }
      }
      const friendly = classifySyncError(err);
      setSyncState((s) => reduceSync(s, { type: 'error', message: friendly.message, kind: friendly.kind }));
    } finally {
      wakeInFlightRef.current = false;
    }
  }, [pullAndReload, pushNow, establishBaseline, executeV2Locked]);

  const upgradeToV2Sync = useCallback(async (): Promise<void> => {
    await trackPush(async () => {
      if (isDemoRef.current) throw new Error('The demo vault never syncs.');
      const key = masterKeyRef.current;
      const vault = vaultRef.current;
      if (!vault || !key) throw new Error('Unlock the vault before upgrading sync.');
      const secretHex = await loadDeviceSecretHex();
      const serverUrl = await loadSyncServerUrl();
      if (!secretHex) throw new Error('This phone is not linked.');
      if (!serverUrl) throw await syncOffError();

      setSyncState((s) => reduceSync(s, { type: 'start' }));
      try {
        if (isVaultOnV2(vault)) {
          const latestSeq = await executeV2Locked('sync', serverUrl, secretHex);
          setSyncState((s) => reduceSync(s, { type: 'synced', version: latestSeq }));
          return;
        }
        let expectedV1Version = 0;
        try {
          const remote = await fetchRemoteStatus({ serverUrl, deviceSecretHex: secretHex });
          expectedV1Version = remote?.version ?? 0;
        } catch (err) {
          if (isUpgradeRequiredError(err)) {
            const latestSeq = await executeV2Locked('adopt', serverUrl, secretHex);
            setSyncState((s) => reduceSync(s, { type: 'synced', version: latestSeq }));
            return;
          }
          throw err;
        }
        const latestSeq = await vaultGate.run(async () => {
          const curVault = vaultRef.current;
          if (!curVault) throw new Error('Unlock the vault before upgrading sync.');
          const res = await upgradeVaultToV2OnPhoneMobile({
            vault: curVault,
            masterKey: key,
            deviceSecretHex: secretHex,
            serverUrl,
            expectedV1Version,
          });
          await recordV2SyncedBaselineUnlocked(res.latestSeq);
          return res.latestSeq;
        });
        setSyncState((s) => reduceSync(s, { type: 'synced', version: latestSeq }));
      } catch (err) {
        const friendly = classifySyncError(err);
        setSyncState((s) => reduceSync(s, { type: 'error', message: friendly.message, kind: friendly.kind }));
        throw err;
      }
    });
  }, [executeV2Locked, recordV2SyncedBaselineUnlocked, trackPush]);

  // Unlock is the main wake trigger: the app locks on background (_layout), so
  // "back in the foreground" almost always arrives here, after the key is held.
  useEffect(() => {
    if (status === 'unlocked' && !isDemo) void runWake();
  }, [status, isDemo, runWake]);

  // Foreground return without a lock (the 'inactive' round trip through
  // Control Center or a system prompt): wake if still unlocked. Locked states
  // decide 'none' inside runWake, so this is safe to fire on every 'active'.
  const appStateRef = useRef<AppStateStatus>(AppState.currentState);
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
      const prev = appStateRef.current;
      appStateRef.current = next;
      if (next === 'active' && prev !== 'active') void runWake();
    });
    return () => sub.remove();
  }, [runWake]);

  const addMemory = useCallback(
    async (input: RememberInput): Promise<MemoryEntry> => {
      // Under the vault gate: a save and a pull install must never interleave
      // (ADR 0044, fourth review kill shot). The Vault handle is read INSIDE
      // the section, never captured before it: an install that ran while this
      // save waited closed the old instance and opened a new one, and writing
      // through the stale handle is the very bug the gate exists to stop. The
      // gate is released before pushAfterSave, which takes it again for the
      // stamp-and-read (it is not reentrant).
      const entry = await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock the vault before adding a memory.');
        // "The user wrote something", set UNDER THE GATE and BEFORE the save
        // (ADR 0044, sixth review kill shot). A wake pushes only when this is
        // set AND the bytes moved; moved bytes on their own are a torn
        // baseline, not an edit. Setting it after the save (or outside the
        // gate) leaves a window where the bytes have moved and the flag says
        // the user wrote nothing, which is the repair path for an edit that
        // really is unpushed.
        await saveLocalDirty(true);
        const added = vault.remember(input); // appends to the hash chain
        vault.save(); // serialize -> encrypt -> atomic write + .bak
        return added;
      });
      reloadEntries();
      await pushAfterSave();
      return entry;
    },
    [reloadEntries, pushAfterSave],
  );

  const editMemory = useCallback(
    async (
      id: string,
      patch: { content?: string; scope?: string; type?: MemoryEntry['type'] },
    ): Promise<MemoryEntry> => {
      // Under the vault gate; the handle is read inside (see addMemory).
      const entry = await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock the vault before editing a memory.');
        await saveLocalDirty(true); // under the gate, before the save (see addMemory)
        // editMemory supersedes by appending a new entry (append-only; the
        // chain stays valid, ADR 0015). No-op patches return the original.
        const edited = vault.editMemory(id, patch, { actor: 'owner' });
        vault.save();
        return edited;
      });
      reloadEntries();
      await pushAfterSave();
      return entry;
    },
    [reloadEntries, pushAfterSave],
  );

  const forgetMemory = useCallback(
    async (id: string): Promise<MemoryEntry> => {
      // Under the vault gate; the handle is read inside (see addMemory).
      const entry = await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock the vault before forgetting a memory.');
        await saveLocalDirty(true); // under the gate, before the save (see addMemory)
        // forget tombstones in place (content blanked, row + hashes kept so the
        // chain and the "forgotten on this date" fact both survive).
        const forgotten = vault.forget(id, { actor: 'owner' });
        vault.save();
        return forgotten;
      });
      reloadEntries();
      await pushAfterSave();
      return entry;
    },
    [reloadEntries, pushAfterSave],
  );

  /**
   * Device secret + connector server for a connector call. The demo guard is
   * absolute: the demo vault has no persisted secret anyway, but fail loudly
   * so no future path can share synthetic-or-real content from a demo session.
   */
  const connectorContext = useCallback(async (): Promise<{ secret: Buffer; server: string }> => {
    if (isDemoRef.current) throw new Error('The demo vault never connects to the cloud.');
    const secretHex = await loadDeviceSecretHex();
    if (!secretHex) {
      throw new Error('No device secret on this phone yet. Create or link a vault first.');
    }
    const server = (await loadConnectorServerUrl()) ?? DEFAULT_CONNECTOR_SERVER_URL;
    // An unset address means NorthKeep's, so after a deletion only this stops a pairing from starting again.
    if ((await loadHostedRecord()).closed.some((c) => sameServer(c, { service: 'cloud', url: server }))) throw new HostedDataDeletedError();
    return { secret: Buffer.from(secretHex, 'hex'), server };
  }, []);

  /**
   * Best-effort entitlement attestation for the connector's billing gate,
   * mirroring the desktop maybeEntitlement: if a sync server is configured,
   * fetch the anonymous "active subscriber" token to forward. Never blocks a
   * connector call; a truly gated connector returns its own clear 402.
   */
  const maybeConnectorEntitlement = useCallback(async (secret: Buffer): Promise<string | undefined> => {
    const syncServer = await loadSyncServerUrl();
    if (!syncServer) return undefined;
    try {
      const { token } = deriveSyncCreds(secret);
      return (await fetchEntitlement({ syncServer, syncToken: token })) ?? undefined;
    } catch {
      return undefined;
    }
  }, []);

  const connectorShareStamp = useCallback(async (): Promise<VaultStamp | undefined> => {
    if (!vaultRef.current) throw new Error('Unlock the vault before sharing.');
    // First, so a phone that may not send (its hosted data was deleted) marks nothing.
    const { secret } = await connectorContext();
    try {
      const syncServerUrl = await loadSyncServerUrl();
      if (!syncServerUrl) return phoneVaultStamp({ syncServerUrl: null, status: null, localSha: null });
      const status = await fetchRemoteStatus({ serverUrl: syncServerUrl, deviceSecretHex: secret.toString('hex') });
      const localSha = await vaultGate.run(() => hashVaultFile(vaultPath()));
      return phoneVaultStamp({ syncServerUrl, status, localSha });
    } finally {
      memzero(secret);
    }
  }, [connectorContext]);

  const connectorPushScopes = useCallback(
    async (scopes: string[], vaultStamp: VaultStamp | undefined): Promise<{ pushed: number }> => {
      if (!vaultRef.current) throw new Error('Unlock the vault before sharing.');
      const { secret, server } = await connectorContext();
      try {
        const snapshot = await vaultGate.run(async () => {
          const open = vaultRef.current;
          if (!open) throw new Error('Unlock the vault before sharing.');
          const byScope = new Map(scopes.map((scope) => [scope, open.list({ scope })]));
          const rows = open.sharedScopeRows();
          return {
            list: (filter?: { scope?: string }) => byScope.get(filter?.scope ?? '') ?? [],
            sharedScopeRows: () => rows,
          };
        });
        const entitlement = await maybeConnectorEntitlement(secret);
        const result = await pushSharedScopes({
          server,
          deviceSecret: secret,
          scopes,
          vault: snapshot as Pick<Vault, 'list' | 'sharedScopeRows'>,
          entitlement,
          ...(vaultStamp ? { vaultStamp } : {}),
        });
        return { pushed: result.pushed };
      } finally {
        memzero(secret);
      }
    },
    [connectorContext, maybeConnectorEntitlement],
  );

  const connectorUnshareScope = useCallback(
    async (scope: string): Promise<{ deleted: number }> => {
      const { secret, server } = await connectorContext();
      try {
        return await unshareScope({ server, deviceSecret: secret, scope });
      } finally {
        memzero(secret);
      }
    },
    [connectorContext],
  );

  const saveMarks = useCallback(async (scopes: string[]): Promise<void> => {
    // Under the vault gate; the handle is read inside (see addMemory).
    await vaultGate.run(async () => {
      const vault = vaultRef.current;
      if (!vault) throw new Error('Unlock the vault before changing sharing.');
      await saveLocalDirty(true); // under the gate, before the save (see addMemory)
      const want = new Set(scopes);
      const have = new Set(vault.sharedScopes());
      for (const scope of want) if (!have.has(scope)) vault.setScopeShared(scope, true);
      for (const scope of have) if (!want.has(scope)) vault.setScopeShared(scope, false);
      vault.save();
    });
  }, []);

  const connectorShareable = useCallback((): ShareableScopes | null => vaultRef.current?.shareableScopes() ?? null, []);

  const connectorMarkShared = useCallback(
    async (change: (vault: Vault) => ShareMark[]): Promise<{ added: ShareMark[]; shared: string[] }> =>
      vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock the vault before sharing.');
        const wasDirty = await loadLocalDirty();
        await saveLocalDirty(true); // under the gate, before the save (see addMemory)
        let added: ShareMark[];
        try {
          added = change(vault);
        } catch (err) {
          await saveLocalDirty(wasDirty); // nothing was marked
          throw err;
        }
        if (added.length === 0) await saveLocalDirty(wasDirty);
        else vault.save();
        return { added, shared: vault.sharedScopes() };
      }),
    [],
  );

  const connectorUnmarkShared = useCallback(
    async (marks: ShareMark[]): Promise<void> => {
      await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock the vault before changing sharing.');
        await saveLocalDirty(true); // under the gate, before the save (see addMemory)
        vault.undoShareMarks(marks);
        vault.save();
      });
      await pushAfterSave();
    },
    [pushAfterSave],
  );

  const connectorMarksToUndo = useCallback(
    async (error: unknown, added: string[]): Promise<string[]> => {
      const { secret, server } = await connectorContext();
      try {
        const entitlement = await maybeConnectorEntitlement(secret);
        return await marksToUndo({ server, deviceSecret: secret, ...(entitlement ? { entitlement } : {}), error, added });
      } finally {
        memzero(secret);
      }
    },
    [connectorContext, maybeConnectorEntitlement],
  );

  const connectorScopeStore = useMemo(
    () => ({
      load: async (): Promise<string[]> => {
        const vault = vaultRef.current;
        if (!vault) return [];
        // One-time fold-in of the pre-0038 SecureStore list. Additive only —
        // it can mark, never unmark — and the legacy key is deleted only AFTER
        // the folded marks are saved into the vault (review F4): a crash
        // between the two refolds next time, an additive no-op, instead of
        // losing the list. A corrupt legacy value is left in place rather
        // than deleted, and fold-done is not pinned, so a later readable
        // value can still fold. An absent key pins fold-done so a restored
        // pre-0038 list cannot re-stamp.
        if (!vault.isSidecarFoldDone()) {
          const legacy = await loadLegacyConnectorSharedScopes();
          switch (legacy.status) {
            case 'ok': {
              // The vault WRITE runs under the gate (handle read inside); the
              // SecureStore delete and the push stay outside it.
              await vaultGate.run(async () => {
                const open = vaultRef.current;
                if (!open) return;
                await saveLocalDirty(true); // under the gate, before the save (see addMemory)
                for (const scope of legacy.scopes) open.setScopeShared(scope, true);
                open.markSidecarFoldDone();
                open.save();
              });
              await clearLegacyConnectorSharedScopes();
              if (legacy.scopes.length > 0) await pushAfterSave();
              break;
            }
            case 'absent':
              // Already-migrated 0.19.0 install (legacy key gone). Mark done so a
              // later restore of the old key cannot re-stamp shares.
              await vaultGate.run(async () => {
                const open = vaultRef.current;
                if (!open) return;
                await saveLocalDirty(true); // under the gate, before the save (see addMemory)
                open.markSidecarFoldDone();
                open.save();
              });
              break;
            case 'corrupt':
              // Leave unmarked and do not delete: a later readable value can still fold.
              break;
            default: {
              const _never: never = legacy;
              void _never;
            }
          }
        }
        // Re-read the handle: the awaits above (the gated fold-in, the
        // SecureStore delete, the push) give a pull install room to close the
        // instance captured at the top of this function.
        const open = vaultRef.current;
        return open ? open.sharedScopes() : [];
      },
      save: async (scopes: string[]): Promise<void> => {
        await saveMarks(scopes);
        // Same save-then-push every vault mutation runs: this is what carries
        // the mark (or unmark) to the sync server and on to the other devices.
        await pushAfterSave();
      },
    }),
    [pushAfterSave, saveMarks],
  );

  const connectorDownSync = useCallback(async (): Promise<DownSyncResult> => {
    if (!vaultRef.current) throw new Error('Unlock the vault before syncing app-written memories.');
    const { secret, server } = await connectorContext();
    let result: DownSyncResult;
    try {
      const entitlement = await maybeConnectorEntitlement(secret);
      // DELIBERATE EXCEPTION to "network outside the gate": applyDownSync
      // lives in @northkeep/sync and interleaves its own HTTP with vault
      // saves, so the two halves cannot be split from here (this change is
      // apps/mobile only). The whole call takes the gate instead. The trade is
      // the safe one: an UNGATED save during a pull install corrupts, while a
      // save queued behind a user-initiated down-sync is merely slow.
      result = await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock the vault before syncing app-written memories.');
        // applyDownSync saves the vault inside this section, so the flag is
        // set here, before it, like every other mutation (see addMemory).
        await saveLocalDirty(true);
        // ADR 0063 D1 (founder decision): the phone applies additions only
        // (new memories, new projects) until it has a preview screen. It never
        // replaces a project document, never forgets, and never acks a forget,
        // so the Mac still sees every one. It saves BEFORE acking, so a failure
        // after the save is retried as a no-op (dedupe).
        return applyDownSync({ server, deviceSecret: secret, vault, entitlement, additiveOnly: true });
      });
    } finally {
      memzero(secret);
    }
    reloadEntries();
    // The vault file changed on disk; run the same push-after-save every
    // mutation runs so the change reaches the SYNC server (loud on failure).
    if (result.added > 0) await pushAfterSave();
    return result;
  }, [connectorContext, maybeConnectorEntitlement, reloadEntries, pushAfterSave]);

  // ADR 0095: the Review tab. Every vault read and write below runs under the
  // vault gate with the handle read inside it; every network call runs outside.
  const [reviewCount, setReviewCount] = useState(0);
  const reviewRefreshedAtRef = useRef(0);
  const reviewPorts = useMemo((): ReviewPorts => {
    const withConnector = async <T,>(fn: (conn: { server: string; deviceSecret: Buffer; entitlement?: string }) => Promise<T>): Promise<T> => {
      const { secret, server } = await connectorContext();
      try {
        const entitlement = await maybeConnectorEntitlement(secret);
        return await fn({ server, deviceSecret: secret, ...(entitlement ? { entitlement } : {}) });
      } finally {
        memzero(secret);
      }
    };
    const openVault = (): Vault => {
      const vault = vaultRef.current;
      if (!vault) throw new Error('Unlock the vault first.');
      return vault;
    };
    // Marks the phone ahead before the save, and puts the mark back when nothing was saved.
    const vaultChange = async <T,>(run: () => T, saved: (r: T) => boolean): Promise<T> => {
      if (isDemoRef.current) throw new Error('The demo vault never connects to the cloud.');
      const out = await vaultGate.run(async () => {
        const wasDirty = await loadLocalDirty();
        await saveLocalDirty(true);
        try {
          const res = run();
          if (!saved(res)) await saveLocalDirty(wasDirty);
          return res;
        } catch (err) {
          await saveLocalDirty(wasDirty);
          throw err;
        }
      });
      reloadEntries();
      return out;
    };
    return {
      now: () => new Date(),
      loadState: loadReviewState,
      saveState: saveReviewState,
      syncCheck: async () => {
        if (isDemoRef.current) throw new Error('The demo vault never connects to the cloud.');
        const syncServerUrl = await loadSyncServerUrl();
        if (!syncServerUrl) return 'no-server';
        const { secret } = await connectorContext();
        try {
          const status = await fetchRemoteStatus({ serverUrl: syncServerUrl, deviceSecretHex: secret.toString('hex') });
          const localSha = await vaultGate.run(() => hashVaultFile(vaultPath()));
          return status !== null && status.sha256 === localSha ? 'in-sync' : 'behind';
        } finally {
          memzero(secret);
        }
      },
      fetchPending: async () => {
        // First port every Review action calls: stopping here keeps the demo out of the real vault's kept list and badge.
        if (isDemoRef.current) throw new Error('The demo vault never connects to the cloud.');
        // The same gate as "Sync app-written memories": a phone that shares nothing and never paired has no account to ask.
        const sharesSomething = await vaultGate.run(() => openVault().sharedScopes().length > 0);
        if (!sharesSomething && (await loadConnectorPairedAt()) === null) return { entries: [], forgets: [], replaces: [] };
        return withConnector((conn) => fetchPending(conn));
      },
      list: (pending) => vaultGate.run(() => listNeedsYes({ vault: openVault(), pending })),
      accepted: (records) => vaultGate.run(() => listAccepted({ vault: openVault(), records })),
      applyYes: async (pending, itemId, shownHash) => {
        const { secret, server } = await connectorContext();
        memzero(secret);
        const out = await vaultGate.run(async () => {
          const vault = openVault();
          const wasDirty = await loadLocalDirty();
          await saveLocalDirty(true); // under the gate, before the save (see addMemory)
          const res = applyYesToVault({ vault, pending, clientLabel: new URL(server).hostname, itemId, shownHash });
          // Nothing was saved: put the flag back, or the phone would look ahead of the server.
          const savedNothing = res.status === 'gone' && (res.applied === undefined || (res.applied.acked.length === 0 && res.applied.applied_forgets.length === 0));
          if (res.status === 'changed' || savedNothing) await saveLocalDirty(wasDirty);
          return res;
        });
        reloadEntries();
        return out;
      },
      applyUndo: async (record, shownHash) => {
        if (isDemoRef.current) throw new Error('The demo vault never connects to the cloud.');
        const out = await vaultGate.run(async () => {
          const vault = openVault();
          const wasDirty = await loadLocalDirty();
          await saveLocalDirty(true);
          const res = applyUndoToVault({ vault, record, shownHash });
          if (res.status !== 'undone') await saveLocalDirty(wasDirty);
          return res;
        });
        reloadEntries();
        return out;
      },
      // ADR 0092: an answer's Yes, No or Undo writes the vault alone; the vault push tells Cloud Connect.
      applyAnswer: (itemId, shownHash, decision) => vaultChange(() => applyAnswerToVault({ vault: openVault(), itemId, shownHash, decision }), (r) => r.status === 'done'),
      undoAnswer: (lineId, shownHash) => vaultChange(() => undoAnswerInVault({ vault: openVault(), lineId, shownHash }), (r) => r.status === 'undone'),
      ack: (body) => withConnector((conn) => ackPending({ ...conn, ...body })),
      decline: (request) => withConnector((conn) => declineCloudRequest({ ...conn, request })),
      pushVault: () =>
        trackPush(async () => {
          if (isDemoRef.current) return { kind: 'no-server' as const };
          const secretHex = await loadDeviceSecretHex();
          const serverUrl = await loadSyncServerUrl();
          if (!secretHex || !serverUrl) return { kind: 'no-server' as const };
          setSyncState((s) => reduceSync(s, { type: 'start' }));
          try {
            const event = await runPushSequence(serverUrl, secretHex);
            setSyncState((s) => reduceSync(s, event));
            if (event.type === 'synced') return { kind: 'clean' as const, version: event.version };
            return event.type === 'conflict-recovered' ? { kind: 'recovered' as const } : { kind: 'failed' as const };
          } catch (err) {
            const friendly = classifySyncError(err);
            setSyncState((s) => reduceSync(s, { type: 'error', message: friendly.message, kind: friendly.kind }));
            return { kind: 'failed' as const };
          }
        }),
      pushCloud: async (vaultVersion) => {
        const scopes = await vaultGate.run(() => openVault().sharedScopes());
        if (scopes.length === 0) return;
        const syncServerUrl = await loadSyncServerUrl();
        const stamp = vaultVersion !== null && syncServerUrl ? { server: vaultServerHashForPhone(syncServerUrl), version: vaultVersion } : undefined;
        await connectorPushScopes(scopes, stamp);
      },
      setBadge: async (count) => {
        setReviewCount(count);
        await setAppBadge(count);
      },
    };
  }, [connectorContext, maybeConnectorEntitlement, reloadEntries, trackPush, runPushSequence, connectorPushScopes]);

  const review = useMemo(
    () => ({
      refresh: async (opts: { looked?: boolean } = {}): Promise<ReviewView> => {
        const view = await refreshReview(reviewPorts, opts);
        reviewRefreshedAtRef.current = Date.now();
        return view;
      },
      yes: (item: NeedsYesItem, opened: boolean) => yesReview(reviewPorts, item, opened),
      undo: (line: AcceptedLine) => undoReview(reviewPorts, line),
      no: (item: NeedsYesItem) => noReview(reviewPorts, item),
      notNow: (item: NeedsYesItem) => notNowReview(reviewPorts, item),
    }),
    [reviewPorts],
  );

  // On unlock: show the count this phone last saw at once, with no network. Then read
  // Cloud Connect at most every 15 minutes (ADR 0095 D8, Jay: "C yes"); the fetch port
  // makes no call on a phone that shares nothing and never paired.
  useEffect(() => {
    if (status !== 'unlocked' || isDemo) {
      if (status !== 'unlocked') setReviewCount(0);
      return;
    }
    let active = true;
    void (async () => {
      try {
        const kept = countReview(await loadReviewState(), new Date());
        if (active) setReviewCount(kept);
        if (Date.now() - reviewRefreshedAtRef.current < 15 * 60 * 1000) return;
        if (active) await review.refresh();
      } catch {
        // A read that fails leaves the last count; the Review tab says why when opened.
      }
    })();
    return () => {
      active = false;
    };
  }, [status, isDemo, review]);

  const connectorStartPairing = useCallback(async (): Promise<string> => {
    const { secret, server } = await connectorContext();
    try {
      const entitlement = await maybeConnectorEntitlement(secret);
      const code = await startPairing({ server, deviceSecret: secret, entitlement });
      // This phone now has an account on that server, which is what lets a
      // later sync fold from an empty shared list (ADR 0050 Decision 5).
      await saveConnectorPairedAt();
      return code;
    } finally {
      memzero(secret);
    }
  }, [connectorContext, maybeConnectorEntitlement]);

  const deletionPorts = useMemo<DeletionPorts>(() => {
    const openVault = (): Vault => {
      if (isDemoRef.current) throw new Error('The demo vault has no hosted data.');
      if (!vaultRef.current) throw new Error('Unlock the vault first.');
      return vaultRef.current;
    };
    return {
      device: 'phone',
      deviceSecret: async () => {
        openVault();
        const hex = await loadDeviceSecretHex();
        if (!hex) throw new Error('This phone has no vault yet.');
        return Buffer.from(hex, 'hex');
      },
      saved: async () => ({ cloud: await loadConnectorServerUrl(), sync: await loadSyncServerUrl() }),
      usesDefaultCloud: async () =>
        (await loadConnectorPairedAt()) !== null || (await vaultGate.run(() => openVault().sharedScopes().length > 0)),
      loadRecord: loadHostedRecord,
      saveRecord: saveHostedRecord,
      takeIn: async () => {
        try {
          await connectorDownSync();
          return 'done';
        } catch (err) {
          return classifySyncError(err).kind === 'subscription-required' ? 'lapsed' : 'failed';
        }
      },
      behind: async () => {
        const vault = openVault();
        const serverUrl = await loadSyncServerUrl();
        const hex = await loadDeviceSecretHex();
        if (!serverUrl || !hex) return false;
        try {
          if (isVaultOnV2(vault)) {
            const { token } = deriveSyncCreds(Buffer.from(hex, 'hex'));
            const remote = await v2GetStatus({ serverUrl, token }, vault.getSyncMeta('oplog_v2_target_id')!);
            return remote.latest_seq > (Number.parseInt(vault.getSyncMeta('oplog_v2_cursor') ?? '0', 10) || 0);
          }
          const remote = await fetchRemoteStatus({ serverUrl, deviceSecretHex: hex });
          return remote !== null && remote.version > (await loadLastSyncVersion());
        } catch {
          return null;
        }
      },
      turnOff: async (services) => {
        openVault();
        if (services.includes('cloud')) await saveMarks([]);
        await clearServerSettings(services);
        if (services.includes('sync')) {
          setSyncState(initialSyncState());
          setLastSyncedAt(null);
        }
        return true;
      },
    };
  }, [connectorDownSync, saveMarks]);

  const signOutWipe = useCallback(async () => {
    closeSession();
    await wipeAllSecrets();
    await clearReviewState();
    setReviewCount(0);
    await setAppBadge(0);
    deleteIfExists(vaultPath());
    // Every copy beside the vault too: the wipe alert promises the vault copy
    // is gone, and the auto-pull and pre-import copies are vault ciphertext.
    for (const sidecar of vaultSidecarPaths(vaultPath())) deleteIfExists(sidecar);
    setBiometricCacheEnabled(false);
    setAccountIdShort(null);
    setSyncState(initialSyncState());
    setLastSyncedAt(null);
    setJustCreatedVault(false);
    setStatus('unlinked');
  }, [closeSession]);

  const getMemory = useCallback(
    (id: string) => entries.find((entry) => entry.id === id),
    [entries],
  );

  const retrieve = useCallback((query: string, options?: RetrieveOptions): ScoredEntry[] => {
    const vault = vaultRef.current;
    if (!vault) return [];
    return vault.retrieve(query, options);
  }, []);

  const listLivingPages = useCallback((opts?: ListLivingPagesOptions): ListLivingPagesResult => {
    const vault = vaultRef.current;
    if (!vault) return { pages: [], next_cursor: null, total: 0 };
    return listMobileLivingPages(vault, opts);
  }, []);

  const getLivingPage = useCallback((key: string, scope?: string): LivingPageView => {
    const vault = vaultRef.current;
    if (!vault) throw new Error('Unlock the vault before reading a Living Page.');
    return getMobileLivingPage(vault, key, scope);
  }, []);

  const saveLivingPage = useCallback(
    async (input: MobileSavePageInput): Promise<LivingPageView> => {
      const saved = await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock the vault before editing a Living Page.');
        await saveLocalDirty(true);
        return saveMobileLivingPage(vault, input);
      });
      reloadEntries();
      await pushAfterSave();
      return saved;
    },
    [reloadEntries, pushAfterSave],
  );

  const listLivingPageProposals = useCallback((): LivingPageProposalView[] => {
    const vault = vaultRef.current;
    if (!vault) return [];
    return listMobileLivingPageProposals(vault);
  }, []);

  const acceptLivingPageProposal = useCallback(
    async (id: string): Promise<LivingPageView> => {
      const page = await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock the vault before accepting a Living Page update.');
        await saveLocalDirty(true);
        return acceptMobileLivingPageProposal(vault, id);
      });
      reloadEntries();
      await pushAfterSave();
      return page;
    },
    [reloadEntries, pushAfterSave],
  );

  const dismissLivingPageProposal = useCallback(
    async (id: string): Promise<{ id: string; dismissed: boolean }> => {
      const out = await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock the vault before dismissing a proposal.');
        await saveLocalDirty(true);
        return dismissMobileLivingPageProposal(vault, id);
      });
      reloadEntries();
      await pushAfterSave();
      return out;
    },
    [reloadEntries, pushAfterSave],
  );

  const promoteInbox = useCallback(
    async (id: string, targetScope: string): Promise<MemoryEntry> => {
      const moved = await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock the vault before promoting inbox items.');
        await saveLocalDirty(true);
        return promoteInboxItem(vault, id, targetScope);
      });
      reloadEntries();
      await pushAfterSave();
      return moved;
    },
    [reloadEntries, pushAfterSave],
  );

  const getGardenerBrief = useCallback((): MobileGardenerSummary | null => {
    const vault = vaultRef.current;
    if (!vault) return null;
    return buildMobileGardenerBrief(vault);
  }, []);

  const listSharedBrains = useCallback((): BrainIdentityRecord[] => {
    const vault = vaultRef.current;
    if (!vault) return [];
    return listMobileSharedBrains(vault);
  }, []);

  const value = useMemo<VaultSession>(
    () => ({
      status,
      entries,
      biometricCacheEnabled,
      accountIdShort,
      isDemo,
      linkDevice,
      createVault,
      justCreatedVault,
      consumeJustCreatedVault,
      startDemo,
      exitDemo,
      unlockWithPassphrase,
      unlockWithBiometrics,
      lock,
      pullAndReload,
      reopenAfterImport,
      hasUnpushedChanges,
      pushNow,
      syncState,
      lastSyncedAt,
      addMemory,
      editMemory,
      forgetMemory,
      reloadEntries,
      retrieve,
      deletionPorts,
      signOutWipe,
      getMemory,
      connectorShareStamp,
      connectorShareable,
      connectorMarkShared,
      connectorUnmarkShared,
      connectorMarksToUndo,
      connectorPushScopes,
      connectorSyncVault: pushAfterSave,
      connectorUnshareScope,
      connectorScopeStore,
      connectorDownSync,
      connectorStartPairing,
      reviewCount,
      review,
      listLivingPages,
      getLivingPage,
      saveLivingPage,
      listLivingPageProposals,
      acceptLivingPageProposal,
      dismissLivingPageProposal,
      promoteInbox,
      getGardenerBrief,
      listSharedBrains,
      syncProtocol,
      upgradeToV2Sync,
    }),
    [
      status,
      entries,
      biometricCacheEnabled,
      accountIdShort,
      isDemo,
      linkDevice,
      createVault,
      justCreatedVault,
      consumeJustCreatedVault,
      startDemo,
      exitDemo,
      unlockWithPassphrase,
      unlockWithBiometrics,
      lock,
      pullAndReload,
      reopenAfterImport,
      hasUnpushedChanges,
      pushNow,
      syncState,
      lastSyncedAt,
      addMemory,
      editMemory,
      forgetMemory,
      reloadEntries,
      retrieve,
      deletionPorts,
      signOutWipe,
      getMemory,
      connectorShareStamp,
      connectorShareable,
      connectorMarkShared,
      connectorUnmarkShared,
      connectorMarksToUndo,
      connectorPushScopes,
      pushAfterSave,
      connectorUnshareScope,
      connectorScopeStore,
      connectorDownSync,
      connectorStartPairing,
      reviewCount,
      review,
      listLivingPages,
      getLivingPage,
      saveLivingPage,
      listLivingPageProposals,
      acceptLivingPageProposal,
      dismissLivingPageProposal,
      promoteInbox,
      getGardenerBrief,
      listSharedBrains,
      syncProtocol,
      upgradeToV2Sync,
    ],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

/**
 * First 12 hex chars of the derived sync account id (public lookup id, not a
 * secret). Returns null when the platform adapters are not registered (the
 * derivation needs BLAKE2b), so bootstrap still works with the loud
 * platform-unavailable banner showing.
 */
/**
 * The value `NORTHKEEP_SYNC_ALLOWED_TOKEN_HASHES` stores, i.e. what a design
 * partner sends to get sync comped. Distinct from the account id above: sync
 * and Cloud Connect derive different tokens from the same device secret, and
 * the allowlist matches only this one. Without it a phone-only partner could be
 * comped for Cloud Connect but never for sync.
 *
 * One-way and safe to share: it identifies an account, decrypts nothing, and
 * the server already knows it.
 */
export function syncAllowlistHash(deviceSecretHex: string): string | null {
  try {
    const secret = Buffer.from(deviceSecretHex, 'hex');
    try {
      return allowlistHashFromToken(deriveSyncCreds(secret).token);
    } finally {
      memzero(secret);
    }
  } catch {
    return null;
  }
}

function shortAccountId(deviceSecretHex: string): string | null {
  try {
    const secret = Buffer.from(deviceSecretHex, 'hex');
    try {
      return deriveSyncCreds(secret).accountId.slice(0, 12);
    } finally {
      memzero(secret);
    }
  } catch {
    return null;
  }
}
