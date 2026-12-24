import sodium from 'react-native-libsodium';
import type { CryptoProvider } from '@northkeep/core';
import { assertArgon2idMatches, createSodiumArgon2id } from './argon2.js';
import { createMobileCryptoProvider } from './crypto.js';

/** react-native-libsodium keeps libsodium-wrappers' ready promise for API
 * compatibility (it resolves immediately — JSI loads synchronously). Await it
 * once at app startup before constructing the platform. */
export async function mobileCryptoReady(): Promise<void> {
  await sodium.ready;
  assertArgon2idMatches(createSodiumArgon2id(sodium));
}

export function mobileCryptoProvider(): CryptoProvider {
  return createMobileCryptoProvider({
    sodium,
    argon2id: createSodiumArgon2id(sodium),
  });
}
