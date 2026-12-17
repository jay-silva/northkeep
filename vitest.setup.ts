import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nodePlatform } from '@northkeep/platform-node';
import { setPlatform as setPackagePlatform } from '@northkeep/core';
import { setPlatform as setSourcePlatform } from './packages/core/src/platform-context.js';

const platform = nodePlatform();
setPackagePlatform(platform);
setSourcePlatform(platform);

const realHome = path.join(os.homedir(), '.northkeep');
const current = process.env.NORTHKEEP_HOME;
if (!current || path.resolve(current) === realHome) {
  process.env.NORTHKEEP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'northkeep-test-home-'));
}


if (process.platform === 'darwin') {
  process.env.NORTHKEEP_NO_KEYCHAIN = '1';
  installRefusingTools(['security']);
} else if (process.platform === 'linux') {
  installRefusingTools(['secret-tool', 'gdbus']);
}

function installRefusingTools(names: string[]): void {
  const first = (process.env.PATH ?? '').split(path.delimiter)[0];
  if (first.includes('northkeep-test-bin-')) return;
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'northkeep-test-bin-'));
  for (const name of names) {
    fs.writeFileSync(
      path.join(bin, name),
      '#!/bin/sh\necho "vitest.setup.ts: tests may not use the real key store" >&2\nexit 1\n',
      { mode: 0o755 },
    );
  }
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
}

process.env.NORTHKEEP_CONNECTOR_OPEN ??= '1';
process.env.NORTHKEEP_SYNC_OPEN ??= '1';
process.env.NORTHKEEP_ENTITLEMENT_NONCE_KEY ??= "test-entitlement-nonce-key-0123456789abcdef";
