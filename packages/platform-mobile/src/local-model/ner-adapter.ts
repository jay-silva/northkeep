import {
  NerPassTimeoutError,
  extractNerText,
  runPerKindNer,
  type NerPassEvent,
} from './per-kind-ner.js';
import { ENTITY_JSON_SCHEMA, type LocalModel } from './types.js';

export interface LocalPullProgress {
  status: string;
  completedBytes?: number;
  totalBytes?: number;
}

export interface LocalNerClient {
  available(): Promise<boolean>;
  generateJson(prompt: string): Promise<string>;
  embed(text: string): Promise<number[]>;
  pull(model: string, onProgress?: (p: LocalPullProgress) => void): Promise<void>;
}

const GENERATE_TIMEOUT_MS = 25_000;
const READY_TIMEOUT_MS = 5_000;

function withTimeout<T>(
  p: Promise<T>,
  ms: number,
  what: string,
  makeError: (message: string) => Error = (message) => new Error(message),
): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(makeError(`${what} timed out after ${ms}ms`)), ms),
    ),
  ]);
}

export interface LocalNerHooks {
  onNerPass?: (event: NerPassEvent) => void;
}

export function createLocalNerClient(model: LocalModel, hooks?: LocalNerHooks): LocalNerClient {
  return {
    available: () =>
      withTimeout(Promise.resolve(model.isReady()), READY_TIMEOUT_MS, 'local model isReady').catch(
        () => false,
      ),
    generateJson: async (prompt: string) => {
      const text = extractNerText(prompt);
      if (text === null) {
        const start = Date.now();
        try {
          const raw = await withTimeout(
            model.generateStructured(prompt, ENTITY_JSON_SCHEMA),
            GENERATE_TIMEOUT_MS,
            'local NER',
          );
          hooks?.onNerPass?.({ pass: 'single', ok: true, ms: Date.now() - start, raw });
          return raw;
        } catch (err) {
          hooks?.onNerPass?.({
            pass: 'single',
            ok: false,
            ms: Date.now() - start,
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }
      }
      return runPerKindNer(
        text,
        (passPrompt, timeoutMs) =>
          withTimeout(
            model.generateStructured(passPrompt, ENTITY_JSON_SCHEMA),
            timeoutMs,
            'local NER pass',
            (message) => new NerPassTimeoutError(message),
          ),
        { onPass: hooks?.onNerPass },
      );
    },
    embed: () => {
      throw new Error('LocalNerClient does not provide embeddings (Tier-2 NER only).');
    },
    pull: () => {
      throw new Error('LocalNerClient does not pull models (managed by the app model store).');
    },
  };
}
