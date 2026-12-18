function homedir() {
  throw new Error('node:os.homedir is not available on mobile. Use src/lib/paths.ts.');
}
function tmpdir() {
  throw new Error('node:os.tmpdir is not available on mobile.');
}

module.exports = { homedir, tmpdir };
module.exports.default = module.exports;
