import {
  detectLocalModel,
  type LocalModelResolution,
} from '@northkeep/platform-mobile/dist/local-model/index.js';

let cached: Promise<LocalModelResolution> | null = null;

export function getLocalModel(): Promise<LocalModelResolution> {
  if (!cached) cached = detectLocalModel();
  return cached;
}

export function resetLocalModel(): void {
  cached = null;
}
