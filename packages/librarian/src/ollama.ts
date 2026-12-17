import { hostPlatform, ollamaStartHint, thisDevicePhrase, type Embedder } from '@northkeep/core';

const DEFAULT_URL = 'http://127.0.0.1:11434';
export const EXTRACT_MODEL = process.env.NORTHKEEP_EXTRACT_MODEL ?? 'llama3.2:3b';
export const EMBED_MODEL = process.env.NORTHKEEP_EMBED_MODEL ?? 'nomic-embed-text';
export const REVIEW_MODEL_PREFERRED = process.env.NORTHKEEP_REVIEW_MODEL ?? 'qwen2.5:14b';
export const REVIEW_MODEL_FALLBACK = 'qwen2.5:7b';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function ollamaUrl(): string {
  const url = process.env.NORTHKEEP_OLLAMA_URL ?? DEFAULT_URL;
  const parsed = new URL(url);
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `Refusing non-local Ollama URL "${url}": conversation plaintext never leaves this machine.`,
    );
  }
  return url.replace(/\/$/, '');
}

export interface PullProgress {
  status: string;
  completedBytes?: number;
  totalBytes?: number;
}

export interface OllamaClient {
  /** True when Ollama is reachable AND the extraction model is pulled. */
  available(): Promise<boolean>;
  generateJson(prompt: string, opts?: { model?: string; timeoutMs?: number }): Promise<string>;
  embed(text: string): Promise<number[]>;
  pull(model: string, onProgress?: (p: PullProgress) => void): Promise<void>;
}

export function parseOllamaProgressLine(line: string): PullProgress | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  let obj: { status?: unknown; error?: unknown; completed?: unknown; total?: unknown };
  try {
    obj = JSON.parse(trimmed) as typeof obj;
  } catch {
    return null;
  }
  if (typeof obj.error === 'string') throw new Error(`Ollama pull failed: ${obj.error}`);
  if (typeof obj.status !== 'string') return null;
  const progress: PullProgress = { status: obj.status };
  if (typeof obj.completed === 'number') progress.completedBytes = obj.completed;
  if (typeof obj.total === 'number') progress.totalBytes = obj.total;
  return progress;
}

export function createOllamaClient(): OllamaClient {
  const base = ollamaUrl();
  return {
    async available(): Promise<boolean> {
      try {
        // redirect:'error' everywhere — a 307 from a hostile process squatting
        // the port would otherwise re-send our plaintext to its Location.
        const res = await fetch(`${base}/api/tags`, {
          signal: AbortSignal.timeout(2000),
          redirect: 'error',
        });
        if (!res.ok) return false;
        const body = (await res.json()) as { models?: Array<{ name?: string }> };
        const wanted = EXTRACT_MODEL.split(':')[0]!;
        return (body.models ?? []).some((m) => (m.name ?? '').startsWith(wanted));
      } catch {
        return false;
      }
    },
    async generateJson(prompt: string, opts?: { model?: string; timeoutMs?: number }): Promise<string> {
      const res = await fetch(`${base}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: opts?.model ?? EXTRACT_MODEL,
          prompt,
          format: 'json',
          stream: false,
          options: { temperature: 0.1 },
        }),
        signal: AbortSignal.timeout(opts?.timeoutMs ?? 120_000),
        redirect: 'error',
      });
      if (!res.ok) throw new Error(`Ollama returned HTTP ${res.status}.`);
      const body = (await res.json()) as { response?: string };
      return body.response ?? '';
    },
    async embed(text: string): Promise<number[]> {
      const res = await fetch(`${base}/api/embed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: EMBED_MODEL, input: text }),
        signal: AbortSignal.timeout(60_000),
        redirect: 'error',
      });
      if (!res.ok) throw new Error(`Ollama embeddings returned HTTP ${res.status}.`);
      const body = (await res.json()) as { embeddings?: number[][]; embedding?: number[] };
      const vec = body.embeddings?.[0] ?? body.embedding;
      if (!Array.isArray(vec) || vec.length === 0) {
        throw new Error('Ollama returned no embedding vector.');
      }
      return vec;
    },
    async pull(model: string, onProgress?: (p: PullProgress) => void): Promise<void> {
      const res = await fetch(`${base}/api/pull`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: model, stream: true }),
        signal: AbortSignal.timeout(60 * 60_000),
        redirect: 'error',
      });
      if (!res.ok) throw new Error(`Ollama pull returned HTTP ${res.status}.`);
      if (!res.body) throw new Error('Ollama pull returned no response body.');

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const drain = (chunk: string): void => {
        buffer += chunk;
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          const progress = parseOllamaProgressLine(line);
          if (progress) onProgress?.(progress);
        }
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        drain(decoder.decode(value, { stream: true }));
      }
      drain(decoder.decode()); // flush any multi-byte remainder
      const tail = parseOllamaProgressLine(buffer);
      if (tail) onProgress?.(tail);
    },
  };
}

export function createOllamaEmbedder(client: OllamaClient = createOllamaClient()): Embedder {
  return {
    model: EMBED_MODEL,
    embed: (text: string) => client.embed(text),
  };
}

export async function ollamaState(): Promise<'not-installed' | 'no-models' | 'ready'> {
  const base = ollamaUrl();
  try {
    const res = await fetch(`${base}/api/tags`, {
      signal: AbortSignal.timeout(2000),
      redirect: 'error',
    });
    if (!res.ok) return 'no-models';
    const body = (await res.json()) as { models?: unknown };
    const count = Array.isArray(body.models) ? body.models.length : 0;
    return count > 0 ? 'ready' : 'no-models';
  } catch {
    return 'not-installed';
  }
}

export async function hasOllamaModel(tag: string): Promise<boolean> {
  const base = ollamaUrl();
  try {
    const res = await fetch(`${base}/api/tags`, {
      signal: AbortSignal.timeout(2000),
      redirect: 'error',
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { models?: Array<{ name?: string }> };
    return (body.models ?? []).some((m) => {
      const name = m.name ?? '';
      if (name === tag) return true;
      if (!tag.includes(':') && name === `${tag}:latest`) return true;
      return name.startsWith(`${tag}-`);
    });
  } catch {
    return false;
  }
}

function reviewRefuseRemedy(): string {
  return 'Start Ollama with: ' + ollamaStartHint(hostPlatform()) + '. Then pull a review model: ollama pull qwen2.5:14b';
}

export async function resolveReviewModel(): Promise<string> {
  const state = await ollamaState();
  if (state === 'not-installed') {
    throw new Error(
      `Ollama is not running. The memory review pass needs a local model. ${reviewRefuseRemedy()}`,
    );
  }
  const override = process.env.NORTHKEEP_REVIEW_MODEL;
  if (override !== undefined && override.length > 0) {
    if (!(await hasOllamaModel(override))) {
      throw new Error(
        `Review model "${override}" is not available on ${thisDevicePhrase()}. Pull it with: ollama pull ${override}. ${reviewRefuseRemedy()}`,
      );
    }
    return override;
  }
  if (await hasOllamaModel('qwen2.5:14b')) return 'qwen2.5:14b';
  if (await hasOllamaModel(REVIEW_MODEL_FALLBACK)) return REVIEW_MODEL_FALLBACK;
  throw new Error(
    `Neither qwen2.5:14b nor qwen2.5:7b is available. ${reviewRefuseRemedy()}`,
  );
}
