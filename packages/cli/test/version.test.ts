import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

const CLI_DIST = path.resolve(__dirname, '..', 'dist', 'index.js');
const CLI_PKG = path.resolve(__dirname, '..', 'package.json');

it('northkeep --version matches packages/cli/package.json', () => {
  const pkg = JSON.parse(fs.readFileSync(CLI_PKG, 'utf8')) as { version: string };
  const r = spawnSync(process.execPath, [CLI_DIST, '--version'], {
    env: { PATH: '/usr/bin:/bin', NORTHKEEP_NO_KEYCHAIN: '1' },
    encoding: 'utf8',
  });
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout.trim()).toBe(pkg.version);
});
