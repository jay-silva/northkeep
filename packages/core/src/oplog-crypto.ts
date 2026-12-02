import { canonicalJson } from './canonical.js';
import { KEY_BYTES, NONCE_BYTES, AEAD_OVERHEAD, randomBytes, VaultAuthError } from './crypto.js';
import type { CryptoProvider } from './crypto-provider.js';
import { getPlatform } from './platform-context.js';
import { GENESIS_HASH, type BrainControlPayload, type OplogEnvelope, type OplogEnvelopeKind, type OplogOpPayload } from './types.js';

const VAULT_SYNC_KEY_LABEL = Buffer.from('nk-oplog-vault-key-v1', 'utf8');
const SCOPE_ID_KEY_LABEL = Buffer.from('nk-oplog-scope-id-v1', 'utf8');
const VAULT_CTRL_SCOPE_LABEL = Buffer.from('nk-vault-control-scope-id-v1', 'utf8');

export const OPLOG_RESERVED_SCOPE_PREFIX = '__';
export const HEX_64_PATTERN = /^[0-9a-f]{64}$/;

export interface HlcTimestamp {
  wall_ms: number;
  logical: number;
  device_id: string;
}

export function formatHlc(ts: HlcTimestamp): string {
  const iso = new Date(ts.wall_ms).toISOString();
  const log = String(ts.logical).padStart(4, '0');
  const dev = ts.device_id.slice(0, 12);
  return `${iso}-${log}-${dev}`;
}

export function parseHlc(hlc: string): HlcTimestamp {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)-(\d{4,})-(.+)$/.exec(hlc);
  if (!m || !m[3]!.trim()) throw new Error(`Invalid HLC timestamp "${hlc}".`);
  return {
    wall_ms: Date.parse(m[1]!),
    logical: Number.parseInt(m[2]!, 10),
    device_id: m[3]!,
  };
}

export function advanceHlc(
  last: HlcTimestamp | null,
  physicalNowMs: number,
  deviceId: string,
): HlcTimestamp {
  const wall_ms = last ? Math.max(physicalNowMs, last.wall_ms) : physicalNowMs;
  const logical = last && wall_ms === last.wall_ms ? last.logical + 1 : 0;
  return { wall_ms, logical, device_id: deviceId };
}

export function compareHlc(
  a: { wall_ms: number; logical: number; device_id: string; op_id?: string },
  b: { wall_ms: number; logical: number; device_id: string; op_id?: string },
): number {
  if (a.wall_ms !== b.wall_ms) return a.wall_ms - b.wall_ms;
  if (a.logical !== b.logical) return a.logical - b.logical;
  if (a.device_id !== b.device_id) return a.device_id < b.device_id ? -1 : 1;
  if ((a.op_id ?? '') !== (b.op_id ?? '')) return (a.op_id ?? '') < (b.op_id ?? '') ? -1 : 1;
  return 0;
}

export function deriveVaultSyncKey(
  masterKey: Buffer,
  crypto: CryptoProvider = getPlatform().crypto,
): Buffer {
  if (masterKey.length !== KEY_BYTES) throw new Error('vault_sync_key requires a 32-byte master key.');
  return crypto.generichash(VAULT_SYNC_KEY_LABEL, masterKey);
}

export function deriveScopeIdKey(
  masterKey: Buffer,
  crypto: CryptoProvider = getPlatform().crypto,
): Buffer {
  if (masterKey.length !== KEY_BYTES) throw new Error('scope_id_key requires a 32-byte master key.');
  return crypto.generichash(SCOPE_ID_KEY_LABEL, masterKey);
}

export function deriveVaultControlScopeId(
  scopeIdKey: Buffer,
  crypto: CryptoProvider = getPlatform().crypto,
): string {
  if (scopeIdKey.length !== KEY_BYTES) throw new Error('scope_id_key must be 32 bytes.');
  return crypto.generichash(VAULT_CTRL_SCOPE_LABEL, scopeIdKey).toString('hex');
}

export function deriveScopeId(
  scopeName: string,
  scopeIdKey: Buffer,
  crypto: CryptoProvider = getPlatform().crypto,
): string {
  if (scopeIdKey.length !== KEY_BYTES) throw new Error('scope_id_key must be 32 bytes.');
  return crypto.generichash(Buffer.from(scopeName, 'utf8'), scopeIdKey).toString('hex');
}

export function derivePersonalScopeKey(
  scopeName: string,
  epoch: number,
  vaultSyncKey: Buffer,
  crypto: CryptoProvider = getPlatform().crypto,
): Buffer {
  if (vaultSyncKey.length !== KEY_BYTES) throw new Error('vault_sync_key must be 32 bytes.');
  if (!Number.isInteger(epoch) || epoch < 1) throw new Error('Epoch must be a positive integer.');
  const prefix = Buffer.from('nk-oplog-scope-key-v1:', 'utf8');
  const u32 = Buffer.alloc(4);
  u32.writeUInt32BE(epoch, 0);
  const colon = Buffer.from(':', 'utf8');
  const scopeBytes = Buffer.from(scopeName, 'utf8');
  return crypto.generichash(Buffer.concat([prefix, u32, colon, scopeBytes]), vaultSyncKey);
}

export function deriveBrainDeviceId(
  brainId: string,
  personalDeviceId: string,
  memberSigningSk: Uint8Array,
  crypto: CryptoProvider = getPlatform().crypto,
): string {
  const msg = Buffer.from(`nk-brain-device-v1:${brainId}:${personalDeviceId}`, 'utf8');
  // keyed BLAKE2b uses first 32 bytes of seed or full 64B Ed25519 sk hashed to 32B key first if > 64B
  const key = memberSigningSk.length > 64 ? Buffer.from(memberSigningSk.subarray(0, 64)) : Buffer.from(memberSigningSk);
  return crypto.generichash(msg, key).toString('hex');
}

export interface OpAadFields {
  v: 2;
  envelope_kind: OplogEnvelopeKind;
  target_id: string;
  scope_id: string;
  epoch: number;
  op_id: string;
  device_id: string;
  device_seq: number;
  hlc: string;
  prev_op_hash: string;
}

export function canonicalOpAad(fields: OpAadFields): Buffer {
  return Buffer.from(
    canonicalJson({
      v: 2,
      envelope_kind: fields.envelope_kind,
      target_id: fields.target_id,
      scope_id: fields.scope_id,
      epoch: fields.epoch,
      op_id: fields.op_id,
      device_id: fields.device_id,
      device_seq: fields.device_seq,
      hlc: fields.hlc,
      prev_op_hash: fields.prev_op_hash,
    }),
    'utf8',
  );
}

export function computeEncryptedOpHash(
  aadBytes: Uint8Array,
  nonceBytes: Uint8Array,
  ciphertextBytes: Uint8Array,
  crypto: CryptoProvider = getPlatform().crypto,
): string {
  const input = Buffer.concat([
    Buffer.from(aadBytes),
    Buffer.from([0x00]),
    Buffer.from(nonceBytes),
    Buffer.from(ciphertextBytes),
  ]);
  return crypto.generichash(input).toString('hex');
}

export function computeControlOpHash(
  aadBytes: Uint8Array,
  canonicalPayloadUtf8: Uint8Array,
  crypto: CryptoProvider = getPlatform().crypto,
): string {
  const input = Buffer.concat([
    Buffer.from(aadBytes),
    Buffer.from([0x00]),
    Buffer.from(canonicalPayloadUtf8),
  ]);
  return crypto.generichash(input).toString('hex');
}

export function sealOplogOp(params: {
  envelope_kind: 'scope_op' | 'vault_control';
  target_id: string;
  op_id: string;
  device_id: string;
  device_seq: number;
  hlc: string;
  prev_op_hash?: string;
  scope_id: string;
  epoch: number;
  scopeKey: Buffer;
  opPayload: OplogOpPayload;
  signingSecretKey?: Uint8Array;
  crypto?: CryptoProvider;
}): { envelope: OplogEnvelope; opHash: string } {
  const crypto = params.crypto ?? getPlatform().crypto;
  const prevOpHash = params.prev_op_hash ?? GENESIS_HASH;
  const aad = canonicalOpAad({
    v: 2,
    envelope_kind: params.envelope_kind,
    target_id: params.target_id,
    scope_id: params.scope_id,
    epoch: params.epoch,
    op_id: params.op_id,
    device_id: params.device_id,
    device_seq: params.device_seq,
    hlc: params.hlc,
    prev_op_hash: prevOpHash,
  });
  const nonce = randomBytes(NONCE_BYTES, crypto);
  const plaintext = Buffer.from(canonicalJson(params.opPayload), 'utf8');
  const ciphertext = crypto.aeadEncrypt(plaintext, aad, nonce, params.scopeKey);
  const sigInput = Buffer.concat([aad, Buffer.from([0x00]), nonce, ciphertext]);
  const opHash = crypto.generichash(sigInput).toString('hex');
  let author_sig: string | undefined;
  if (params.signingSecretKey) {
    if (!crypto.ed25519Sign) {
      throw new Error('Ed25519 signing is not available on this platform.');
    }
    author_sig = crypto.ed25519Sign(sigInput, params.signingSecretKey).toString('base64');
  }
  return {
    opHash,
    envelope: {
      v: 2,
      envelope_kind: params.envelope_kind,
      target_id: params.target_id,
      op_id: params.op_id,
      device_id: params.device_id,
      device_seq: params.device_seq,
      hlc: params.hlc,
      prev_op_hash: prevOpHash,
      scope_id: params.scope_id,
      epoch: params.epoch,
      nonce: nonce.toString('base64'),
      payload: ciphertext.toString('base64'),
      ...(author_sig ? { author_sig } : {}),
    },
  };
}

export function openOplogOp(params: {
  envelope: OplogEnvelope;
  scopeKey: Buffer;
  expectedTargetId?: string;
  signerPublicKey?: Uint8Array;
  crypto?: CryptoProvider;
}): { opPayload: OplogOpPayload; opHash: string } {
  const crypto = params.crypto ?? getPlatform().crypto;
  const { envelope } = params;
  if (envelope.v !== 2 || (envelope.envelope_kind !== 'scope_op' && envelope.envelope_kind !== 'vault_control')) {
    throw new VaultAuthError();
  }
  if (params.expectedTargetId !== undefined && envelope.target_id !== params.expectedTargetId) {
    throw new VaultAuthError();
  }
  const aad = canonicalOpAad({
    v: 2,
    envelope_kind: envelope.envelope_kind,
    target_id: envelope.target_id,
    scope_id: envelope.scope_id,
    epoch: envelope.epoch,
    op_id: envelope.op_id,
    device_id: envelope.device_id,
    device_seq: envelope.device_seq,
    hlc: envelope.hlc,
    prev_op_hash: envelope.prev_op_hash,
  });
  const nonce = Buffer.from(envelope.nonce, 'base64');
  const ciphertext = Buffer.from(envelope.payload, 'base64');
  if (nonce.length !== NONCE_BYTES || ciphertext.length < AEAD_OVERHEAD) {
    throw new VaultAuthError();
  }
  const sigInput = Buffer.concat([aad, Buffer.from([0x00]), nonce, ciphertext]);
  if (params.signerPublicKey) {
    if (!envelope.author_sig || !crypto.ed25519Verify) {
      throw new VaultAuthError();
    }
    const sigBytes = Buffer.from(envelope.author_sig, 'base64');
    if (!crypto.ed25519Verify(sigBytes, sigInput, params.signerPublicKey)) {
      throw new VaultAuthError();
    }
  }
  let plaintext: Buffer;
  try {
    plaintext = crypto.aeadDecrypt(ciphertext, aad, nonce, params.scopeKey);
  } catch {
    throw new VaultAuthError();
  }
  const opHash = crypto.generichash(sigInput).toString('hex');
  return {
    opHash,
    opPayload: JSON.parse(plaintext.toString('utf8')) as OplogOpPayload,
  };
}

export function signBrainControlOp(params: {
  op_id: string;
  device_id: string;
  device_seq: number;
  hlc: string;
  prev_op_hash?: string;
  controlPayload: BrainControlPayload;
  ownerSigningSecretKey: Uint8Array;
  crypto?: CryptoProvider;
}): { envelope: OplogEnvelope; opHash: string } {
  const crypto = params.crypto ?? getPlatform().crypto;
  if (!crypto.ed25519Sign) {
    throw new Error('Ed25519 signing is not available on this platform.');
  }
  const prevOpHash = params.prev_op_hash ?? GENESIS_HASH;
  const aad = canonicalOpAad({
    v: 2,
    envelope_kind: 'brain_control',
    target_id: params.controlPayload.brain_id,
    scope_id: params.controlPayload.scope_id,
    epoch: params.controlPayload.epoch,
    op_id: params.op_id,
    device_id: params.device_id,
    device_seq: params.device_seq,
    hlc: params.hlc,
    prev_op_hash: prevOpHash,
  });
  const payloadStr = canonicalJson(params.controlPayload);
  const payloadBytes = Buffer.from(payloadStr, 'utf8');
  const sigInput = Buffer.concat([aad, Buffer.from([0x00]), payloadBytes]);
  const opHash = crypto.generichash(sigInput).toString('hex');
  const author_sig = crypto.ed25519Sign(sigInput, params.ownerSigningSecretKey).toString('base64');
  return {
    opHash,
    envelope: {
      v: 2,
      envelope_kind: 'brain_control',
      target_id: params.controlPayload.brain_id,
      op_id: params.op_id,
      device_id: params.device_id,
      device_seq: params.device_seq,
      hlc: params.hlc,
      prev_op_hash: prevOpHash,
      scope_id: params.controlPayload.scope_id,
      epoch: params.controlPayload.epoch,
      nonce: '',
      payload: payloadStr,
      author_sig,
    },
  };
}

export function verifyBrainControlOp(params: {
  envelope: OplogEnvelope;
  pinnedOwnerSigningPk: Uint8Array;
  crypto?: CryptoProvider;
}): { controlPayload: BrainControlPayload; opHash: string } {
  const crypto = params.crypto ?? getPlatform().crypto;
  const { envelope } = params;
  if (
    envelope.v !== 2 ||
    envelope.envelope_kind !== 'brain_control' ||
    envelope.nonce !== '' ||
    !envelope.author_sig ||
    !crypto.ed25519Verify
  ) {
    throw new VaultAuthError();
  }
  const controlPayload = JSON.parse(envelope.payload) as BrainControlPayload;
  if (
    controlPayload.brain_id !== envelope.target_id ||
    controlPayload.scope_id !== envelope.scope_id ||
    controlPayload.epoch !== envelope.epoch
  ) {
    throw new VaultAuthError();
  }
  if (controlPayload.owner_signing_pk !== Buffer.from(params.pinnedOwnerSigningPk).toString('base64')) {
    throw new VaultAuthError();
  }
  const aad = canonicalOpAad({
    v: 2,
    envelope_kind: 'brain_control',
    target_id: envelope.target_id,
    scope_id: envelope.scope_id,
    epoch: envelope.epoch,
    op_id: envelope.op_id,
    device_id: envelope.device_id,
    device_seq: envelope.device_seq,
    hlc: envelope.hlc,
    prev_op_hash: envelope.prev_op_hash,
  });
  // Verify against exact envelope.payload bytes received, requiring canonical shape.
  const canonicalPayloadStr = canonicalJson(controlPayload);
  if (canonicalPayloadStr !== envelope.payload) {
    throw new VaultAuthError();
  }
  const payloadBytes = Buffer.from(envelope.payload, 'utf8');
  const sigInput = Buffer.concat([aad, Buffer.from([0x00]), payloadBytes]);
  const sigBytes = Buffer.from(envelope.author_sig, 'base64');
  if (!crypto.ed25519Verify(sigBytes, sigInput, params.pinnedOwnerSigningPk)) {
    throw new VaultAuthError();
  }
  const opHash = crypto.generichash(sigInput).toString('hex');
  return { controlPayload, opHash };
}

function wrapAadBytes(brainId: string, epoch: number, memberId: string, ephPk: Uint8Array): Buffer {
  const u32 = Buffer.alloc(4);
  u32.writeUInt32BE(epoch, 0);
  return Buffer.concat([
    Buffer.from(brainId, 'utf8'),
    u32,
    Buffer.from(memberId, 'utf8'),
    Buffer.from(ephPk),
  ]);
}

function deriveWrapKey(
  brainId: string,
  epoch: number,
  memberId: string,
  sharedSecret: Uint8Array,
  crypto: CryptoProvider,
): Buffer {
  const u32 = Buffer.alloc(4);
  u32.writeUInt32BE(epoch, 0);
  const msg = Buffer.concat([
    Buffer.from('nk-brain-wrap-v1:', 'utf8'),
    Buffer.from(brainId, 'utf8'),
    Buffer.from(':', 'utf8'),
    u32,
    Buffer.from(':', 'utf8'),
    Buffer.from(memberId, 'utf8'),
  ]);
  return crypto.generichash(msg, Buffer.from(sharedSecret));
}

export function wrapScopeKeyForMember(params: {
  brainId: string;
  epoch: number;
  memberId: string;
  recipientKxPk: Uint8Array;
  scopeKey: Buffer;
  crypto?: CryptoProvider;
}): string {
  const crypto = params.crypto ?? getPlatform().crypto;
  if (!crypto.x25519Keypair || !crypto.x25519Scalarmult) {
    throw new Error('X25519 primitives are not available on this platform.');
  }
  if (params.scopeKey.length !== KEY_BYTES) throw new Error('scopeKey must be 32 bytes.');
  const eph = crypto.x25519Keypair();
  const shared = crypto.x25519Scalarmult(eph.secretKey, params.recipientKxPk);
  const wrapKey = deriveWrapKey(params.brainId, params.epoch, params.memberId, shared, crypto);
  const nonce = randomBytes(NONCE_BYTES, crypto);
  const aad = wrapAadBytes(params.brainId, params.epoch, params.memberId, eph.publicKey);
  try {
    const ct = crypto.aeadEncrypt(params.scopeKey, aad, nonce, wrapKey);
    return Buffer.concat([eph.publicKey, nonce, ct]).toString('base64');
  } finally {
    crypto.secureZero(eph.secretKey);
    crypto.secureZero(shared);
    crypto.secureZero(wrapKey);
  }
}

export function unwrapScopeKeyForMember(params: {
  brainId: string;
  epoch: number;
  memberId: string;
  recipientKxSk: Uint8Array;
  wrappedB64: string;
  crypto?: CryptoProvider;
}): Buffer {
  const crypto = params.crypto ?? getPlatform().crypto;
  if (!crypto.x25519Scalarmult) {
    throw new Error('X25519 primitives are not available on this platform.');
  }
  const raw = Buffer.from(params.wrappedB64, 'base64');
  const minLen = 32 + NONCE_BYTES + KEY_BYTES + AEAD_OVERHEAD;
  if (raw.length !== minLen) {
    throw new VaultAuthError();
  }
  const ephPk = Buffer.from(raw.subarray(0, 32));
  const nonce = Buffer.from(raw.subarray(32, 32 + NONCE_BYTES));
  const ct = Buffer.from(raw.subarray(32 + NONCE_BYTES));
  const shared = crypto.x25519Scalarmult(params.recipientKxSk, ephPk);
  const wrapKey = deriveWrapKey(params.brainId, params.epoch, params.memberId, shared, crypto);
  const aad = wrapAadBytes(params.brainId, params.epoch, params.memberId, ephPk);
  try {
    return crypto.aeadDecrypt(ct, aad, nonce, wrapKey);
  } catch {
    throw new VaultAuthError();
  } finally {
    crypto.secureZero(shared);
    crypto.secureZero(wrapKey);
  }
}

const SAS_WORDS = [
  'acorn', 'amber', 'atlas', 'birch', 'cedar', 'cloud', 'coral', 'crane',
  'delta', 'drift', 'ember', 'flint', 'frost', 'glade', 'grain', 'haven',
  'heron', 'ivory', 'juniper', 'kelp', 'larch', 'linen', 'maple', 'marsh',
  'north', 'olive', 'otter', 'pebble', 'pine', 'plume', 'quartz', 'raven',
  'reed', 'ridge', 'river', 'robin', 'sable', 'sage', 'shoal', 'slate',
  'solar', 'spruce', 'stone', 'storm', 'swift', 'thistle', 'timber', 'trail',
  'umber', 'vale', 'verve', 'vista', 'walnut', 'wave', 'willow', 'wren',
  'yarrow', 'zenith', 'zephyr', 'zinc', 'cobalt', 'canyon', 'breeze', 'summit',
] as const;

export function computeBrainSas(params: {
  brainId: string;
  ownerSigningPk: string;
  peerSigningPk: string;
  ownerKxPk: string;
  peerKxPk: string;
  crypto?: CryptoProvider;
}): { digits: string; words: string[]; hex: string } {
  const crypto = params.crypto ?? getPlatform().crypto;
  const input = Buffer.from(
    `nk-brain-sas-v1${params.brainId}${params.ownerSigningPk}${params.peerSigningPk}${params.ownerKxPk}${params.peerKxPk}`,
    'utf8',
  );
  const digest = crypto.generichash(input);
  const num = digest.readUInt32BE(0) % 1_000_000;
  const digits = String(num).padStart(6, '0');
  const words: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    words.push(SAS_WORDS[digest[4 + i]! % SAS_WORDS.length]!);
  }
  return { digits, words, hex: digest.toString('hex') };
}
