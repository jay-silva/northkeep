import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, ensureDeviceSecret } from '@northkeep/core';
import { parseLinkUrl } from '../../mobile/src/lib/link-url.js';
import { handleApi } from '../src/api.js';
import { buildDeviceLinkUrl, encodeDeviceLinkQr, encodeQrMatrix } from '../src/qr.js';
import { UiSession } from '../src/session.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const indexHtml = fs.readFileSync(path.resolve(testDir, '..', 'static', 'index.html'), 'utf8');

function expectFinder(modules: string, size: number, top: number, left: number): void {
  const expected = [
    '1111111',
    '1000001',
    '1011101',
    '1011101',
    '1011101',
    '1000001',
    '1111111',
  ];
  for (let dr = 0; dr < 7; dr += 1) {
    for (let dc = 0; dc < 7; dc += 1) {
      expect(modules[(top + dr) * size + (left + dc)]).toBe(expected[dr]![dc]);
    }
  }
}

function decodeBchFormat(bits: number): { error: number; ecLevelBits: number; maskId: number } {
  const unmasked = bits ^ 0x5412;
  let rem = unmasked;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  const data = unmasked >>> 10;
  return {
    error: rem,
    ecLevelBits: (data >>> 3) & 0x3,
    maskId: data & 0x7,
  };
}

// Independent ISO/IEC 18004 V5-M decoder (reads matrix -> unmasks -> de-interleaves
// -> checks GF(256) RS syndromes === 0 -> extracts byte-mode UTF-8 payload).
function decodeV5MMatrix(modules: string): string {
  const size = 37;
  const at = (r: number, c: number): number => Number(modules[r * size + c]);

  let copy1 = 0;
  for (let i = 0; i <= 5; i += 1) copy1 = (copy1 << 1) | at(8, i);
  copy1 = (copy1 << 1) | at(8, 7);
  copy1 = (copy1 << 1) | at(8, 8);
  copy1 = (copy1 << 1) | at(7, 8);
  for (let i = 5; i >= 0; i -= 1) copy1 = (copy1 << 1) | at(i, 8);

  let copy2 = 0;
  for (let i = 0; i < 7; i += 1) copy2 = (copy2 << 1) | at(size - 1 - i, 8);
  for (let i = 0; i < 8; i += 1) copy2 = (copy2 << 1) | at(8, size - 8 + i);
  expect(copy1).toBe(copy2);

  const fmt = decodeBchFormat(copy1);
  expect(fmt.error).toBe(0);
  expect(fmt.ecLevelBits).toBe(0b00);

  const isFunction = (r: number, c: number): boolean => {
    if (r <= 8 && c <= 8) return true;
    if (r <= 8 && c >= size - 8) return true;
    if (r >= size - 8 && c <= 8) return true;
    if (r === 6 || c === 6) return true;
    if (r >= 28 && r <= 32 && c >= 28 && c <= 32) return true;
    return false;
  };
  const maskBit = (maskId: number, r: number, c: number): number => {
    switch (maskId) {
      case 0: return (r + c) % 2 === 0 ? 1 : 0;
      case 1: return r % 2 === 0 ? 1 : 0;
      case 2: return c % 3 === 0 ? 1 : 0;
      case 3: return (r + c) % 3 === 0 ? 1 : 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0 ? 1 : 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0 ? 1 : 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0 ? 1 : 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0 ? 1 : 0;
      default: return 0;
    }
  };

  const bits: number[] = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx;
        if (isFunction(r, c)) continue;
        bits.push(at(r, c) ^ maskBit(fmt.maskId, r, c));
      }
    }
    upward = !upward;
  }

  // V5-M has 134 codewords = 2 blocks of 43 data + 24 EC.
  const codewords = new Uint8Array(134);
  for (let i = 0; i < 134; i += 1) {
    let b = 0;
    for (let k = 0; k < 8; k += 1) b = (b << 1) | bits[i * 8 + k]!;
    codewords[i] = b;
  }

  const blk1 = new Uint8Array(67);
  const blk2 = new Uint8Array(67);
  for (let i = 0; i < 43; i += 1) {
    blk1[i] = codewords[i * 2]!;
    blk2[i] = codewords[i * 2 + 1]!;
  }
  for (let i = 0; i < 24; i += 1) {
    blk1[43 + i] = codewords[86 + i * 2]!;
    blk2[43 + i] = codewords[86 + i * 2 + 1]!;
  }

  // Check GF(256) RS syndromes S(alpha^j) === 0 for j = 0..23 on both blocks.
  const gfExp = new Uint8Array(512);
  const gfLog = new Uint8Array(256);
  for (let i = 0, x = 1; i < 255; i += 1) {
    gfExp[i] = x;
    gfLog[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) gfExp[i] = gfExp[i - 255]!;
  const gfMul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : gfExp[gfLog[a]! + gfLog[b]!]!);
  for (const block of [blk1, blk2]) {
    for (let j = 0; j < 24; j += 1) {
      let acc = 0;
      const root = gfExp[j]!;
      for (const byte of block) acc = gfMul(acc, root) ^ byte;
      expect(acc).toBe(0);
    }
  }

  const dataBytes = Buffer.concat([Buffer.from(blk1.subarray(0, 43)), Buffer.from(blk2.subarray(0, 43))]);
  const mode = dataBytes[0]! >>> 4;
  expect(mode).toBe(0b0100); // Byte mode
  const len = ((dataBytes[0]! & 0x0f) << 4) | (dataBytes[1]! >>> 4);
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = ((dataBytes[1 + i]! & 0x0f) << 4) | (dataBytes[2 + i]! >>> 4);
  }
  return out.toString('utf8');
}

describe('ADR 0024 pure-TypeScript QR encoder', () => {
  it('round-trips 50 random 32-byte device secrets through mobile parseLinkUrl', () => {
    for (let i = 0; i < 50; i += 1) {
      const secret = randomBytes(32);
      const url = buildDeviceLinkUrl(secret);
      expect(url.startsWith('northkeep://link/v1?ds=')).toBe(true);
      expect(url.length).toBe(66);
      expect(parseLinkUrl(url)).toBe(secret.toString('hex'));
    }
  });

  it('rejects secrets whose length is not 32 bytes', () => {
    expect(() => buildDeviceLinkUrl(Buffer.alloc(31))).toThrow(/32 bytes/);
    expect(() => buildDeviceLinkUrl(Buffer.alloc(33))).toThrow(/32 bytes/);
    expect(() => encodeDeviceLinkQr(Buffer.alloc(16))).toThrow(/32 bytes/);
  });

  it('produces valid ISO/IEC 18004 Version 5-M matrix for device-link URLs', () => {
    const secret = Buffer.from('0123456789abcdef'.repeat(4), 'hex');
    const qr = encodeDeviceLinkQr(secret);
    expect(qr.version).toBe(5);
    expect(qr.size).toBe(37);
    expect(qr.modules).toMatch(/^[01]{1369}$/);

    // Three 7x7 finder patterns + white separators + dark module + alignment pattern (30,30).
    expectFinder(qr.modules, 37, 0, 0);
    expectFinder(qr.modules, 37, 0, 30);
    expectFinder(qr.modules, 37, 30, 0);
    expect(qr.modules[29 * 37 + 8]).toBe('1'); // dark module (4*5 + 9, 8)
    for (let i = 0; i < 8; i += 1) {
      expect(qr.modules[7 * 37 + i]).toBe('0');
      expect(qr.modules[i * 37 + 7]).toBe('0');
    }
    // Timing pattern alternates starting at col 8 = dark.
    for (let i = 8; i < 29; i += 1) {
      expect(qr.modules[6 * 37 + i]).toBe(i % 2 === 0 ? '1' : '0');
      expect(qr.modules[i * 37 + 6]).toBe(i % 2 === 0 ? '1' : '0');
    }
    // Center of V5 alignment pattern at (30, 30) is dark surrounded by 0 ring.
    expect(qr.modules[30 * 37 + 30]).toBe('1');
    expect(qr.modules[29 * 37 + 30]).toBe('0');

    // Read Format Info Copy 1 and verify BCH syndrome === 0 and EC Level M (0b00).
    let copy1 = 0;
    for (let i = 0; i <= 5; i += 1) copy1 = (copy1 << 1) | Number(qr.modules[8 * 37 + i]);
    copy1 = (copy1 << 1) | Number(qr.modules[8 * 37 + 7]);
    copy1 = (copy1 << 1) | Number(qr.modules[8 * 37 + 8]);
    copy1 = (copy1 << 1) | Number(qr.modules[7 * 37 + 8]);
    for (let i = 5; i >= 0; i -= 1) copy1 = (copy1 << 1) | Number(qr.modules[i * 37 + 8]);

    const fmt = decodeBchFormat(copy1);
    expect(fmt.error).toBe(0);
    expect(fmt.ecLevelBits).toBe(0b00); // Level M
    expect(fmt.maskId).toBeGreaterThanOrEqual(0);
    expect(fmt.maskId).toBeLessThanOrEqual(7);
  });

  it('round-trips random Version 5-M QR grids back to exact device secret via ISO 18004 decoding + parseLinkUrl', () => {
    for (let i = 0; i < 10; i += 1) {
      const secret = randomBytes(32);
      const qr = encodeDeviceLinkQr(secret);
      expect(qr.version).toBe(5);
      expect(qr.size).toBe(37);
      const decodedUrl = decodeV5MMatrix(qr.modules);
      expect(parseLinkUrl(decodedUrl)).toBe(secret.toString('hex'));
    }
  });

  it('supports smaller versions (V1..V4) as well as V5', () => {
    const small = encodeQrMatrix('hello');
    expect(small.version).toBe(1);
    expect(small.size).toBe(21);
    expect(small.modules).toMatch(/^[01]{441}$/);
  });
});

describe('POST /api/sync/link-device', () => {
  let tmpDir: string;
  let prevHome: string | undefined;
  let session: UiSession;
  let vaultPath: string;
  let secretHex: string;
  let secretB64Url: string;
  const pass = 'adr-0024-link-pass';

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-link-device-'));
    prevHome = process.env.NORTHKEEP_HOME;
    process.env.NORTHKEEP_HOME = tmpDir;
    const { secret } = ensureDeviceSecret();
    secretHex = secret.toString('hex');
    secretB64Url = secret.toString('base64url');
    vaultPath = path.join(tmpDir, 'vault.nkv');
    Vault.create({ path: vaultPath, passphrase: pass, deviceSecret: secret, kdf: KDF_INTERACTIVE }).close();
    session = new UiSession(vaultPath);
  });

  afterEach(() => {
    session?.autoSync.stop();
    session?.lock();
    if (prevHome === undefined) delete process.env.NORTHKEEP_HOME;
    else process.env.NORTHKEEP_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('refuses with 423 while locked even with the correct passphrase, without unlocking', async () => {
    const res = await handleApi(
      session,
      'POST',
      '/api/sync/link-device',
      new URLSearchParams(),
      Buffer.from(JSON.stringify({ passphrase: pass })),
    );
    expect(res.status).toBe(423);
    expect(session.isUnlocked()).toBe(false);
  });

  it('requires passphrase while unlocked and returns 401 on wrong passphrase', async () => {
    await session.unlock(pass);

    const missing = await handleApi(
      session,
      'POST',
      '/api/sync/link-device',
      new URLSearchParams(),
      Buffer.from(JSON.stringify({})),
    );
    expect(missing.status).toBe(400);

    const wrong = await handleApi(
      session,
      'POST',
      '/api/sync/link-device',
      new URLSearchParams(),
      Buffer.from(JSON.stringify({ passphrase: 'wrong-passphrase' })),
    );
    expect(wrong.status).toBe(401);
  });

  it('returns only QR dimensions, module string, and TTL while never returning raw secret or URL', async () => {
    await session.unlock(pass);

    const res = await handleApi(
      session,
      'POST',
      '/api/sync/link-device',
      new URLSearchParams(),
      Buffer.from(JSON.stringify({ passphrase: pass })),
    );
    expect(res.status).toBe(200);
    const body = res.body as { size: number; modules: string; expires_in_ms: number };
    expect(body.size).toBe(37);
    expect(body.modules).toMatch(/^[01]{1369}$/);
    expect(body.expires_in_ms).toBe(90_000);

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain(secretHex);
    expect(serialized).not.toContain(secretB64Url);
    expect(serialized).not.toContain('northkeep://');
    expect(session.isUnlocked()).toBe(true);
  });

  it('returns 400 when no vault file exists yet', async () => {
    fs.unlinkSync(vaultPath);
    const res = await handleApi(
      session,
      'POST',
      '/api/sync/link-device',
      new URLSearchParams(),
      Buffer.from(JSON.stringify({ passphrase: pass })),
    );
    expect(res.status).toBe(400);
  });
});

describe('ADR 0024 desktop Link mobile device UI', () => {
  it('wires the Sync card, modal, SVG renderer, visibility/lock cleanup, valid JS, and zero em/en dashes', () => {
    expect(indexHtml).toContain('id="syncLinkPhoneBtn"');
    expect(indexHtml).toContain('id="linkDeviceOverlay"');
    expect(indexHtml).toContain('id="linkDevicePassphrase"');
    expect(indexHtml).toContain('id="linkDeviceQrBox"');
    expect(indexHtml).toContain('/api/sync/link-device');
    expect(indexHtml).toContain('clearLinkDeviceQr');
    expect(indexHtml).toContain('Keep your screen private');

    const cardStart = indexHtml.indexOf('id="syncLinkPhoneCard"');
    const cardEnd = indexHtml.indexOf('</div>', cardStart);
    expect(indexHtml.slice(cardStart, cardEnd)).not.toMatch(/[—–]/);

    const modalStart = indexHtml.indexOf('id="linkDeviceOverlay"');
    const modalEnd = indexHtml.indexOf('<!-- First-run setup', modalStart);
    expect(indexHtml.slice(modalStart, modalEnd)).not.toMatch(/[—–]/);

    const scriptMatch = indexHtml.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).toBeTruthy();
    expect(() => new Function(scriptMatch![1]!)).not.toThrow();
  });
});
