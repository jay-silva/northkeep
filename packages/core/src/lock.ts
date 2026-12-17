import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const STALE_MS = 60_000;
const TIMEOUT_MS = 5_000;
const RETRY_MS = 50;
const GUARD_STALE_MS = 10_000;

/** The lock was held by someone else for longer than the caller was willing to wait. */
export class FileLockTimeoutError extends Error {
  constructor(lockPath: string, holder = '') {
    super(
      `Vault is locked by another NorthKeep process (${lockPath}). ` +
        (holder === '' ? 'Quit the other NorthKeep app and try again. ' : `It is held by ${holder}. Quit that app and try again. `) +
        'If you are sure no NorthKeep app or AI app helper is running, delete the lock file and retry.',
    );
    this.name = 'FileLockTimeoutError';
  }
}

let cachedBootId: string | null = null;

/**
 * An identity for this start of the machine, so a lock from before a restart
 * reads as dead even when its pid is in use again. Not derived from the clock,
 * which can be set. '' when the platform offers none.
 */
function bootId(): string {
  if (cachedBootId !== null) return cachedBootId;
  let id = '';
  try {
    if (process.platform === 'darwin') {
      id = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } else if (process.platform === 'linux') {
      id = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    }
  } catch {
    id = '';
  }
  cachedBootId = /^[0-9A-Fa-f-]{8,64}$/.test(id) ? id : '';
  return cachedBootId;
}

interface LockToken {
  pid: number;
  since: string;
  boot: string;
}

/** The pid stays the first field: older builds and git-plumbing read it there. */
function parseToken(text: string): LockToken | null {
  const fields = text.trim().split(' ');
  const pid = Number.parseInt(fields[0] ?? '', 10);
  if (!Number.isInteger(pid) || pid <= 0 || String(pid) !== fields[0]) return null;
  const boot = fields[3] ?? '';
  return { pid, since: fields[1] ?? '', boot: /^[0-9A-Fa-f-]{8,64}$/.test(boot) ? boot : '' };
}

function ownerState(text: string): 'alive' | 'dead' | 'unknown' {
  const token = parseToken(text);
  if (token === null) return 'unknown';
  const here = bootId();
  if (token.boot !== '' && here !== '' && token.boot !== here) return 'dead';
  if (token.pid === process.pid) return 'alive';
  try {
    process.kill(token.pid, 0);
    return 'alive';
  } catch (err) {
    // ESRCH: no such process. EPERM: it exists but is not ours; treat as alive.
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ESRCH' ? 'dead' : code === 'EPERM' ? 'alive' : 'unknown';
  }
}

/** True when something sits at the path, even a link to nothing. */
function pathTaken(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function readIfThere(filePath: string): Buffer | null {
  try {
    return fs.readFileSync(filePath);
  } catch {
    return null;
  }
}

function createComplete(target: string, token: string): boolean {
  const tmp = `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeSync(fd, token);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(tmp, target);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return false;

    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  try {
    const fd = fs.openSync(target, 'wx', 0o600);
    try {
      fs.writeSync(fd, token);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

function removeIfStill(filePath: string, seen: Buffer): void {
  const grave = `${filePath}.stale-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    fs.renameSync(filePath, grave);
  } catch {
    return;
  }
  const moved = readIfThere(grave);
  if (moved === null || !moved.equals(seen)) {
    try {
      fs.linkSync(grave, filePath);
    } catch {

    }
  }
  fs.rmSync(grave, { force: true });
}

function removeDeadLock(lockPath: string, seen: Buffer, token: string): void {
  const guardPath = `${lockPath}.steal`;
  if (!createComplete(guardPath, token)) {
    const guard = readIfThere(guardPath);
    let old = false;
    try {
      old = Date.now() - fs.lstatSync(guardPath).mtimeMs > GUARD_STALE_MS;
    } catch {
      return;
    }
    if (guard === null) {

      if (old) {
        const grave = `${guardPath}.stale-${process.pid}-${Math.random().toString(36).slice(2)}`;
        try {
          fs.renameSync(guardPath, grave);
          fs.rmSync(grave, { recursive: true, force: true });
        } catch {

        }
      }
      return;
    }
    if (old || ownerState(guard.toString('utf8')) === 'dead') removeIfStill(guardPath, guard);
    return;
  }
  try {
    const now = readIfThere(lockPath);
    if (now !== null && now.equals(seen)) removeIfStill(lockPath, seen);
  } finally {
    const mine = readIfThere(guardPath);
    if (mine !== null && mine.toString('utf8') === token) fs.rmSync(guardPath, { force: true });
  }
}

function describeHolder(seen: Buffer | null): string {
  const token = seen === null ? null : parseToken(seen.toString('utf8'));
  if (token === null) return '';
  let name = '';
  try {
    name = (execFileSync('/bin/ps', ['-p', String(token.pid), '-o', 'comm='], { encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('/').pop() ?? '');
  } catch {
    name = '';
  }
  const since = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(token.since) ? `, since ${token.since}` : '';
  return `process ${token.pid}${/^[\w .()-]{1,64}$/.test(name) ? ` (${name})` : ''}${since}`;
}

export interface FileLockOptions {
  /** How long to wait for the lock before giving up (default 5 s). */
  timeoutMs?: number;
  /** Age after which a lock whose owner cannot be told is presumed abandoned and taken (default 60 s). A lock that cannot be read at all is never taken. */
  staleMs?: number;
  /**
   * Also take a lock older than `staleMs` from an owner that is still running.
   * Never set for the vault lock (ADR 0097 D1). The sync lock keeps it: its
   * holder freshens the lock while it works.
   */
  takeOverLiveOwner?: boolean;
}

function lockToken(): string {
  return `${process.pid} ${new Date().toISOString()} ${Math.random().toString(36).slice(2)} ${bootId() || '-'}\n`;
}

function tryAcquireLockOnce(
  lockPath: string,
  token: string,
  deadline: number,
  staleMs: number,
  takeOverLiveOwner: boolean,
): boolean {
  if (createComplete(lockPath, token)) return true;
  let seen: Buffer | null = null;
  try {
    seen = fs.readFileSync(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && !pathTaken(lockPath)) return false;
  }
  const state = seen === null ? 'unknown' : ownerState(seen.toString('utf8'));
  let dead = state === 'dead';
  if (!dead && (state === 'unknown' || takeOverLiveOwner)) {
    try {
      dead = Date.now() - fs.lstatSync(lockPath).mtimeMs > staleMs;
    } catch {
      if (!pathTaken(lockPath)) return false;
    }
  }
  if (dead && seen !== null) {
    removeDeadLock(lockPath, seen, token);
    if (!pathTaken(lockPath)) return false;
  }
  if (Date.now() > deadline) throw new FileLockTimeoutError(lockPath, describeHolder(seen));
  return false;
}

function releaseLock(lockPath: string, token: string): void {
  try {
    if (fs.readFileSync(lockPath, 'utf8') === token) {
      fs.rmSync(lockPath, { force: true });
    }
  } catch {

  }
}

export async function withFileLock<T>(
  targetPath: string,
  fn: () => Promise<T> | T,
  options: FileLockOptions = {},
): Promise<T> {
  const lockPath = `${targetPath}.lock`;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const staleMs = options.staleMs ?? STALE_MS;
  const token = lockToken();
  const deadline = Date.now() + timeoutMs;
  while (!tryAcquireLockOnce(lockPath, token, deadline, staleMs, options.takeOverLiveOwner === true)) {
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
  try {
    return await fn();
  } finally {
    releaseLock(lockPath, token);
  }
}

let sleepBuf: Int32Array | null = null;
function getSleepBuf(): Int32Array {
  if (!sleepBuf) sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  return sleepBuf;
}

export function withFileLockSync<T>(
  targetPath: string,
  fn: () => T,
  options: FileLockOptions = {},
): T {
  const lockPath = `${targetPath}.lock`;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const staleMs = options.staleMs ?? STALE_MS;
  const token = lockToken();
  const deadline = Date.now() + timeoutMs;
  while (!tryAcquireLockOnce(lockPath, token, deadline, staleMs, options.takeOverLiveOwner === true)) {
    Atomics.wait(getSleepBuf(), 0, 0, RETRY_MS);
  }
  try {
    return fn();
  } finally {
    releaseLock(lockPath, token);
  }
}
