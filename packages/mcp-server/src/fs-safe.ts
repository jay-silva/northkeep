import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function backupOnce(file: string): void {
  const bak = `${file}.northkeep-bak`;
  if (fs.existsSync(file) && !fs.existsSync(bak)) {
    fs.copyFileSync(file, bak);
  }
}

export function atomicWrite(file: string, contents: string): void {
  let target = file;
  let mode = 0o600;
  try {
    target = fs.realpathSync(file);
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    /* new file — keep the 0600 default, write at the literal path */
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.northkeep-tmp`;
  try {
    fs.writeFileSync(tmp, contents, { mode });
    fs.chmodSync(tmp, mode); // writeFileSync mode is subject to umask; force it
    fs.renameSync(tmp, target); // atomic on the same filesystem
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}

export const MIRROR_TEMP_PATTERN = /^.+\.northkeep-tmp-[0-9a-f]{16}$/;

export function cleanStaleMirrorTemps(dir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    if (!MIRROR_TEMP_PATTERN.test(name)) continue;
    const p = path.join(dir, name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(p);
    } catch {
      continue;
    }
    if (!st.isFile() && !st.isSymbolicLink()) continue;
    fs.unlinkSync(p);
    removed.push(name);
  }
  return removed;
}

export function writeMirrorFile(target: string, bytes: Uint8Array, mode = 0o600): void {
  const tmp = `${target}.northkeep-tmp-${crypto.randomBytes(8).toString('hex')}`;
  let present = true;
  try {
    fs.lstatSync(tmp);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    present = false;
  }
  if (present) throw new Error('The mirror temp path already exists; NorthKeep will not write through it');
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode);
  let open = true;
  let renamed = false;
  try {
    fs.fchmodSync(fd, mode);
    if (process.env.NORTHKEEP_EXPORT_CRASH_WRITE === '1') {
      fs.writeSync(fd, bytes.subarray(0, Math.min(3, bytes.length)));
      fs.fsyncSync(fd);
      process.kill(process.pid, 'SIGKILL');
      process.abort();
    }
    let off = 0;
    while (off < bytes.length) off += fs.writeSync(fd, bytes, off, bytes.length - off);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    open = false;
    fs.renameSync(tmp, target);
    renamed = true;
  } finally {
    if (open) fs.closeSync(fd);
    if (!renamed) fs.rmSync(tmp, { force: true });
  }
}
