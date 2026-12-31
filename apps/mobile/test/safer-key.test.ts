import { describe, expect, it, vi } from 'vitest';
import { afterStartAgain, isMovedAway } from '../src/lib/connect-flow.js';

describe('the pages for a safer recovery key (ADR 0116)', () => {
  it('offers to close the old copy first, then says whether the folders arrived', () => {
    expect(afterStartAgain({ old_open: true, sent: true })).toEqual({ step: 'close', then: 'new' });
    expect(afterStartAgain({ old_open: true, sent: false })).toEqual({ step: 'close', then: 'empty' });
    expect(afterStartAgain({ old_open: false, sent: false })).toEqual({ step: 'empty', then: null });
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
