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

  isReady(): Promise<boolean>;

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
