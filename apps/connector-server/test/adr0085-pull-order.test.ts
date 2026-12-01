import crypto from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { createConnectorServer } from '../src/create-server.js';
import { sha256hex } from '../src/hash.js';
import { NeonConnectorStorage } from '../src/neon-storage.js';
import { InMemoryConnectorStorage, type ConnectorStorage } from '../src/storage.js';
import { TEST_PEPPER_B64, connectMcpApp, pgliteAsNeon, startServer } from './adr0061-support.js';

/**
 * Pulls that meet a change from another device or an app, over HTTP on both stores.
 * The change lands in every gap between the pull's storage calls. Fictional facts only.
 */

process.env.CONNECTOR_KEK_PEPPER = TEST_PEPPER_B64;
type Replace = { replace_id: string; scope: string; old_id: string; new_id: string };

for (const kind of ['memory', 'pglite'] as const) {
  describe(`queued replacements in a pull (${kind})`, { timeout: 120_000 }, () => {
    let real: any;
    beforeAll(async () => {
      real = kind === 'memory' ? new InMemoryConnectorStorage() : new NeonConnectorStorage('postgres://unused', pgliteAsNeon(new PGlite()));
      if (kind === 'pglite') await real.ensureSchema();
    }, 60_000);

    /** A new account sharing harbor and boats, with one app. While counting, `hook.run` fires once, at storage call `hook.at`. */
    async function world(opts: { enforce: boolean } = { enforce: true }) {
      const hook = { counting: false, at: -1, when: 'before' as 'before' | 'after', run: async () => {}, fired: false, calls: [] as string[] };
      const fire = async () => {
        hook.counting = false;
        await hook.run();
        hook.fired = true;
        hook.counting = true;
      };
      const store = new Proxy(real, {
        get(target, name: string) {
          const value = target[name];
          if (typeof value !== 'function') return value;
          return async (...args: unknown[]) => {
            if (!hook.counting) return value.apply(target, args);
            const mine = hook.calls.push(name) - 1;
            if (mine === hook.at && hook.when === 'before') await fire();
            const out = await value.apply(target, args);
            if (mine === hook.at && hook.when === 'after') await fire();
            return out;
          };
        },
      }) as ConnectorStorage;
      const token = crypto.randomBytes(24).toString('hex');
      const account = sha256hex(token);
      const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      const { base, close } = await startServer(() =>
        createConnectorServer(store, { maintenance: { run: false, purge: false, notes: ['test'] } as any, maintenanceLog: () => {}, tombstoneEnforce: opts.enforce }),
      );
      const push = async (scopes: string[], ids: string[], sharedAt?: string) => {
        const entries = scopes.flatMap((s) => ids.map((id) => ({ entry_id: `${s}-${id}`, entry_hash: 'h', scope: s, type: 'semantic', content: `The ${s} office is on Bay Street (${id}).` })));
        const shared_at = sharedAt === undefined ? {} : Object.fromEntries(scopes.map((s) => [s, sharedAt]));
        const r = await fetch(`${base}/client/entries`, { method: 'PUT', headers, body: JSON.stringify({ scopes, entries, shared_at }) });
        expect(r.status).toBe(200);
      };
      const share = (...scopes: string[]) => push(scopes, ['old'], new Date(Date.now() + 60_000).toISOString());
      const unshare = async (scope: string) => {
        expect((await fetch(`${base}/client/scope/${scope}`, { method: 'DELETE', headers })).status).toBe(200);
      };
      const pull = async (v: number): Promise<Replace[]> => {
        const r = await fetch(`${base}/client/pending?v=${v}`, { headers });
        expect(r.status).toBe(200);
        return ((await r.json()) as { replaces: Replace[] }).replaces;
      };
      await share('harbor', 'boats');
      const pairing = (await (await fetch(`${base}/pair/start`, { method: 'POST', headers, body: '{}' })).json()) as { pairing_code: string };
      const app = await connectMcpApp(base, pairing.pairing_code);
      /** The app saves a replacement and is told it waits for the user. Returns the new memory's id. */
      const replace = async (scope: string): Promise<string> => {
        const r = await app('memory_remember', { content: `The ${scope} office is on Quay Street now.`, type: 'semantic', scope, replaces: `${scope}-old` });
        expect(r.text).toContain(`It replaces memory ${scope}-old once the user confirms it`);
        return /\(id: (conn_[0-9a-f]+)\)/.exec(r.text)![1]!;
      };
      const ack = async (serverId: string, localId: string) => {
        const acked = [{ server_id: serverId, local_entry_id: localId }];
        expect((await fetch(`${base}/client/ack`, { method: 'POST', headers, body: JSON.stringify({ acked }) })).status).toBe(200);
      };
      const unshared = async () => (await real.listTombstones(account)).map((t: { scope: string }) => t.scope);
      return { account, hook, push, share, unshare, pull, replace, ack, unshared, close };
    }
    type World = Awaited<ReturnType<typeof world>>;

    /** One pull per gap, each in its own account. Returns the gaps that went wrong. */
    async function everyGap(
      v: number,
      gaps: { afterLastCall: boolean },
      prepare: (w: World) => Promise<unknown>,
      change: (w: World) => Promise<unknown>,
      wrong: (w: World, pulled: Replace[]) => Promise<string | null>,
    ): Promise<string[]> {
      const run = async (at: number, when: 'before' | 'after') => {
        const w = await world();
        try {
          await prepare(w);
          Object.assign(w.hook, { at, when, counting: true, run: () => change(w) });
          const pulled = await w.pull(v);
          w.hook.counting = false;
          expect(w.hook.fired).toBe(at >= 0);
          const bad = at < 0 ? null : await wrong(w, pulled);
          return { calls: w.hook.calls, bad: bad === null ? [] : [`${when} call ${at} (${w.hook.calls[at]}): ${bad}`] };
        } finally {
          await w.close();
        }
      };
      const { calls } = await run(-1, 'before');
      expect(calls).toEqual(expect.arrayContaining(['listPendingEntries', 'listTombstones', 'listPendingForgets', 'listPendingReplaces', 'listEntries']));
      const found: string[] = [];
      for (let at = 0; at < calls.length; at++) {
        found.push(...(await run(at, 'before')).bad);
        if (at < calls.length - 1 || gaps.afterLastCall) found.push(...(await run(at, 'after')).bad);
      }
      return found;
    }

    for (const v of [3, 4, 5]) {
      it(`v${v}: a re-share and then a replacement: the replacement still waits`, async () => {
        let newId = '';
        const found = await everyGap(
          v,
          { afterLastCall: true },
          (w) => w.unshare('harbor'),
          async (w) => {
            await w.share('harbor');
            newId = await w.replace('harbor');
          },
          async (w) => {
            expect(await w.unshared()).toEqual([]);
            const [r, ...more] = await w.pull(v);
            return more.length === 0 && r?.scope === 'harbor' && r.old_id === 'harbor-old' && r.new_id === newId ? null : 'the replacement is gone';
          },
        );
        expect(found).toEqual([]);
      });

      it(`v${v}: another device's ack renames the new memory: the replacement still waits`, async () => {
        let newId = '';
        const found = await everyGap(
          v,
          { afterLastCall: true },
          async (w) => {
            newId = await w.replace('harbor');
          },
          (w) => w.ack(newId, 'harbor-new'),
          async (w) => {
            const [r, ...more] = await w.pull(v);
            return more.length === 0 && r?.old_id === 'harbor-old' && r.new_id === 'harbor-new' ? null : 'the replacement is gone';
          },
        );
        expect(found).toEqual([]);
      });

      // After its last read a pull has decided, so a later change counts as one that follows the pull.
      for (const again of v === 3 ? [false, true] : []) {
        it(`v${v}: an unshare${again ? ' and a re-share' : ''} before the last read: its replacement is not sent, another's is`, async () => {
          const found = await everyGap(
            v,
            { afterLastCall: false },
            async (w) => {
              await w.replace('harbor');
              await w.replace('boats');
            },
            async (w) => {
              await w.unshare('harbor');
              if (again) await w.share('harbor');
            },
            async (w, pulled) => {
              expect(await w.unshared()).toEqual(again ? [] : ['harbor']);
              const sent = pulled.map((r) => r.scope).join(', ');
              return sent === 'boats' ? null : `sent: ${sent}`;
            },
          );
          expect(found).toEqual([]);
        });
      }
    }

    it('a replacement queued late into an unshared collection is dropped, also when an old device put the memories back', async () => {
      const w = await world({ enforce: false });
      try {
        await w.unshare('harbor');
        // The app's save had passed its checks when the unshare landed.
        await real.enqueueReplace(w.account, { replaceId: 'rep_late', scope: 'harbor', oldId: 'harbor-old', newId: 'harbor-new' });
        await w.push(['harbor'], ['old', 'new']);
        expect(await w.unshared()).toEqual(['harbor']);
        expect((await real.listEntries(w.account)).map((e: { entryId: string }) => e.entryId)).toEqual(expect.arrayContaining(['harbor-old', 'harbor-new']));
        expect(await w.pull(3)).toEqual([]);
        expect(await real.listPendingReplaces(w.account)).toEqual([]);
      } finally {
        await w.close();
      }
    });
  });
}
