import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, string>();

vi.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 2,
  getItemAsync: async (key: string) => store.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    store.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    store.delete(key);
  },
}));

vi.mock('expo-local-authentication', () => ({}));

import { wipeAllSecrets, wipeConverseSecrets } from '../src/lib/secure-store.js';

describe('wipeConverseSecrets (ADR 0104 D4)', () => {
  beforeEach(() => {
    store.clear();
  });

  it('removes legacy nk.converse.* keys without touching sync or vault secrets', async () => {
    store.set('nk.converse.providers', JSON.stringify([{ id: 'p1' }, { id: 'p2' }]));
    store.set('nk.converse.selected', 'p1');
    store.set('nk.converse.key.p1', 'sk-secret-1');
    store.set('nk.converse.key.p2', 'sk-secret-2');
    store.set('northkeep.device_secret', 'keep-me');
    store.set('northkeep.sync_server_url', 'https://sync.northkeep.ai');

    await wipeConverseSecrets();

    expect(store.has('nk.converse.providers')).toBe(false);
    expect(store.has('nk.converse.selected')).toBe(false);
    expect(store.has('nk.converse.key.p1')).toBe(false);
    expect(store.has('nk.converse.key.p2')).toBe(false);
    expect(store.get('northkeep.device_secret')).toBe('keep-me');
    expect(store.get('northkeep.sync_server_url')).toBe('https://sync.northkeep.ai');
  });

  it('also clears nk.converse.* keys inside wipeAllSecrets', async () => {
    store.set('nk.converse.providers', JSON.stringify([{ id: 'p3' }]));
    store.set('nk.converse.key.p3', 'sk-secret-3');
    store.set('nk.converse.selected', 'p3');

    await wipeAllSecrets();

    expect(store.size).toBe(0);
  });
});
