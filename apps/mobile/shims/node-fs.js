function unavailable(name) {
  return () => {
    throw new Error(
      `node:fs.${name} is not available on mobile. This code path is Node-only; ` +
        'use the platform seam (getPlatform().storage) or the mobile modules instead.',
    );
  };
}

const fns = [
  'existsSync',
  'readFileSync',
  'writeFileSync',
  'mkdirSync',
  'renameSync',
  'copyFileSync',
  'rmSync',
  'unlinkSync',
  'openSync',
  'closeSync',
  'fsyncSync',
  'mkdtempSync',
  'statSync',
  'readdirSync',
];

const shim = {};
for (const name of fns) shim[name] = unavailable(name);

module.exports = shim;
module.exports.default = shim;
