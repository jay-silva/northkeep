import { blake2bHex } from './crypto.js';
import { pairKeyPayload } from './generated/answer-rules-pure.js';

export {
  ANSWER_CHOICES,
  SAID_MAX,
  CORRECT_MAX,
  MAX_PENDING_ANSWERS,
  NOTE_PHRASES,
  notePhraseFor,
  noteCode,
  northkeepNote,
  holdsNoteMarker,
  startsWithNorthKeep,
  stripNoteMarker,
  pickOf,
  MAX_PUSHED_ANSWER_STATES,
  parsePushedAnswers,
  isCloudAnswer,
  vaultStatesOf,
  type AnswerChoice,
  type AnswerState,
  type NotePhrase,
  type Pick,
  type CloudAnswerPlain,
  type VaultAnswerState,
} from './generated/answer-rules-pure.js';

export async function pairKey(scope: string, textA: string, textB: string): Promise<string> {
  return blake2bHex(pairKeyPayload(scope, textA, textB));
}
