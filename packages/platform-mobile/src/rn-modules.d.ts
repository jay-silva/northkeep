declare module 'react-native-libsodium' {
  const sodium: {
    ready: Promise<void>;
    crypto_generichash(
      hashLength: number,
      message: Uint8Array,
      key?: Uint8Array | null,
    ): Uint8Array;
    crypto_aead_xchacha20poly1305_ietf_encrypt(
      message: Uint8Array,
      additionalData: Uint8Array | null,
      secretNonce: null,
      publicNonce: Uint8Array,
      key: Uint8Array,
    ): Uint8Array;
    crypto_aead_xchacha20poly1305_ietf_decrypt(
      secretNonce: null,
      ciphertext: Uint8Array,
      additionalData: Uint8Array | null,
      publicNonce: Uint8Array,
      key: Uint8Array,
    ): Uint8Array;
    randombytes_buf(length: number): Uint8Array;
    crypto_pwhash(
      keyLength: number,
      password: Uint8Array,
      salt: Uint8Array,
      opsLimit: number,
      memLimit: number,
      algorithm: number,
    ): Uint8Array;
    crypto_aead_xchacha20poly1305_ietf_ABYTES: number;
    crypto_aead_xchacha20poly1305_ietf_NPUBBYTES: number;
  };
  export default sodium;
}

declare module 'react-native-quick-crypto' {
  export function argon2Sync(
    algorithm: 'argon2d' | 'argon2i' | 'argon2id',
    parameters: {
      message: Uint8Array;
      nonce: Uint8Array;
      parallelism: number;
      tagLength: number;
      memory: number;
      passes: number;
    },
  ): Uint8Array;
}

declare module 'expo-sqlite' {
  export interface SQLiteRunResult {
    changes: number;
    lastInsertRowId: number;
  }
  export interface SQLiteExecuteSyncResult<T> extends SQLiteRunResult {
    getAllSync(): T[];
    getFirstSync(): T | null;
  }
  export interface SQLiteStatement {
    executeSync<T>(...params: unknown[]): SQLiteExecuteSyncResult<T>;
    finalizeSync(): void;
  }
  export interface SQLiteDatabase {
    prepareSync(sql: string): SQLiteStatement;
    execSync(sql: string): void;
    withTransactionSync(fn: () => void): void;
    closeSync(): void;
    serializeSync(schemaName?: string): Uint8Array;
  }
  export function openDatabaseSync(name: string, options?: unknown): SQLiteDatabase;
  export function deserializeDatabaseSync(data: Uint8Array, options?: unknown): SQLiteDatabase;
}

declare module 'expo-file-system' {
  export class File {
    constructor(...uris: Array<string | File | Directory>);
    readonly exists: boolean;
    readonly uri: string;
    bytes(): Promise<Uint8Array>;
    bytesSync(): Uint8Array;
    write(content: Uint8Array | string): void;
    create(options?: { intermediates?: boolean; overwrite?: boolean }): void;
    copy(destination: File): Promise<void>;
    copySync(destination: File): void;
    move(destination: File): Promise<void>;
    moveSync(destination: File): void;
    delete(): void;
  }
  export class Directory {
    constructor(...uris: Array<string | File | Directory>);
    readonly exists: boolean;
    readonly uri: string;
    create(options?: { intermediates?: boolean }): void;
  }
  export const Paths: {
    readonly document: Directory;
    readonly cache: Directory;
  };
}

declare module 'expo-secure-store' {
  export interface SecureStoreOptions {
    keychainAccessible?: number;
    keychainService?: string;
    requireAuthentication?: boolean;
  }
  export const WHEN_UNLOCKED_THIS_DEVICE_ONLY: number;
  export function getItemAsync(key: string, options?: SecureStoreOptions): Promise<string | null>;
  export function setItemAsync(
    key: string,
    value: string,
    options?: SecureStoreOptions,
  ): Promise<void>;
  export function deleteItemAsync(key: string, options?: SecureStoreOptions): Promise<void>;
}

declare module '@react-native-ai/apple' {
  export interface AppleLanguageModel {
    readonly provider?: string;
  }
  export const apple: {
    (): AppleLanguageModel;
    isAvailable(): boolean;
  };
}

declare module 'ai' {
  export function generateText(options: {
    model: unknown;
    messages?: unknown;
    prompt?: string;
    abortSignal?: AbortSignal;
    maxOutputTokens?: number;
  }): Promise<{ text: string }>;
  export function streamText(options: {
    model: unknown;
    messages?: unknown;
    prompt?: string;
    abortSignal?: AbortSignal;
    maxOutputTokens?: number;
  }): { textStream: AsyncIterable<string> };
  export function generateObject(options: {
    model: unknown;
    schema: unknown;
    prompt?: string;
    messages?: unknown;
  }): Promise<{ object: unknown }>;
  export function jsonSchema(schema: Record<string, unknown>): unknown;
}
