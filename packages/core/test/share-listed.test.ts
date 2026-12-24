import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nodePlatform } from '@northkeep/platform-node';
import { KDF_INTERACTIVE, setPlatform, ShareListChangedError, Vault } from '../src/index.js';

describe('ADR 0111: the Share all list', () => {
  let dir: string;
  let vault: Vault;
  const add = (scope: string, content: string) => vault.remember({ content, type: 'semantic', scope, source: 'test' });

  beforeEach(() => {
    setPlatform(nodePlatform());
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-share-listed-'));
    vault = Vault.create({ path: path.join(dir, 'v.nkv'), passphrase: 'share listed', deviceSecret: Buffer.alloc(32, 4), kdf: KDF_INTERACTIVE });
  });
  afterEach(() => {
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('offers private scopes with counts and bytes, and leaves out the inbox and shared ones', () => {
    add('work', 'Caf\u00e9');
    add('work', 'two');
    add('home', 'one');
    add('inbox', 'staged');
    add('open', 'already');
    vault.setScopeShared('open', true);
    const list = vault.shareableScopes();
    expect(list.scopes.map((s) => [s.scope, s.count, s.bytes, s.blocked])).toEqual([
      ['home', 1, 3, null],
      ['work', 2, 8, null],
    ]);
    expect(list.shared).toEqual({ count: 1, bytes: 7 });
  });

  it('blocks a name that could never be unshared and a memory over the size limit', () => {
    add('..', 'dots');
    add('has space', 'name');
    add('big', 'x'.repeat(8 * 1024 + 1));
    expect(Object.fromEntries(vault.shareableScopes().scopes.map((s) => [s.scope, s.blocked]))).toEqual({
      '..': 'name',
      'has space': 'name',
      big: 'too_large',
    });
    for (const scope of ['..', 'has space', 'big']) {
      expect(() => vault.shareListed([{ scope, count: 1 }])).toThrow(ShareListChangedError);
    }
    expect(vault.sharedScopes()).toEqual([]);
  });

  it('marks exactly the ticked scopes and reports only the marks it added', () => {
    for (const s of ['a', 'b', 'c']) add(s, s);
    vault.setScopeShared('a', true);
    expect(vault.shareListed([{ scope: 'a', count: 1 }, { scope: 'b', count: 1 }])).toEqual([{ scope: 'b', unshared_at: null }]);
    expect(vault.sharedScopes()).toEqual(['a', 'b']);
  });

  it('marks nothing at all when one scope grew, vanished or was never offered', () => {
    add('a', '1');
    add('b', '1');
    const shown = vault.shareableScopes().scopes.map(({ scope, count }) => ({ scope, count }));
    add('b', '2');
    expect(() => vault.shareListed(shown)).toThrow(/"b" changed since this list was shown/);
    expect(() => vault.shareListed([{ scope: 'a', count: 1 }, { scope: 'gone', count: 1 }])).toThrow(ShareListChangedError);
    expect(() => vault.shareListed([{ scope: 'inbox', count: 0 }])).toThrow(ShareListChangedError);
    expect(vault.sharedScopes()).toEqual([]);
  });

  it('tells a scope the person turned off from one whose share failed', () => {
    vault.close();
    vault = Vault.create({ path: path.join(dir, 'v10.nkv'), passphrase: 'share listed', deviceSecret: Buffer.alloc(32, 4), kdf: KDF_INTERACTIVE });
    vault.ensureSchema10();
    add('off', '1');
    add('failed', '1');
    vault.setScopeShared('off', true);
    vault.setScopeShared('off', false);
    const before = () => vault.shareableScopes().scopes.map((s) => [s.scope, s.turned_off_before]);
    expect(before()).toEqual([['failed', false], ['off', true]]);
    const marks = vault.markScopesShared(['off', 'failed']);
    expect(vault.sharedScopes()).toEqual(['failed', 'off']);
    vault.undoShareMarks(marks);
    expect(vault.sharedScopes()).toEqual([]);
    expect(before()).toEqual([['failed', false], ['off', true]]);
  });

  it('refuses to share one scope whose name could never be unshared, and leaves shared ones alone', () => {
    vault.setScopeShared('old name', true);
    expect(vault.markScopesShared(['old name'])).toEqual([]);
    expect(() => vault.markScopesShared(['ok', '..'])).toThrow(/cannot be shared/);
    expect(vault.sharedScopes()).toEqual(['old name']);
  });
});
