import { createHash } from 'node:crypto';
import type { Embedder } from '@northkeep/core';

export interface CachedEmbedder extends Embedder {
  clear(): void;
  readonly size: number;
}

export function createCachedEmbedder(inner: Embedder, maxEntries = 8192): CachedEmbedder {
  const cache = new Map<string, number[]>();
  const keyFor = (text: string): string =>
    `${inner.model} ${createHash('sha256').update(text, 'utf8').digest('hex')}`;
  return {
    model: inner.model,
    async embed(text: string): Promise<number[]> {
      const key = keyFor(text);
      const hit = cache.get(key);
      if (hit !== undefined) {
        // Refresh recency: Map iteration order is insertion order.
        cache.delete(key);
        cache.set(key, hit);
        return hit.slice();
      }
      const vec = await inner.embed(text);
      if (!Array.isArray(vec) || vec.length === 0) return vec;
      cache.set(key, vec.slice());
      while (cache.size > maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      return vec;
    },
    clear(): void {
      cache.clear();
    },
    get size(): number {
      return cache.size;
    },
  };
}
