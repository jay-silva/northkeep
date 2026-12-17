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
