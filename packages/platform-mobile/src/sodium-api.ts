export interface SodiumApi {
  /** BLAKE2b with explicit output length; key omitted/null = unkeyed. */
  crypto_generichash(hashLength: number, message: Uint8Array, key?: Uint8Array | null): Uint8Array;
  randombytes_buf(length: number): Uint8Array;
  crypto_box_keypair?(): { publicKey: Uint8Array; privateKey: Uint8Array };
  crypto_scalarmult?(n: Uint8Array, p: Uint8Array): Uint8Array;
  crypto_sign_keypair?(): { publicKey: Uint8Array; privateKey: Uint8Array };
  crypto_sign_detached?(message: Uint8Array, privateKey: Uint8Array): Uint8Array;
  crypto_sign_verify_detached?(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean;
}
