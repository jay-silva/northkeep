import { describe, expect, it } from 'vitest';
import { summaryChange, viewChange } from '@northkeep/core';
import { keepPlace, plainHeadings, spokenChange } from '../src/lib/change-words';

describe('changed words read aloud', () => {
  it('says which words go and which come in', () => {
    expect(spokenChange(viewChange('Calls are fine on Sunday.', 'Calls are fine on Monday.'))).toBe('Calls are fine on Removed: Sunday. Added: Monday. .');
  });

  it('names a hidden character and reads both versions when they look the same', () => {
    expect(spokenChange(viewChange('Pay the bank.', 'Pay the ba\u200bnk.'))).toContain('Added: ba (hidden character) nk');
    expect(spokenChange(viewChange('one two', 'one  two'))).toMatch(/Before: one two\. After: one {2}two/);
  });

  it('says where a fact came from, apart from any warning', () => {
    const now = { title: 'Tea', entity_kind: null, content: 'Tea at four [m:one]' };
    const change = summaryChange(now, { ...now, content: 'Tea at four [m:two]' }, (id) => ({ content: `Memory ${id}`, changed: false }));
    expect(spokenChange(change.text!)).toBe('Tea at four Removed: (from memory 1). Added: (from memory 2).');
  });

  it('drops heading marks only at the start of a line', () => {
    expect(plainHeadings('## Facts\nRoom # 4\n### Later')).toBe('Facts\nRoom # 4\nLater');
    expect(plainHeadings('# 7 Main St')).toBe('# 7 Main St');
    expect(plainHeadings('## 5', false)).toBe('## 5');
  });

  it('never puts another change in the place of the one being read', () => {
    const a = { id: 'a' };
    const b = { id: 'b' };
    expect(keepPlace([b, a], 'a', new Set())).toEqual({ current: a, gone: false });
    expect(keepPlace([b], 'a', new Set())).toEqual({ current: undefined, gone: true });
    expect(keepPlace([b], 'a', new Set(['a']))).toEqual({ current: b, gone: false });
    expect(keepPlace([b], null, new Set())).toEqual({ current: b, gone: false });
  });
});
