import { apple } from '@react-native-ai/apple';
import { generateText, streamText } from 'ai';
import type {
  LocalChatMessage,
  LocalGenerateOptions,
  LocalJsonSchema,
  LocalModel,
} from './types.js';

export class AppleFMModel implements LocalModel {
  readonly backend = 'apple' as const;
  readonly label = 'Apple Intelligence';

  async isReady(): Promise<boolean> {
    try {
      return apple.isAvailable();
    } catch {
      return false;
    }
  }

  async generateText(
    messages: LocalChatMessage[],
    options: LocalGenerateOptions = {},
  ): Promise<string> {
    const model = apple();
    if (options.onToken) {
      const result = streamText({
        model,
        messages,
        abortSignal: options.signal,
        ...(options.maxTokens !== undefined ? { maxOutputTokens: options.maxTokens } : {}),
      });
      let full = '';
      for await (const delta of result.textStream) {
        full += delta;
        options.onToken(delta);
      }
      return full;
    }
    const { text } = await generateText({
      model,
      messages,
      abortSignal: options.signal,
      ...(options.maxTokens !== undefined ? { maxOutputTokens: options.maxTokens } : {}),
    });
    return text;
  }

  async generateStructured(prompt: string, _schema: LocalJsonSchema): Promise<string> {
    const { text } = await generateText({
      model: apple(),
      messages: [{ role: 'user', content: prompt }],
    });
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    const sliced = start >= 0 && end > start ? text.slice(start, end + 1) : text;
    return sliced.replace(/"(text|kind)":\s*"(?:text|kind)":/g, '"$1":');
  }
}
