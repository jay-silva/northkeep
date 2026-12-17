import type { CryptoProvider } from '@northkeep/core';
import { AEAD_OVERHEAD, NONCE_BYTES } from '@northkeep/core';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { type Argon2idFn, pwhashViaArgon2id } from './argon2.js';
import type { SodiumApi } from './sodium-api.js';

function asBuffer(x: Uint8Array): Buffer {
  return Buffer.isBuffer(x) ? x : Buffer.from(x.buffer, x.byteOffset, x.byteLength);
}

export interface MobileCryptoDeps {
  sodium: SodiumApi;
  argon2id: Argon2idFn;
}

export function createMobileCryptoProvider({ sodium, argon2id }: MobileCryptoDeps): CryptoProvider {
  const probe = xchacha20poly1305(new Uint8Array(32), new Uint8Array(NONCE_BYTES), new Uint8Array(0)).encrypt(
    new Uint8Array(0),
  );
  if (probe.length !== AEAD_OVERHEAD) {
    throw new Error(
      `@northkeep/platform-mobile: AEAD overhead ${probe.length} does not match core ` +
        `AEAD_OVERHEAD=${AEAD_OVERHEAD}; refusing to run.`,
    );
  }
  return {
    pwhash(passphrase, salt, opslimit, memlimit) {
      return asBuffer(pwhashViaArgon2id(argon2id, passphrase, salt, opslimit, memlimit));
    },

    generichash(message, key) {
      try {
        return asBuffer(
          key === undefined
            ? sodium.crypto_generichash(32, new Uint8Array(message))
            : sodium.crypto_generichash(32, new Uint8Array(message), new Uint8Array(key)),
        );
      } catch (err) {
        throw new Error(`generichash: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    generichashSecure(message, key) {
      try {
        return asBuffer(sodium.crypto_generichash(32, new Uint8Array(message), new Uint8Array(key)));
      } catch (err) {
        throw new Error(`generichashSecure: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    aeadEncrypt(plaintext, aad, nonce, key) {
      return asBuffer(xchacha20poly1305(key, nonce, aad).encrypt(plaintext));
    },

    aeadDecrypt(ciphertext, aad, nonce, key) {
      return asBuffer(xchacha20poly1305(key, nonce, aad).decrypt(ciphertext));
    },

    randomBytes(length) {
      return asBuffer(sodium.randombytes_buf(length));
    },

    secureZero(target) {
      target.fill(0);
    },

    x25519Keypair() {
      if (!sodium.crypto_box_keypair) {
        throw new Error('X25519 keypair requires native JSI or approved mobile curves support (ADR 0103).');
      }
      const kp = sodium.crypto_box_keypair();
      return { publicKey: asBuffer(kp.publicKey), secretKey: asBuffer(kp.privateKey) };
    },

    x25519Scalarmult(secretKey, publicKey) {
      if (!sodium.crypto_scalarmult) {
        throw new Error('X25519 scalarmult requires native JSI or approved mobile curves support (ADR 0103).');
      }
      return asBuffer(sodium.crypto_scalarmult(new Uint8Array(secretKey), new Uint8Array(publicKey)));
    },

    ed25519Keypair() {
      if (!sodium.crypto_sign_keypair) {
        throw new Error('Ed25519 keypair requires native JSI or approved mobile curves support (ADR 0103).');
      }
      const kp = sodium.crypto_sign_keypair();
      return { publicKey: asBuffer(kp.publicKey), secretKey: asBuffer(kp.privateKey) };
    },

    ed25519Sign(message, secretKey) {
      if (!sodium.crypto_sign_detached) {
        throw new Error('Ed25519 signing requires native JSI or approved mobile curves support (ADR 0103).');
      }
      return asBuffer(sodium.crypto_sign_detached(new Uint8Array(message), new Uint8Array(secretKey)));
    },

    ed25519Verify(signature, message, publicKey) {
      if (!sodium.crypto_sign_verify_detached) {
        throw new Error('Ed25519 verification requires native JSI or approved mobile curves support (ADR 0103).');
      }
      return sodium.crypto_sign_verify_detached(
        new Uint8Array(signature),
        new Uint8Array(message),
        new Uint8Array(publicKey),
      );
    },
  };
}
