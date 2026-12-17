import { createHash } from 'node:crypto';

export function accountStorageName(tokenHash: string, accountId: string): string {
  return `a:${createHash('sha256').update(`nk-v2-target-v1\n${tokenHash}\n${accountId}`, 'utf8').digest('hex')}`;
}

export function resolveStorageName(
  tokenHash: string,
  sentId: string,
  own: string | null,
  isGenesis: boolean,
): string {
  const named = accountStorageName(tokenHash, sentId);
  if (own !== null && (own === sentId || own === named)) return own;
  return isGenesis ? named : sentId;
}
