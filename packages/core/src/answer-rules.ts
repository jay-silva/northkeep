/**
 * ADR 0092: the rules for an answer an AI app reports after asking the user
 * which of two memories is right. Pure rules live in @northkeep/domain;
 * `pairKey` wraps `pairKeyPayload` with synchronous blake2bHex.
 */
import { pairKeyPayload } from '@northkeep/domain';
import { blake2bHex } from './crypto.js';
import type { CryptoProvider } from './crypto-provider.js';

export {
  ANSWER_CHOICES,
  DAILY_ACCEPT_CAP,
  ANSWER_STATES_PUSH_MAX,
  SAID_MAX,
  CORRECT_MAX,
  LEVEL_TWO_STEMS,
  NOTE_PHRASES,
  hasDigit,
  answerWords,
  hasListedStem,
  waitsForUser,
  tameAnswerAppName as tameAppName,
  writerOf,
  writerLabel,
  reportingName,
  pairKeyPayload,
  pickOf,
  alreadyAnswered,
  acceptsInChat,
  localDay,
  acceptedOn,
  notePhraseFor,
  noteCode,
  northkeepNote,
  holdsNoteMarker,
  startsWithNorthKeep,
  stripNoteMarker,
  type AnswerChoice,
  type QuestionState,
  type WaitReason,
  type Writer,
  type Pick,
  type PriorRecord,
  type AcceptInput,
  type AcceptDecision,
  type NotePhrase,
} from '@northkeep/domain';

/**
 * Built from text, because marking a memory changes its id. The two texts are
 * sorted, so the order an app names them in does not matter.
 */
export function pairKey(scope: string, textA: string, textB: string, provider?: CryptoProvider): string {
  return blake2bHex(pairKeyPayload(scope, textA, textB), provider);
}
