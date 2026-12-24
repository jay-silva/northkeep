import {
  AEAD_OVERHEAD,
  KDF_INTERACTIVE,
  KDF_MODERATE,
  NONCE_BYTES,
  SALT_BYTES,
  type Platform,
} from '@northkeep/core';
import { assertLibsodiumConstants, nodeCryptoProvider } from './crypto.js';
import { nodeSqliteDriver } from './sqlite.js';
import { nodeVaultStorage } from './storage.js';

export function nodePlatform(): Platform {
  assertLibsodiumConstants({
    SALT_BYTES,
    NONCE_BYTES,
    AEAD_OVERHEAD,
    KDF_MODERATE,
    KDF_INTERACTIVE,
  });
  return {
    crypto: nodeCryptoProvider(),
    sqlite: nodeSqliteDriver(),
    storage: nodeVaultStorage(),
  };
}
