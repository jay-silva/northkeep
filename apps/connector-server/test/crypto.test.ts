import { describe, expect, it } from 'vitest';
import {
  ConnectorCryptoError,
  KEK_LABEL_AUTH_CODE,
  KEK_LABEL_CONNECTOR_TOKEN,
  KEK_LABEL_PAIRING_CODE,
  KEK_LABEL_TOKEN,
  KEK_PEPPER_MIN_BYTES,
  decryptRow,
  deriveKek,
  encryptRow,
  generateDek,
  isEncryptedRow,
  parseKekPepper,
  unwrapDek,
  wrapDek,
} from '../src/crypto.js';


const ACCOUNT = 'a'.repeat(64);
const OTHER_ACCOUNT = 'b'.repeat(64);
const PEPPER_A = new Uint8Array(KEK_PEPPER_MIN_BYTES).fill(0x11);
const PEPPER_B = new Uint8Array(KEK_PEPPER_MIN_BYTES).fill(0x22);

describe('ADR 0020 crypto module', () => {
  it('wrap/unwrap round-trips a DEK under a credential-derived KEK', async () => {
    const dek = await generateDek();
    expect(dek).toHaveLength(32);
    const kek = await deriveKek(KEK_LABEL_CONNECTOR_TOKEN, 'the-connector-token', PEPPER_A);
    const wrap = await wrapDek(dek, kek);
    expect(await unwrapDek(wrap, kek)).toEqual(dek);
  });

  it('a wrap does NOT open under a wrong credential or a wrong domain label', async () => {
    const dek = await generateDek();
    const kek = await deriveKek(KEK_LABEL_TOKEN, 'refresh-token-plaintext', PEPPER_A);
    const wrap = await wrapDek(dek, kek);
    const wrongCred = await deriveKek(KEK_LABEL_TOKEN, 'a-different-token', PEPPER_A);
    await expect(unwrapDek(wrap, wrongCred)).rejects.toBeInstanceOf(ConnectorCryptoError);
    const wrongLabel = await deriveKek(KEK_LABEL_AUTH_CODE, 'refresh-token-plaintext', PEPPER_A);
    await expect(unwrapDek(wrap, wrongLabel)).rejects.toBeInstanceOf(ConnectorCryptoError);
  });

  it('KEK depends on the PEPPER: same credential + label, different pepper → wrap will not open', async () => {
    const dek = await generateDek();
    const kekA = await deriveKek(KEK_LABEL_PAIRING_CODE, 'ABCD2345', PEPPER_A);
    const kekB = await deriveKek(KEK_LABEL_PAIRING_CODE, 'ABCD2345', PEPPER_B);
    expect(Buffer.from(kekA).toString('hex')).not.toBe(Buffer.from(kekB).toString('hex'));
    const wrap = await wrapDek(dek, kekA);
    await expect(unwrapDek(wrap, kekB)).rejects.toBeInstanceOf(ConnectorCryptoError);
    expect(await unwrapDek(wrap, kekA)).toEqual(dek);
  });

  it('parseKekPepper: unset → null, too-short → throws, valid base64 → bytes', () => {
    expect(parseKekPepper(undefined)).toBeNull();
    expect(parseKekPepper('')).toBeNull();
    expect(() => parseKekPepper(Buffer.from('short').toString('base64'))).toThrow();
    const full = parseKekPepper(Buffer.alloc(KEK_PEPPER_MIN_BYTES, 7).toString('base64'));
    expect(full).toHaveLength(KEK_PEPPER_MIN_BYTES);
  });

  it('each credential class derives a DISTINCT KEK from the same secret', async () => {
    const secret = 'one-secret';
    const keks = await Promise.all(
      [KEK_LABEL_CONNECTOR_TOKEN, KEK_LABEL_PAIRING_CODE, KEK_LABEL_AUTH_CODE, KEK_LABEL_TOKEN].map((l) =>
        deriveKek(l, secret, PEPPER_A),
      ),
    );
    const hex = keks.map((k) => Buffer.from(k).toString('hex'));
    expect(new Set(hex).size).toBe(4);
  });

  it('encryptRow/decryptRow round-trips the {type, content} envelope', async () => {
    const dek = await generateDek();
    const stored = await encryptRow({ accountHash: ACCOUNT, type: 'semantic', content: 'the 0800 QA/QI review' }, dek);
    const plain = await decryptRow(stored, ACCOUNT, dek);
    expect(plain).toEqual({ type: 'semantic', content: 'the 0800 QA/QI review' });
    expect(stored).not.toContain('QA/QI');
    expect(stored).not.toContain('semantic');
  });

  it('a row does not decrypt under the wrong DEK', async () => {
    const stored = await encryptRow({ accountHash: ACCOUNT, type: 'fact', content: 'x' }, await generateDek());
    await expect(decryptRow(stored, ACCOUNT, await generateDek())).rejects.toBeInstanceOf(ConnectorCryptoError);
  });

  it('AAD binds the row to its account: a cross-account ciphertext transplant fails', async () => {
    const dek = await generateDek();
    const stored = await encryptRow({ accountHash: ACCOUNT, type: 'fact', content: 'x' }, dek);
    await expect(decryptRow(stored, OTHER_ACCOUNT, dek)).rejects.toBeInstanceOf(ConnectorCryptoError);
  });

  it('versioned formats: nkw1 wraps, nkc1 rows, and malformed values are typed errors', async () => {
    const dek = await generateDek();
    const kek = await deriveKek(KEK_LABEL_PAIRING_CODE, 'ABCD2345', PEPPER_A);
    const wrap = await wrapDek(dek, kek);
    expect(wrap).toMatch(/^nkw1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    const row = await encryptRow({ accountHash: ACCOUNT, type: 't', content: 'c' }, dek);
    expect(row).toMatch(/^nkc1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    await expect(unwrapDek('not-a-wrap', kek)).rejects.toBeInstanceOf(ConnectorCryptoError);
    await expect(unwrapDek(row, kek)).rejects.toBeInstanceOf(ConnectorCryptoError);
    await expect(decryptRow('nkc1:only-two-parts', ACCOUNT, dek)).rejects.toBeInstanceOf(ConnectorCryptoError);
  });

  it('isEncryptedRow detects legacy plaintext', async () => {
    const dek = await generateDek();
    expect(isEncryptedRow(await encryptRow({ accountHash: ACCOUNT, type: 't', content: 'c' }, dek))).toBe(true);
    expect(isEncryptedRow('The user chairs the Tuesday review.')).toBe(false);
    expect(isEncryptedRow('')).toBe(false);
    expect(isEncryptedRow('nkw1:abc:def')).toBe(false);
  });

  it('nonces are fresh: encrypting the same envelope twice yields different ciphertexts', async () => {
    const dek = await generateDek();
    const a = await encryptRow({ accountHash: ACCOUNT, type: 't', content: 'same' }, dek);
    const b = await encryptRow({ accountHash: ACCOUNT, type: 't', content: 'same' }, dek);
    expect(a).not.toBe(b);
    expect(await decryptRow(a, ACCOUNT, dek)).toEqual(await decryptRow(b, ACCOUNT, dek));
  });
});
