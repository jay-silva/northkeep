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
import * as Crypto from 'expo-crypto';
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
  type GardenerTemporalItem,
  type LivingPageProposalView,
  type LivingPageView,
  type CitedText,
  type MemoryEntry,
  type ProjectView,
  type RememberInput,
  type RetrieveOptions,
  type ScoredEntry,
  type ShareableScopes,
  type ShareMark,
} from '@northkeep/core';
import {
  acceptMobileLivingPageProposal,
  dismissMobileLivingPageProposal,
  getMobileLivingPage,
  listMobileLivingPageProposals,
  listMobileLivingPages,
  listMobileReminders,
  listMobileSharedBrains,
  saveMobileLivingPage,
  type MobileSavePageInput,
} from './second-brain';
import { updateMobileProject, type MobileProjectUpdate } from './project-update';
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
  discardPending,
  pushSharedScopes,
  settleVersionsInVault,
  settledVersions,
  startPairing,
  closeOldConnector,
  connectorBearer,
  connectorStanding,
  keyPage,
  startAgainConnector,
  swapConnector,
  type AccessOptions,
  type SwapResult,
  deriveConnectorTokenV2,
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
  type PendingSnapshot,
  type SettledVersions,
  type VaultStamp,
  type VersionChoice,
  type WaitingVersions,
} from '@northkeep/sync';
import { setAppBadge } from './app-badge';
import { DEFAULT_CONNECTOR_SERVER_URL, allowlistHashFromToken, phoneVaultStamp, PhoneNotInSyncError, phoneVaultStampV2, vaultServerHashForPhone, keyRow, type KeyRow } from './connect-flow';
import {
  noReview,
  notNowReview,
  refreshReview,
  reviewCount as countReview,
  reviewSyncCheck,
  undoReview,
  yesReview,
  type ReviewPorts,
  type ReviewResult,
  type ReviewView,
} from './review-flow';
import { clearSettled, settleVersions, settledInBoth, type VersionNotice, type VersionPorts, type VersionResult } from './version-flow';
import { versionDone } from './version-view';
import { memoryDelete } from './delayed-delete';
import { pendingDeleteStore } from './pending-delete-store';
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
  saveSyncServerUrl,
  readCachedMasterKeyHex,
  loadFoldersUnsent,
  loadPushHeld,
  loadSaferKeyPutOff,
  saveConnectorPairedAt,
  saveFoldersUnsent,
  savePushHeld,
  saveSaferKeyPutOff,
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
import { SYNC_NO_SECRET, SYNC_OFF_DELETED, classifySyncError } from './sync-errors';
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

export type SessionStatus = 'loading' | 'unlinked' | 'locked' | 'unlocked';

/** The four pages of ADR 0116 and what their buttons do. */
export interface OnlineKey {
  /** Which page this vault should see now, if any. `unsent`: the new copy is still empty. `old`: an earlier copy is still open. `refused`: the server has just turned a share down, so ask even if nothing is shared. */
  page(refused?: boolean): Promise<KeyRow | null>;
  putOff(): Promise<boolean>;
  later(): Promise<void>;
  safer(): Promise<SwapResult>;
  /** `sent: false`: the new copy exists and is still empty, so offer Send again. */
  startAgain(): Promise<{ old_open: boolean; sent: boolean }>;
  /** `server`: after "Delete my online copy", the one whose result said another copy is open. */
  closeOld(server?: string): Promise<boolean>;
}

export interface VaultSession {
  status: SessionStatus;
  entries: MemoryEntry[];
  biometricCacheEnabled: boolean;
  accountIdShort: string | null;
  isDemo: boolean;
  linkDevice(deviceSecretHex: string): Promise<void>;
  createVault(passphrase: string, opts?: { enableBiometricCache?: boolean }): Promise<void>;
  justCreatedVault: boolean;
  consumeJustCreatedVault(): void;
  startDemo(): Promise<void>;
  exitDemo(): Promise<void>;
  unlockWithPassphrase(
    passphrase: string,
    /** `firstServer` is where a phone with no copy looks when no server was ever saved. */
    opts?: { enableBiometricCache?: boolean; firstServer?: string },
  ): Promise<void>;
  unlockWithBiometrics(): Promise<'unlocked' | 'refused' | 'gone'>;
  lock(opts?: { clearBiometricCache?: boolean }): Promise<void>;
  pullAndReload(): Promise<{ pulled: boolean; version?: number }>;
  reopenAfterImport(): Promise<void>;
  hasUnpushedChanges(): Promise<boolean>;
  lastSyncedAt: string | null;
  pushNow(): Promise<SyncEvent>;
  syncState: SyncState;
  addMemory(input: RememberInput): Promise<MemoryEntry>;
  editMemory(id: string, patch: { content?: string; scope?: string; type?: MemoryEntry['type']; dueAt?: null }): Promise<MemoryEntry>;
  /** Refuses with `stale_project` when the project changed after `input.revision` was read. */
  updateProject(input: MobileProjectUpdate): Promise<ProjectView>;
  forgetMemory(id: string): Promise<MemoryEntry>;
  /** All or none, in one save. One already gone is skipped. */
  forgetMemories(ids: string[]): Promise<void>;
  reloadEntries(): void;
  retrieve(query: string, options?: RetrieveOptions): ScoredEntry[];
  deletionPorts: DeletionPorts;
  signOutWipe(): Promise<void>;
  getMemory(id: string): MemoryEntry | undefined;
  /** The memory a summary cites, even an older version. */
  citedMemory(id: string): CitedText;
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
  connectorSyncVault(): Promise<void>;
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
  connectorStartPairing(): Promise<string>;
  onlineKey: OnlineKey;
  review: {
    refresh(opts?: { looked?: boolean }): Promise<ReviewView>;
    yes(item: NeedsYesItem, opened: boolean): Promise<ReviewResult>;
    undo(line: AcceptedLine): Promise<ReviewResult>;
    no(item: NeedsYesItem): Promise<ReviewResult>;
    notNow(item: NeedsYesItem): Promise<void>;
    settleVersions(shown: WaitingVersions, choice: VersionChoice): Promise<VersionResult>;
  };
  /** Projects with older versions to choose between, as of the last check (ADR 0117). */
  waitingVersions: WaitingVersions[];
  versionNotice: VersionNotice | null;
  clearVersionNotice(): void;
  listLivingPages(opts?: ListLivingPagesOptions): ListLivingPagesResult;
  getLivingPage(key: string, scope?: string): LivingPageView;
  saveLivingPage(input: MobileSavePageInput): Promise<LivingPageView>;
  listLivingPageProposals(): LivingPageProposalView[];
  acceptLivingPageProposal(id: string): Promise<LivingPageView>;
  dismissLivingPageProposal(id: string): Promise<{ id: string; dismissed: boolean }>;
  listReminders(): GardenerTemporalItem[];
  /** Everything the Review tab shows: changes, summary updates and reminders. */
  waitingCount: number;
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
  const [justCreatedVault, setJustCreatedVault] = useState(false);
  const vaultRef = useRef<Vault | null>(null);
  const writerSessionRef = useRef(Crypto.randomUUID().toLowerCase());
  const masterKeyRef = useRef<Buffer | null>(null);
  const isDemoRef = useRef(false);
  const syncStateRef = useRef<SyncState>(syncState);
  useEffect(() => {
    syncStateRef.current = syncState;
  }, [syncState]);

  const markSyncedNow = useCallback(async () => {
    const iso = new Date().toISOString();
    await saveLastSyncedAt(iso);
    setLastSyncedAt(iso);
  }, []);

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
    async (passphrase: string, opts?: { enableBiometricCache?: boolean; firstServer?: string }) => {
      const platform = getPlatform();
      const secretHex = await loadDeviceSecretHex();
      if (!secretHex) throw new Error('This phone isn’t connected to your memories yet. Scan the code on your computer first.');

      recoverVaultFileIfMissing();

      const path = vaultPath();
      if (!platform.storage.exists(path)) {
        const saved = await loadSyncServerUrl();
        const serverUrl = saved ?? opts?.firstServer;
        if (!serverUrl) {
          throw new Error(
            'There are no memories on this phone yet. Tap Settings, Advanced, Server addresses and save your server, or open a saved copy.',
          );
        }
        let pulled: Awaited<ReturnType<typeof pullVaultMobile>>;
        try {
          pulled = await pullVaultMobile({
            serverUrl,
            deviceSecretHex: secretHex,
            vaultPath: path,
          });
        } catch (err) {
          if (!isUpgradeRequiredError(err)) throw err;
          const bootstrapped = await bootstrapFreshV2OnPhoneMobile({
            vaultPath: path,
            passphrase,
            deviceSecretHex: secretHex,
            serverUrl,
          });
          if (!saved) await saveSyncServerUrl(serverUrl);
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
            'There is no online copy yet. On your computer, open Settings, Your devices and turn it on. Then try again.',
          );
        }
        if (!saved) await saveSyncServerUrl(serverUrl);
      }

      const secret = Buffer.from(secretHex, 'hex');
      let key: Buffer;
      try {
        const header = Vault.readHeader(path);
        key = deriveMasterKey(passphrase, secret, header.salt, header.kdf);
      } finally {
        memzero(secret);
      }
      openWithSessionKey(key);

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
    const cached = await readCachedMasterKeyHex();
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

  const createVault = useCallback(
    async (passphrase: string, opts?: { enableBiometricCache?: boolean }) => {
      const platform = getPlatform();
      recoverVaultFileIfMissing();
      const path = vaultPath();
      if (platform.storage.exists(path)) {
        throw new Error(
          'This phone already has memories. Unlock them, or erase this phone’s copy in Settings, Advanced to start over.',
        );
      }
      const secret = generateDeviceSecret(platform.crypto);
      const secretHex = secret.toString('hex');
      try {
        const vault = Vault.create({ path, passphrase, deviceSecret: secret });
        vault.close();
      } finally {
        memzero(secret);
      }
      await saveDeviceSecretHex(secretHex);
      setAccountIdShort(shortAccountId(secretHex));
      setStatus('locked');
      await unlockWithPassphrase(passphrase, opts);
      setJustCreatedVault(true);
    },
    [unlockWithPassphrase],
  );

  const consumeJustCreatedVault = useCallback(() => setJustCreatedVault(false), []);

  const startDemo = useCallback(async () => {
    const platform = getPlatform();
    const path = demoVaultPath();
    deleteIfExists(path);
    deleteIfExists(`${path}.bak`);
    deleteIfExists(`${path}.tmp`);
    const secret = generateDeviceSecret(platform.crypto);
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
    closeSession();
    vaultRef.current = vault;
    masterKeyRef.current = null;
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

  const reopenAfterImport = useCallback(async (): Promise<void> => {
    if (!vaultRef.current) return;
    const keyCopy = masterKeyRef.current ? Buffer.from(masterKeyRef.current) : null;
    closeSession();
    setStatus((prev) => (prev === 'unlocked' ? 'locked' : prev));
    if (!keyCopy) return;
    try {
      openWithSessionKey(keyCopy);
    } catch {
      // A different vault: stay locked, key already zeroed by openWithSessionKey.
      // The imported file is intact on disk; the user unlocks it normally.
    }
  }, [closeSession, openWithSessionKey]);

  const pullAndReload = useCallback(async (expectLocalSha?: string, keepDisplacedCopy?: boolean): Promise<{ pulled: boolean; version?: number }> => {
    const key = masterKeyRef.current;
    if (!vaultRef.current || !key) throw new Error('Unlock NorthKeep first.');
    const secretHex = await loadDeviceSecretHex();
    const serverUrl = await loadSyncServerUrl();
    if (!secretHex) throw new Error('This phone is not linked.');
    if (!serverUrl) throw await syncOffError();
    if (isVaultOnV2(vaultRef.current)) {
      const latestSeq = await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock NorthKeep first.');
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
        keepDisplacedCopy,
        afterInstall: async () => {
          await markSyncedNow();
          vaultRef.current?.close();
          vaultRef.current = null;
          try {
            const reopenKey = Buffer.from(key);
            vaultRef.current = Vault.openWithKey(vaultPath(), reopenKey);
          } catch (err) {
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
        if (!vault) throw new Error('Unlock NorthKeep first.');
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

  const hasUnpushedChanges = useCallback(async (): Promise<boolean> => {
    if (vaultRef.current && isVaultOnV2(vaultRef.current)) return false;
    if ((await loadSyncServerUrl()) === null) return false;
    return hasUnpushedBytes({
      localDirty: await loadLocalDirty(),
      lastSyncSha: await loadLastSyncSha(),
      currentSha: await hashVaultFile(vaultPath()),
    });
  }, []);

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
        if (!vault || !key) throw new Error('Unlock NorthKeep first.');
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
        let pendingRemote: VerifiedRemoteBlob | null = null;
        let pendingRemoteGen = 0;
        try {
          const event = await runSyncAfterSave({
            hasMasterKey: () => masterKeyRef.current !== null,
            loadBaseVersion: () => loadLastSyncVersion(),
            push: async (baseVersion, opts) => {
              const key = masterKeyRef.current;
              if (!key) throw new Error('Unlock NorthKeep first.');
              const prepared = await preparePushMobile({
                vaultPath: path,
                baseVersion,
                masterKey: key,
                skipGenerationBump: opts?.skipGenerationBump,
              });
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
            localSyncGeneration: () =>
              vaultGate.run(() => {
                const key = masterKeyRef.current;
                if (!key) throw new Error('Unlock NorthKeep first.');
                const opened = Vault.openWithKey(path, Buffer.from(key), getPlatform());
                try {
                  return opened.getSyncGeneration();
                } finally {
                  opened.close();
                }
              }),
            applyConflictRepushGeneration: (nextGeneration) =>
              vaultGate.run(() => {
                const vault = vaultRef.current;
                if (!vault) throw new Error('Unlock NorthKeep first.');
                vault.setSyncGeneration(nextGeneration);
                vault.save();
              }),
            stashRemote: () => {
              if (pendingRemote !== null) stashRecoverableBak(path, pendingRemote.blob);
            },
            displacedRemoteWasOwnUpload: async () => {
              if (pendingRemote === null) return false;
              return conflictDisplacedOwnUpload(await hashBytes(pendingRemote.blob), await loadLastSyncSha());
            },
            adoptGeneration: (generation) => {
              vaultRef.current?.setSyncGeneration(generation);
            },
            saveBaseVersion: async (version, sha256, generation) => {
              await vaultGate.run(async () => {
                const fileSha = await hashVaultFile(path);
                const sha = sha256 ?? fileSha;
                if (sha256 !== undefined && fileSha === sha256) await saveLocalDirty(false);
                await saveSyncBaseline({
                  version,
                  sha,
                  generation: generation ?? (await loadSyncBaseline())?.generation ?? null,
                  pendingStampSha: null,
                });
              });
              await markSyncedNow();
            },
          });
          if (event.type === 'synced' || event.type === 'conflict-recovered') await savePushHeld(event.type === 'conflict-recovered' && event.displacedOwnUpload !== true);
          return event;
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
      if (isDemoRef.current) return;
      await saveLocalDirty(true);
      const secretHex = await loadDeviceSecretHex();
      const serverUrl = await loadSyncServerUrl();
      if (!serverUrl) {
        setSyncState((s) => reduceSync(s, { type: 'off' }));
        return;
      }
      if (!secretHex) {
        setSyncState((s) => reduceSync(s, { type: 'error', message: SYNC_NO_SECRET }));
        return;
      }
      setSyncState((s) => reduceSync(s, { type: 'start' }));
      try {
        const event = await runPushSequence(serverUrl, secretHex);
        setSyncState((s) => reduceSync(s, event));
      } catch (err) {
        const friendly = classifySyncError(err);
        setSyncState((s) => reduceSync(s, { type: 'error', message: friendly.message, kind: friendly.kind }));
      }
    }),
  [runPushSequence, trackPush]);

  const pushNow = useCallback(async (): Promise<SyncEvent> =>
    trackPush(async () => {
      if (isDemoRef.current) throw new Error('The sample never leaves this phone.');
      const secretHex = await loadDeviceSecretHex();
      const serverUrl = await loadSyncServerUrl();
      if (!secretHex) throw new Error('This phone has no recovery key yet. Set up NorthKeep first.');
      if (!serverUrl) throw new Error('No sync server configured yet.');
      setSyncState((s) => reduceSync(s, { type: 'start' }));
      try {
        const event = await runPushSequence(serverUrl, secretHex);
        setSyncState((s) => reduceSync(s, event));
        return event;
      } catch (err) {
        const friendly = classifySyncError(err);
        setSyncState((s) => reduceSync(s, { type: 'error', message: friendly.message, kind: friendly.kind }));
        throw err;
      }
    }),
  [runPushSequence, trackPush]);

  const establishBaseline = useCallback(
    async (serverUrl: string, secretHex: string, baseVersion: number): Promise<void> =>
      trackPush(async () => {
        const key = masterKeyRef.current;
        if (!key || !vaultRef.current) return;
        setSyncState((s) => reduceSync(s, { type: 'start' }));
        const path = vaultPath();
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
        if (result.generation !== undefined) vaultRef.current?.setSyncGeneration(result.generation);
        await vaultGate.run(async () => {
          const fileSha = await hashVaultFile(path);
          const sha = result.sha256 ?? fileSha;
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
      let remoteAbsent = false;
      if (action === 'check') {
        const remote = await fetchRemoteStatus({ serverUrl: serverUrl as string, deviceSecretHex: secretHex as string });
        remoteAbsent = remote === null;
        ({ currentSha, input } = await gather(remote === null ? lastSyncedVersion : remote.version));
        action = decideWakeAction(input);
      }
      const establishBase = establishBaseVersion(remoteAbsent ? null : input.remoteVersion, lastSyncedVersion);
      if (action === 'pull') {
        setSyncState((s) => reduceSync(s, { type: 'start' }));
        let result: { pulled: boolean; version?: number };
        try {
          result = await pullAndReload(currentSha ?? undefined, true);
        } catch (err) {
          if (!(err instanceof LocalChangedError)) throw err;
          ({ input } = await gather(input.remoteVersion));
          const next = decideWakeAction({ ...input, status: 'idle' });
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
        if (pushInFlightRef.current > 0) return;
        await pushNow().catch(() => undefined);
      } else if (action === 'establish') {
        if (pushInFlightRef.current > 0) return;
        await establishBaseline(serverUrl as string, secretHex as string, establishBase);
      } else if (action === 'needs-pull') {
        setSyncState((s) => reduceSync(s, { type: 'error', message: NEEDS_PULL_MESSAGE, kind: 'other' }));
      } else if (action === 'clear-dirty') {
        await vaultGate.run(async () => {
          const baseline = await loadSyncBaseline();
          const sha = await hashVaultFile(vaultPath());
          if (vaultUnchangedSinceSync(baseline?.sha ?? null, sha)) await saveLocalDirty(false);
        });
      } else if (action === 'repair') {
        if (pushInFlightRef.current > 0) return;
        const remote = await fetchRemoteStatus({
          serverUrl: serverUrl as string,
          deviceSecretHex: secretHex as string,
        });
        const repaired = await vaultGate.run(
          async (): Promise<{ plan: 'edited' | 'no-remote' | 'fast-forward' | 'recorded'; sha: string | null }> => {
          const sha = await hashVaultFile(vaultPath());
          if (await loadLocalDirty()) return { plan: 'edited', sha };
          if (remote === null) return { plan: 'no-remote', sha };
          if (decideRepair(remote.sha256.toLowerCase(), sha) === 'fast-forward') {
            return { plan: 'fast-forward', sha };
          }
          const key = masterKeyRef.current;
          let generation: number | null = null;
          if (key !== null) {
            try {
              const opened = verifyBlobOpensWithKey(getPlatform().storage.readBytes(vaultPath()), key);
              if (opened.ok) generation = opened.syncGeneration;
            } catch {
              generation = null;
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
          setSyncState((s) => reduceSync(s, { type: 'start' }));
          try {
            const result = await pullAndReload(repaired.sha ?? undefined, true);
            setSyncState((s) =>
              reduceSync(s, { type: 'synced', version: result.version ?? remote?.version ?? lastSyncedVersion }),
            );
          } catch (err) {
            if (!(err instanceof LocalChangedError)) throw err;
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
      if (isDemoRef.current) throw new Error('The sample never leaves this phone.');
      const key = masterKeyRef.current;
      const vault = vaultRef.current;
      if (!vault || !key) throw new Error('Unlock NorthKeep first.');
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
          if (!curVault) throw new Error('Unlock NorthKeep first.');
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

  useEffect(() => {
    if (status === 'unlocked' && !isDemo) void runWake();
  }, [status, isDemo, runWake]);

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
      const entry = await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock NorthKeep first.');
        await saveLocalDirty(true);
        const added = vault.remember(input);
        vault.save();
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
      patch: { content?: string; scope?: string; type?: MemoryEntry['type']; dueAt?: null },
    ): Promise<MemoryEntry> => {
      const entry = await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock NorthKeep first.');
        await saveLocalDirty(true);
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
      const entry = await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock NorthKeep first.');
        await saveLocalDirty(true);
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

  const forgetMemories = useCallback(
    async (ids: string[]): Promise<void> => {
      await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock NorthKeep first.');
        await saveLocalDirty(true);
        if (vault.forgetAll(ids, { actor: 'owner' }).length > 0) vault.save();
      });
      reloadEntries();
      await pushAfterSave();
    },
    [reloadEntries, pushAfterSave],
  );

  const connectorContext = useCallback(async (): Promise<{ secret: Buffer; server: string }> => {
    if (isDemoRef.current) throw new Error('The sample never leaves this phone.');
    const secretHex = await loadDeviceSecretHex();
    if (!secretHex) {
      throw new Error('This phone has no recovery key yet. Set up NorthKeep first.');
    }
    const server = (await loadConnectorServerUrl()) ?? DEFAULT_CONNECTOR_SERVER_URL;
    if ((await loadHostedRecord()).closed.some((c) => sameServer(c, { service: 'cloud', url: server }))) throw new HostedDataDeletedError();
    return { secret: Buffer.from(secretHex, 'hex'), server };
  }, []);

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

  /** The credential to use now (ADR 0116). `open`: this work may start an online copy; otherwise null when there is none. */
  const connectorAccess = useCallback(
    (server: string, deviceSecret: Buffer, entitlement?: string) => ({
      server,
      deviceSecret,
      masterKey: (): Buffer => {
        if (!masterKeyRef.current) throw new Error('Unlock NorthKeep first.');
        return Buffer.from(masterKeyRef.current);
      },
      ...(entitlement ? { entitlement } : {}),
    }),
    [],
  );

  const connectorShareStamp = useCallback(async (): Promise<VaultStamp | undefined> => {
    if (!vaultRef.current) throw new Error('Unlock NorthKeep first.');
    // First, so a phone that may not send (its hosted data was deleted) marks nothing.
    const { secret } = await connectorContext();
    try {
      const syncServerUrl = await loadSyncServerUrl();
      if (!syncServerUrl) return phoneVaultStamp({ syncServerUrl: null, status: null, localSha: null });
      // This kind of sync merges changes, so catching up first can't displace a newer Mac.
      if (isVaultOnV2(vaultRef.current)) {
        const event = await runPushSequence(syncServerUrl, secret.toString('hex'));
        if (event.type !== 'synced') throw new PhoneNotInSyncError();
        return phoneVaultStampV2(syncServerUrl, event.version);
      }
      const status = await fetchRemoteStatus({ serverUrl: syncServerUrl, deviceSecretHex: secret.toString('hex') });
      const localSha = await vaultGate.run(() => hashVaultFile(vaultPath()));
      return phoneVaultStamp({ syncServerUrl, status, localSha });
    } finally {
      memzero(secret);
    }
  }, [connectorContext, runPushSequence]);

  const connectorPushScopes = useCallback(
    async (scopes: string[], vaultStamp: VaultStamp | undefined): Promise<{ pushed: number }> => {
      if (!vaultRef.current) throw new Error('Unlock NorthKeep first.');
      const { secret, server } = await connectorContext();
      try {
        const snapshot = await vaultGate.run(async () => {
          const open = vaultRef.current;
          if (!open) throw new Error('Unlock NorthKeep first.');
          const byScope = new Map(scopes.map((scope) => [scope, open.list({ scope })]));
          const rows = open.sharedScopeRows();
          return {
            list: (filter?: { scope?: string }) => byScope.get(filter?.scope ?? '') ?? [],
            sharedScopeRows: () => rows,
          };
        });
        const entitlement = await maybeConnectorEntitlement(secret);
        const bearer = await connectorBearer({ ...connectorAccess(server, secret, entitlement), open: true });
        const result = await pushSharedScopes({
          server,
          deviceSecret: secret,
          bearer,
          scopes,
          vault: snapshot as Pick<Vault, 'list' | 'sharedScopeRows'>,
          entitlement,
          ...(vaultStamp ? { vaultStamp } : {}),
        });
        if (snapshot.sharedScopeRows().every((row) => scopes.includes(row.scope))) await saveFoldersUnsent(false).catch(() => {});
        return { pushed: result.pushed };
      } finally {
        memzero(secret);
      }
    },
    [connectorContext, connectorAccess, maybeConnectorEntitlement],
  );

  const connectorUnshareScope = useCallback(
    async (scope: string): Promise<{ deleted: number }> => {
      const { secret, server } = await connectorContext();
      try {
        const bearer = await connectorBearer(connectorAccess(server, secret));
        return await unshareScope({ server, deviceSecret: secret, bearer, scope });
      } finally {
        memzero(secret);
      }
    },
    [connectorContext, connectorAccess],
  );

  const saveMarks = useCallback(async (scopes: string[]): Promise<void> => {
    await vaultGate.run(async () => {
      const vault = vaultRef.current;
      if (!vault) throw new Error('Unlock NorthKeep first.');
      await saveLocalDirty(true);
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
        if (!vault) throw new Error('Unlock NorthKeep first.');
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
        if (!vault) throw new Error('Unlock NorthKeep first.');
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
        const bearer = await connectorBearer(connectorAccess(server, secret, entitlement)).catch(() => null);
        return await marksToUndo({ server, deviceSecret: secret, bearer, ...(entitlement ? { entitlement } : {}), error, added });
      } finally {
        memzero(secret);
      }
    },
    [connectorContext, connectorAccess, maybeConnectorEntitlement],
  );

  const connectorScopeStore = useMemo(
    () => ({
      load: async (): Promise<string[]> => {
        const vault = vaultRef.current;
        if (!vault) return [];
        if (!vault.isSidecarFoldDone()) {
          const legacy = await loadLegacyConnectorSharedScopes();
          switch (legacy.status) {
            case 'ok': {
              await vaultGate.run(async () => {
                const open = vaultRef.current;
                if (!open) return;
                await saveLocalDirty(true);
                for (const scope of legacy.scopes) open.setScopeShared(scope, true);
                open.markSidecarFoldDone();
                open.save();
              });
              await clearLegacyConnectorSharedScopes();
              if (legacy.scopes.length > 0) await pushAfterSave();
              break;
            }
            case 'absent':
              await vaultGate.run(async () => {
                const open = vaultRef.current;
                if (!open) return;
                await saveLocalDirty(true);
                open.markSidecarFoldDone();
                open.save();
              });
              break;
            case 'corrupt':
              break;
            default: {
              const _never: never = legacy;
              void _never;
            }
          }
        }
        const open = vaultRef.current;
        return open ? open.sharedScopes() : [];
      },
      save: async (scopes: string[]): Promise<void> => {
        await saveMarks(scopes);
        await pushAfterSave();
      },
    }),
    [pushAfterSave, saveMarks],
  );

  const connectorDownSync = useCallback(async (): Promise<DownSyncResult> => {
    if (!vaultRef.current) throw new Error('Unlock NorthKeep first.');
    const { secret, server } = await connectorContext();
    let result: DownSyncResult;
    try {
      const entitlement = await maybeConnectorEntitlement(secret);
      const bearer = await connectorBearer(connectorAccess(server, secret, entitlement));
      result = await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock NorthKeep first.');
        await saveLocalDirty(true);
        return applyDownSync({ server, deviceSecret: secret, bearer, vault, entitlement, additiveOnly: true });
      });
    } finally {
      memzero(secret);
    }
    reloadEntries();
    if (result.added > 0) await pushAfterSave();
    return result;
  }, [connectorContext, connectorAccess, maybeConnectorEntitlement, reloadEntries, pushAfterSave]);

  const [reviewCount, setReviewCount] = useState<number | null>(null);
  const reviewRefreshedAtRef = useRef(0);
  const reviewPorts = useMemo((): ReviewPorts => {
    const withConnector = async <T,>(fn: (conn: { server: string; deviceSecret: Buffer; bearer: string | null; entitlement?: string }) => Promise<T>): Promise<T> => {
      const { secret, server } = await connectorContext();
      try {
        const entitlement = await maybeConnectorEntitlement(secret);
        const bearer = await connectorBearer(connectorAccess(server, secret, entitlement));
        return await fn({ server, deviceSecret: secret, bearer, ...(entitlement ? { entitlement } : {}) });
      } finally {
        memzero(secret);
      }
    };
    const openVault = (): Vault => {
      const vault = vaultRef.current;
      if (!vault) throw new Error('Unlock NorthKeep first.');
      return vault;
    };
    const vaultChange = async <T,>(run: () => T, saved: (r: T) => boolean): Promise<T> => {
      if (isDemoRef.current) throw new Error('The sample never leaves this phone.');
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
        if (isDemoRef.current) throw new Error('The sample never leaves this phone.');
        const syncServerUrl = await loadSyncServerUrl();
        if (!syncServerUrl) return 'no-server';
        const { secret } = await connectorContext();
        try {
          const secretHex = secret.toString('hex');
          return await reviewSyncCheck({
            merges: () => isVaultOnV2(openVault()),
            catchUp: async () => {
              const event = await runPushSequence(syncServerUrl, secretHex);
              reloadEntries();
              return event.type === 'synced';
            },
            sameAsServer: async () => {
              const status = await fetchRemoteStatus({ serverUrl: syncServerUrl, deviceSecretHex: secretHex });
              const localSha = await vaultGate.run(() => hashVaultFile(vaultPath()));
              return status !== null && status.sha256 === localSha;
            },
            serverMerges: isUpgradeRequiredError,
          });
        } finally {
          memzero(secret);
        }
      },
      fetchPending: async () => {
        if (isDemoRef.current) throw new Error('The sample never leaves this phone.');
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
          await saveLocalDirty(true);
          const res = applyYesToVault({ vault, pending, clientLabel: new URL(server).hostname, itemId, shownHash });
          const savedNothing = res.status === 'gone' && (res.applied === undefined || (res.applied.acked.length === 0 && res.applied.applied_forgets.length === 0));
          if (res.status === 'changed' || savedNothing) await saveLocalDirty(wasDirty);
          return res;
        });
        reloadEntries();
        return out;
      },
      applyUndo: async (record, shownHash) => {
        if (isDemoRef.current) throw new Error('The sample never leaves this phone.');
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
        const v2 = vaultRef.current !== null && isVaultOnV2(vaultRef.current);
        const stamp =
          vaultVersion === null || !syncServerUrl ? undefined
          : v2 ? phoneVaultStampV2(syncServerUrl, vaultVersion)
          : { server: vaultServerHashForPhone(syncServerUrl), version: vaultVersion };
        await connectorPushScopes(scopes, stamp);
      },
      setBadge: async (count) => setReviewCount(count),
    };
  }, [connectorContext, connectorAccess, maybeConnectorEntitlement, reloadEntries, trackPush, runPushSequence, connectorPushScopes]);

  const [waitingVersions, setWaitingVersions] = useState<WaitingVersions[]>([]);
  const [versionNotice, setVersionNotice] = useState<VersionNotice | null>(null);
  const clearVersionNotice = useCallback(() => setVersionNotice(null), []);
  const versionPorts = useMemo((): VersionPorts => {
    const openVault = (): Vault => {
      const vault = vaultRef.current;
      if (!vault) throw new Error('Unlock NorthKeep first.');
      return vault;
    };
    const openFile = (): Vault => {
      const key = masterKeyRef.current;
      if (!key) throw new Error('Unlock NorthKeep first.');
      return Vault.openWithKey(vaultPath(), Buffer.from(key), getPlatform());
    };
    const settledInFile = (pending: PendingSnapshot): SettledVersions => {
      const file = openFile();
      try {
        return settledVersions(file, pending);
      } finally {
        file.close();
      }
    };
    /** Drops a choice the file never got. */
    const reopen = (): void => {
      try {
        const next = openFile();
        vaultRef.current?.close();
        vaultRef.current = next;
      } catch (err) {
        closeSession();
        setStatus('locked');
        throw err;
      }
    };
    return {
      syncCheck: reviewPorts.syncCheck,
      fetchPending: reviewPorts.fetchPending,
      ack: reviewPorts.ack,
      pushVault: reviewPorts.pushVault,
      pushCloud: reviewPorts.pushCloud,
      pushHeld: loadPushHeld,
      settle: async (pending, project, shownHash, choice) => {
        if (isDemoRef.current) throw new Error('The sample never leaves this phone.');
        const { secret, server } = await connectorContext();
        memzero(secret);
        const out = await vaultGate.run(async () => {
          const vault = openVault();
          const unsaved = vault.lastSaveFailed;
          const wasDirty = (await loadLocalDirty()) || unsaved;
          await saveLocalDirty(true);
          if (unsaved) {
            // Someone else's unsaved change: refuse, and leave it for the next save.
            try {
              vault.save();
            } catch {
              return 'not-saved' as const;
            }
          }
          try {
            const res = settleVersionsInVault({ vault, pending, project, shownHash, choice, clientLabel: new URL(server).hostname });
            if (res !== 'done') await saveLocalDirty(wasDirty);
            return res;
          } catch {
            reopen();
            return 'not-saved' as const;
          }
        });
        reloadEntries();
        return out;
      },
      looksSettled: (pending) => vaultGate.run(() => settledVersions(openVault(), pending)),
      provenSettled: async (pending) => {
        const syncServerUrl = await loadSyncServerUrl();
        if (!syncServerUrl) return { settled: await vaultGate.run(() => settledInFile(pending)), vaultVersion: null };
        const secretHex = await loadDeviceSecretHex();
        if (!secretHex) return null;
        if (isVaultOnV2(openVault())) {
          const before = await vaultGate.run(() => settledInFile(pending));
          const event = await runPushSequence(syncServerUrl, secretHex);
          if (event.type !== 'synced') return null;
          const after = await vaultGate.run(() => settledInFile(pending));
          return { settled: settledInBoth(before, after), vaultVersion: event.version };
        }
        const remote = await fetchRemoteStatus({ serverUrl: syncServerUrl, deviceSecretHex: secretHex });
        if (remote === null) return null;
        return vaultGate.run(async () => ((await hashVaultFile(vaultPath())) === remote.sha256 ? { settled: settledInFile(pending), vaultVersion: remote.version } : null));
      },
      discard: async (serverIds) => {
        const { secret, server } = await connectorContext();
        try {
          const entitlement = await maybeConnectorEntitlement(secret);
          const bearer = await connectorBearer(connectorAccess(server, secret, entitlement));
          await discardPending({ server, deviceSecret: secret, bearer, ...(entitlement ? { entitlement } : {}), server_ids: serverIds });
        } finally {
          memzero(secret);
        }
      },
    };
  }, [reviewPorts, connectorContext, connectorAccess, maybeConnectorEntitlement, reloadEntries, runPushSequence, closeSession]);

  const review = useMemo(
    () => ({
      refresh: async (opts: { looked?: boolean } = {}): Promise<ReviewView> => {
        const fetchCleared = async (): Promise<PendingSnapshot> => {
          const pending = await reviewPorts.fetchPending();
          return (await clearSettled(versionPorts, pending)).kind === 'cleared' ? reviewPorts.fetchPending() : pending;
        };
        const view = await refreshReview({ ...reviewPorts, fetchPending: fetchCleared }, opts);
        reviewRefreshedAtRef.current = Date.now();
        setWaitingVersions(view.versions);
        return view;
      },
      settleVersions: async (shown: WaitingVersions, choice: VersionChoice): Promise<VersionResult> => {
        const result = await settleVersions(versionPorts, shown, choice);
        if (result.kind === 'done') {
          setWaitingVersions((all) => all.filter((w) => w.project !== shown.project));
          setVersionNotice({
            project: shown.project,
            done: versionDone(choice, shown.rows.length),
            ...(result.note !== undefined ? { note: result.note } : {}),
            ...(result.tooLong !== undefined ? { tooLong: result.tooLong } : {}),
          });
          // One version taken leaves the others waiting, now against the new current text.
          if (choice.kind === 'use' && shown.rows.length > 1) void review.refresh().catch(() => undefined);
        }
        return result;
      },
      yes: (item: NeedsYesItem, opened: boolean) => yesReview(reviewPorts, item, opened),
      undo: (line: AcceptedLine) => undoReview(reviewPorts, line),
      no: (item: NeedsYesItem) => noReview(reviewPorts, item),
      notNow: (item: NeedsYesItem) => notNowReview(reviewPorts, item),
    }),
    [reviewPorts, versionPorts],
  );

  useEffect(() => {
    if (status !== 'unlocked' || isDemo) {
      if (status !== 'unlocked') setReviewCount(null);
      setWaitingVersions([]);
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
      const bearer = await connectorBearer({ ...connectorAccess(server, secret, entitlement), open: true });
      const code = await startPairing({ server, deviceSecret: secret, bearer, entitlement });
      await saveConnectorPairedAt();
      return code;
    } finally {
      memzero(secret);
    }
  }, [connectorContext, connectorAccess, maybeConnectorEntitlement]);

  const onlineKey = useMemo<OnlineKey>(() => {
    const withAccess = async <T,>(fn: (access: AccessOptions) => Promise<T>): Promise<T> => {
      const { secret, server } = await connectorContext();
      try {
        return await fn(connectorAccess(server, secret, await maybeConnectorEntitlement(secret)));
      } finally {
        memzero(secret);
      }
    };
    const sharedNow = (): string[] => vaultRef.current?.sharedScopes() ?? [];
    return {
      page: async (refused = false) => {
        const sharing = sharedNow().length > 0;
        if (isDemoRef.current || (!sharing && !refused && (await loadConnectorPairedAt()) === null)) return null;
        const server = (await loadConnectorServerUrl()) ?? DEFAULT_CONNECTOR_SERVER_URL;
        if ((await loadHostedRecord()).closed.some((c) => sameServer(c, { service: 'cloud', url: server }))) return null;
        const standing = await withAccess(connectorStanding);
        return keyRow(keyPage(standing, sharing), {
          ready: standing.kind === 'ready',
          sharing,
          unsent: await loadFoldersUnsent(),
          old_open: standing.kind === 'ready' && standing.old_open,
        });
      },
      putOff: loadSaferKeyPutOff,
      later: saveSaferKeyPutOff,
      safer: () => withAccess(swapConnector),
      startAgain: async () => {
        // First, so a new copy whose answer is lost still leaves the way back.
        await saveFoldersUnsent(true);
        const { old_open } = await withAccess(startAgainConnector);
        const scopes = sharedNow();
        try {
          if (scopes.length > 0) await connectorPushScopes(scopes, await connectorShareStamp());
          return { old_open, sent: true };
        } catch {
          return { old_open, sent: false };
        }
      },
      closeOld: async (server) => {
        if (server === undefined) return withAccess(closeOldConnector);
        const secretHex = await loadDeviceSecretHex();
        const closed = (await loadHostedRecord()).closed.find((c) => sameServer(c, { service: 'cloud', url: server }));
        if (isDemoRef.current || !secretHex || !closed) throw new Error('That online copy is not on this phone’s list.');
        const secret = Buffer.from(secretHex, 'hex');
        try {
          return await closeOldConnector(connectorAccess(closed.url, secret));
        } finally {
          memzero(secret);
        }
      },
    };
  }, [connectorContext, connectorAccess, maybeConnectorEntitlement, connectorPushScopes, connectorShareStamp]);

  const deletionPorts = useMemo<DeletionPorts>(() => {
    const openVault = (): Vault => {
      if (isDemoRef.current) throw new Error('The sample has no online copy.');
      if (!vaultRef.current) throw new Error('Unlock NorthKeep first.');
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
      cloudToken: async () => (masterKeyRef.current ? deriveConnectorTokenV2(masterKeyRef.current) : null),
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
    memoryDelete.undo();
    pendingDeleteStore.save([]);
    setReviewCount(null);
    await setAppBadge(0);
    deleteIfExists(vaultPath());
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

  const citedMemory = useCallback((id: string) => vaultRef.current?.citedMemory(id) ?? null, []);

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
    if (!vault) throw new Error('Unlock NorthKeep first.');
    return getMobileLivingPage(vault, key, scope);
  }, []);

  const saveLivingPage = useCallback(
    async (input: MobileSavePageInput): Promise<LivingPageView> => {
      const saved = await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock NorthKeep first.');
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
        if (!vault) throw new Error('Unlock NorthKeep first.');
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
        if (!vault) throw new Error('Unlock NorthKeep first.');
        await saveLocalDirty(true);
        return dismissMobileLivingPageProposal(vault, id);
      });
      reloadEntries();
      await pushAfterSave();
      return out;
    },
    [reloadEntries, pushAfterSave],
  );

  const updateProject = useCallback(
    async (input: MobileProjectUpdate): Promise<ProjectView> => {
      const saved = await vaultGate.run(async () => {
        const vault = vaultRef.current;
        if (!vault) throw new Error('Unlock NorthKeep before changing a project.');
        await saveLocalDirty(true);
        return updateMobileProject(vault, input, writerSessionRef.current);
      });
      reloadEntries();
      await pushAfterSave();
      return saved;
    },
    [reloadEntries, pushAfterSave],
  );

  const listReminders = useCallback((): GardenerTemporalItem[] => {
    const vault = vaultRef.current;
    return vault ? listMobileReminders(vault) : [];
  }, []);

  const listSharedBrains = useCallback((): BrainIdentityRecord[] => {
    const vault = vaultRef.current;
    if (!vault) return [];
    return listMobileSharedBrains(vault);
  }, []);

  const otherWaiting = useMemo(() => {
    const vault = vaultRef.current;
    if (status !== 'unlocked' || !vault) return 0;
    try {
      return listMobileLivingPageProposals(vault).length + listMobileReminders(vault).length;
    } catch {
      return 0;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- entries changes whenever the vault does
  }, [status, entries]);
  const waitingCount = (reviewCount ?? 0) + otherWaiting;

  useEffect(() => {
    // Null until the kept count is read, so unlocking never blanks the icon.
    if (status === 'unlocked' && !isDemo && reviewCount !== null) void setAppBadge(waitingCount);
  }, [status, isDemo, reviewCount, waitingCount]);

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
      updateProject,
      forgetMemory,
      forgetMemories,
      reloadEntries,
      retrieve,
      deletionPorts,
      signOutWipe,
      getMemory,
      citedMemory,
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
      onlineKey,
      waitingCount,
      waitingVersions,
      versionNotice,
      clearVersionNotice,
      review,
      listLivingPages,
      getLivingPage,
      saveLivingPage,
      listLivingPageProposals,
      acceptLivingPageProposal,
      dismissLivingPageProposal,
      listReminders,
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
      updateProject,
      forgetMemory,
      forgetMemories,
      reloadEntries,
      retrieve,
      deletionPorts,
      signOutWipe,
      getMemory,
      citedMemory,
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
      onlineKey,
      waitingCount,
      waitingVersions,
      versionNotice,
      clearVersionNotice,
      review,
      listLivingPages,
      getLivingPage,
      saveLivingPage,
      listLivingPageProposals,
      acceptLivingPageProposal,
      dismissLivingPageProposal,
      listReminders,
      listSharedBrains,
      syncProtocol,
      upgradeToV2Sync,
    ],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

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
