import { extractNerText } from '@northkeep/platform-mobile/dist/local-model/index.js';
import { spansToEntitiesJson, type NlTaggerSpan } from './nltagger-spans';


interface NlTaggerNative {
  tagNames(text: string): Promise<NlTaggerSpan[]>;
}

interface LocalPullProgress {
  status: string;
  completedBytes?: number;
  totalBytes?: number;
}

export interface NLTaggerNerClient {
  available(): Promise<boolean>;
  generateJson(prompt: string): Promise<string>;
  embed(text: string): Promise<number[]>;
  pull(model: string, onProgress?: (p: LocalPullProgress) => void): Promise<void>;
}

const EMPTY_ENTITIES = '{"entities":[]}';

export async function isNLTaggerNerAvailable(): Promise<boolean> {
  try {
    const { requireNativeModule } = await import('expo');
    requireNativeModule<NlTaggerNative>('NlTagger');
    return true;
  } catch {
    return false;
  }
}

export function createNLTaggerNerClient(): NLTaggerNerClient {
  return {
    available: () => isNLTaggerNerAvailable(),
    generateJson: async (prompt: string) => {
      const text = extractNerText(prompt);
      if (text === null) throw new Error('unexpected name-model prompt');
      if (text.trim().length === 0) return EMPTY_ENTITIES;
      const { requireNativeModule } = await import('expo');
      const NlTagger = requireNativeModule<NlTaggerNative>('NlTagger');
      const spans = await NlTagger.tagNames(text);
      return spansToEntitiesJson(spans ?? []);
    },
    embed: () => {
      throw new Error('NLTaggerNerClient does not provide embeddings (Tier-2 name net only).');
    },
    pull: () => {
      throw new Error('NLTaggerNerClient does not pull models (NLTagger is part of iOS).');
    },
  };
}
