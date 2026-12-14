import { createHash } from 'node:crypto';

/**
 * The name an account's rows are stored under (ADR 0109). It mixes in the
 * caller's token hash, so two tokens that send the same account id never
 * share rows. The prefix is not hex, so no client can send or claim a name.
 */
export function accountStorageName(tokenHash: string, accountId: string): string {
  return `a:${createHash('sha256').update(`nk-v2-target-v1\n${tokenHash}\n${accountId}`, 'utf8').digest('hex')}`;
}

/**
 * Turn the id a client sent into the name its rows live under. `own` is the
 * caller's stored name, or null before the upgrade. Accounts upgraded before
 * ADR 0109 keep their plain id. A genesis upload is always personal.
 */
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
