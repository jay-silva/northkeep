import { isCloudAnswer, type CloudAnswerPlain } from './answers.js';
import { ANSWER_PREFIX, ConnectorCryptoError, decryptAnswer } from './crypto.js';
import type { ConnectorStorage } from './storage.js';
import { isCloudTidy, type TidyRecord } from './tidy.js';

export interface SweptReports {
  answers: { answerId: string; plain: CloudAnswerPlain }[];
  tidies: (TidyRecord & { content: string })[];
}

/**
 * ADR 0099 D3: delete the sealed reports about unshared collections, and return
 * the ones still waiting. Records are read before openKey runs, so a key sealed
 * over by a later write never decides about a newer record. Only a key opened
 * after the read may delete a record that will not open.
 */
export async function sweepReports(
  storage: ConnectorStorage,
  accountHash: string,
  key: { open: () => Promise<Uint8Array> } | { held: Uint8Array },
): Promise<SweptReports> {
  const { records, tombstoned } = await storage.readReports(accountHash);
  // Kinds this build does not know are left alone.
  const known = records.filter((r) => (r.origin === 'connector' || r.origin === 'tidy') && r.content.startsWith(`${ANSWER_PREFIX}:`));
  const dek = 'held' in key ? key.held : await key.open();
  const live: SweptReports = { answers: [], tidies: [] };
  const dead: { answerId: string; content: string }[] = [];
  for (const { answerId, content, origin } of known) {
    let plain: unknown;
    try {
      plain = await decryptAnswer(content, accountHash, dek);
    } catch (err) {
      if (!(err instanceof ConnectorCryptoError)) throw err;
      if ('open' in key) dead.push({ answerId, content });
      continue;
    }
    if (origin === 'connector' && isCloudAnswer(plain) && !tombstoned.has(plain.scope)) live.answers.push({ answerId, plain });
    else if (origin === 'tidy' && isCloudTidy(plain) && !tombstoned.has(plain.scope)) live.tidies.push({ id: answerId, plain, content });
    else dead.push({ answerId, content });
  }
  if (dead.length > 0) await storage.dropReports(accountHash, dead);
  return live;
}
