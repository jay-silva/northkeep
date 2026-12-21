import { DEVICE_SECRET_BYTES } from '@northkeep/core';

export function encodeDeviceSecretHex(secret: Uint8Array): string {
  if (secret.length !== DEVICE_SECRET_BYTES) {
    throw new Error(`device secret must be ${DEVICE_SECRET_BYTES} bytes`);
  }
  return Buffer.from(secret.buffer, secret.byteOffset, secret.byteLength).toString('hex');
}

/** Same validation as desktop loadDeviceSecret; throws on malformed input. */
export function parseDeviceSecretHex(hex: string): Buffer {
  const trimmed = hex.trim();
  if (!/^[0-9a-f]{64}$/i.test(trimmed)) {
    throw new Error('Device secret is malformed (expected 64 hex characters).');
  }
  const secret = Buffer.from(trimmed, 'hex');
  if (secret.length !== DEVICE_SECRET_BYTES) {
    throw new Error('Device secret has the wrong length.');
  }
  return secret;
}
