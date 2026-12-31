import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ConnectorPushUnknownError,
  ConnectorStalePushError,
  LAPSED_UNSHARE_HINT,
  UNSHARE_FAILED_MESSAGE,
  UNSHARE_LOCAL_SAVE_FAILED_MESSAGE,
  vaultServerHash,
} from '@northkeep/sync';
import { ShareListChangedError } from '@northkeep/core';
import {
  CONNECTOR_NETWORK_MESSAGE,
  CONNECTOR_PRIVATE_BETA_MESSAGE,
  CONNECTOR_SUBSCRIPTION_MESSAGE,
  DEFAULT_CONNECTOR_SERVER_URL,
  NOTHING_SHARED_MESSAGE,
  PAIRING_CODE_TTL_SECONDS,
  PHONE_NOT_IN_SYNC_MESSAGE,
  PHONE_STALE_PUSH_MESSAGE,
  PhoneNotInSyncError,
  canSyncNow,
  classifyConnectorError,
  connectorSyncSummary,
  pairingTimeLeft,
  mcpUrlFor,
  heldMessage,
  newlySharedMessage,
  phoneVaultStamp,
  phoneVaultStampV2,
  runConnectorSyncNow,
  runShareScopes,
  runUnshareScope,
  scopeRows,
  shareIdFromConnectorToken,
  vaultServerHashForPhone,
  type ShareScopesPorts,
  selectAllScopes,
  shareAllTotals,
  PHONE_PUSH_UNKNOWN_MESSAGE,
  PHONE_SHARE_STALE_MESSAGE,
  type SharedScopeStore,
  unshareFailureText,
} from '../src/lib/connect-flow.js';
import {
  CONVERSATIONS_SCOPE,
  JOURNAL_PATTERN_SCHEDULED_TASK,
  JOURNAL_PATTERN_STANDING_INSTRUCTION,
  JOURNAL_SEED_MEMORY,
  hasConversationsScope,
} from '../src/lib/journal-recipe.js';

function memStore(initial: string[] = []) {
  let scopes = [...initial];
  const saves: string[][] = [];
  const store: SharedScopeStore = {
    load: async () => [...scopes],
    save: async (next: string[]) => {
      scopes = [...next];
      saves.push([...next]);
    },
  };
  return { store, saves, get: () => [...scopes] };
}

/**
 * runShareScopes over a memStore: `share` names are marked as a delta, as the
 * vault does it. In sync with no stamp, a refusal takes back every added mark
 * unless a test says otherwise, and each step is logged in order.
 */
function sharePorts(
  store: SharedScopeStore,
  share: string[],
  over: Partial<ShareScopesPorts> = {},
): { ports: ShareScopesPorts; steps: string[] } {
  const steps: string[] = [];
  const ports: ShareScopesPorts = {
    stamp: async () => {
      steps.push('stamp');
      return undefined;
    },
    mark: async () => {
      steps.push('mark');
      const before = await store.load();
      const added = share.filter((s) => !before.includes(s));
      const shared = [...before, ...added].sort();
      if (added.length > 0) await store.save(shared);
      return { added: added.map((scope) => ({ scope, unshared_at: null })), shared };
    },
    pushScopes: async () => ({ pushed: 0 }),
    marksToUndo: async (_error, added) => added,
    unmark: async (marks) => {
      steps.push('unmark');
      const scopes = marks.map((m) => m.scope);
      await store.save((await store.load()).filter((s) => !scopes.includes(s)));
    },
    syncVault: async () => {
      steps.push('vault push');
    },
    ...over,
  };
  return { ports, steps };
}

function expectSteeringClean(text: string) {
  expect(text).not.toMatch(/\$\s*\d/);
  expect(text).not.toMatch(/https?:|www\./i);
  expect(text).not.toMatch(/subscribe\b/i);
  expect(text).not.toMatch(/[—–]/);
}

describe('shareIdFromConnectorToken', () => {
  it('matches node:crypto sha256 hex (the value tokenHash() gives the allowlist)', () => {
    for (const token of ['abc123', 'f'.repeat(64), 'nk-connector-token-example']) {
      const expected = createHash('sha256').update(token, 'utf8').digest('hex');
      expect(shareIdFromConnectorToken(token)).toBe(expected);
    }
  });
});

describe('mcpUrlFor / defaults', () => {
  it('appends /mcp, stripping one trailing slash (desktop mcpUrl behavior)', () => {
    expect(mcpUrlFor('https://x.example')).toBe('https://x.example/mcp');
    expect(mcpUrlFor('https://x.example/')).toBe('https://x.example/mcp');
  });

  it('shows the current address when the phone is on the old hosted name', () => {
    expect(mcpUrlFor('https://northkeep-connector-server.vercel.app')).toBe('https://mcp.northkeep.ai/mcp');
    expect(mcpUrlFor('https://northkeep-connector-server.vercel.app/')).toBe('https://mcp.northkeep.ai/mcp');
    expect(mcpUrlFor('https://mcp.northkeep.ai')).toBe('https://mcp.northkeep.ai/mcp');
  });

  it('production default is https and the pairing TTL matches the server', () => {
    expect(DEFAULT_CONNECTOR_SERVER_URL).toBe('https://northkeep-connector-server.vercel.app');
    expect(PAIRING_CODE_TTL_SECONDS).toBe(600);
  });
});

describe('pairingTimeLeft', () => {
  it('says how long the code works, and when it stopped', () => {
    expect(pairingTimeLeft(600)).toBe('Good for 10 minutes.');
    expect(pairingTimeLeft(61)).toBe('Good for 2 minutes.');
    expect(pairingTimeLeft(9)).toBe('Good for 9 seconds.');
    expect(pairingTimeLeft(0)).toBe('This code ran out.');
    expect(pairingTimeLeft(-5)).toBe('This code ran out.');
  });
});

describe('scopeRows', () => {
  it('unions vault scopes with the shared list, counts live entries, and sorts', () => {
    const entries = [
      { scope: 'work' },
      { scope: 'work' },
      { scope: 'personal' },
    ];
    expect(scopeRows(entries, ['conversations', 'work'])).toEqual([
      { scope: 'conversations', count: 0, shared: true },
      { scope: 'personal', count: 1, shared: false },
      { scope: 'work', count: 2, shared: true },
    ]);
  });

  it('is empty for an empty vault with nothing shared', () => {
    expect(scopeRows([], [])).toEqual([]);
  });
});

describe('runShareScopes', () => {
  it('persists the mark (deduped, sorted) and pushes ALL shared scopes', async () => {
    const { store, get } = memStore(['work']);
    const pushedWith: string[][] = [];
    const outcome = await runShareScopes(
      sharePorts(store, ['conversations'], {
          pushScopes: async (scopes) => {
            pushedWith.push(scopes);
            return { pushed: 7 };
          },
      }).ports,
    );
    expect(outcome).toEqual({ kind: 'shared', scopes: ['conversations'], pushed: 7 });
    // The push must carry the FULL shared list, not just the new scope.
    expect(pushedWith).toEqual([[ 'conversations', 'work' ]]);
    expect(get()).toEqual(['conversations', 'work']);
  });

  it('rolls the mark back when the push fails, and classifies the 402 neutrally', async () => {
    const { store, saves, get } = memStore(['work']);
    const outcome = await runShareScopes(
      sharePorts(store, ['conversations'], {
          pushScopes: async () => {
            throw new Error('Connector server returned HTTP 402 on push.');
          },
      }).ports,
    );
    expect(outcome.kind).toBe('failed');
    if (outcome.kind === 'failed') {
      expect(outcome.errorKind).toBe('subscription-required');
      expect(outcome.message).toContain(CONNECTOR_SUBSCRIPTION_MESSAGE);
      expectSteeringClean(outcome.message);
    }
    expect(saves).toEqual([['conversations', 'work'], ['work']]);
    expect(get()).toEqual(['work']);
  });

  it('never rolls back a scope that was already shared before the call', async () => {
    const { store, get } = memStore(['conversations', 'work']);
    const outcome = await runShareScopes(
      sharePorts(store, ['work'], {
          pushScopes: async () => {
            throw new Error('Connector server returned HTTP 400 on push.');
          },
      }).ports,
    );
    expect(outcome.kind).toBe('failed');
    expect(get()).toEqual(['conversations', 'work']);
  });

  it('rollback removes only its OWN scope, keeping a concurrent writer\'s mark', async () => {
    const { store, get } = memStore(['work']);
    const outcome = await runShareScopes(
      sharePorts(store, ['conversations'], {
          pushScopes: async () => {
            await store.save(['concurrent', 'conversations', 'work']);
            throw new Error('Connector server returned HTTP 400 on push.');
          },
      }).ports,
    );
    expect(outcome.kind).toBe('failed');
    expect(get()).toEqual(['concurrent', 'work']);
  });

  it('maps a transport failure to the connector-flavored network copy', async () => {
    const { store, get } = memStore([]);
    const outcome = await runShareScopes(
      sharePorts(store, ['work'], {
          pushScopes: async () => {
            throw new TypeError('Network request failed');
          },
      }).ports,
    );
    expect(outcome).toEqual({ kind: 'failed', errorKind: 'network', message: CONNECTOR_NETWORK_MESSAGE });
    expect(get()).toEqual([]);
  });
});

describe('ADR 0111: Share all on the phone', () => {
  it('an unknown result keeps every mark, still syncs the vault, and offers Send again', async () => {
    const { store, get } = memStore(['work']);
    const { ports, steps } = sharePorts(store, ['a', 'b'], {
      pushScopes: async () => {
        throw new ConnectorPushUnknownError();
      },
      marksToUndo: async () => [],
    });
    expect(await runShareScopes(ports)).toEqual({ kind: 'kept', message: PHONE_PUSH_UNKNOWN_MESSAGE });
    expect(get()).toEqual(['a', 'b', 'work']);
    expect(steps).toEqual(['stamp', 'mark', 'vault push']);
    expect(PHONE_PUSH_UNKNOWN_MESSAGE).toContain('marked Shared');
    expect(readFileSync(fileURLToPath(new URL('../app/sharing/scopes.tsx', import.meta.url).href), 'utf8')).toMatch(/\{unsure \? <Button title="Send again"/);
    expectSteeringClean(PHONE_PUSH_UNKNOWN_MESSAGE);
  });

  it('a refusal takes back only the marks Cloud Connect does not hold', async () => {
    const { store, get } = memStore([]);
    const outcome = await runShareScopes(
      sharePorts(store, ['a', 'b'], {
        pushScopes: async () => {
          throw new Error('Connector server returned HTTP 400 on push.');
        },
        marksToUndo: async () => ['b'],
      }).ports,
    );
    expect(outcome.kind).toBe('failed');
    expect(get()).toEqual(['a']);
  });

  it('another device pushing first keeps the marks and says so', async () => {
    const { store, get } = memStore([]);
    const { ports } = sharePorts(store, ['a'], {
      pushScopes: async () => {
        throw new ConnectorStalePushError(9);
      },
    });
    expect(await runShareScopes(ports)).toEqual({ kind: 'kept', message: PHONE_SHARE_STALE_MESSAGE });
    expect(get()).toEqual(['a']);
    expect(PHONE_SHARE_STALE_MESSAGE).toContain('stays marked Shared');
  });

  it('a refused push still takes its marks back when Cloud Connect cannot be asked', async () => {
    const { store, get } = memStore(['work']);
    const outcome = await runShareScopes(
      sharePorts(store, ['a'], {
        pushScopes: async () => {
          throw new Error('refused before sending');
        },
        marksToUndo: async () => {
          throw new Error('refused before asking');
        },
      }).ports,
    );
    expect(outcome.kind).toBe('failed');
    expect(get()).toEqual(['work']);
  });

  it('says the marks stay when they could not be taken back', async () => {
    const { store, get } = memStore([]);
    const { ports } = sharePorts(store, ['a'], {
      pushScopes: async () => {
        throw new Error('Connector server returned HTTP 400 on push.');
      },
      unmark: async () => {
        throw new Error('Unlock the vault before changing sharing.');
      },
    });
    expect((await runShareScopes(ports)).kind).toBe('kept');
    expect(get()).toEqual(['a']);
  });

  it('marks and sends nothing when the list changed since it was shown', async () => {
    const { store, saves } = memStore([]);
    let pushes = 0;
    const outcome = await runShareScopes(
      sharePorts(store, ['a'], {
        mark: async () => {
          throw new ShareListChangedError('a');
        },
        pushScopes: async () => {
          pushes += 1;
          return { pushed: 0 };
        },
      }).ports,
    );
    expect(outcome).toEqual({ kind: 'failed', errorKind: 'other', message: new ShareListChangedError('a').message });
    expect([saves, pushes]).toEqual([[], 0]);
  });

  const row = (scope: string, count: number, bytes: number, extra = {}) => ({ scope, count, bytes, blocked: null, turned_off_before: false, ...extra });

  it('Select all skips what cannot be shared and what was turned off before', () => {
    const list = {
      scopes: [row('a', 1, 1), row('b', 1, 1, { turned_off_before: true }), row('c', 1, 1, { blocked: 'too_large' as const }), row('d', 1, 1)],
      shared: { count: 0, bytes: 0 },
    };
    expect(selectAllScopes(list)).toEqual(['a', 'd']);
  });

  it('counts what is already shared toward the limits', () => {
    const list = { scopes: [row('a', 10, 100), row('b', 1, 100)], shared: { count: 4990, bytes: 0 } };
    expect(shareAllTotals(list, new Set(['a']))).toEqual({ scopes: 1, count: 10, over: false });
    expect(shareAllTotals(list, new Set(['a', 'b']))).toEqual({ scopes: 2, count: 11, over: true });
    const heavy = { scopes: [row('a', 1, 2)], shared: { count: 1, bytes: 4 * 1024 * 1024 - 1 } };
    expect(shareAllTotals(heavy, new Set(['a'])).over).toBe(true);
  });
});

describe('runUnshareScope', () => {
  it('deletes server-side first, then drops the local mark', async () => {
    const { store, get } = memStore(['conversations', 'work']);
    const outcome = await runUnshareScope(
      { store, unshare: async () => ({ deleted: 4 }) },
      'conversations',
    );
    expect(outcome).toEqual({ kind: 'unshared', scope: 'conversations', deleted: 4 });
    expect(get()).toEqual(['work']);
  });

  it('ADR 0061: a failed unshare says it is still Shared, never subscription copy, even on a 402', async () => {
    const { store, get } = memStore(['conversations']);
    const outcome = await runUnshareScope(
      {
        store,
        unshare: async () => {
          throw new Error('Connector server returned HTTP 402 on unshare.');
        },
      },
      'conversations',
    );
    expect(outcome.kind).toBe('failed');
    if (outcome.kind === 'failed') {
      expect(outcome.message).toBe(UNSHARE_FAILED_MESSAGE);
      expect(outcome.message).not.toContain(CONNECTOR_SUBSCRIPTION_MESSAGE);
    }
    expect(get()).toEqual(['conversations']);
  });

  it('ADR 0061: server delete succeeded but the local save failed: says so', async () => {
    const outcome = await runUnshareScope(
      {
        store: {
          load: async () => ['conversations'],
          save: async () => {
            throw new Error('disk full');
          },
        },
        unshare: async () => ({ deleted: 2 }),
      },
      'conversations',
    );
    expect(outcome).toEqual({ kind: 'failed', errorKind: 'other', message: UNSHARE_LOCAL_SAVE_FAILED_MESSAGE });
  });

  it('ADR 0061: the Sharing screen shows each unshare failure message verbatim, with nothing appended', async () => {
    const local = await runUnshareScope(
      {
        store: { load: async () => ['c'], save: async () => { throw new Error('disk full'); } },
        unshare: async () => ({ deleted: 1 }),
      },
      'c',
    );
    const server = await runUnshareScope(
      { store: memStore(['c']).store, unshare: async () => { throw new Error('Connector server returned HTTP 500 on unshare.'); } },
      'c',
    );
    if (local.kind !== 'failed' || server.kind !== 'failed') throw new Error('expected failures');
    expect(unshareFailureText(local)).toBe(UNSHARE_LOCAL_SAVE_FAILED_MESSAGE);
    expect(unshareFailureText(server)).toBe(UNSHARE_FAILED_MESSAGE);
    const screen = readFileSync(fileURLToPath(new URL('../app/sharing/scopes.tsx', import.meta.url).href), 'utf8');
    expect(screen).toContain('unshareFailureText(outcome)');
    expect(screen).not.toContain('were not removed');
  });

  it('ADR 0061: a connector 402 adds the unshare sentence', () => {
    const r = classifyConnectorError(new Error('Connector server returned HTTP 402 on push.'));
    expect(r.message).toContain(LAPSED_UNSHARE_HINT);
    expect(r.message).not.toMatch(/\u2014/);
  });

  it('keeps the mark when the server delete fails (the server still holds copies)', async () => {
    const { store, saves, get } = memStore(['conversations']);
    const outcome = await runUnshareScope(
      {
        store,
        unshare: async () => {
          throw new Error('Connector server returned HTTP 500 on unshare.');
        },
      },
      'conversations',
    );
    expect(outcome.kind).toBe('failed');
    expect(saves).toEqual([]);
    expect(get()).toEqual(['conversations']);
  });
});

describe('runConnectorSyncNow', () => {
  it('refuses when nothing is shared', async () => {
    const { store } = memStore([]);
    const outcome = await runConnectorSyncNow({
      store,
      paired: async () => false,
      downSync: async () => {
        throw new Error('must not be called');
      },
    });
    expect(outcome).toEqual({ kind: 'nothing-shared', message: NOTHING_SHARED_MESSAGE });
  });

  it('down-syncs and reports the counts, with no port left that could push (ADR 0063 D1)', async () => {
    const { store } = memStore(['conversations']);
    const ports = {
      store,
      paired: async () => false,
      downSync: async () => ({ added: 3, forgotten: 0, deduped: 2, held: 0, held_scopes: [] }),
    };
    const outcome = await runConnectorSyncNow(ports);
    expect(Object.keys(ports).sort()).toEqual(['downSync', 'paired', 'store']);
    expect(outcome).toEqual({
      kind: 'synced',
      added: 3,
      forgotten: 0,
      deduped: 2,
      held: 0,
      held_scopes: [],
      newlyShared: [],
    });
  });

  it('reports the scope the fold marked Shared when paired with nothing shared', async () => {
    const { store } = memStore([]);
    const outcome = await runConnectorSyncNow({
      store,
      paired: async () => true,
      downSync: async () => {
        await store.save(['project:hosted-thing']);
        return { added: 1, forgotten: 0, deduped: 0, held: 0, held_scopes: [] };
      },
    });
    expect(outcome).toMatchObject({ kind: 'synced', added: 1, newlyShared: ['project:hosted-thing'] });
    expect(connectorSyncSummary(outcome as never)).toContain(newlySharedMessage('project:hosted-thing'));
    expect(newlySharedMessage('project:hosted-thing')).toBe('Hosted Thing came from a connected app, so it is shared. You can turn that off above.');
  });

  it('still refuses without a pairing, and never calls the connector', async () => {
    const { store } = memStore([]);
    const outcome = await runConnectorSyncNow({
      store,
      paired: async () => false,
      downSync: async () => {
        throw new Error('must not be called');
      },
    });
    expect(outcome).toEqual({ kind: 'nothing-shared', message: NOTHING_SHARED_MESSAGE });
  });

  it('reports a held project by its slug', async () => {
    const { store } = memStore([]);
    const outcome = await runConnectorSyncNow({
      store,
      paired: async () => true,
      downSync: async () => ({ added: 0, forgotten: 0, deduped: 0, held: 1, held_scopes: ['project:held-one'] }),
    });
    expect(outcome).toEqual({
      kind: 'synced',
      added: 0,
      forgotten: 0,
      deduped: 0,
      held: 1,
      held_scopes: ['project:held-one'],
      newlyShared: [],
    });
    const summary = connectorSyncSummary(outcome as never);
    expect(summary).toContain(heldMessage('Held One'));
    expect(summary).not.toContain('project:project:');
    expectSteeringClean(summary);
  });

  it('classifies the down-sync 402 (which has no "HTTP 402" token) neutrally', async () => {
    const { store } = memStore(['conversations']);
    const outcome = await runConnectorSyncNow({
      store,
      paired: async () => false,
      downSync: async () => {
        throw new Error('The connector server requires an active subscription (402) to down-sync.');
      },
    });
    expect(outcome.kind).toBe('failed');
    if (outcome.kind === 'failed') {
      expect(outcome.errorKind).toBe('subscription-required');
      expectSteeringClean(outcome.message);
    }
  });
});

describe('phoneVaultStamp (ADR 0063 D5 on the phone)', () => {
  const SERVER = 'https://sync.example.test';
  const status = { version: 7, sha256: 'a'.repeat(64) };

  it('hashes the sync server URL exactly as the desktop does, for the stored and the unnormalized form', () => {
    expect(vaultServerHashForPhone('https://sync.example.test')).toBe(vaultServerHash('https://sync.example.test'));
    expect(vaultServerHashForPhone('https://sync.example.test/')).toBe(vaultServerHash('https://sync.example.test'));
    expect(vaultServerHashForPhone('HTTPS://Sync.Example.Test')).toBe(vaultServerHash('https://sync.example.test'));
    expect(vaultServerHashForPhone('http://127.0.0.1:4321')).toBe(vaultServerHash('http://127.0.0.1:4321'));
    expect(vaultServerHashForPhone(SERVER)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('stamps the server version when the phone holds exactly the server bytes', () => {
    expect(phoneVaultStamp({ syncServerUrl: SERVER, status, localSha: status.sha256 })).toEqual({
      server: vaultServerHash(SERVER),
      version: 7,
    });
  });

  it('marks the version of a vault that syncs by changes the way the Mac does', () => {
    expect(phoneVaultStampV2('https://sync.example.test/', 41)).toEqual({ server: vaultServerHash(`${SERVER}#v2`), version: 41 });
    expect(phoneVaultStampV2(SERVER, 41).server).not.toBe(vaultServerHashForPhone(SERVER));
  });

  it('catches such a vault up before stamping, instead of asking the old sync route that refuses it', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/lib/vault-session.tsx', import.meta.url).href), 'utf8');
    const stamp = src.slice(src.indexOf('const connectorShareStamp = '), src.indexOf('const connectorPushScopes = '));
    expect(stamp.indexOf('isVaultOnV2(vaultRef.current)')).toBeGreaterThan(0);
    expect(stamp.indexOf('phoneVaultStampV2(')).toBeLessThan(stamp.indexOf('fetchRemoteStatus('));
  });

  it('sends no stamp with no sync server, like a desktop with no vault sync', () => {
    expect(phoneVaultStamp({ syncServerUrl: null, status: null, localSha: null })).toBeUndefined();
  });

  it('refuses when the phone holds other bytes, or the server has no vault yet', () => {
    for (const input of [
      { syncServerUrl: SERVER, status, localSha: 'b'.repeat(64) },
      { syncServerUrl: SERVER, status: null, localSha: 'b'.repeat(64) },
      { syncServerUrl: SERVER, status, localSha: null },
    ]) {
      expect(() => phoneVaultStamp(input)).toThrow(PhoneNotInSyncError);
    }
  });

  it('a phone that is not in sync refuses before writing anything: no mark, no Cloud Connect push, no vault push', async () => {
    const { store, saves } = memStore(['work']);
    let pushes = 0;
    const { ports, steps } = sharePorts(store, ['conversations'], {
      stamp: async () => phoneVaultStamp({ syncServerUrl: SERVER, status, localSha: 'b'.repeat(64) }),
      pushScopes: async () => {
        pushes += 1;
        return { pushed: 1 };
      },
    });
    const outcome = await runShareScopes(ports);
    expect(outcome).toEqual({ kind: 'failed', errorKind: 'other', message: PHONE_NOT_IN_SYNC_MESSAGE });
    expect(PHONE_NOT_IN_SYNC_MESSAGE).toBe(
      'This phone doesn’t match your other devices yet, so nothing was shared. Wait a minute, then share again.',
    );
    expect(saves).toEqual([]);
    expect(pushes).toBe(0);
    expect(steps).toEqual([]);
  });

  it('in sync: stamps before the mark, pushes with that stamp, and pushes the vault only after Cloud Connect accepted', async () => {
    const { store } = memStore([]);
    const stamped = phoneVaultStamp({ syncServerUrl: SERVER, status, localSha: status.sha256 });
    let sent: unknown = null;
    const { ports, steps } = sharePorts(store, ['work'], {
      stamp: async () => {
        steps.push('stamp');
        return stamped;
      },
      pushScopes: async (_scopes, stamp) => {
        steps.push('cloud push');
        sent = stamp;
        return { pushed: 2 };
      },
    });
    expect(await runShareScopes(ports)).toEqual({ kind: 'shared', scopes: ['work'], pushed: 2 });
    expect(steps).toEqual(['stamp', 'mark', 'cloud push', 'vault push']);
    expect(sent).toEqual({ server: vaultServerHashForPhone(SERVER), version: status.version });
  });

  it('a vault push that fails after Cloud Connect accepted keeps the share and its mark', async () => {
    const { store, get } = memStore([]);
    const { ports } = sharePorts(store, ['work'], {
      pushScopes: async () => ({ pushed: 3 }),
      syncVault: async () => {
        throw new Error('No device secret on this phone yet.');
      },
    });
    expect(await runShareScopes(ports)).toEqual({ kind: 'shared', scopes: ['work'], pushed: 3 });
    expect(get()).toEqual(['work']);
  });

  it('a refused share rolls its mark back and says why on the phone', async () => {
    const { store, get } = memStore([]);
    const outcome = await runShareScopes(
      sharePorts(store, ['work'], {
          pushScopes: async () => {
            throw new PhoneNotInSyncError();
          },
      }).ports,
    );
    expect(outcome).toEqual({ kind: 'failed', errorKind: 'other', message: PHONE_NOT_IN_SYNC_MESSAGE });
    expect(get()).toEqual([]);
  });

  it('a 428 says what the phone can do, never the Mac command', () => {
    expect(classifyConnectorError(new ConnectorStalePushError(9))).toEqual({
      kind: 'failed',
      errorKind: 'other',
      message: PHONE_STALE_PUSH_MESSAGE,
    });
    expect(PHONE_STALE_PUSH_MESSAGE).not.toContain('northkeep');
  });
});

describe('canSyncNow (the Sync button gate, ADR 0050)', () => {
  it('is off on a phone that never paired and shares nothing', () => {
    expect(canSyncNow({ sharedCount: 0, paired: false })).toBe(false);
  });
  it('is on for a paired phone with nothing shared, so a hosted project can arrive', () => {
    expect(canSyncNow({ sharedCount: 0, paired: true })).toBe(true);
  });
  it('is on whenever a scope is shared', () => {
    expect(canSyncNow({ sharedCount: 2, paired: false })).toBe(true);
    expect(canSyncNow({ sharedCount: 1, paired: true })).toBe(true);
  });
  it('agrees with runConnectorSyncNow: a paired phone with nothing shared reaches the server', async () => {
    let downSynced = 0;
    const outcome = await runConnectorSyncNow({
      store: { load: async () => [], save: async () => undefined } as unknown as SharedScopeStore,
      downSync: async () => {
        downSynced += 1;
        return { added: 0, forgotten: 0, deduped: 0, held: 0, held_scopes: [], skipped: 0 } as never;
      },
      paired: async () => true,
    });
    expect(downSynced).toBe(1);
    expect(outcome.kind).toBe('synced');
  });
});

describe('classifyConnectorError', () => {
  it('handles every 402 shape the connector client actually throws', () => {
    for (const msg of [
      'Connector server returned HTTP 402 on push.',
      'Connector server returned HTTP 402 on pairing.',
      'Connector server returned HTTP 402 on unshare.',
      'The connector server requires an active subscription (402) to down-sync.',
    ]) {
      const result = classifyConnectorError(new Error(msg));
      expect(result.errorKind).toBe('subscription-required');
      expectSteeringClean(result.message);
    }
  });

  it('gives the connector 403 its own private-beta copy (right noun, no "sync server")', () => {
    const result = classifyConnectorError(new Error('Connector server returned HTTP 403 on push.'));
    expect(result).toEqual({
      kind: 'failed',
      errorKind: 'not-enabled',
      message: CONNECTOR_PRIVATE_BETA_MESSAGE,
    });
    expect(result.message).not.toContain('sync server');
    expect(result.message).toContain('its owner has turned on');
    expectSteeringClean(result.message);
  });

  it('surfaces a 412 tombstone as other, never as a 409 re-push', () => {
    const msg =
      'This scope was unshared. Re-share it deliberately if you want it back. Conflicting scopes: work.';
    const result = classifyConnectorError(Object.assign(new Error(msg), { name: 'ConnectorTombstoneError' }));
    expect(result).toEqual({ kind: 'failed', errorKind: 'other', message: msg });
    expect(result.message).not.toMatch(/409|re-encrypt|Re-push your shared scopes/i);
    expect(result.message).not.toContain('\u2014');
  });

  it('passes the connector cap message (413) through unchanged', () => {
    const msg =
      'The connector server rejected the push: over the sharing caps (too many shared memories, or a memory is too large).';
    expect(classifyConnectorError(new Error(msg))).toEqual({
      kind: 'failed',
      errorKind: 'other',
      message: msg,
    });
  });
});

describe('connectorSyncSummary', () => {
  it('says what waits for the Mac (ADR 0063: the phone applies additions only)', () => {
    expect(connectorSyncSummary({ added: 0, forgotten: 0, deduped: 0, deferred: 1, conflicts: [] })).toBe(
      'No new memories from your AI apps. 1 change from your AI apps would replace or remove something here. Review on your Mac.',
    );
    expect(connectorSyncSummary({ added: 0, forgotten: 0, deduped: 0, deferred: 1, conflicts: [{}] })).toContain('2 changes from your AI apps');
    expect(connectorSyncSummary({ added: 1, forgotten: 0, deduped: 0, deferred: 0, conflicts: [] })).not.toContain('Review on your Mac');
  });

  it('names skipped rows so a dropped memory is never silent', () => {
    expect(connectorSyncSummary({ added: 0, forgotten: 0, deduped: 0, skipped: 1 })).toContain(
      '1 memory was skipped: its type is not one NorthKeep stores.',
    );
    expect(connectorSyncSummary({ added: 0, forgotten: 0, deduped: 0, skipped: 2 })).toContain('2 memories were skipped');
    expect(connectorSyncSummary({ added: 0, forgotten: 0, deduped: 0, skipped: 0 })).not.toContain('skipped');
  });

  it('reads naturally for the common cases', () => {
    expect(connectorSyncSummary({ added: 0, forgotten: 0, deduped: 0 })).toBe('No new memories from your AI apps.');
    expect(connectorSyncSummary({ added: 1, forgotten: 0, deduped: 0 })).toContain(
      '1 new memory from your AI apps came in.',
    );
    const full = connectorSyncSummary({ added: 2, forgotten: 1, deduped: 3 });
    expect(full).toContain('2 new memories from your AI apps came in.');
    expect(full).toContain('1 was deleted.');
    expect(full).toContain('3 were already here.');
  });

  it('never claims the phone pushed anything back (ADR 0063 D1)', () => {
    expect(connectorSyncSummary({ added: 2, forgotten: 0, deduped: 0 })).toBe('2 new memories from your AI apps came in.');
  });
});

describe('journal recipe (WS3) exact strings', () => {
  it('seeds the conversations scope BEFORE sharing (fail-closed order)', () => {
    expect(JOURNAL_SEED_MEMORY.scope).toBe(CONVERSATIONS_SCOPE);
    expect(CONVERSATIONS_SCOPE).toBe('conversations');
    expect(JOURNAL_SEED_MEMORY.type).toBe('semantic');
    expect(JOURNAL_SEED_MEMORY.content).toBe(
      'This folder holds notes my AI apps save about our chats.',
    );
  });

  it('carries the published patterns verbatim', () => {
    expect(JOURNAL_PATTERN_SCHEDULED_TASK).toBe(
      'Review my conversations from today. For each substantive one, write a two or three sentence summary. Store each summary in NorthKeep using memory_remember with type "episodic" and scope "conversations". Skip small talk and anything already stored.',
    );
    expect(JOURNAL_PATTERN_STANDING_INSTRUCTION).toBe(
      'Store this in NorthKeep as a procedural memory in scope "conversations": At the end of each substantive conversation, write a concise summary of it to NorthKeep as one episodic memory in scope "conversations". Do this when the conversation is winding down, or whenever I say "log this".',
    );
  });

  it('hasConversationsScope detects the scope', () => {
    expect(hasConversationsScope([{ scope: 'work' }])).toBe(false);
    expect(hasConversationsScope([{ scope: 'work' }, { scope: 'conversations' }])).toBe(true);
  });
});

describe('the user-facing copy stays steering-clean and em-dash-free', () => {
  it('audits every exported string', () => {
    for (const s of [
      CONNECTOR_SUBSCRIPTION_MESSAGE,
      CONNECTOR_NETWORK_MESSAGE,
      CONNECTOR_PRIVATE_BETA_MESSAGE,
      NOTHING_SHARED_MESSAGE,
      PHONE_NOT_IN_SYNC_MESSAGE,
      PHONE_STALE_PUSH_MESSAGE,
      JOURNAL_SEED_MEMORY.content,
      JOURNAL_PATTERN_SCHEDULED_TASK,
      JOURNAL_PATTERN_STANDING_INSTRUCTION,
          connectorSyncSummary({ added: 2, forgotten: 1, deduped: 1 }),
    ]) {
      expectSteeringClean(s);
    }
  });
});
