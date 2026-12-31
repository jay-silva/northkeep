import fs from 'node:fs';
import path from 'node:path';
import { northkeepHome } from '@northkeep/core';

/** Light, dark, or whatever the computer uses. */
export type Look = 'light' | 'dark' | 'match';

export const isLook = (value: unknown): value is Look => value === 'light' || value === 'dark' || value === 'match';

const lookPath = (): string => path.join(northkeepHome(), 'look.json');

/** Kept in a file because each launch has a new address, so the page's own storage would forget it. */
export function readLook(): Look {
  try {
    const saved = (JSON.parse(fs.readFileSync(lookPath(), 'utf8')) as { look?: unknown } | null)?.look;
    return isLook(saved) ? saved : 'match';
  } catch {
    return 'match';
  }
}

export function writeLook(look: Look): void {
  const target = lookPath();
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ look })}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, target);
}

/** Names the saved choice on the page itself, so it is right before anything is drawn. */
export const withLook = (html: string, look: Look): string => html.replace('<html lang="en">', `<html lang="en" data-look="${look}">`);
