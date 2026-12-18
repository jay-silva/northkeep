import type {
  LocalChatMessage,
  LocalGenerateOptions,
  LocalJsonSchema,
  LocalModel,
} from './types.js';

export interface LlamaRnModelConfig {
  /** file:// path to the downloaded GGUF (managed by the app model store). */
  modelPath: string;
  contextSize?: number;
  label?: string;
  maxTokens?: number;
}

const UNAVAILABLE =
  'The on-device llama backend is not enabled in this build (native iOS integration pending). Use Apple Intelligence or a cloud provider.';

export class LlamaRnModel implements LocalModel {
  readonly backend = 'llama' as const;
  readonly label: string;

  constructor(config: LlamaRnModelConfig) {
    this.label = config.label ?? 'Local model';
  }

  async isReady(): Promise<boolean> {
    return false;
  }

  async generateText(
    _messages: LocalChatMessage[],
    _options: LocalGenerateOptions = {},
  ): Promise<string> {
    throw new Error(UNAVAILABLE);
  }

  async generateStructured(_prompt: string, _schema: LocalJsonSchema): Promise<string> {
    throw new Error(UNAVAILABLE);
  }
}
