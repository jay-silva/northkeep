import { beforeEach, describe, expect, it, vi } from 'vitest';

const keychain = new Map<string, string>();
const setItemAsync = vi.fn(async (key: string, value: string) => {
  keychain.set(key, value);
});

vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'when-unlocked-this-device-only',
  setItemAsync,
  getItemAsync: async (key: string) => keychain.get(key) ?? null,
  deleteItemAsync: async (key: string) => {
    keychain.delete(key);
  },
}));

const {
  loadSyncBaseline,
  saveSyncBaseline,
  loadLastSyncSha,
  loadLastSyncVersion,
  loadLastSyncGeneration,
  savePendingStampSha,
  saveConnectorPairedAt,
  loadConnectorPairedAt,
  saveFoldersUnsent,
  loadFoldersUnsent,
  saveConnectorServerUrl,
  saveSyncServerUrl,
  loadSyncServerUrl,
  loadConnectorServerUrl,
  loadHostedRecord,
  saveHostedRecord,
  clearServerSettings,
  wipeAllSecrets,
} = await import('../src/lib/secure-store.js');
const { DEFAULT_CONNECTOR_SERVER_URL } = await import('../src/lib/connect-flow.js');

const SHA = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

const SYNC_KEYS = [
  'nk.sync_baseline',
  'nk.sync_last_version',
  'nk.sync_last_sha',
  'nk.sync_last_generation',
  'nk.sync_last_synced_at',
  'nk.sync_local_dirty',
];

beforeEach(() => {
  keychain.clear();
  setItemAsync.mockClear();
});

describe('wipeAllSecrets leaves nothing that can rebuild a baseline', () => {
  it('a wipe then a load reads null, even with the legacy keys present', async () => {
    keychain.set('nk.sync_last_version', '5');
    keychain.set('nk.sync_last_sha', SHA);
    keychain.set('nk.sync_last_generation', '3');
    keychain.set('nk.sync_local_dirty', '1');
    keychain.set('nk.sync_last_synced_at', new Date().toISOString());

    await wipeAllSecrets();

    for (const key of SYNC_KEYS) expect(keychain.has(key)).toBe(false);
    expect(await loadSyncBaseline()).toBeNull();
    expect(await loadLastSyncSha()).toBeNull();
    expect(await loadLastSyncGeneration()).toBeNull();
    expect(await loadLastSyncVersion()).toBe(0);
  });

  it('a wipe after the new key is written reads null too, and nothing re-migrates', async () => {
    await saveSyncBaseline({ version: 9, sha: SHA, generation: 4, pendingStampSha: OTHER });
    await wipeAllSecrets();
    expect(await loadSyncBaseline()).toBeNull();
    expect(await loadSyncBaseline()).toBeNull();
    for (const key of SYNC_KEYS) expect(keychain.has(key)).toBe(false);
  });
});

describe('the baseline is written in ONE call, and the legacy keys fold in once', () => {
  it('saveSyncBaseline is a single setItemAsync: version, sha and generation cannot tear', async () => {
    await saveSyncBaseline({ version: 7, sha: SHA, generation: 2, pendingStampSha: null });
    expect(setItemAsync).toHaveBeenCalledTimes(1);
    expect(setItemAsync.mock.calls[0]![0]).toBe('nk.sync_baseline');
    expect(await loadSyncBaseline()).toEqual({ version: 7, sha: SHA, generation: 2, pendingStampSha: null });
  });

  it('the first load of a phone on the old layout assembles the value and deletes the legacy keys', async () => {
    keychain.set('nk.sync_last_version', '5');
    keychain.set('nk.sync_last_sha', SHA);
    keychain.set('nk.sync_last_generation', '3');

    expect(await loadSyncBaseline()).toEqual({ version: 5, sha: SHA, generation: 3, pendingStampSha: null });
    expect(keychain.has('nk.sync_baseline')).toBe(true);
    expect(keychain.has('nk.sync_last_version')).toBe(false);
    expect(keychain.has('nk.sync_last_sha')).toBe(false);
    expect(keychain.has('nk.sync_last_generation')).toBe(false);

    setItemAsync.mockClear();
    expect(await loadSyncBaseline()).toEqual({ version: 5, sha: SHA, generation: 3, pendingStampSha: null });
    expect(setItemAsync).not.toHaveBeenCalled();
  });

  it('a legacy phone with a version but no hash keeps "baseline unknown" rather than inventing one', async () => {
    keychain.set('nk.sync_last_version', '5');
    const baseline = await loadSyncBaseline();
    expect(baseline).toEqual({ version: 5, sha: null, generation: null, pendingStampSha: null });
    expect(await loadLastSyncSha()).toBeNull();
  });

  it('a corrupt stored value reads as null, and a garbled legacy field does not poison the rest', async () => {
    keychain.set('nk.sync_baseline', '{not json');
    expect(await loadSyncBaseline()).toBeNull();
    keychain.set('nk.sync_baseline', JSON.stringify({ version: 3, sha: 'nope', generation: 1 }));
    expect(await loadSyncBaseline()).toBeNull();

    keychain.clear();
    keychain.set('nk.sync_last_version', 'garbage');
    keychain.set('nk.sync_last_sha', SHA);
    keychain.set('nk.sync_last_generation', '-2');
    expect(await loadSyncBaseline()).toEqual({ version: 0, sha: SHA, generation: null, pendingStampSha: null });
  });

  it('the pending stamp lives inside the baseline: no separate key to leak past a wipe', async () => {
    await saveSyncBaseline({ version: 2, sha: SHA, generation: null, pendingStampSha: null });
    await savePendingStampSha(OTHER);
    expect([...keychain.keys()].filter((k) => k.startsWith('nk.sync'))).toEqual(['nk.sync_baseline']);
    expect((await loadSyncBaseline())?.pendingStampSha).toBe(OTHER);
    await wipeAllSecrets();
    expect(await loadSyncBaseline()).toBeNull();
  });

  it('keeps the pairing marker when the connector server is unchanged', async () => {
    await saveConnectorPairedAt(new Date('2026-09-19T00:00:00.000Z'));
    await saveConnectorServerUrl(DEFAULT_CONNECTOR_SERVER_URL);
    expect(await loadConnectorPairedAt()).toBe('2026-09-19T00:00:00.000Z');
    await saveConnectorServerUrl(DEFAULT_CONNECTOR_SERVER_URL);
    expect(await loadConnectorPairedAt()).toBe('2026-09-19T00:00:00.000Z');
  });

  it('drops the pairing marker when the connector server changes, and on a wipe', async () => {
    await saveConnectorPairedAt();
    await saveConnectorServerUrl('https://connector.example.test');
    expect(await loadConnectorPairedAt()).toBeNull();

    await saveConnectorPairedAt();
    await wipeAllSecrets();
    expect(await loadConnectorPairedAt()).toBeNull();
  });
});

describe('deleting hosted data (ADR 0107)', () => {
  it('remembers the servers this phone moved away from, and never NorthKeep\'s own', async () => {
    await saveSyncServerUrl('https://mine.example');
    await saveSyncServerUrl('https://sync.northkeep.ai');
    await saveSyncServerUrl('https://northkeep-sync-server.vercel.app');
    await saveConnectorServerUrl('https://cloud.example');
    await saveConnectorServerUrl(DEFAULT_CONNECTOR_SERVER_URL);
    expect((await loadHostedRecord()).moved_from).toEqual([
      { service: 'sync', url: 'https://mine.example' },
      { service: 'cloud', url: 'https://cloud.example' },
    ]);
  });

  it('turning off clears every server setting and keeps the record; a wipe clears both', async () => {
    await saveSyncServerUrl('https://mine.example');
    await saveConnectorServerUrl('https://cloud.example');
    await saveConnectorPairedAt();
    await saveSyncBaseline({ version: 2, sha: SHA, generation: 1, pendingStampSha: null });
    await saveHostedRecord({ moved_from: [], closed: [{ service: 'sync', url: 'https://mine.example', closed_at: '2026-12-14T19:10:00Z', deleted_at: null }] });
    await clearServerSettings(['cloud']);
    expect(await loadConnectorServerUrl()).toBeNull();
    expect(await loadSyncServerUrl()).toBe('https://mine.example');
    await clearServerSettings(['sync']);
    expect([...keychain.keys()]).toEqual(['nk.hosted_record']);
    expect(await loadSyncServerUrl()).toBeNull();
    expect(await loadConnectorServerUrl()).toBeNull();
    expect((await loadHostedRecord()).closed).toHaveLength(1);
    await wipeAllSecrets();
    expect(keychain.size).toBe(0);
  });
});

describe('folders a new online copy is still missing (ADR 0116)', () => {
  it('is remembered until they are sent, and goes with a wipe or a change of server', async () => {
    expect(await loadFoldersUnsent()).toBe(false);
    await saveFoldersUnsent(true);
    expect(await loadFoldersUnsent()).toBe(true);
    await saveFoldersUnsent(false);
    expect(await loadFoldersUnsent()).toBe(false);
    await saveFoldersUnsent(true);
    await wipeAllSecrets();
    expect(await loadFoldersUnsent()).toBe(false);
    await saveFoldersUnsent(true);
    await saveConnectorServerUrl('https://other.example');
    expect(await loadFoldersUnsent()).toBe(false);
  });
});
