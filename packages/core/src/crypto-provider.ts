export interface CryptoProvider {
  /**
   * Argon2id v1.3 (ALG_ARGON2ID13) password hash → 32 bytes. `opslimit` and
   * `memlimit` come from the vault header (bounds-checked before this is called).
   * The Node adapter returns guarded (sodium_malloc) memory; mobile returns a
   * plain buffer (hardening loss documented in ADR 0018).
   */
  pwhash(passphrase: Uint8Array, salt: Uint8Array, opslimit: number, memlimit: number): Buffer;

  /**
   * BLAKE2b-256 → 32 bytes. Keyed (key present) for the sync credentials; unkeyed
   * (key omitted) for the entry hash chain. Returns a PLAIN buffer: this runs in
   * the hash-chain hot loop where per-call guarded allocation would exhaust
   * RLIMIT_MEMLOCK. For the long-lived master key use generichashSecure instead.
   */
  generichash(message: Uint8Array, key?: Uint8Array): Buffer;

  /**
   * Keyed BLAKE2b-256 → 32 bytes, returned in GUARDED memory on Node (sodium_malloc:
   * mlock'd, guard-paged, swap-resistant) — for the master key, which is held for
   * the entire unlock session. Called once per unlock, not in the hash-chain loop,
   * so the mlock cost is bounded. Mobile returns a plain buffer (guarded-memory
   * loss documented in ADR 0018). Byte-identical output to generichash.
   */
  generichashSecure(message: Uint8Array, key: Uint8Array): Buffer;

  /** XChaCha20-Poly1305-IETF encrypt. Returns ciphertext = plaintext.length + 16. */
  aeadEncrypt(plaintext: Uint8Array, aad: Uint8Array, nonce: Uint8Array, key: Uint8Array): Buffer;

  /**
   * XChaCha20-Poly1305-IETF decrypt. Returns plaintext = ciphertext.length - 16.
   * MUST throw on authentication failure (wrong key/nonce/aad or tampered input);
   * core catches that and raises VaultAuthError.
   */
  aeadDecrypt(ciphertext: Uint8Array, aad: Uint8Array, nonce: Uint8Array, key: Uint8Array): Buffer;


  randomBytes(length: number): Buffer;


  secureZero(buf: Uint8Array): void;

  /** ADR 0103: X25519 keypair (32-byte publicKey, 32-byte secretKey) for Shared Brain key wrapping / SAS. */
  x25519Keypair?(): { publicKey: Buffer; secretKey: Buffer };

  /** ADR 0103: X25519 Diffie-Hellman shared secret (32 bytes). */
  x25519Scalarmult?(secretKey: Uint8Array, publicKey: Uint8Array): Buffer;

  /** ADR 0103: Ed25519 signing keypair (32-byte publicKey, 64-byte secretKey). */
  ed25519Keypair?(): { publicKey: Buffer; secretKey: Buffer };

  /** ADR 0103: Ed25519 detached signature (64 bytes). */
  ed25519Sign?(message: Uint8Array, secretKey: Uint8Array): Buffer;

  /** ADR 0103: Ed25519 detached signature verification. */
  ed25519Verify?(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean;
}
