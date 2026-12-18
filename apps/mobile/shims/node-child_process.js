function execFileSync() {
  throw new Error('node:child_process is not available on mobile (desktop file-import path only).');
}

function execSync() {
  throw new Error('node:child_process is not available on mobile (desktop file-import path only).');
}

function spawn() {
  throw new Error('node:child_process is not available on mobile (desktop file-import path only).');
}

module.exports = { execFileSync, execSync, spawn };
module.exports.default = module.exports;
