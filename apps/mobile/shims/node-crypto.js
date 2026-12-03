/**
 * node:crypto shim for Metro (see node-fs.js for why these exist).
 * @northkeep/sync's creds.ts imports createHash at module top level, but only
 * tokenHash() calls it, and tokenHash is server-side (the server hashes the
 * bearer token; the phone never needs to). deriveSyncCreds, the function the
 * app DOES use, goes through the platform seam's BLAKE2b. If anything on the
 * phone ever reaches createHash, fail loudly rather than hash wrongly.
 */
function createHash() {
  throw new Error(
    'node:crypto.createHash is not available on mobile. tokenHash() is server-side only; ' +
      'client hashing goes through getPlatform().crypto.',
  );
}

function randomBytes() {
  throw new Error('node:crypto.randomBytes is not available on mobile; use getPlatform().crypto.randomBytes.');
}

function randomUUID() {
  throw new Error('node:crypto.randomUUID is not available on mobile; use randomUuidV4(getPlatform().crypto).');
}

module.exports = { createHash, randomBytes, randomUUID };
module.exports.default = module.exports;
