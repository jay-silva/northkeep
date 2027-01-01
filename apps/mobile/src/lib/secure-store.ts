import * as SecureStore from 'expo-secure-store';
import { parseHostedRecord, rememberMove, type HostedRecord, type HostedServer } from '@northkeep/sync';
import { parseSyncBaseline, serializeSyncBaseline, type SyncBaseline } from './sync-flow';
import { DEFAULT_CONNECTOR_SERVER_URL } from './connect-flow';

export type { SyncBaseline };

const DEVICE_SECRET_KEY = 'nk.device_secret_hex';
const CACHED_MASTER_KEY = 'nk.cached_master_key_hex';
const BIOMETRIC_FLAG_KEY = 'nk.biometric_unlock_enabled';
const SYNC_SERVER_KEY = 'nk.sync_server_url';
const SYNC_BASELINE_KEY = 'nk.sync_baseline';
const SYNC_VERSION_KEY = 'nk.sync_last_version';
const SYNC_SYNCED_AT_KEY = 'nk.sync_last_synced_at';
const SYNC_LOCAL_DIRTY_KEY = 'nk.sync_local_dirty';
const SYNC_LAST_SHA_KEY = 'nk.sync_last_sha';
const SYNC_LAST_GENERATION_KEY = 'nk.sync_last_generation';
const CONNECTOR_SERVER_KEY = 'nk.connector_server_url';
const CONNECTOR_SHARED_SCOPES_KEY = 'nk.connector_shared_scopes';
const CONNECTOR_PAIRED_AT_KEY = 'nk.connector_paired_at';
const SAFER_KEY_PUT_OFF_KEY = 'nk.safer_key_put_off';
const FOLDERS_UNSENT_KEY = 'nk.folders_unsent';
const PUSH_HELD_KEY = 'nk.push_replaced_newer';
const HOSTED_RECORD_KEY = 'nk.hosted_record';
const JOURNAL_CARD_DISMISSED_KEY = 'nk.journal_card_dismissed';

const BASE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

export async function saveDeviceSecretHex(hex: string): Promise<void> {
  await SecureStore.setItemAsync(DEVICE_SECRET_KEY, hex, BASE_OPTIONS);
}

export async function loadDeviceSecretHex(): Promise<string | null> {
  return SecureStore.getItemAsync(DEVICE_SECRET_KEY, BASE_OPTIONS);
}

export async function cacheMasterKeyHex(hex: string): Promise<void> {
  // A key iOS invalidated can still occupy the slot and fail an overwrite.
  await SecureStore.deleteItemAsync(CACHED_MASTER_KEY);
  await SecureStore.setItemAsync(CACHED_MASTER_KEY, hex, {
    ...BASE_OPTIONS,
    requireAuthentication: true,
  });
  // Separate unauthenticated flag: reading the key itself always triggers the
  // biometric prompt, so the UI needs a prompt-free way to know the cache exists.
  await SecureStore.setItemAsync(BIOMETRIC_FLAG_KEY, '1', BASE_OPTIONS);
}

export type CachedMasterKeyRead =
  | { status: 'ok'; hex: string }
  | { status: 'refused' }
  /** iOS dropped the key, as it does whenever the enrolled faces or fingers change. */
  | { status: 'gone' };

export async function readCachedMasterKeyHex(): Promise<CachedMasterKeyRead> {
  try {
    const hex = await SecureStore.getItemAsync(CACHED_MASTER_KEY, {
      ...BASE_OPTIONS,
      requireAuthentication: true,
    });
    return hex ? { status: 'ok', hex } : { status: 'gone' };
  } catch {
    return { status: 'refused' };
  }
}

export async function biometricUnlockEnabled(): Promise<boolean> {
  return (await SecureStore.getItemAsync(BIOMETRIC_FLAG_KEY, BASE_OPTIONS)) === '1';
}

export async function clearCachedMasterKey(): Promise<void> {
  await SecureStore.deleteItemAsync(CACHED_MASTER_KEY);
  await SecureStore.deleteItemAsync(BIOMETRIC_FLAG_KEY);
}

export async function saveSyncServerUrl(url: string): Promise<void> {
  await rememberServerMove('sync', SYNC_SERVER_KEY, url);
  await SecureStore.setItemAsync(SYNC_SERVER_KEY, url, BASE_OPTIONS);
}

export async function loadSyncServerUrl(): Promise<string | null> {
  return SecureStore.getItemAsync(SYNC_SERVER_KEY, BASE_OPTIONS);
}

export async function loadSyncBaseline(): Promise<SyncBaseline | null> {
  const raw = await SecureStore.getItemAsync(SYNC_BASELINE_KEY, BASE_OPTIONS);
  if (raw !== null) return parseSyncBaseline(raw);
  return migrateLegacyBaseline();
}

async function migrateLegacyBaseline(): Promise<SyncBaseline | null> {
  const rawVersion = await SecureStore.getItemAsync(SYNC_VERSION_KEY, BASE_OPTIONS);
  const rawSha = await SecureStore.getItemAsync(SYNC_LAST_SHA_KEY, BASE_OPTIONS);
  const rawGeneration = await SecureStore.getItemAsync(SYNC_LAST_GENERATION_KEY, BASE_OPTIONS);
  if (rawVersion === null && rawSha === null && rawGeneration === null) return null;
  const version = Number(rawVersion);
  const generation = Number(rawGeneration);
  const baseline: SyncBaseline = {
    version: Number.isInteger(version) && version >= 0 ? version : 0,
    sha: rawSha !== null && /^[0-9a-f]{64}$/.test(rawSha) ? rawSha : null,
    generation: rawGeneration !== null && Number.isInteger(generation) && generation >= 0 ? generation : null,
    pendingStampSha: null,
  };
  try {
    await saveSyncBaseline(baseline);
    await SecureStore.deleteItemAsync(SYNC_VERSION_KEY, BASE_OPTIONS);
    await SecureStore.deleteItemAsync(SYNC_LAST_SHA_KEY, BASE_OPTIONS);
    await SecureStore.deleteItemAsync(SYNC_LAST_GENERATION_KEY, BASE_OPTIONS);
  } catch {
    // The legacy keys are still there; the next read migrates again.
  }
  return baseline;
}

export async function saveSyncBaseline(baseline: SyncBaseline): Promise<void> {
  await SecureStore.setItemAsync(SYNC_BASELINE_KEY, serializeSyncBaseline(baseline), BASE_OPTIONS);
}

async function patchSyncBaseline(patch: Partial<SyncBaseline>): Promise<void> {
  const current = (await loadSyncBaseline()) ?? { version: 0, sha: null, generation: null, pendingStampSha: null };
  await saveSyncBaseline({ ...current, ...patch });
}

export async function saveLastSyncVersion(version: number): Promise<void> {
  await patchSyncBaseline({ version });
}

export async function loadLastSyncVersion(): Promise<number> {
  return (await loadSyncBaseline())?.version ?? 0;
}

export async function savePendingStampSha(sha: string | null): Promise<void> {
  await patchSyncBaseline({ pendingStampSha: sha });
}

export async function saveLastSyncedAt(iso: string): Promise<void> {
  await SecureStore.setItemAsync(SYNC_SYNCED_AT_KEY, iso, BASE_OPTIONS);
}

export async function loadLastSyncedAt(): Promise<string | null> {
  const raw = await SecureStore.getItemAsync(SYNC_SYNCED_AT_KEY, BASE_OPTIONS);
  return raw && !Number.isNaN(Date.parse(raw)) ? raw : null;
}

export async function saveLocalDirty(dirty: boolean): Promise<void> {
  if (dirty) await SecureStore.setItemAsync(SYNC_LOCAL_DIRTY_KEY, '1', BASE_OPTIONS);
  else await SecureStore.deleteItemAsync(SYNC_LOCAL_DIRTY_KEY, BASE_OPTIONS);
}

export async function loadLocalDirty(): Promise<boolean> {
  return (await SecureStore.getItemAsync(SYNC_LOCAL_DIRTY_KEY, BASE_OPTIONS)) === '1';
}

export async function saveLastSyncSha(sha: string | null): Promise<void> {
  await patchSyncBaseline({ sha: sha && /^[0-9a-f]{64}$/.test(sha) ? sha : null });
}

export async function loadLastSyncSha(): Promise<string | null> {
  return (await loadSyncBaseline())?.sha ?? null;
}

export async function saveLastSyncGeneration(generation: number | null): Promise<void> {
  await patchSyncBaseline({ generation });
}

export async function loadLastSyncGeneration(): Promise<number | null> {
  return (await loadSyncBaseline())?.generation ?? null;
}

export async function saveConnectorServerUrl(url: string): Promise<void> {
  const current = (await SecureStore.getItemAsync(CONNECTOR_SERVER_KEY, BASE_OPTIONS)) ?? DEFAULT_CONNECTOR_SERVER_URL;
  if (current !== url) {
    await clearConnectorPairedAt();
    await SecureStore.deleteItemAsync(SAFER_KEY_PUT_OFF_KEY, BASE_OPTIONS);
    await SecureStore.deleteItemAsync(FOLDERS_UNSENT_KEY, BASE_OPTIONS);
  }
  await rememberServerMove('cloud', CONNECTOR_SERVER_KEY, url);
  await SecureStore.setItemAsync(CONNECTOR_SERVER_KEY, url, BASE_OPTIONS);
}

export async function saveConnectorPairedAt(at: Date = new Date()): Promise<void> {
  await SecureStore.setItemAsync(CONNECTOR_PAIRED_AT_KEY, at.toISOString(), BASE_OPTIONS);
}

export async function loadConnectorPairedAt(): Promise<string | null> {
  return SecureStore.getItemAsync(CONNECTOR_PAIRED_AT_KEY, BASE_OPTIONS);
}

export async function clearConnectorPairedAt(): Promise<void> {
  await SecureStore.deleteItemAsync(CONNECTOR_PAIRED_AT_KEY, BASE_OPTIONS);
}

/** Whether "Make your key safer" was put off on this phone (ADR 0116). */
export async function saveSaferKeyPutOff(): Promise<void> {
  await SecureStore.setItemAsync(SAFER_KEY_PUT_OFF_KEY, '1', BASE_OPTIONS);
}

export async function loadSaferKeyPutOff(): Promise<boolean> {
  return (await SecureStore.getItemAsync(SAFER_KEY_PUT_OFF_KEY, BASE_OPTIONS)) === '1';
}

/** A new online copy was started and the shared folders are not in it yet (ADR 0116). */
export async function saveFoldersUnsent(unsent: boolean): Promise<void> {
  if (unsent) await SecureStore.setItemAsync(FOLDERS_UNSENT_KEY, '1', BASE_OPTIONS);
  else await SecureStore.deleteItemAsync(FOLDERS_UNSENT_KEY, BASE_OPTIONS);
}

/** The last push replaced another device's newer copy, so a version choice must not send this phone's projects to the apps (ADR 0117). */
export async function savePushHeld(held: boolean): Promise<void> {
  if (held) await SecureStore.setItemAsync(PUSH_HELD_KEY, '1', BASE_OPTIONS);
  else await SecureStore.deleteItemAsync(PUSH_HELD_KEY, BASE_OPTIONS);
}

export async function loadPushHeld(): Promise<boolean> {
  return (await SecureStore.getItemAsync(PUSH_HELD_KEY, BASE_OPTIONS)) === '1';
}

export async function loadFoldersUnsent(): Promise<boolean> {
  return (await SecureStore.getItemAsync(FOLDERS_UNSENT_KEY, BASE_OPTIONS)) === '1';
}

export async function loadConnectorServerUrl(): Promise<string | null> {
  return SecureStore.getItemAsync(CONNECTOR_SERVER_KEY, BASE_OPTIONS);
}

export type LegacySharedScopes =
  | { status: 'absent' }
  | { status: 'corrupt' }
  | { status: 'ok'; scopes: string[] };

export async function loadLegacyConnectorSharedScopes(): Promise<LegacySharedScopes> {
  const raw = await SecureStore.getItemAsync(CONNECTOR_SHARED_SCOPES_KEY, BASE_OPTIONS);
  if (!raw) return { status: 'absent' };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return { status: 'corrupt' };
    const scopes = parsed.filter((s): s is string => typeof s === 'string');
    return { status: 'ok', scopes: [...new Set(scopes)].sort() };
  } catch {
    return { status: 'corrupt' };
  }
}

export async function clearLegacyConnectorSharedScopes(): Promise<void> {
  await SecureStore.deleteItemAsync(CONNECTOR_SHARED_SCOPES_KEY, BASE_OPTIONS);
}

export async function loadHostedRecord(): Promise<HostedRecord> {
  return parseHostedRecord(await SecureStore.getItemAsync(HOSTED_RECORD_KEY, BASE_OPTIONS));
}

export async function saveHostedRecord(record: HostedRecord): Promise<void> {
  await SecureStore.setItemAsync(HOSTED_RECORD_KEY, JSON.stringify(record), BASE_OPTIONS);
}

async function rememberServerMove(service: HostedServer['service'], key: string, to: string): Promise<void> {
  const from = await SecureStore.getItemAsync(key, BASE_OPTIONS);
  if (from === null) return;
  const before = await loadHostedRecord();
  const after = rememberMove(before, { service, url: from }, to);
  if (after !== before) await saveHostedRecord(after);
}

export async function clearServerSettings(services: readonly HostedServer['service'][]): Promise<void> {
  const sync = [
    SYNC_SERVER_KEY,
    SYNC_BASELINE_KEY,
    SYNC_VERSION_KEY,
    SYNC_LAST_SHA_KEY,
    SYNC_LAST_GENERATION_KEY,
    SYNC_SYNCED_AT_KEY,
    SYNC_LOCAL_DIRTY_KEY,
    PUSH_HELD_KEY,
  ];
  const cloud = [CONNECTOR_SERVER_KEY, CONNECTOR_PAIRED_AT_KEY, SAFER_KEY_PUT_OFF_KEY, FOLDERS_UNSENT_KEY];
  for (const service of services) {
    for (const key of service === 'sync' ? sync : cloud) await SecureStore.deleteItemAsync(key);
  }
}

export async function saveJournalCardDismissed(): Promise<void> {
  await SecureStore.setItemAsync(JOURNAL_CARD_DISMISSED_KEY, '1', BASE_OPTIONS);
}

export async function loadJournalCardDismissed(): Promise<boolean> {
  return (await SecureStore.getItemAsync(JOURNAL_CARD_DISMISSED_KEY, BASE_OPTIONS)) === '1';
}

const CONVERSE_PROVIDERS_KEY = 'nk.converse.providers';
const CONVERSE_SELECTED_KEY = 'nk.converse.selected';
const CONVERSE_KEY_PREFIX = 'nk.converse.key.';

export async function wipeConverseSecrets(): Promise<void> {
  try {
    const raw = await SecureStore.getItemAsync(CONVERSE_PROVIDERS_KEY, BASE_OPTIONS);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
              const id = (item as { id: string }).id;
              if (id.length > 0) {
                await SecureStore.deleteItemAsync(`${CONVERSE_KEY_PREFIX}${id}`, BASE_OPTIONS);
              }
            }
          }
        }
      } catch {
        // Corrupt list — still clear the metadata keys below.
      }
    }
  } finally {
    await SecureStore.deleteItemAsync(CONVERSE_PROVIDERS_KEY, BASE_OPTIONS);
    await SecureStore.deleteItemAsync(CONVERSE_SELECTED_KEY, BASE_OPTIONS);
  }
}

export async function wipeAllSecrets(): Promise<void> {
  await wipeConverseSecrets();
  await SecureStore.deleteItemAsync(CACHED_MASTER_KEY);
  await SecureStore.deleteItemAsync(BIOMETRIC_FLAG_KEY);
  await SecureStore.deleteItemAsync(DEVICE_SECRET_KEY);
  await SecureStore.deleteItemAsync(SYNC_SERVER_KEY);
  await SecureStore.deleteItemAsync(SYNC_BASELINE_KEY);
  await SecureStore.deleteItemAsync(SYNC_VERSION_KEY);
  await SecureStore.deleteItemAsync(SYNC_SYNCED_AT_KEY);
  await SecureStore.deleteItemAsync(SYNC_LOCAL_DIRTY_KEY);
  await SecureStore.deleteItemAsync(SYNC_LAST_SHA_KEY);
  await SecureStore.deleteItemAsync(SYNC_LAST_GENERATION_KEY);
  await SecureStore.deleteItemAsync(CONNECTOR_SERVER_KEY);
  await SecureStore.deleteItemAsync(CONNECTOR_SHARED_SCOPES_KEY);
  await SecureStore.deleteItemAsync(CONNECTOR_PAIRED_AT_KEY);
  await SecureStore.deleteItemAsync(SAFER_KEY_PUT_OFF_KEY);
  await SecureStore.deleteItemAsync(FOLDERS_UNSENT_KEY);
  await SecureStore.deleteItemAsync(PUSH_HELD_KEY);
  await SecureStore.deleteItemAsync(HOSTED_RECORD_KEY);
  await SecureStore.deleteItemAsync(JOURNAL_CARD_DISMISSED_KEY);
}
