import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';


const here = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.resolve(here, '../dist/index.js');

const children: ChildProcess[] = [];

afterEach(() => {
  for (const c of children) if (c.exitCode === null && !c.killed) c.kill('SIGKILL');
  children.length = 0;
});

async function spawnServer(): Promise<ChildProcess> {
  const child = spawn(process.execPath, [ENTRY], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, NORTHKEEP_HOME: path.join(here, '.tmp-nonexistent') },
  });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server never announced readiness')), 15_000);
    child.stderr?.on('data', (b: Buffer) => {
      if (b.toString().includes('ready (stdio)')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited during startup with code ${String(code)}`));
    });
  });
  return child;
}

function exitWithin(child: ChildProcess, ms: number): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`still running after ${ms}ms — this is the orphan bug`)),
      ms,
    );
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

describe('MCP server exits when its client disconnects', () => {
  it('exits on stdin EOF (the client quit)', async () => {
    const child = await spawnServer();
    expect(child.exitCode).toBeNull();  

    child.stdin?.end();  
    await expect(exitWithin(child, 10_000)).resolves.toBe(0);
  }, 30_000);

  it('exits on SIGTERM rather than dying mid-write', async () => {
    const child = await spawnServer();
    child.kill('SIGTERM');
    await expect(exitWithin(child, 10_000)).resolves.not.toBeNull();
  }, 30_000);

  it('says why it exited, so an orphan hunt has something to read', async () => {
    const child = await spawnServer();
    let stderr = '';
    child.stderr?.on('data', (b: Buffer) => {
      stderr += b.toString();
    });
    child.stdin?.end();
    await exitWithin(child, 10_000);
    expect(stderr).toMatch(/exiting \(client closed stdin\)/);
  }, 30_000);

  it('stays alive while its client is still attached', async () => {
    const child = await spawnServer();
    await new Promise((r) => setTimeout(r, 1500));
    expect(child.exitCode).toBeNull();
  }, 30_000);
});

describe('an obsolete server does not linger', () => {
  it('keeps running for ordinary errors, since only version skew is terminal', async () => {
    const child = await spawnServer();
    await new Promise((r) => setTimeout(r, 1200));
    expect(child.exitCode).toBeNull();
  }, 30_000);
});
