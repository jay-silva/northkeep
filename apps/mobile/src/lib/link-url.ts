const LINK_PREFIX = 'northkeep://link/v1';
const SECRET_BYTES = 32;

export class LinkParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LinkParseError';
  }
}

export function parseLinkUrl(raw: string): string {
  const input = raw.trim();
  if (!input.toLowerCase().startsWith('northkeep://')) {
    throw new LinkParseError('Not a NorthKeep link code.');
  }
  const queryIndex = input.indexOf('?');
  const base = (queryIndex === -1 ? input : input.slice(0, queryIndex)).replace(/\/+$/, '');
  if (base !== LINK_PREFIX) {
    throw new LinkParseError(
      'This link code uses a version this app does not understand. Update the app and try again.',
    );
  }
  if (queryIndex === -1) {
    throw new LinkParseError('This link code is missing its secret. Generate a fresh code and rescan.');
  }
  let ds: string | null = null;
  for (const pair of input.slice(queryIndex + 1).split('&')) {
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    if (pair.slice(0, eq) === 'ds') {
      try {
        ds = decodeURIComponent(pair.slice(eq + 1));
      } catch {
        throw new LinkParseError('This link code is garbled. Generate a fresh code and rescan.');
      }
      break;
    }
  }
  if (ds === null || ds.length === 0) {
    throw new LinkParseError('This link code is missing its secret. Generate a fresh code and rescan.');
  }
  return decodeDeviceSecret(ds);
}

export function parseManualSecret(raw: string): string {
  const input = raw.trim();
  if (input.length === 0) throw new LinkParseError('Paste your link code or device secret first.');
  if (input.toLowerCase().startsWith('northkeep://')) return parseLinkUrl(input);
  return decodeDeviceSecret(input);
}

export function decodeDeviceSecret(value: string): string {
  const input = value.trim();
  const compactHex = input.replace(/\s+/g, '');
  if (/^[0-9a-f]{64}$/i.test(compactHex)) {
    return compactHex.toLowerCase();
  }
  // Strict base64 shape check first: Buffer.from(str, 'base64') silently
  // ignores invalid characters, which would let a corrupted scan "decode".
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    throw new LinkParseError('That does not look like a NorthKeep device secret.');
  }
  const unpadded = normalized.replace(/=+$/, '');
  const bytes = Buffer.from(unpadded, 'base64');
  if (bytes.length !== SECRET_BYTES) {
    throw new LinkParseError(
      'That secret has the wrong length. Generate a fresh link code and try again.',
    );
  }
  return bytes.toString('hex');
}
