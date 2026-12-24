import { File, Paths } from 'expo-file-system';
import { EMPTY_REVIEW_STATE, parseReviewState, type ReviewState } from './review-flow';

const REVIEW_STATE_FILENAME = 'review-state.json';

function stateFile(): File {
  return new File(Paths.document, REVIEW_STATE_FILENAME);
}

export async function loadReviewState(): Promise<ReviewState> {
  try {
    const file = stateFile();
    return file.exists ? parseReviewState(file.textSync()) : EMPTY_REVIEW_STATE;
  } catch {
    return EMPTY_REVIEW_STATE;
  }
}

export async function saveReviewState(state: ReviewState): Promise<void> {
  const file = stateFile();
  if (!file.exists) file.create();
  file.write(JSON.stringify(state));
}

export async function clearReviewState(): Promise<void> {
  try {
    const file = stateFile();
    if (file.exists) file.delete();
  } catch {
    // Nothing to clear.
  }
}
