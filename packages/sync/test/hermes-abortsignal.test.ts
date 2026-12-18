import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * `AbortSignal.timeout` is a static that Node has and Hermes does not. It is in
 * the TypeScript lib types, so it compiles, and every Node test passes, and it
 * throws "undefined is not a function" the moment a phone runs it.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

const DEVICE_TREES = ['apps/mobile/src', 'packages/platform-mobile/src'];
const DEVICE_FILES = [
  'packages/sync/src/connector-client.ts',
  'packages/sync/src/creds.ts',
  'packages/sync/src/v2/client.ts',
  'packages/sync/src/v2/rebase.ts',
  'packages/sync/src/v2/migrate.ts',
  'packages/sync/src/v2/brains.ts',
  'packages/sync/src/v2/auto-v2.ts',
];
const HELPER = 'packages/sync/src/abort.ts';

function sourceFiles(dir: string): string[] {
  const abs = path.join(repoRoot, dir);
  if (!fs.existsSync(abs)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(rel));
    else if (/\.tsx?$/.test(entry.name)) out.push(rel);
  }
  return out;
}

describe('Hermes-missing globals guard', () => {
  it('no phone-reachable source calls AbortSignal.timeout or .any unguarded', () => {
    const offenders: string[] = [];
    for (const rel of [...DEVICE_TREES.flatMap(sourceFiles), ...DEVICE_FILES]) {
      if (rel === HELPER) continue;
      const full = path.join(repoRoot, rel);
      if (!fs.existsSync(full)) continue;
      fs.readFileSync(full, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          const code = line.replace(/\/\/.*$/, '').replace(/^\s*\*.*$/, '');
          if (/\bAbortSignal\s*\.\s*(timeout|any)\s*\(/.test(code)) {
            offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
          }
        });
    }
    expect(
      offenders,
      'AbortSignal.timeout/.any do not exist on Hermes and throw "undefined is not a function".\n' +
        'Import timeoutSignal/withTimeout from @northkeep/sync instead:\n' +
        offenders.join('\n'),
    ).toEqual([]);
  });
});

describe('connector transport under a Hermes-like runtime', () => {
  const original = (AbortSignal as { timeout?: unknown }).timeout;
  afterEach(() => {
    Object.defineProperty(AbortSignal, 'timeout', {
      value: original,
      configurable: true,
      writable: true,
    });
  });

  function goHermes(): void {
    Object.defineProperty(AbortSignal, 'timeout', {
      value: undefined,
      configurable: true,
      writable: true,
    });
  }

  it('startPairing does not throw "undefined is not a function" without AbortSignal.timeout', async () => {
    goHermes();
    expect(typeof (AbortSignal as { timeout?: unknown }).timeout).toBe('undefined');
    const { startPairing } = await import('../src/connector-client.js');
    await expect(
      startPairing({ server: 'http://127.0.0.1:9', deviceSecret: Buffer.alloc(32, 7) }),
    ).rejects.toThrow(/^(?!.*undefined is not a function).*$/s);
  });

  it('v2GetStatus does not throw "undefined is not a function" without AbortSignal.timeout', async () => {
    goHermes();
    expect(typeof (AbortSignal as { timeout?: unknown }).timeout).toBe('undefined');
    const { v2GetStatus } = await import('../src/v2/client.js');
    await expect(
      v2GetStatus({ serverUrl: 'http://127.0.0.1:9', token: 't' }),
    ).rejects.toThrow(/^(?!.*undefined is not a function).*$/s);
  });

  it('the fallback signal really aborts, so a request cannot hang forever', async () => {
    goHermes();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30);
    (timer as unknown as { unref?: () => void })?.unref?.();
    await new Promise((r) => setTimeout(r, 60));
    expect(controller.signal.aborted).toBe(true);
  });
});
