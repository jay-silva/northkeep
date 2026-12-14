import { argon2id as nobleArgon2id } from '@noble/hashes/argon2.js';
import { SALT_BYTES } from '@northkeep/core';

/**
 * Argon2id for the mobile CryptoProvider: the pure layer between crypto_pwhash
 * semantics and a generic Argon2id call. The byte-exactness tests prove every
 * backend here equals sodium-native's crypto_pwhash(ALG_ARGON2ID13).
 */

/** RFC 9106-style parameters, matching node:crypto / quick-crypto argon2Sync. */
export interface Argon2idParams {
  message: Uint8Array;
  nonce: Uint8Array;
  parallelism: number;
  tagLength: number;
  /** Memory cost in KiB (m_cost). */
  memory: number;
  /** Iterations (t_cost). */
  passes: number;
}

export type Argon2idFn = (params: Argon2idParams) => Uint8Array;

/** The node:crypto / react-native-quick-crypto surface the wrapper consumes. */
export interface NodeStyleArgon2Module {
  argon2Sync(algorithm: 'argon2d' | 'argon2i' | 'argon2id', parameters: Argon2idParams): Uint8Array;
}

/**
 * Translate sodium crypto_pwhash(ALG_ARGON2ID13) inputs into generic Argon2id
 * parameters. This mapping is FIXED by libsodium's implementation and must
 * never change (vault-format invariant, byte-exact tested against sodium-native):
 *   t_cost      = opslimit
 *   m_cost KiB  = floor(memlimit / 1024)   (libsodium floors non-multiples)
 *   parallelism = 1                        (always, in libsodium's Argon2)
 *   version     = 0x13 (Argon2id v1.3 — the ALG_ARGON2ID13 in the name)
 *   tag length  = 32 (the vault KDF output; KEY_BYTES)
 */
export function argon2ParamsFromSodium(
  passphrase: Uint8Array,
  salt: Uint8Array,
  opslimit: number,
  memlimit: number,
): Argon2idParams {
  if (salt.length !== SALT_BYTES) {
    throw new Error(`pwhash salt must be ${SALT_BYTES} bytes, got ${salt.length}`);
  }
  // Same floors libsodium enforces (OPSLIMIT_MIN=1, MEMLIMIT_MIN=8192). Upper
  // bounds are the caller's job: core bounds-checks header params BEFORE the
  // provider is invoked (kdfParamsInBounds), exactly as on desktop.
  if (!Number.isInteger(opslimit) || opslimit < 1) {
    throw new Error(`pwhash opslimit must be an integer >= 1, got ${opslimit}`);
  }
  if (!Number.isInteger(memlimit) || memlimit < 8192) {
    throw new Error(`pwhash memlimit must be an integer >= 8192, got ${memlimit}`);
  }
  return {
    message: passphrase,
    nonce: salt,
    parallelism: 1,
    tagLength: 32,
    memory: Math.floor(memlimit / 1024),
    passes: opslimit,
  };
}

/** sodium-crypto_pwhash-compatible Argon2id: the mobile pwhash code path. */
export function pwhashViaArgon2id(
  argon2id: Argon2idFn,
  passphrase: Uint8Array,
  salt: Uint8Array,
  opslimit: number,
  memlimit: number,
): Uint8Array {
  const out = argon2id(argon2ParamsFromSodium(passphrase, salt, opslimit, memlimit));
  if (out.length !== 32) {
    throw new Error(`Argon2id backend returned ${out.length} bytes, expected 32`);
  }
  return out;
}

/**
 * Adapt a node:crypto-shaped module (react-native-quick-crypto on device,
 * node:crypto in the byte-exactness tests) to Argon2idFn. Kept as a factory so
 * the tests exercise the exact code path the device uses.
 */
export function createNodeCryptoArgon2id(mod: NodeStyleArgon2Module): Argon2idFn {
  return (params) => mod.argon2Sync('argon2id', params);
}

/** The crypto_pwhash surface of react-native-libsodium, shared with libsodium-wrappers. */
export interface SodiumPwhash {
  crypto_pwhash(
    keyLength: number,
    password: Uint8Array,
    salt: Uint8Array,
    opsLimit: number,
    memLimit: number,
    algorithm: number,
  ): Uint8Array;
}

/** libsodium's crypto_pwhash_ALG_ARGON2ID13. Literal: part of the vault format, never the library default. */
const ALG_ARGON2ID13 = 2;

/** Native Argon2id through react-native-libsodium: the device backend (ADR 0108). */
export function createSodiumArgon2id(sodium: SodiumPwhash): Argon2idFn {
  return (params) => {
    // libsodium has no parallelism argument; it is always 1.
    if (params.parallelism !== 1) throw new Error('Argon2id parallelism must be 1.');
    const memLimit = params.memory * 1024;
    // The binding reads this as a C int and would wrap silently.
    if (memLimit > 0x7fffffff) throw new Error('Argon2id memory limit is too large.');
    const message = new Uint8Array(params.message);
    try {
      return sodium.crypto_pwhash(
        params.tagLength,
        message,
        new Uint8Array(params.nonce),
        params.passes,
        memLimit,
        ALG_ARGON2ID13,
      );
    } finally {
      message.fill(0);
    }
  };
}

const CHECK_PASSPHRASE = new Uint8Array([110, 107]);
const CHECK_SALT = new Uint8Array(16).fill(7);
const CHECK_KEY = '5588a0a41ac0c14dcd4cde15a55b615fd39f4080154883bb09251fd0b4e00c38';

/** A wrong key would create a vault no other device can open, so refuse to start (ADR 0108). */
export function assertArgon2idMatches(argon2id: Argon2idFn): void {
  const out = pwhashViaArgon2id(argon2id, CHECK_PASSPHRASE, CHECK_SALT, 2, 64 * 1024);
  const hex = Array.from(out, (b) => b.toString(16).padStart(2, '0')).join('');
  if (hex !== CHECK_KEY) throw new Error('The vault key check failed at startup.');
}

/** Argon2id via @noble/hashes (pure JS): an independent implementation the tests compare against. */
export function createNobleArgon2id(): Argon2idFn {
  return (params) =>
    nobleArgon2id(params.message, params.nonce, {
      t: params.passes,
      m: params.memory,
      p: params.parallelism,
      dkLen: params.tagLength,
      version: 0x13,
    });
}
