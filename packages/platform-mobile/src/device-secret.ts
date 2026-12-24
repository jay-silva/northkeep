import * as SecureStore from 'expo-secure-store';
import { parseDeviceSecretHex } from './device-secret-format.js';

const DEVICE_SECRET_KEY = 'northkeep.device-secret';

const SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

/** Store the hex secret scanned from the desktop QR. Validates before storing. */
export async function storeDeviceSecret(hex: string): Promise<void> {
  parseDeviceSecretHex(hex);
  await SecureStore.setItemAsync(DEVICE_SECRET_KEY, hex.trim(), SECURE_STORE_OPTIONS);
}

/** The 32-byte device secret, or null if this device was never linked. */
export async function loadDeviceSecret(): Promise<Buffer | null> {
  const hex = await SecureStore.getItemAsync(DEVICE_SECRET_KEY, SECURE_STORE_OPTIONS);
  if (hex === null) return null;
  return parseDeviceSecretHex(hex);
}

export async function deleteDeviceSecret(): Promise<void> {
  await SecureStore.deleteItemAsync(DEVICE_SECRET_KEY, SECURE_STORE_OPTIONS);
}
