/**
 * Pure-TypeScript ISO/IEC 18004 QR encoder (byte mode, Error Correction Level M,
 * Versions 1..10) and offline mobile device-link payload builder (ADR 0024).
 *
 * Zero runtime dependencies: runs strictly offline in Node and emits only the
 * boolean module grid to the loopback web UI. Never logs or returns the URL.
 */

const LINK_PREFIX = 'northkeep://link/v1?ds=';
const DEVICE_SECRET_BYTES = 32;

export interface QrMatrix {
  version: number;
  size: number;
  /** Row-major string of `'1'` (dark) and `'0'` (light), length `size * size`. */
  modules: string;
}

interface VersionSpec {
  version: number;
  totalDataCodewords: number;
  ecPerBlock: number;
  blocks: Array<{ count: number; dataCodewords: number }>;
  alignment: number[];
}

// ISO/IEC 18004 Error Correction Level M, Versions 1..10 (up to 213 byte-mode bytes).
const LEVEL_M_SPECS: VersionSpec[] = [
  { version: 1, totalDataCodewords: 16, ecPerBlock: 10, blocks: [{ count: 1, dataCodewords: 16 }], alignment: [] },
  { version: 2, totalDataCodewords: 28, ecPerBlock: 16, blocks: [{ count: 1, dataCodewords: 28 }], alignment: [6, 18] },
  { version: 3, totalDataCodewords: 44, ecPerBlock: 26, blocks: [{ count: 1, dataCodewords: 44 }], alignment: [6, 22] },
  { version: 4, totalDataCodewords: 64, ecPerBlock: 18, blocks: [{ count: 2, dataCodewords: 32 }], alignment: [6, 26] },
  { version: 5, totalDataCodewords: 86, ecPerBlock: 24, blocks: [{ count: 2, dataCodewords: 43 }], alignment: [6, 30] },
  { version: 6, totalDataCodewords: 108, ecPerBlock: 16, blocks: [{ count: 4, dataCodewords: 27 }], alignment: [6, 34] },
  { version: 7, totalDataCodewords: 124, ecPerBlock: 18, blocks: [{ count: 4, dataCodewords: 31 }], alignment: [6, 22, 38] },
  {
    version: 8,
    totalDataCodewords: 154,
    ecPerBlock: 22,
    blocks: [
      { count: 2, dataCodewords: 38 },
      { count: 2, dataCodewords: 39 },
    ],
    alignment: [6, 24, 42],
  },
  {
    version: 9,
    totalDataCodewords: 182,
    ecPerBlock: 22,
    blocks: [
      { count: 3, dataCodewords: 36 },
      { count: 2, dataCodewords: 37 },
    ],
    alignment: [6, 26, 46],
  },
  {
    version: 10,
    totalDataCodewords: 216,
    ecPerBlock: 26,
    blocks: [
      { count: 4, dataCodewords: 43 },
      { count: 1, dataCodewords: 44 },
    ],
    alignment: [6, 28, 50],
  },
];

// GF(256) with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1).
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = (next[j] ?? 0) ^ poly[j]!;
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(poly[j]!, root);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const work = new Uint8Array(data.length + ecCount);
  work.set(data, 0);
  for (let i = 0; i < data.length; i += 1) {
    const factor = work[i]!;
    if (factor === 0) continue;
    for (let j = 0; j < gen.length; j += 1) {
      work[i + j] = (work[i + j] ?? 0) ^ gfMul(gen[j]!, factor);
    }
  }
  return work.slice(data.length);
}

/** Formats the ADR 0024 mobile link URL using unpadded URL-safe base64. */
export function buildDeviceLinkUrl(deviceSecret: Buffer): string {
  if (!Buffer.isBuffer(deviceSecret) || deviceSecret.length !== DEVICE_SECRET_BYTES) {
    throw new Error('Device secret must be exactly 32 bytes.');
  }
  return `${LINK_PREFIX}${deviceSecret.toString('base64url')}`;
}

/** Encodes the ADR 0024 device secret directly into an offline QR module grid. */
export function encodeDeviceLinkQr(deviceSecret: Buffer): QrMatrix {
  return encodeQrMatrix(buildDeviceLinkUrl(deviceSecret));
}

function selectSpec(byteLength: number): VersionSpec {
  for (const spec of LEVEL_M_SPECS) {
    const countBits = spec.version >= 10 ? 16 : 8;
    const neededBits = 4 + countBits + byteLength * 8;
    if (neededBits <= spec.totalDataCodewords * 8) return spec;
  }
  throw new Error('QR payload exceeds maximum capacity for Versions 1..10 (Level M).');
}

function buildDataCodewords(payload: Uint8Array, spec: VersionSpec): Uint8Array {
  const totalBits = spec.totalDataCodewords * 8;
  const bits: number[] = [];
  const pushBits = (val: number, width: number): void => {
    for (let i = width - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };
  // Mode indicator 0100 = Byte mode.
  pushBits(0b0100, 4);
  pushBits(payload.length, spec.version >= 10 ? 16 : 8);
  for (const b of payload) pushBits(b, 8);
  // Up to 4 terminator zero bits.
  const term = Math.min(4, totalBits - bits.length);
  for (let i = 0; i < term; i += 1) bits.push(0);
  // Pad to byte boundary.
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(spec.totalDataCodewords);
  for (let i = 0; i < bits.length / 8; i += 1) {
    let byte = 0;
    for (let b = 0; b < 8; b += 1) byte = (byte << 1) | bits[i * 8 + b]!;
    out[i] = byte;
  }
  let padIdx = 0;
  for (let i = bits.length / 8; i < spec.totalDataCodewords; i += 1) {
    out[i] = padIdx % 2 === 0 ? 0xec : 0x11;
    padIdx += 1;
  }
  return out;
}

function interleaveCodewords(data: Uint8Array, spec: VersionSpec): number[] {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (const group of spec.blocks) {
    for (let i = 0; i < group.count; i += 1) {
      const slice = data.subarray(offset, offset + group.dataCodewords);
      offset += group.dataCodewords;
      dataBlocks.push(slice);
      ecBlocks.push(rsRemainder(slice, spec.ecPerBlock));
    }
  }
  const bits: number[] = [];
  const pushByte = (b: number): void => {
    for (let bit = 7; bit >= 0; bit -= 1) bits.push((b >>> bit) & 1);
  };
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of dataBlocks) {
      if (i < blk.length) pushByte(blk[i]!);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const ec of ecBlocks) {
      pushByte(ec[i]!);
    }
  }
  return bits;
}

function buildFunctionGrid(size: number, spec: VersionSpec): {
  fnMask: Uint8Array;
  fnDark: Uint8Array;
} {
  const fnMask = new Uint8Array(size * size);
  const fnDark = new Uint8Array(size * size);
  const setFn = (r: number, c: number, dark: boolean): void => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    const idx = r * size + c;
    fnMask[idx] = 1;
    fnDark[idx] = dark ? 1 : 0;
  };

  // Three 7x7 finder patterns + 1-module white separators.
  const placeFinder = (top: number, left: number): void => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inFinder = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inFinder &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFn(r, c, dark);
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Alignment patterns (skip corners overlapping finder patterns).
  for (const rCenter of spec.alignment) {
    for (const cCenter of spec.alignment) {
      const overlapsTopLeft = rCenter <= 8 && cCenter <= 8;
      const overlapsTopRight = rCenter <= 8 && cCenter >= size - 8;
      const overlapsBottomLeft = rCenter >= size - 8 && cCenter <= 8;
      if (overlapsTopLeft || overlapsTopRight || overlapsBottomLeft) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFn(rCenter + dr, cCenter + dc, dist !== 1);
        }
      }
    }
  }

  // Timing patterns at row 6 and column 6.
  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0;
    if (!fnMask[6 * size + i]) setFn(6, i, dark);
    if (!fnMask[i * size + 6]) setFn(i, 6, dark);
  }

  // Reserve format info strips + fixed dark module at (size - 8, 8).
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) setFn(8, i, false);
    if (i !== 6) setFn(i, 8, false);
  }
  for (let i = 0; i < 8; i += 1) {
    setFn(8, size - 1 - i, false);
    if (i < 7) setFn(size - 1 - i, 8, false);
  }
  setFn(size - 8, 8, true);

  // Reserve and populate Golay(18,6) version info blocks for V7+.
  if (spec.version >= 7) {
    let v = spec.version << 12;
    for (let i = 17; i >= 12; i -= 1) {
      if ((v >>> i) & 1) v ^= 0x1f25 << (i - 12);
    }
    const verBits = (spec.version << 12) | v;
    for (let i = 0; i < 18; i += 1) {
      const dark = ((verBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFn(a, b, dark);
      setFn(b, a, dark);
    }
  }

  return { fnMask, fnDark };
}

function writeFormatInfo(grid: Uint8Array, size: number, maskId: number): void {
  // EC Level M = 00 in ISO/IEC 18004 format info.
  const data = (0b00 << 3) | (maskId & 0x7);
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  const bits = ((data << 10) | rem) ^ 0x5412;

  const bit = (pos: number): number => (bits >>> pos) & 1;

  // Copy 1 around top-left finder.
  for (let i = 0; i <= 5; i += 1) grid[8 * size + i] = bit(14 - i);
  grid[8 * size + 7] = bit(8);
  grid[8 * size + 8] = bit(7);
  grid[7 * size + 8] = bit(6);
  for (let i = 0; i <= 5; i += 1) grid[(5 - i) * size + 8] = bit(5 - i);

  // Copy 2 split between bottom-left vertical and top-right horizontal.
  for (let i = 0; i < 7; i += 1) grid[(size - 1 - i) * size + 8] = bit(14 - i);
  for (let i = 0; i < 8; i += 1) grid[8 * size + (size - 8 + i)] = bit(7 - i);
}

function maskCondition(maskId: number, r: number, c: number): boolean {
  switch (maskId) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function evaluatePenalty(grid: Uint8Array, size: number): number {
  let penalty = 0;

  // Rule 1: 5 or more consecutive modules of the same color in rows and columns.
  for (let r = 0; r < size; r += 1) {
    let runColor = grid[r * size]!;
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      const v = grid[r * size + c]!;
      if (v === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = v;
        runLen = 1;
      }
    }
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = grid[c]!;
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      const v = grid[r * size + c]!;
      if (v === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = v;
        runLen = 1;
      }
    }
  }

  // Rule 2: 2x2 blocks of the same color.
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = grid[r * size + c]!;
      if (
        v === grid[r * size + c + 1] &&
        v === grid[(r + 1) * size + c] &&
        v === grid[(r + 1) * size + c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: Finder-like 1:1:3:1:1 with 4 light modules on either side.
  const isPattern = (line: (idx: number) => number): number => {
    let hits = 0;
    for (let i = 0; i <= size - 11; i += 1) {
      const p1 =
        line(i) === 1 &&
        line(i + 1) === 0 &&
        line(i + 2) === 1 &&
        line(i + 3) === 1 &&
        line(i + 4) === 1 &&
        line(i + 5) === 0 &&
        line(i + 6) === 1 &&
        line(i + 7) === 0 &&
        line(i + 8) === 0 &&
        line(i + 9) === 0 &&
        line(i + 10) === 0;
      const p2 =
        line(i) === 0 &&
        line(i + 1) === 0 &&
        line(i + 2) === 0 &&
        line(i + 3) === 0 &&
        line(i + 4) === 1 &&
        line(i + 5) === 0 &&
        line(i + 6) === 1 &&
        line(i + 7) === 1 &&
        line(i + 8) === 1 &&
        line(i + 9) === 0 &&
        line(i + 10) === 1;
      if (p1 || p2) hits += 40;
    }
    return hits;
  };
  for (let r = 0; r < size; r += 1) penalty += isPattern((i) => grid[r * size + i]!);
  for (let c = 0; c < size; c += 1) penalty += isPattern((i) => grid[i * size + c]!);

  // Rule 4: Dark module proportion deviation from 50%.
  let darkCount = 0;
  for (let i = 0; i < grid.length; i += 1) darkCount += grid[i]!;
  const pct = (darkCount * 100) / (size * size);
  const k = Math.floor(Math.abs(pct - 50) / 5);
  penalty += k * 10;

  return penalty;
}

/** Encodes a UTF-8 string into an ISO/IEC 18004 Level M QR matrix (Versions 1..10). */
export function encodeQrMatrix(text: string): QrMatrix {
  const payload = Buffer.from(text, 'utf8');
  let data: Uint8Array | null = null;
  try {
    const spec = selectSpec(payload.length);
    const size = 17 + 4 * spec.version;
    data = buildDataCodewords(payload, spec);
    const bits = interleaveCodewords(data, spec);

    const { fnMask, fnDark } = buildFunctionGrid(size, spec);

    // Place data bits in base (unmasked) grid via standard 2-column zig-zag.
    const baseGrid = new Uint8Array(fnDark);
    let bitIdx = 0;
    let upward = true;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5; // skip vertical timing column
      for (let step = 0; step < size; step += 1) {
        const r = upward ? size - 1 - step : step;
        for (let dx = 0; dx < 2; dx += 1) {
          const c = right - dx;
          const idx = r * size + c;
          if (fnMask[idx]) continue;
          baseGrid[idx] = bitIdx < bits.length ? bits[bitIdx]! : 0;
          bitIdx += 1;
        }
      }
      upward = !upward;
    }

    let bestGrid: Uint8Array | null = null;
    let bestPenalty = Number.POSITIVE_INFINITY;
    for (let maskId = 0; maskId < 8; maskId += 1) {
      const candidate = new Uint8Array(baseGrid);
      for (let r = 0; r < size; r += 1) {
        for (let c = 0; c < size; c += 1) {
          const idx = r * size + c;
          if (!fnMask[idx] && maskCondition(maskId, r, c)) {
            candidate[idx] = (candidate[idx] ?? 0) ^ 1;
          }
        }
      }
      writeFormatInfo(candidate, size, maskId);
      const penalty = evaluatePenalty(candidate, size);
      if (penalty < bestPenalty) {
        bestPenalty = penalty;
        bestGrid = candidate;
      }
    }

    const chosen = bestGrid!;
    let modules = '';
    for (let i = 0; i < chosen.length; i += 1) {
      modules += chosen[i] === 1 ? '1' : '0';
    }
    return { version: spec.version, size, modules };
  } finally {
    payload.fill(0);
    if (data) data.fill(0);
  }
}
