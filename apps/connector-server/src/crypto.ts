
import sodiumLib from 'libsodium-wrappers';
import { parseLivingPageMeta, type LivingPageMeta } from './generated/living-page-doc.js';

export const KEK_LABEL_CONNECTOR_TOKEN = 'nk-conn-kek-conn-v1';
export const KEK_LABEL_PAIRING_CODE = 'nk-conn-kek-pair-v1';
export const KEK_LABEL_AUTH_CODE = 'nk-conn-kek-code-v1';
export const KEK_LABEL_TOKEN = 'nk-conn-kek-token-v1';

export const WRAP_PREFIX = 'nkw1';
export const ROW_PREFIX = 'nkc1';
export const ANSWER_PREFIX = 'nka1';

export const KEK_PEPPER_MIN_BYTES = 32;
/**
 * ...and at most this many: it is used as a keyed-BLAKE2b key, whose max is 64
 * bytes (crypto_generichash_KEYBYTES_MAX). A longer pepper would pass the
 * startup floor check then throw inside every deriveKek at request time (a total
 * per-request outage). Reject it at parse so misconfig fails closed at boot.
 */
export const KEK_PEPPER_MAX_BYTES = 64;

export const DEV_KEK_PEPPER: Uint8Array = new Uint8Array(KEK_PEPPER_MIN_BYTES).fill(0x6e);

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

const ROW_AAD_LABEL = 'nk-conn-row-v1';
const ANSWER_AAD_LABEL = 'nk-conn-answer-v1';

const DEK_BYTES = 32;

export class ConnectorCryptoError extends Error {
  readonly code = 'connector_crypto_failed';
  constructor(message: string) {
    super(message);
    this.name = 'ConnectorCryptoError';
  }
}

let sodiumReady: Promise<typeof sodiumLib> | null = null;

async function sodium(): Promise<typeof sodiumLib> {
  if (!sodiumReady) sodiumReady = sodiumLib.ready.then(() => sodiumLib);
  return sodiumReady;
}

export async function deriveKek(label: string, secret: string, pepper: Uint8Array): Promise<Uint8Array> {
  const s = await sodium();
  const k1 = s.crypto_generichash(DEK_BYTES, s.from_string(label), s.from_string(secret));
  return s.crypto_generichash(DEK_BYTES, k1, pepper);
}

export async function randomBytesSodium(n: number): Promise<Uint8Array> {
  const s = await sodium();
  return s.randombytes_buf(n);
}

export async function keyedHashHex(key: Uint8Array, message: string): Promise<string> {
  const s = await sodium();
  return Buffer.from(s.crypto_generichash(32, s.from_string(message), key)).toString('hex');
}

export async function constantTimeEqual(a: Uint8Array, b: Uint8Array): Promise<boolean> {
  if (a.length !== b.length || a.length === 0) return false;
  const s = await sodium();
  return s.memcmp(a, b);
}

export async function generateDek(): Promise<Uint8Array> {
  const s = await sodium();
  return s.randombytes_buf(DEK_BYTES);
}

export async function wrapDek(dek: Uint8Array, kek: Uint8Array): Promise<string> {
  const s = await sodium();
  const nonce = s.randombytes_buf(s.crypto_secretbox_NONCEBYTES);
  const ct = s.crypto_secretbox_easy(dek, nonce, kek);
  return `${WRAP_PREFIX}:${b64(nonce)}:${b64(ct)}`;
}

export async function unwrapDek(wrap: string, kek: Uint8Array): Promise<Uint8Array> {
  const s = await sodium();
  const parts = parseVersioned(wrap, WRAP_PREFIX);
  try {
    return s.crypto_secretbox_open_easy(parts.ct, parts.nonce, kek);
  } catch {
    throw new ConnectorCryptoError('DEK wrap does not open under this credential');
  }
}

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

export interface RowPlain {
  type: string;
  content: string;
  confirmed?: true;
  archive?: true;
  app?: string;
  chat?: { app: string; at: string };
  page?: LivingPageMeta;
}

export async function computeDocTag(dek: Uint8Array, pageKey: string): Promise<string> {
  const s = await sodium();
  const tag = s.crypto_generichash(32, s.from_string(`page:${pageKey}`), dek);
  return s.to_hex(tag);
}

export function chatMark(raw: unknown): { app: string; at: string } | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const { app, at } = raw as { app?: unknown; at?: unknown };
  if (typeof app !== 'string' || typeof at !== 'string' || app.length > 200 || at.length > 40) return undefined;
  return { app, at };
}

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

export async function encryptAnswer(accountHash: string, plain: unknown, dek: Uint8Array): Promise<string> {
  const s = await sodium();
  const nonce = s.randombytes_buf(s.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ct = s.crypto_aead_xchacha20poly1305_ietf_encrypt(s.from_string(JSON.stringify(plain)), answerAad(accountHash), null, nonce, dek);
  return `${ANSWER_PREFIX}:${b64(nonce)}:${b64(ct)}`;
}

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

export async function blake2bHex(text: string): Promise<string> {
  const s = await sodium();
  return Buffer.from(s.crypto_generichash(32, s.from_string(text), null)).toString('hex');
}

function answerAad(accountHash: string): Uint8Array {
  return new Uint8Array(Buffer.concat([Buffer.from(ANSWER_AAD_LABEL, 'utf8'), Buffer.from(accountHash, 'utf8')]));
}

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
