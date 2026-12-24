import { AppleFMModel } from './apple-fm.js';
import { LlamaRnModel, type LlamaRnModelConfig } from './llama-rn.js';
import type { LocalBackend, LocalModel } from './types.js';

export interface LocalModelResolution {
  model: LocalModel | null;
  backend: LocalBackend | 'none';
  reason: string;
}

export interface DetectOptions {
  /** Provide to allow the llama fallback; omit to consider Apple only. */
  llama?: LlamaRnModelConfig;
  override?: LocalModel | null;
}

export async function detectLocalModel(options: DetectOptions = {}): Promise<LocalModelResolution> {
  if (options.override !== undefined) {
    const m = options.override;
    return m
      ? { model: m, backend: m.backend, reason: `override: ${m.backend}` }
      : { model: null, backend: 'none', reason: 'override: none' };
  }

  const applePrimary = new AppleFMModel();
  if (await applePrimary.isReady()) {
    return { model: applePrimary, backend: 'apple', reason: 'Apple Intelligence available' };
  }

  if (options.llama) {
    const llama = new LlamaRnModel(options.llama);
    if (await llama.isReady()) {
      return { model: llama, backend: 'llama', reason: `llama.rn model loaded (${llama.label})` };
    }
    return {
      model: null,
      backend: 'none',
      reason: 'Apple Intelligence unavailable and the local model file did not load',
    };
  }

  return {
    model: null,
    backend: 'none',
    reason: 'Apple Intelligence unavailable and no local model configured',
  };
}
