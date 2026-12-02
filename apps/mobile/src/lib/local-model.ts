import {
  detectLocalModel,
  type LocalModelResolution,
} from '@northkeep/platform-mobile/dist/local-model/index.js';

let cached: Promise<LocalModelResolution> | null = null;

/** Memoized on-device model detection used by `model-eval.tsx` diagnostics. */
export function getLocalModel(): Promise<LocalModelResolution> {
  if (!cached) cached = detectLocalModel();
  return cached;
}

export function resetLocalModel(): void {
  cached = null;
}
