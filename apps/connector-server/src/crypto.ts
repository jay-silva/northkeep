/**
 * Encryption-at-rest for the connector store (ADR 0020).
 *
 * The claim this module makes true and falsifiable: "the connector database
 * holds only ciphertext, and the server stores no decryption key." Every
 * shared-entry row is encrypted under a per-account 32-byte DEK; the DEK is
 * never stored raw — only WRAPPED under key-encryption keys (KEKs) derived from
 * credentials the server sees ONLY transiently on a request (the connector
 * token, a pairing code, an authorization code, an access/refresh token). The
 * DB holds credential HASHES (sha256) plus DEK wraps; neither yields a key.
 *
 * Invariant #3: libsodium primitives ONLY —
 *   - KEK derivation: TWO-step keyed BLAKE2b (crypto_generichash), mixing the
 *     request-presented credential AND a server-environment pepper held OUTSIDE
 *     the database. Per-credential-class domain labels keep the classes
 *     separated. Both inputs are required: the pepper closes the pairing-code
 *     brute-force (a pairing code is only ~40 bits, its sha256 is in the DB, so
 *     a DB-only thief could otherwise grind the code offline, derive its KEK,
 *     and unwrap the account DEK). With the pepper outside the DB, no KEK is
 *     derivable from DB state alone.
 *   - DEK wrapping: crypto_secretbox (XSalsa20-Poly1305), versioned "nkw1:".
 *   - Row encryption: XChaCha20-Poly1305 AEAD, versioned "nkc1:", with
 *     AAD = "nk-conn-row-v1" || accountHash. The AAD binds a ciphertext to its
 *     account (a cross-account ciphertext transplant fails to open) but
 *     deliberately EXCLUDES entry_id: /client/ack remaps a row's id as pure
 *     metadata and must never need the DEK.
 *
 * Dependency: libsodium-wrappers (pure-wasm, serverless-safe — sodium-native's
 * prebuilt addon does not load on Vercel functions). Lazy-initialized once.
 */

import sodiumLib from 'libsodium-wrappers';
import { parseLivingPageMeta, type LivingPageMeta } from './generated/living-page-doc.js';

// Per-credential-class KEK domain labels. Distinct labels mean a KEK derived
// from (say) a pairing code can never unwrap a wrap made for a token KEK.
export const KEK_LABEL_CONNECTOR_TOKEN = 'nk-conn-kek-conn-v1';
export const KEK_LABEL_PAIRING_CODE = 'nk-conn-kek-pair-v1';
export const KEK_LABEL_AUTH_CODE = 'nk-conn-kek-code-v1';
export const KEK_LABEL_TOKEN = 'nk-conn-kek-token-v1';

/** Versioned format prefixes: wrapped DEKs and encrypted rows. */
export const WRAP_PREFIX = 'nkw1';
export const ROW_PREFIX = 'nkc1';
/** ADR 0092: an answer record. Its own prefix and label, so a row and an answer cannot stand in for each other. */
export const ANSWER_PREFIX = 'nka1';

/** The server-environment KEK pepper must be at least this many bytes. */
export const KEK_PEPPER_MIN_BYTES = 32;
/**
 * ...and at most this many: it is used as a keyed-BLAKE2b key, whose max is 64
 * bytes (crypto_generichash_KEYBYTES_MAX). A longer pepper would pass the
 * startup floor check then throw inside every deriveKek at request time (a total
 * per-request outage). Reject it at parse so misconfig fails closed at boot.
 */
export const KEK_PEPPER_MAX_BYTES = 64;

/**
 * A fixed, DEV/TEST-ONLY pepper so InMemory storage (local dev and the test
 * suite) runs without any env config. It is deliberately non-secret and
 * obvious. The production guard in createConnectorServer REFUSES to run a real
 * (Neon) database with this — the hosted deploy must supply CONNECTOR_KEK_PEPPER.
 */
export const DEV_KEK_PEPPER: Uint8Array = new Uint8Array(KEK_PEPPER_MIN_BYTES).fill(0x6e); // 'n'

/**
 * Parse the base64 `CONNECTOR_KEK_PEPPER` env value to bytes, or null if unset.
 * Throws (a startup config error) if it is present but shorter than the floor.
 */
export function parseKekPepper(raw: string | undefined): Uint8Array | null {
  if (!raw) return null;
  const bytes = new Uint8Array(Buffer.from(raw, 'base64'));
  if (bytes.length < KEK_PEPPER_MIN_BYTES || bytes.length > KEK_PEPPER_MAX_BYTES) {
    throw new Error(
      `CONNECTOR_KEK_PEPPER must decode to between ${KEK_PEPPER_MIN_BYTES} and ${KEK_PEPPER_MAX_BYTES} bytes (base64). Got ${bytes.length}.`,
    );
  }
  return bytes;
}

/** AAD domain label for row encryption (concatenated with the accountHash). */
const ROW_AAD_LABEL = 'nk-conn-row-v1';
const ANSWER_AAD_LABEL = 'nk-conn-answer-v1';

const DEK_BYTES = 32;

/**
 * Typed failure for unwrap/decrypt: a wrap or row that does not open under the
 * presented credential chain. Callers map this to invalid_grant (OAuth) or
 * HTTP 409 reencrypt_required (client routes) — NEVER a 500 with internals.
 */
export class ConnectorCryptoError extends Error {
  readonly code = 'connector_crypto_failed';
  constructor(message: string) {
    super(message);
    this.name = 'ConnectorCryptoError';
  }
}

let sodiumReady: Promise<typeof sodiumLib> | null = null;

/** Lazy one-time wasm init; every exported function awaits this. */
async function sodium(): Promise<typeof sodiumLib> {
  if (!sodiumReady) sodiumReady = sodiumLib.ready.then(() => sodiumLib);
  return sodiumReady;
}

/**
 * Two-step KEK derivation, libsodium keyed BLAKE2b only:
 *   k1  = generichash(key = credential utf8 bytes, msg = domain label)
 *   KEK = generichash(key = pepper bytes,          msg = k1)
 * The KEK depends on BOTH the request-presented credential AND the
 * server-environment pepper. Neither alone yields it: a DB thief has the
 * credential HASHES (not the credentials) and never the pepper, so no KEK is
 * derivable from database state alone. This is what defends the low-entropy
 * pairing code (ADR 0020 crypto review). Step 1 stays byte-compatible with the
 * creds.ts pattern; step 2 folds in the pepper.
 */
export async function deriveKek(label: string, secret: string, pepper: Uint8Array): Promise<Uint8Array> {
  const s = await sodium();
  const k1 = s.crypto_generichash(DEK_BYTES, s.from_string(label), s.from_string(secret));
  return s.crypto_generichash(DEK_BYTES, k1, pepper);
}

/** Fresh random bytes (libsodium), e.g. a per-process key or a sentinel's filler. */
export async function randomBytesSodium(n: number): Promise<Uint8Array> {
  const s = await sodium();
  return s.randombytes_buf(n);
}

/** Keyed BLAKE2b (32 bytes) of a utf8 message, as hex. ADR 0061 bound client-secret values. */
export async function keyedHashHex(key: Uint8Array, message: string): Promise<string> {
  const s = await sodium();
  return Buffer.from(s.crypto_generichash(32, s.from_string(message), key)).toString('hex');
}

/** Constant-time equality (libsodium memcmp); false on a length mismatch. */
export async function constantTimeEqual(a: Uint8Array, b: Uint8Array): Promise<boolean> {
  if (a.length !== b.length || a.length === 0) return false;
  const s = await sodium();
  return s.memcmp(a, b);
}

/** A fresh random 32-byte per-account data-encryption key. */
export async function generateDek(): Promise<Uint8Array> {
  const s = await sodium();
  return s.randombytes_buf(DEK_BYTES);
}

/** Wrap a DEK under a KEK: "nkw1:<b64 nonce>:<b64 secretbox ct>". */
export async function wrapDek(dek: Uint8Array, kek: Uint8Array): Promise<string> {
  const s = await sodium();
  const nonce = s.randombytes_buf(s.crypto_secretbox_NONCEBYTES);
  const ct = s.crypto_secretbox_easy(dek, nonce, kek);
  return `${WRAP_PREFIX}:${b64(nonce)}:${b64(ct)}`;
}

/** Unwrap "nkw1:..." with a KEK. Throws ConnectorCryptoError on any failure. */
export async function unwrapDek(wrap: string, kek: Uint8Array): Promise<Uint8Array> {
  const s = await sodium();
  const parts = parseVersioned(wrap, WRAP_PREFIX);
  try {
    return s.crypto_secretbox_open_easy(parts.ct, parts.nonce, kek);
  } catch {
    throw new ConnectorCryptoError('DEK wrap does not open under this credential');
  }
}

/**
 * Unwrap under the current pepper, then, during a pepper rotation, the previous
 * one. `usedPrevious` tells the caller the wrap is still on the old pepper, so
 * long-lived state can be re-wrapped under the current one.
 */
export async function unwrapDekRotating(
  wrap: string,
  label: string,
  secret: string,
  pepper: Uint8Array,
  previousPepper: Uint8Array | null,
): Promise<{ dek: Uint8Array; usedPrevious: boolean }> {
  try {
    return { dek: await unwrapDek(wrap, await deriveKek(label, secret, pepper)), usedPrevious: false };
  } catch (err) {
    if (!previousPepper || !(err instanceof ConnectorCryptoError)) throw err;
    return { dek: await unwrapDek(wrap, await deriveKek(label, secret, previousPepper)), usedPrevious: true };
  }
}

/** The plaintext row envelope: what the AEAD protects for each shared entry. */
export interface RowPlain {
  type: string;
  content: string;
  /** ADR 0084 D6: the user confirmed this memory. Present only when true. */
  confirmed?: true;
  /** ADR 0084 D3: project paperwork search skips. Present only when true. */
  archive?: true;
  /** ADR 0085 D1: the connected app's self-reported name, tamed. Inside the ciphertext, never a column. */
  app?: string;
  /** ADR 0092: an app reported the user said this is right. Which app, and when. */
  chat?: { app: string; at: string };
  /** ADR 0101: Living Page metadata inside ciphertext only, never a clear column. */
  page?: LivingPageMeta;
}

/** Opaque per-page CAS tag: keyed BLAKE2b-256(dek, "page:" + pageKey), zero plaintext in storage. */
export async function computeDocTag(dek: Uint8Array, pageKey: string): Promise<string> {
  const s = await sodium();
  const tag = s.crypto_generichash(32, s.from_string(`page:${pageKey}`), dek);
  return s.to_hex(tag);
}

/** A pushed `chat` mark, or undefined for anything else. Kept short: it is a name and a date. */
export function chatMark(raw: unknown): { app: string; at: string } | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const { app, at } = raw as { app?: unknown; at?: unknown };
  if (typeof app !== 'string' || typeof at !== 'string' || app.length > 200 || at.length > 40) return undefined;
  return { app, at };
}

/**
 * Encrypt one shared-entry row under the account DEK:
 * "nkc1:<b64 nonce>:<b64 XChaCha20-Poly1305 ct>" over JSON {type, content},
 * AAD-bound to the account (NOT the entry id — ack's id-remap stays metadata-only).
 */
export async function encryptRow(
  row: { accountHash: string; type: string; content: string; confirmed?: boolean; archive?: boolean; app?: string; chat?: { app: string; at: string }; page?: LivingPageMeta },
  dek: Uint8Array,
): Promise<string> {
  const s = await sodium();
  const nonce = s.randombytes_buf(s.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const validPage = row.page !== undefined ? parseLivingPageMeta(row.page) : null;
  const plain: RowPlain = {
    type: row.type,
    content: row.content,
    ...(row.confirmed === true ? { confirmed: true as const } : {}),
    ...(row.archive === true ? { archive: true as const } : {}),
    ...(row.app ? { app: row.app } : {}),
    ...(row.chat ? { chat: { app: row.chat.app, at: row.chat.at } } : {}),
    ...(validPage ? { page: validPage } : {}),
  };
  const ct = s.crypto_aead_xchacha20poly1305_ietf_encrypt(
    s.from_string(JSON.stringify(plain)),
    rowAad(row.accountHash),
    null,
    nonce,
    dek,
  );
  return `${ROW_PREFIX}:${b64(nonce)}:${b64(ct)}`;
}

/** Decrypt a "nkc1:..." row for an account. Throws ConnectorCryptoError on failure. */
export async function decryptRow(stored: string, accountHash: string, dek: Uint8Array): Promise<RowPlain> {
  const s = await sodium();
  const parts = parseVersioned(stored, ROW_PREFIX);
  let plainBytes: Uint8Array;
  try {
    plainBytes = s.crypto_aead_xchacha20poly1305_ietf_decrypt(null, parts.ct, rowAad(accountHash), parts.nonce, dek);
  } catch {
    throw new ConnectorCryptoError('Row ciphertext does not open for this account/DEK');
  }
  try {
    const parsed = JSON.parse(s.to_string(plainBytes)) as RowPlain;
    if (typeof parsed.type !== 'string' || typeof parsed.content !== 'string') {
      throw new Error('bad envelope');
    }
    return {
      type: parsed.type,
      content: parsed.content,
      ...(parsed.confirmed === true ? { confirmed: true as const } : {}),
      ...(parsed.archive === true ? { archive: true as const } : {}),
      ...(typeof parsed.app === 'string' && parsed.app !== '' ? { app: parsed.app } : {}),
      ...(chatMark(parsed.chat) ? { chat: chatMark(parsed.chat)! } : {}),
      ...(parseLivingPageMeta(parsed.page) ? { page: parseLivingPageMeta(parsed.page)! } : {}),
    };
  } catch {
    throw new ConnectorCryptoError('Row envelope is not valid JSON {type, content}');
  }
}

/**
 * ADR 0092: seal one answer record (or the vault's set of answered pairs) under
 * the account DEK, as a row is, AAD-bound to the account under the answer label.
 */
export async function encryptAnswer(accountHash: string, plain: unknown, dek: Uint8Array): Promise<string> {
  const s = await sodium();
  const nonce = s.randombytes_buf(s.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ct = s.crypto_aead_xchacha20poly1305_ietf_encrypt(s.from_string(JSON.stringify(plain)), answerAad(accountHash), null, nonce, dek);
  return `${ANSWER_PREFIX}:${b64(nonce)}:${b64(ct)}`;
}

/** Open one sealed answer. Throws ConnectorCryptoError on failure; the caller checks the shape. */
export async function decryptAnswer(stored: string, accountHash: string, dek: Uint8Array): Promise<unknown> {
  const s = await sodium();
  const parts = parseVersioned(stored, ANSWER_PREFIX);
  let plainBytes: Uint8Array;
  try {
    plainBytes = s.crypto_aead_xchacha20poly1305_ietf_decrypt(null, parts.ct, answerAad(accountHash), parts.nonce, dek);
  } catch {
    throw new ConnectorCryptoError('Answer ciphertext does not open for this account/DEK');
  }
  try {
    return JSON.parse(s.to_string(plainBytes)) as unknown;
  } catch {
    throw new ConnectorCryptoError('Answer envelope is not valid JSON');
  }
}

/** BLAKE2b-256 in hex, as core's blake2bHex gives it (packages/core/src/crypto.ts). */
export async function blake2bHex(text: string): Promise<string> {
  const s = await sodium();
  return Buffer.from(s.crypto_generichash(32, s.from_string(text), null)).toString('hex');
}

function answerAad(accountHash: string): Uint8Array {
  return new Uint8Array(Buffer.concat([Buffer.from(ANSWER_AAD_LABEL, 'utf8'), Buffer.from(accountHash, 'utf8')]));
}

/** True iff a stored content string is an encrypted row (legacy plaintext detector). */
export function isEncryptedRow(stored: string): boolean {
  return stored.startsWith(`${ROW_PREFIX}:`);
}

function rowAad(accountHash: string): Uint8Array {
  const label = Buffer.from(ROW_AAD_LABEL, 'utf8');
  const acct = Buffer.from(accountHash, 'utf8');
  return new Uint8Array(Buffer.concat([label, acct]));
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function parseVersioned(value: string, prefix: string): { nonce: Uint8Array; ct: Uint8Array } {
  const parts = value.split(':');
  if (parts.length !== 3 || parts[0] !== prefix || !parts[1] || !parts[2]) {
    throw new ConnectorCryptoError(`Not a ${prefix} value`);
  }
  const nonce = new Uint8Array(Buffer.from(parts[1], 'base64'));
  const ct = new Uint8Array(Buffer.from(parts[2], 'base64'));
  if (nonce.length === 0 || ct.length === 0) throw new ConnectorCryptoError(`Malformed ${prefix} value`);
  return { nonce, ct };
}
