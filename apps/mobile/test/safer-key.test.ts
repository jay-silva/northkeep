import { describe, expect, it, vi } from 'vitest';
import { afterStartAgain, isMovedAway, keyRow } from '../src/lib/connect-flow.js';

describe('the pages for a safer recovery key (ADR 0116)', () => {
  it('offers to close the old copy first, then says whether the folders arrived', () => {
    expect(afterStartAgain({ old_open: true, sent: true })).toEqual({ step: 'close', then: 'new' });
    expect(afterStartAgain({ old_open: true, sent: false })).toEqual({ step: 'close', then: 'empty' });
    expect(afterStartAgain({ old_open: false, sent: false })).toEqual({ step: 'empty', then: null });
  });

  it('leads back to sending the folders before closing the old copy', () => {
    const at = { ready: true, sharing: true, unsent: true, old_open: true };
    expect(keyRow(null, at)).toBe('unsent');
    expect(keyRow(null, { ...at, unsent: false })).toBe('old');
    expect(keyRow(null, { ...at, sharing: false })).toBe('old');
    expect(keyRow(null, { ...at, unsent: false, old_open: false })).toBe(null);
    expect(keyRow(null, { ...at, ready: false })).toBe(null);
    expect(keyRow('moved', at)).toBe('moved');
  });

  it('treats a refusal as a moved copy only when the server says so', async () => {
    const page = vi.fn(async () => 'moved');
    expect(await isMovedAway({ errorKind: 'network' }, page)).toBe(false);
    expect(page).not.toHaveBeenCalled();
    expect(await isMovedAway({ errorKind: 'moved' }, page)).toBe(true);
    expect(page).toHaveBeenCalledWith(true);
    expect(await isMovedAway({ errorKind: 'deleted' }, async () => null)).toBe(false);
    expect(await isMovedAway({ errorKind: 'moved' }, async () => { throw new Error('offline'); })).toBe(false);
  });
});
