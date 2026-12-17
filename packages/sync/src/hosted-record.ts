import fs from 'node:fs';
import path from 'node:path';
import { loadDeviceSecret, northkeepHome } from '@northkeep/core';
import { parseHostedRecord, recordFor, rememberMove, type HostedRecord, type HostedServer } from './hosted-account.js';

export function hostedRecordPath(): string {
  return path.join(northkeepHome(), 'hosted.json');
}

export function loadHostedRecord(): HostedRecord {
  try {
    return parseHostedRecord(fs.readFileSync(hostedRecordPath(), 'utf8'));
  } catch {
    return parseHostedRecord(null);
  }
}

export function saveHostedRecord(record: HostedRecord): void {
  const target = hostedRecordPath();
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, target);
}

function mine(record: HostedRecord): HostedRecord {
  try {
    return recordFor(record, loadDeviceSecret());
  } catch {
    return record;
  }
}

export function rememberServerMove(from: HostedServer, to: string): void {
  try {
    const before = mine(loadHostedRecord());
    const after = rememberMove(before, from, to);
    if (after !== before) saveHostedRecord(after);
  } catch {
  }
}
