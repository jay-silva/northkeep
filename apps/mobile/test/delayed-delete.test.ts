import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDelayedDelete } from '../src/lib/delayed-delete.js';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('deleting several memories, with time to undo', () => {
  it('hides them at once, deletes nothing for ten seconds, then deletes them once', async () => {
    const d = createDelayedDelete();
    const run = vi.fn(async () => undefined);
    d.start(['a', 'b'], run, vi.fn());
    expect([...d.pending()]).toEqual(['a', 'b']);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run.mock.calls).toEqual([[['a', 'b']]]);
    expect(d.pending().size).toBe(0);
    expect(d.undo()).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('undo brings them back and nothing is ever deleted', async () => {
    const d = createDelayedDelete();
    const run = vi.fn(async () => undefined);
    d.start(['a'], run, vi.fn());
    expect(d.undo()).toBe(true);
    expect(d.pending().size).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).not.toHaveBeenCalled();
  });

  it('a second batch finishes the first at once, and undo then covers only the second', async () => {
    const d = createDelayedDelete();
    const run = vi.fn(async () => undefined);
    d.start(['a'], run, vi.fn());
    d.start(['b'], run, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(run.mock.calls).toEqual([[['a']]]);
    expect([...d.pending()]).toEqual(['b']);
    d.undo();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('one that comes due while the app is locked waits for the unlock, then runs once', async () => {
    const d = createDelayedDelete();
    const run = vi.fn(async () => undefined);
    d.start(['a'], run, vi.fn());
    d.setReady(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).not.toHaveBeenCalled();
    expect([...d.pending()]).toEqual(['a']);
    d.setReady(true);
    d.setReady(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(d.pending().size).toBe(0);
  });

  it('a delete that fails brings them back and says so', async () => {
    const d = createDelayedDelete();
    const failed = vi.fn();
    d.start(['a'], async () => { throw new Error('locked'); }, failed);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(d.pending().size).toBe(0);
  });

  describe('when the app is closed in the middle', () => {
    const disk = () => {
      let kept: string[] = [];
      return { load: () => [...kept], save: (ids: string[]) => void (kept = ids) };
    };

    it('finishes the delete at the next unlock, once', async () => {
      const store = disk();
      const before = createDelayedDelete();
      before.resume(store, vi.fn(), vi.fn());
      before.start(['a', 'b'], vi.fn(), vi.fn());
      vi.clearAllTimers();

      const run = vi.fn(async () => undefined);
      const after = createDelayedDelete();
      after.setReady(false);
      after.resume(store, run, vi.fn());
      expect([...after.pending()]).toEqual(['a', 'b']);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(run).not.toHaveBeenCalled();
      after.setReady(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(run.mock.calls).toEqual([[['a', 'b']]]);
      expect(store.load()).toEqual([]);
    });

    it('an undo is remembered too', () => {
      const store = disk();
      const d = createDelayedDelete();
      d.resume(store, vi.fn(), vi.fn());
      d.start(['a'], vi.fn(), vi.fn());
      expect(store.load()).toEqual(['a']);
      d.undo();
      expect(store.load()).toEqual([]);
    });

    it('a second batch is still remembered after the first is done', async () => {
      const store = disk();
      const d = createDelayedDelete();
      d.resume(store, vi.fn(), vi.fn());
      d.start(['a'], async () => undefined, vi.fn());
      d.start(['b'], async () => undefined, vi.fn());
      expect(store.load().sort()).toEqual(['a', 'b']);
      await vi.advanceTimersByTimeAsync(0);
      expect(store.load()).toEqual(['b']);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(store.load()).toEqual([]);
    });
  });
});
