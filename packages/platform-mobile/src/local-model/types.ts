export type LocalBackend = 'apple' | 'llama';

export interface LocalChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LocalGenerateOptions {
  onToken?: (token: string) => void;
  signal?: AbortSignal;
  maxTokens?: number;
}

export type LocalJsonSchema = Record<string, unknown>;

export interface LocalModel {
  readonly backend: LocalBackend;
  readonly label: string;

  /**
   * True when this backend is present AND ready to generate on THIS device
   * (Apple Intelligence enabled + model resident; or a GGUF file loaded into a
   * llama context). Cheap to call; used by availability detection and the
   * loud-degradation check.
   */
  isReady(): Promise<boolean>;

  /**
   * Free-form chat completion for the on-device Converse provider. Returns the
   * complete reply; streams via `options.onToken` when the backend supports it.
   */
  generateText(messages: LocalChatMessage[], options?: LocalGenerateOptions): Promise<string>;

  generateStructured(prompt: string, schema: LocalJsonSchema): Promise<string>;

  dispose?(): Promise<void>;
}

export const ENTITY_JSON_SCHEMA: LocalJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['entities'],
  properties: {
    entities: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'kind'],
        properties: {
          text: { type: 'string' },
          kind: { type: 'string', enum: ['person', 'org', 'location'] },
        },
      },
    },
  },
};
