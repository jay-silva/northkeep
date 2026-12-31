import { describe, expect, it } from 'vitest';
import { viewChange } from '@northkeep/core';
import { plainHeadings, spokenChange } from '../src/lib/change-words';

describe('changed words read aloud', () => {
  it('says which words go and which come in', () => {
    expect(spokenChange(viewChange('Calls are fine on Sunday.', 'Calls are fine on Monday.'))).toBe('Calls are fine on Removed: Sunday. Added: Monday. .');
  });

  it('names a hidden character and reads both versions when they look the same', () => {
    expect(spokenChange(viewChange('Pay the bank.', 'Pay the ba\u200bnk.'))).toContain('Added: ba (hidden character) nk');
    expect(spokenChange(viewChange('one two', 'one  two'))).toMatch(/Before: one two\. After: one {2}two/);
  });

  it('drops heading marks only at the start of a line', () => {
    expect(plainHeadings('## Facts\nRoom # 4\n### Later')).toBe('Facts\nRoom # 4\nLater');
  });
});
