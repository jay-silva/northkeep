import { Buffer } from 'buffer';

declare const global: { Buffer?: typeof Buffer };

if (typeof global.Buffer === 'undefined') {
  global.Buffer = Buffer;
}


type WithResolvers<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

const P = Promise as unknown as { withResolvers?: <T>() => WithResolvers<T> };
if (typeof P.withResolvers !== 'function') {
  P.withResolvers = function withResolvers<T>(): WithResolvers<T> {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

const g = globalThis as unknown as { structuredClone?: (value: unknown) => unknown };
if (typeof g.structuredClone !== 'function') {
  const clone = (value: unknown, seen: Map<object, unknown>): unknown => {
    if (value === null || typeof value !== 'object') return value;
    const obj = value as object;
    const existing = seen.get(obj);
    if (existing !== undefined) return existing;
    if (obj instanceof Date) return new Date(obj.getTime());
    if (ArrayBuffer.isView(obj)) return (obj as unknown as { slice(): unknown }).slice();
    if (obj instanceof ArrayBuffer) return obj.slice(0);
    if (Array.isArray(obj)) {
      const out: unknown[] = [];
      seen.set(obj, out);
      for (const item of obj) out.push(clone(item, seen));
      return out;
    }
    if (obj instanceof Map) {
      const out = new Map();
      seen.set(obj, out);
      for (const [k, v] of obj) out.set(clone(k, seen), clone(v, seen));
      return out;
    }
    if (obj instanceof Set) {
      const out = new Set();
      seen.set(obj, out);
      for (const v of obj) out.add(clone(v, seen));
      return out;
    }
    const out: Record<string, unknown> = {};
    seen.set(obj, out);
    for (const [k, v] of Object.entries(obj)) out[k] = clone(v, seen);
    return out;
  };
  g.structuredClone = (value: unknown) => clone(value, new Map());
}
