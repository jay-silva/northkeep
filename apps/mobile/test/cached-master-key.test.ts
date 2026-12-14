import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The Expo module is faked because it is native; the module under test is not. */
const keychain = new Map<string, string>();
const getItemAsync = vi.fn(async (key: string) => keychain.get(key) ?? null);
const calls: string[] = [];

vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'when-unlocked-this-device-only',
  setItemAsync: async (key: string, value: string) => {
    calls.push(`set ${key}`);
    keychain.set(key, value);
  },
  getItemAsync,
  deleteItemAsync: async (key: string) => {
    calls.push(`delete ${key}`);
    keychain.delete(key);
  },
}));

const { cacheMasterKeyHex, readCachedMasterKeyHex, biometricUnlockEnabled } = await import(
  '../src/lib/secure-store.js'
);
const KEY = 'nk.cached_master_key_hex';

beforeEach(() => {
  keychain.clear();
  calls.length = 0;
  getItemAsync.mockClear();
});

describe('the saved Face ID key', () => {
  it('reads back what was saved', async () => {
    await cacheMasterKeyHex('ab'.repeat(32));
    expect(await readCachedMasterKeyHex()).toEqual({ status: 'ok', hex: 'ab'.repeat(32) });
    expect(await biometricUnlockEnabled()).toBe(true);
  });

  it('says the key is gone when iOS dropped it', async () => {
    await cacheMasterKeyHex('ab'.repeat(32));
    keychain.delete(KEY);
    expect(await readCachedMasterKeyHex()).toEqual({ status: 'gone' });
  });

  it('keeps the key when the person cancels', async () => {
    await cacheMasterKeyHex('ab'.repeat(32));
    getItemAsync.mockRejectedValueOnce(new Error('User canceled the authentication'));
    expect(await readCachedMasterKeyHex()).toEqual({ status: 'refused' });
    expect(keychain.has(KEY)).toBe(true);
  });

  it('clears the old slot before saving, so a dropped key cannot block a new one', async () => {
    await cacheMasterKeyHex('cd'.repeat(32));
    expect(calls.slice(0, 2)).toEqual([`delete ${KEY}`, `set ${KEY}`]);
  });
});
