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
    throw new LinkParseError('That isn’t a NorthKeep code.');
  }
  const queryIndex = input.indexOf('?');
  const base = (queryIndex === -1 ? input : input.slice(0, queryIndex)).replace(/\/+$/, '');
  if (base !== LINK_PREFIX) {
    throw new LinkParseError(
      'This app is too old for that code. Update it and try again.',
    );
  }
  if (queryIndex === -1) {
    throw new LinkParseError('That code is missing its key. Make a new one and scan it.');
  }
  let ds: string | null = null;
  for (const pair of input.slice(queryIndex + 1).split('&')) {
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    if (pair.slice(0, eq) === 'ds') {
      try {
        ds = decodeURIComponent(pair.slice(eq + 1));
      } catch {
        throw new LinkParseError('That code is damaged. Make a new one and scan it.');
      }
      break;
    }
  }
  if (ds === null || ds.length === 0) {
    throw new LinkParseError('That code is missing its key. Make a new one and scan it.');
  }
  return decodeDeviceSecret(ds);
}

export function parseManualSecret(raw: string): string {
  const input = raw.trim();
  if (input.length === 0) throw new LinkParseError('Paste your recovery key first.');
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
    throw new LinkParseError('That doesn’t look like a recovery key.');
  }
  const unpadded = normalized.replace(/=+$/, '');
  const bytes = Buffer.from(unpadded, 'base64');
  if (bytes.length !== SECRET_BYTES) {
    throw new LinkParseError(
      'That key is the wrong length. Copy all of it and try again.',
    );
  }
  return bytes.toString('hex');
}
