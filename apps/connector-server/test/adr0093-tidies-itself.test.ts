import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import * as core from '@northkeep/core';
import { KDF_INTERACTIVE, Vault, generateDeviceSecret, type MemoryEntry } from '@northkeep/core';
import { ackTidiesAfterPush, applyDownSync, deriveConnectorToken, fetchPending, pushSharedScopes, startPairing, tokenHash } from '@northkeep/sync';
import { createConnectorServer } from '../src/create-server.js';
import { decryptAnswer } from '../src/crypto.js';
import { InMemoryConnectorStorage, type ConnectorStorage } from '../src/storage.js';
import { NeonConnectorStorage } from '../src/neon-storage.js';
import * as conn from '../src/tidy.js';
import { REDIRECT_URI, pgliteAsNeon, startServer } from './adr0061-support.js';
import { TEST_PEPPER, testAccountDek } from './helpers.js';

/**
 * ADR 0093, the Cloud part: the connector in process, on each store, a device
 * vault sharing "harbor", and Cloud apps. Fictional facts only; temp files only.
 */

type Reply = { text: string; isError: boolean; value: Record<string, any> };

const put = (recordId: string, content: string, cap: number) => ({ recordId, content, cap, rowsMax: 200, named: [], scope: '' });

async function readRpc(resp: Response): Promise<any> {
  const text = await resp.text();
  const line = text.split('\n').find((l) => l.startsWith('data:'));
  return JSON.parse(line ? line.slice(5).trim() : text);
}

for (const kind of ['memory', 'pglite'] as const) {
  describe(`cleanup through Cloud Connect (${kind})`, () => {
    let storage: ConnectorStorage;
    let base = '';
    let close: () => Promise<void> = async () => {};
    let home = '';
    let device: Vault;
    let gate: MemoryEntry;
    let paint: MemoryEntry;
    let one: (tool: string, args?: Record<string, unknown>) => Promise<Reply>;
    const deviceSecret = generateDeviceSecret();
    const connToken = deriveConnectorToken(deviceSecret);
    const account = tokenHash(connToken);

    beforeEach(async () => {
      if (kind === 'memory') storage = new InMemoryConnectorStorage();
      else {
        const s = new NeonConnectorStorage('postgres://unused', pgliteAsNeon(new PGlite(), { numbersAsStrings: true }));
        await s.ensureSchema();
        storage = s;
        vi.stubEnv('CONNECTOR_KEK_PEPPER', Buffer.from(TEST_PEPPER).toString('base64'));
      }
      ({ base, close } = await startServer(() => createConnectorServer(storage)));
      home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nk-0093-c-'));
      device = Vault.create({ path: path.join(home, 'mac.nkv'), passphrase: 'synthetic harbor passphrase', deviceSecret, kdf: KDF_INTERACTIVE });
      for (const scope of ['harbor', 'boats']) device.setScopeShared(scope, true);
      gate = add('The gate is red.');
      paint = add('The gate was painted red in spring.');
      await push();
      one = await cloudApp('Cloud One');
    }, 60_000);
    afterEach(async () => {
      device.close();
      await close();
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    });

    const add = (content: string, scope = 'harbor') => device.remember({ content, type: 'semantic', scope, source: 'cli' });
    const push = async () => {
      device.save();
      return pushSharedScopes({ server: base, deviceSecret, scopes: device.sharedScopes(), vault: device });
    };
    /** Sync now: pull, push, then the acknowledgement. */
    const sync = async (approve: { forget_ids?: string[] } = {}) => {
      const pulled = await applyDownSync({ server: base, deviceSecret, vault: device, approve });
      await push();
      await ackTidiesAfterPush({ server: base, deviceSecret, held: pulled });
      return pulled;
    };
    const live = (scope = 'harbor') => device.list({ scope }).map((e) => e.content).sort();
    const waiting = async () => (await storage.readReports(account)).records.filter((a) => a.origin === 'tidy');
    const apply = (items: unknown[], extra: Record<string, unknown> = {}) => one('memory_tidy_apply', { items, said: 'Yes, do it.', ...extra });
    const list = async () => (await one('memory_list')).text;

    async function cloudApp(name: string) {
      const pairingCode = await startPairing({ server: base, deviceSecret });
      const reg = (await fetch(`${base}/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT_URI], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: 'mcp' }),
      }).then((r) => r.json())) as { client_id: string };
      const verifier = crypto.randomBytes(32).toString('base64url');
      const challenge = crypto.createHash('sha256').update(verifier).digest().toString('base64url');
      const resource = `${base}/mcp`;
      const consent = await fetch(`${base}/consent`, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, redirect: 'manual',
        body: new URLSearchParams({ client_id: reg.client_id, redirect_uri: REDIRECT_URI, code_challenge: challenge, state: 's', scope: 'mcp', resource, pairing_code: pairingCode }).toString(),
      });
      const code = new URL(consent.headers.get('location')!).searchParams.get('code')!;
      const tok = (await fetch(`${base}/token`, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: reg.client_id, code_verifier: verifier, resource }),
      }).then((r) => r.json())) as { access_token: string };
      return async (tool: string, args: Record<string, unknown> = {}): Promise<Reply> => {
        const call = await readRpc(await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${tok.access_token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
        }));
        const text = (call?.result?.content?.[0]?.text as string | undefined) ?? call?.error?.message ?? '';
        return { text, isError: call?.result?.isError === true || Boolean(call?.error), value: call?.result?.structuredContent ?? {} };
      };
    }

    it('keep one: shows at once, the Mac takes it in with no question, the push keeps it', async () => {
      const said = await apply([{ kind: 'keep_one', keep: paint.id, retire: [gate.id], reason: 'Same fact' }]);
      expect(said.value.results).toMatchObject([{ applied: true, kind: 'keep_one', changed: [gate.id], kept: paint.id }]);
      expect(await list()).not.toContain('The gate is red.');
      expect((await one('memory_retrieve', { query: 'gate red' })).text).not.toContain(gate.id);
      expect((await one('search', { query: 'gate red' })).text).not.toContain(gate.id);
      expect((await one('fetch', { id: gate.id })).isError).toBe(true);
      expect((await one('fetch', { id: paint.id })).value.text).toBe(paint.content);
      expect(live()).toHaveLength(2);
      const pulled = await sync();
      expect(pulled.cloud_tidies).toEqual({ applied: 1, refused: 0, undone: 0, undo_refused: 0, deferred: 0 });
      expect(pulled.needs_review).toMatchObject({ forgets: [], replacements: [] });
      expect(live()).toEqual([paint.content]);
      expect(await waiting()).toEqual([]);
      expect(await list()).not.toContain('The gate is red.');
      const [change] = device.tidyChanges();
      expect(change).toMatchObject({ kind: 'keep_one', state: 'applied', app: 'connector:Cloud One', said: 'Yes, do it.', reason: 'Same fact' });
      expect(device.verifyChain().ok).toBe(true);
    });

    it('seals everything but the id, the origin and the time', async () => {
      await apply([{ kind: 'combine', ids: [gate.id, paint.id], text: 'The gate was painted red.', reason: 'One fact' }]);
      const [stored] = await waiting();
      expect(Object.keys(stored!).sort()).toEqual(['answerId', 'content', 'createdAt', 'origin', 'pending']);
      for (const word of ['harbor', gate.id, 'painted', 'One fact', 'Cloud One', 'Yes, do it.']) expect(stored!.content).not.toContain(word);
      const plain = (await decryptAnswer(stored!.content, account, await testAccountDek(storage, account, connToken))) as Record<string, any>;
      expect(plain).toMatchObject({ kind: 'apply', scope: 'harbor', app: 'Cloud One', said: 'Yes, do it.', alone: true });
    });

    it('combine: one row with its own id, readable, and nothing else may act on it before the Mac has it', async () => {
      const r = await apply([{ kind: 'combine', ids: [gate.id, paint.id], text: 'The gate was painted red.' }]);
      const id = r.value.results[0].new_id as string;
      expect(await list()).toBe(`Shared memories:\n- [harbor] The gate was painted red. (id ${id})`);
      expect((await one('fetch', { id })).value.text).toBe('The gate was painted red.');
      expect((await one('memory_forget', { id })).text).toContain('choose Sync now');
      expect((await one('memory_remember', { content: 'The gate is green.', type: 'semantic', scope: 'harbor', replaces: id })).text).toContain('Nothing was saved: a cleanup');
      const other = add('The gate is tall.');
      await push();
      expect((await one('memory_resolve', { first: id, second: other.id, answer: 'first', said: 'That one.' })).text).toContain('Nothing was recorded: a cleanup');
      expect((await apply([{ kind: 'set_aside', ids: [id] }])).value.results[0].refused).toContain('choose Sync now');
      expect((await one('memory_tidy_scan')).value.memories.map((m: { id: string }) => m.id)).toEqual([other.id]);
      await sync();
      expect(live()).toEqual(['The gate is tall.', 'The gate was painted red.']);
      expect(await list()).not.toContain(id);
      expect((await one('memory_retrieve', { query: 'painted' })).text).toContain('The gate was painted red.');
    });

    it('set aside: searches and the list skip it at once and after the push; its id still reads it', async () => {
      await apply([{ kind: 'set_aside', ids: [gate.id] }]);
      expect((await one('memory_retrieve', { query: 'gate red' })).text).not.toContain(gate.content);
      expect(await list()).not.toContain(gate.content);
      expect((await one('fetch', { id: gate.id })).value.text).toBe(gate.content);
      await sync();
      expect((await one('memory_retrieve', { query: 'gate red' })).text).not.toContain(gate.content);
      expect(await list()).not.toContain(gate.content);
      const aside = device.list({ scope: 'harbor' }).find((e) => e.content === gate.content)!;
      expect((await one('fetch', { id: aside.id })).value.text).toBe(gate.content);
    });

    it('undo before the pull, and after it', async () => {
      const first = (await apply([{ kind: 'keep_one', keep: paint.id, retire: [gate.id] }])).value.results[0].record as string;
      const undo = await one('memory_tidy_undo', { records: [first], said: 'Put it back.' });
      expect(undo.value.results).toMatchObject([{ record: first, undone: true }]);
      expect((await one('memory_tidy_undo', { records: [first], said: 'Again.' })).value.results[0].refused).toBe('it is already being undone');
      expect(await list()).toContain(gate.content);
      expect((await sync()).cloud_tidies).toEqual({ applied: 1, refused: 0, undone: 1, undo_refused: 0, deferred: 0 });
      expect(live()).toEqual([gate.content, paint.content]);
      expect(device.list({ scope: 'harbor' }).map((e) => e.id)).toContain(gate.id);
      expect(await waiting()).toEqual([]);

      const second = (await apply([{ kind: 'keep_one', keep: paint.id, retire: [gate.id] }])).value.results[0].record as string;
      await sync();
      expect(live()).toEqual([paint.content]);
      const late = await one('memory_tidy_undo', { records: [second], said: 'Put it back.' });
      expect(late.value.results[0].note).toContain('next Sync now');
      expect((await sync()).cloud_tidies).toMatchObject({ undone: 1 });
      expect(live()).toEqual([gate.content, paint.content]);
      expect(await list()).toContain(gate.content);
      expect(device.tidyChanges()[0]).toMatchObject({ undone_by: 'chat', undone_said: 'Undo, asked in a connected app.' });
    });

    it('a lost acknowledgement applies once', async () => {
      await apply([{ kind: 'keep_one', keep: paint.id, retire: [gate.id] }]);
      await applyDownSync({ server: base, deviceSecret, vault: device, approve: {} });
      await push();
      expect(await waiting()).toHaveLength(1);
      expect(await list()).not.toContain(gate.content);
      expect((await sync()).cloud_tidies).toMatchObject({ applied: 0, refused: 0 });
      expect(device.tidyChanges()).toHaveLength(1);
      expect(await waiting()).toEqual([]);
    });

    it('a memory edited on the Mac since is left alone, here and there', async () => {
      await apply([{ kind: 'keep_one', keep: paint.id, retire: [gate.id] }]);
      device.editMemory(gate.id, { content: 'The gate is blue.' }, { actor: 'owner' });
      await push();
      expect(await list()).toContain('The gate is blue.');
      expect((await sync()).cloud_tidies).toMatchObject({ applied: 0, refused: 1 });
      expect(live()).toEqual(['The gate is blue.', paint.content]);
      expect(await waiting()).toEqual([]);
    });

    it('a forget of a named memory ends the cleanup; the forget still asks', async () => {
      await apply([{ kind: 'combine', ids: [gate.id, paint.id], text: 'The gate was painted red.' }]);
      expect((await one('memory_forget', { id: gate.id })).text).toContain('is cancelled');
      const text = await list();
      expect([text.includes(gate.content), text.includes(paint.content), text.includes('was painted red. (id')]).toEqual([false, true, false]);
      const pulled = await sync();
      expect(pulled.cloud_tidies).toMatchObject({ applied: 0, refused: 0 });
      expect(pulled.needs_review.forgets.map((f) => f.entry_id)).toEqual([gate.id]);
      expect(live()).toEqual([gate.content, paint.content]);
      expect(await waiting()).toEqual([]);
    });

    it('a device asking for v4 or less never sees a cleanup and cannot settle one', async () => {
      await apply([{ kind: 'keep_one', keep: paint.id, retire: [gate.id] }]);
      const [stored] = await waiting();
      for (const v of ['', '?v=2', '?v=3', '?v=4']) {
        const body = (await (await fetch(`${base}/client/pending${v}`, { headers: { Authorization: `Bearer ${connToken}` } })).json()) as Record<string, unknown>;
        expect(JSON.stringify(body)).not.toContain(stored!.answerId);
        expect(body).not.toHaveProperty('tidies');
      }
      const ack = (body: unknown) =>
        fetch(`${base}/client/ack`, { method: 'POST', headers: { Authorization: `Bearer ${connToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      expect(await (await ack({ answers: [stored!.answerId] })).json()).toMatchObject({ answers: 0, tidies: 0 });
      expect(await waiting()).toHaveLength(1);
      expect((await ack({ tidies: ['tidy_\u0000'] })).status).toBe(400);
      expect(await (await ack({ tidies: [stored!.answerId, stored!.answerId, 7] })).json()).toMatchObject({ tidies: 1 });
      expect(await waiting()).toEqual([]);
    });

    it('unsharing a collection ends its cleanups', async () => {
      await apply([{ kind: 'keep_one', keep: paint.id, retire: [gate.id] }]);
      await storage.unshareScope(account, 'harbor', { paid: true });
      expect((await fetchPending({ server: base, deviceSecret, answers: true, tidies: true })).tidies).toEqual([]);
      expect(await waiting()).toEqual([]);
    });

    it('refuses what it can see is wrong, one item at a time', async () => {
      const boat = add('Skiffs moor at berth 4.', 'boats');
      const year = add('Built in 1931.');
      const year2 = add('Built in 1932.');
      const own = add('The office key is brass.');
      const sure = device.confirmMemory(own.id);
      await push();
      const fresh = (await one('memory_remember', { content: 'Ferries leave at noon.', type: 'semantic', scope: 'harbor', distinct: true })).value.stored.id as string;
      const why = async (item: unknown, extra?: Record<string, unknown>) => {
        const r = await apply([item], extra);
        return r.isError ? r.text : (r.value.results[0].refused as string | undefined) ?? 'applied';
      };
      expect(await why({ kind: 'set_aside', ids: ['no-such-id'] })).toBe('one of these ids is not a live memory you can read');
      expect(await why({ kind: 'set_aside', ids: [fresh] })).toContain("has not reached the user's Mac yet");
      expect(await why({ kind: 'keep_one', keep: boat.id, retire: [gate.id] })).toBe('its memories are in different collections');
      expect(await why({ kind: 'combine', ids: [year.id, year2.id], text: 'Built in 1933.' })).toBe('the text holds the number 1933, which none of its memories hold');
      expect(await why({ kind: 'set_aside', ids: [gate.id] }, { said: 'NorthKeep note 1' })).toContain("said must hold the user's own words");
      expect(await why({ kind: 'set_aside', ids: [gate.id, gate.id] })).toBe('it names the same memory twice');
      const pair = await apply([{ kind: 'set_aside', ids: [sure.id] }, { kind: 'set_aside', ids: [gate.id] }]);
      expect(pair.value.results.map((r: { applied: boolean }) => r.applied)).toEqual([false, true]);
      expect(await why({ kind: 'keep_one', keep: paint.id, retire: [gate.id] })).toContain('choose Sync now');
      expect(await why({ kind: 'set_aside', ids: [sure.id] })).toBe('applied');
      await one('memory_remember', { content: 'The gate was painted blue in spring.', type: 'semantic', scope: 'harbor', replaces: paint.id });
      expect(await why({ kind: 'set_aside', ids: [paint.id] })).toContain('waiting for the user to confirm');
      const before = (await waiting()).length;
      expect((await apply([{ kind: 'set_aside', ids: [year.id] }], { check: true })).value).toMatchObject({ checked_only: true, results: [{ applied: true, record: null }] });
      expect(await waiting()).toHaveLength(before);
    });

    it('parallel calls cannot pass the 200 memories together', async () => {
      const rows = Array.from({ length: 300 }, (_, i) => add(`Berth ${i} is free.`));
      await push();
      const listed = storage.readReports.bind(storage);
      storage.readReports = async (a) => {
        const out = await listed(a);
        await new Promise((done) => setTimeout(done, 40));
        return out;
      };
      const calls = Array.from({ length: 15 }, (_, i) => apply([{ kind: 'set_aside', ids: rows.slice(i * 20, i * 20 + 20).map((e) => e.id) }]));
      const done = (await Promise.all(calls)).filter((c) => c.value.results[0].applied === true).length;
      storage.readReports = listed;
      expect([done, (await waiting()).length]).toEqual([10, 10]);
    }, 60_000);

    it('a forget ends the cleanup for good, also when the user says no to the forget', async () => {
      await apply([{ kind: 'keep_one', keep: paint.id, retire: [gate.id] }]);
      expect((await one('memory_forget', { id: gate.id })).text).toContain('is cancelled if the user\'s Mac has not taken it in yet');
      expect(await waiting()).toEqual([]);
      const kept = await fetch(`${base}/client/ack`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${connToken}` }, body: JSON.stringify({ acked: [], forgets: [], keep_forgets: [gate.id] }) });
      expect(((await kept.json()) as { kept: number }).kept).toBe(1);
      expect(await list()).toContain(gate.content);
      expect((await sync()).cloud_tidies.applied).toBe(0);
      expect(live()).toHaveLength(2);
    });

    it('no record is saved while a forget of a memory it names waits, or its collection is unshared', async () => {
      await storage.enqueueForget(account, gate.id);
      expect(await storage.putCloudTidy(account, { ...put(`tidy_01${'a'.repeat(30)}`, 'x', 100), named: [gate.id], scope: 'harbor' })).toBe(false);
      expect(await storage.putCloudTidy(account, { ...put(`tidy_01${'a'.repeat(30)}`, 'x', 100), named: [paint.id], scope: 'harbor' })).toBe(true);
      await storage.unshareScope(account, 'harbor', { paid: true });
      expect(await storage.putCloudTidy(account, { ...put(`tidy_01${'b'.repeat(30)}`, 'x', 100), named: [paint.id], scope: 'harbor' })).toBe(false);
    });

    it('a yes to a forget of a combined memory takes its words out of the combined text too', async () => {
      await apply([{ kind: 'combine', ids: [gate.id, paint.id], text: 'The gate is red since spring.' }]);
      await applyDownSync({ server: base, deviceSecret, vault: device });
      expect(live()).toEqual(['The gate is red since spring.']);
      // The push failed, so Cloud still shows the sources; the user forgets one.
      expect((await one('memory_forget', { id: gate.id })).text).toContain('If the Mac has, it is listed there');
      expect(await list()).toContain(paint.content);
      const asked = await sync();
      expect(asked.needs_review.forgets).toMatchObject([{ entry_id: gate.id, first_line: gate.content }]);
      const yes = await sync({ forget_ids: [gate.id] });
      expect(yes.forgotten).toBe(1);
      expect(live()).toEqual([paint.content]);
      expect(await list()).not.toContain('since spring');
      expect(device.verifyChain().ok).toBe(true);
    });

    const onMac = (item: core.TidyItem) => device.applyTidy({ items: [item], said: 'Yes.', app: 'mcp:mac-app' }).results[0] as Extract<core.TidyItemResult, { applied: true }>;

    it('yeses to forgets of a memory and of its set-aside copy settle together, and the sync keeps the rest', async () => {
      await one('memory_forget', { id: gate.id });
      const copy = onMac({ kind: 'set_aside', ids: [gate.id] }).new_ids[0]!;
      await push();
      await one('memory_forget', { id: copy });
      await one('memory_remember', { content: 'An unrelated note about ropes.', type: 'semantic', scope: 'harbor' });
      const yes = await sync({ forget_ids: [gate.id, copy] });
      expect([yes.forgotten, yes.needs_review.forgets, live()]).toEqual([1, [], ['An unrelated note about ropes.', paint.content].sort()]);
      expect(await storage.listPendingForgets(account)).toEqual([]);
    });

    it('a forget of a set-aside copy is still asked after Undo, from the Mac or from Cloud', async () => {
      const record = (await apply([{ kind: 'set_aside', ids: [gate.id] }])).value.results[0].record as string;
      await sync();
      const copy = device.tidyChanges()[0]!.to[0]!;
      await one('memory_forget', { id: copy });
      await one('memory_tidy_undo', { records: [record], said: 'Undo it.' });
      await sync();
      expect((await sync()).needs_review.forgets).toMatchObject([{ entry_id: copy, first_line: gate.content }]);
      expect((await sync({ forget_ids: [copy] })).forgotten).toBe(1);
      expect([live(), (await list()).includes(gate.content)]).toEqual([[paint.content], false]);
    });

    it('a yes follows a combined text into what was made of it since', async () => {
      const hinge = add('The gate hinge is new.');
      await push();
      await one('memory_forget', { id: gate.id });
      const first = onMac({ kind: 'combine', ids: [gate.id, paint.id], text: 'SECRETWORD gate, painted in spring.' });
      onMac({ kind: 'combine', ids: [first.new_ids[0]!, hinge.id], text: 'SECRETWORD gate, painted in spring, hinge new.' });
      await push();
      expect((await sync()).needs_review.forgets).toMatchObject([{ entry_id: gate.id, combined: 'SECRETWORD gate, painted in spring, hinge new.' }]);
      await sync({ forget_ids: [gate.id] });
      expect([live(), (await list()).includes('SECRETWORD'), JSON.stringify(device.export()).includes('SECRETWORD')]).toEqual([[hinge.content, paint.content].sort(), false, false]);
    });

    it('a forget is kept when another row cannot be opened', async () => {
      const row = (await storage.listEntries(account)).find((e) => e.entryId === paint.id)!;
      const broken = `${row.content.slice(0, -6)}AAAAAA`;
      const real = storage.listEntries.bind(storage);
      vi.spyOn(storage, 'listEntries').mockImplementation(async (hash) => (await real(hash)).map((e) => (e.entryId === paint.id ? { ...e, content: broken } : e)));
      const reply = await one('memory_forget', { id: gate.id });
      expect([reply.isError, await storage.listPendingForgets(account)]).toEqual([false, [gate.id]]);
    });

    it('a Cloud undo the Mac cannot do is listed there with its reason', async () => {
      const record = (await apply([{ kind: 'set_aside', ids: [gate.id] }])).value.results[0].record as string;
      await sync();
      device.rescope(device.tidyChanges()[0]!.to[0]!, 'private-notes');
      await one('memory_tidy_undo', { records: [record], said: 'Undo it.' });
      expect((await sync()).cloud_tidies.undo_refused).toBe(1);
      expect(device.tidyChanges()[0]).toMatchObject({ state: 'refused', said: 'Undo, asked in a connected app.', app: 'connector:Cloud One' });
      expect(await waiting()).toEqual([]);
    });

    it('unsharing takes the waiting cleanups with it; a re-share starts clean', async () => {
      await apply([{ kind: 'combine', ids: [gate.id, paint.id], text: 'The gate is red since spring.' }]);
      const gone = await fetch(`${base}/client/scope/harbor`, { method: 'DELETE', headers: { Authorization: `Bearer ${connToken}` } });
      expect(gone.status).toBe(200);
      // ADR 0099: hidden at once, deleted by the next push, before it clears the tombstone.
      expect(await list()).not.toContain('since spring');
      // A re-share in the same millisecond as the unshare counts as the older one.
      await new Promise((done) => setTimeout(done, 5));
      device.setScopeShared('harbor', false);
      device.setScopeShared('harbor', true);
      await push();
      expect(await waiting()).toEqual([]);
      expect(await list()).toContain(gate.content);
      expect(await list()).not.toContain('since spring');
    });

    it('a save after a cleanup is kept, whichever device pulls it', async () => {
      const aside = add('The old pump is out.');
      await push();
      await apply([{ kind: 'set_aside', ids: [aside.id] }]);
      await sync();
      expect((await one('memory_remember', { content: aside.content, type: 'semantic', scope: 'harbor', distinct: true })).text).toContain('Saved');
      await apply([{ kind: 'keep_one', keep: paint.id, retire: [gate.id] }]);
      expect((await one('memory_remember', { content: gate.content, type: 'semantic', scope: 'harbor', distinct: true })).text).toContain('Saved');
      // The phone and an older Mac are not sent them: they would fold them into the old rows.
      expect((await fetchPending({ server: base, deviceSecret, replaces: false })).entries).toEqual([]);
      expect((await fetchPending({ server: base, deviceSecret, answers: true })).entries).toEqual([]);
      const pulled = await sync();
      expect([pulled.added, pulled.deduped]).toEqual([2, 0]);
      const found = device.retrieve('old pump out gate red', { skipProjectPaperwork: true }).map((s) => s.entry.content);
      expect(found).toEqual(expect.arrayContaining([aside.content, gate.content]));
    });

    it('a save equal to a combined text that has not reached the vault is stored', async () => {
      await apply([{ kind: 'combine', ids: [gate.id, paint.id], text: 'The gate is red since spring.' }]);
      const saved = await one('memory_remember', { content: 'The gate is red since spring.', type: 'semantic', scope: 'harbor', distinct: true });
      expect(saved.text).not.toContain('Already saved');
      device.editMemory(gate.id, { content: 'The gate is blue.' }, { actor: 'owner' });
      expect((await sync()).cloud_tidies).toMatchObject({ applied: 0, refused: 1 });
      expect(live()).toContain('The gate is red since spring.');
    });

    it('a Cloud undo leaves a copy the user moved to a private collection', async () => {
      const r = await apply([{ kind: 'set_aside', ids: [gate.id] }]);
      await sync();
      const copy = device.list({ scope: 'harbor' }).find((e) => e.content === gate.content)!;
      const moved = device.rescope(copy.id, 'diary');
      await push();
      await one('memory_tidy_undo', { records: [r.value.results[0].record], said: 'Undo.' });
      expect((await sync()).cloud_tidies.undone).toBe(0);
      expect(device.list({ scope: 'diary' })).toEqual([moved]);
    });

    it('at most 200 memories and 100 records wait; an undo still fits', async () => {
      const rows = Array.from({ length: 205 }, (_, i) => add(`Berth ${i} is free.`));
      await push();
      let last = '';
      for (let i = 0; i < 10; i += 1) {
        const r = await apply([{ kind: 'set_aside', ids: rows.slice(i * 20, i * 20 + 20).map((e) => e.id) }]);
        last = r.value.results[0].record as string;
        expect(last).toMatch(/^tidy_[0-9a-f]{32}$/);
      }
      expect((await apply([{ kind: 'set_aside', ids: [rows[200]!.id] }])).value.results[0].refused).toContain('already wait');
      expect((await one('memory_tidy_undo', { records: [last], said: 'Not those.' })).value.results[0].undone).toBe(true);
      // An undone record keeps its place until the Mac settles it.
      expect((await apply([{ kind: 'set_aside', ids: [rows[200]!.id] }])).value.results[0].refused).toContain('already wait');
      for (let i = (await waiting()).length; i < 100; i += 1) expect(await storage.putCloudTidy(account, put(`tidy_x${i}`, 'nka1:x:y', 100))).toBe(true);
      expect((await apply([{ kind: 'set_aside', ids: [rows[201]!.id] }])).value.results[0].refused).toContain('already wait');
      expect((await one('memory_tidy_undo', { records: [`tidy_${'a'.repeat(32)}`], said: 'Undo.' })).value.results[0]).toMatchObject({ undone: false, recorded: true });
      const pulled = await sync();
      expect(pulled.cloud_tidies).toMatchObject({ refused: 0, undone: 1 });
      expect(await list()).toContain('Shared memories');
    });

    it('undos of ids not held here cannot use up the room kept for undoing what waits', async () => {
      const record = (await apply([{ kind: 'set_aside', ids: [gate.id] }])).value.results[0].record as string;
      for (let call = 0; call < 11; call++) {
        await one('memory_tidy_undo', { records: Array.from({ length: 20 }, () => `tidy_${crypto.randomBytes(16).toString('hex')}`), said: 'Undo.' });
      }
      expect((await waiting()).length).toBe(200);
      // Nor can an undo of one of those undos.
      const nested = (await waiting()).at(-1)!.answerId;
      const again = (await one('memory_tidy_undo', { records: [nested], said: 'Undo.' })).value.results[0];
      expect(again.undone).toBe(false);
      expect((await waiting()).length).toBe(200);
      expect((await one('memory_tidy_undo', { records: [record], said: 'Put it back.' })).value.results[0]).toMatchObject({ record, undone: true });
    }, 60_000);

    it('undos of one cleanup at the same moment store one record', async () => {
      const record = (await apply([{ kind: 'set_aside', ids: [gate.id] }])).value.results[0].record as string;
      const real = storage.readReports.bind(storage);
      const slow = vi.spyOn(storage, 'readReports').mockImplementation(async (hash) => {
        const out = await real(hash);
        await new Promise((done) => setTimeout(done, 60));
        return out;
      });
      const replies = await Promise.all(Array.from({ length: 8 }, () => one('memory_tidy_undo', { records: [record], said: 'Put it back.' })));
      slow.mockRestore();
      const results = replies.map((r) => r.value.results[0]);
      expect(results.filter((r) => r.undone === true).length).toBe(1);
      expect(results.filter((r) => r.undone !== true).map((r) => r.refused)).toEqual(Array(7).fill('it is already being undone'));
      expect((await waiting()).length).toBe(2);
      expect((await sync()).cloud_tidies).toMatchObject({ undone: 1 });
      expect(await waiting()).toEqual([]);
      expect(live()).toContain('The gate is red.');
    });

    it('a pushed row that will not open does not stop an older device pulling a save', async () => {
      await one('memory_remember', { content: 'Fresh note on tides.', type: 'semantic', scope: 'harbor', distinct: true });
      const row = (await storage.listEntries(account)).find((e) => e.entryId === paint.id)!;
      await storage.putEntry(account, { ...row, content: `${row.content.slice(0, -6)}AAAAAA` });
      for (const v of [2, 4, 5]) {
        const res = await fetch(`${base}/client/pending?v=${v}`, { headers: { Authorization: `Bearer ${connToken}` } });
        expect(res.status).toBe(200);
        expect(((await res.json()) as { entries: Array<{ content: string }> }).entries.map((e) => e.content)).toEqual(['Fresh note on tides.']);
      }
    });

    it('the scan pages by its last row, flags repeats, and hides what waits', async () => {
      const twin = add('The gate is red');
      for (let i = 0; i < 60; i += 1) add(`Berth ${String.fromCharCode(97 + (i % 26))}${i} note`);
      add('Decisions archive: many old things');
      await push();
      const p1 = (await one('memory_tidy_scan', { scope: 'harbor' })).value;
      expect([p1.memories.length, p1.total]).toEqual([50, 64]);
      const p2 = (await one('memory_tidy_scan', { scope: 'harbor', cursor: p1.next_cursor })).value;
      expect([p2.memories.length, p2.next_cursor]).toEqual([14, null]);
      const all = [...p1.memories, ...p2.memories] as Array<{ id: string; content: string; flags: Record<string, unknown> }>;
      expect(new Set(all.map((m) => m.id)).size).toBe(64);
      const pair = [gate.id, twin.id];
      expect(all.filter((m) => m.flags.repeat_of !== undefined).map((m) => [m.id, m.flags.repeat_of]).flat().sort()).toEqual([...pair].sort());
      expect(all.find((m) => m.content.startsWith('Decisions'))!.flags.archive_like).toBe(true);
      await apply([{ kind: 'set_aside', ids: [p1.next_cursor] }]);
      const again = (await one('memory_tidy_scan', { scope: 'harbor', cursor: p1.next_cursor })).value;
      expect(again.memories.map((m: { id: string }) => m.id)).toEqual(p2.memories.map((m: { id: string }) => m.id));
      expect(again.waiting).toMatchObject([{ kind: 'set_aside', scope: 'harbor', undone: false }]);
      expect((await one('memory_tidy_scan', { cursor: 'nope' })).isError).toBe(true);
    });

    it('another account sees none of it', async () => {
      await apply([{ kind: 'keep_one', keep: paint.id, retire: [gate.id] }]);
      const other = generateDeviceSecret();
      const pending = await fetchPending({ server: base, deviceSecret: other, answers: true, tidies: true });
      expect(pending.tidies).toEqual([]);
      expect(await storage.dropTidies(tokenHash(deriveConnectorToken(other)), (await waiting()).map((a) => a.answerId))).toBe(0);
      expect(await waiting()).toHaveLength(1);
    });
  });

  describe(`stored cleanup records (${kind})`, () => {
    it('are counted and dropped apart from answers', async () => {
      let storage: ConnectorStorage = new InMemoryConnectorStorage();
      if (kind === 'pglite') {
        const s = new NeonConnectorStorage('postgres://unused', pgliteAsNeon(new PGlite(), { numbersAsStrings: true }));
        await s.ensureSchema();
        storage = s;
      }
      expect(await storage.putCloudTidy('a', put('t1', 'x', 2))).toBe(true);
      expect(await storage.putCloudTidy('a', put('t2', 'x', 2))).toBe(true);
      expect(await storage.putCloudTidy('a', put('t3', 'x', 2))).toBe(false);
      expect(await storage.putCloudAnswer('a', 'ans', 'x', 1)).toBe(true);
      expect((await storage.readReports('a')).records.map((r) => [r.answerId, r.origin])).toEqual([['t1', 'tidy'], ['t2', 'tidy'], ['ans', 'connector']]);
      expect(await storage.dropAnswers('a', ['t1', 't2'])).toBe(0);
      expect(await storage.dropTidies('a', ['ans', 't1', 't1'])).toBe(1);
      expect((await storage.readReports('a')).records.map((r) => r.answerId)).toEqual(['t2', 'ans']);
    });
  });
}

describe('the connector copies give the device answers', () => {
  const texts = ['costs 1\u034f500', '1 500', '1, 2 and 500', '-500 x', 'Build-2', '1.\n2', 'Built in 1,500 rows', 'built 3.5 and 07/04', '٣ boats', 'x​12', 'Decisions archive: a', '## Archive of x', 'Cloud version not kept, 2026', 'Archived', 'Plain. Text', '', 'a'.repeat(700), 'line\nbreak 12\tx'];
  it('numbers, sort, flags and excerpts', () => {
    for (const a of texts) {
      expect([...conn.numberTokens(a)]).toEqual([...core.numberTokens(a)]);
      expect(conn.tidySortText(a)).toBe(core.tidySortText(a));
      expect(conn.looksLikeArchive(a)).toBe(core.looksLikeArchive(a));
      expect(conn.tidyExcerpt(a)).toBe(core.tidyExcerpt(a));
      for (const b of texts) expect(conn.inventedNumber(a, [b])).toBe(core.inventedNumber(a, [b]));
    }
  });
  it('limits and fixed words', () => {
    for (const name of ['TIDY_ITEMS_MAX', 'TIDY_MEMORIES_MAX', 'TIDY_SET_ASIDE_MAX', 'TIDY_RETIRE_MAX', 'TIDY_COMBINE_MAX', 'TIDY_TEXT_MAX', 'TIDY_REASON_MAX', 'TIDY_PAGE', 'TIDY_EXCERPT', 'TIDY_LONG', 'TIDY_NOT_LIVE', 'TIDY_ALONE'] as const) {
      expect(conn[name]).toBe(core[name]);
    }
    expect(conn.TIDY_WAITING_ROWS_MAX).toBe(core.TIDY_DAY_MAX);
  });
  it('shapes and refusals', () => {
    const run = (f: () => unknown) => {
      try {
        return f();
      } catch (err) {
        return (err as Error).message;
      }
    };
    const items = [
      { kind: 'set_aside', ids: ['a'] }, { kind: 'set_aside', ids: [] }, { kind: 'set_aside', ids: ['a'], text: 'x' }, { kind: 'combine', ids: ['a'], text: 'x' },
      { kind: 'combine', ids: ['a', 'b'], text: ' ' }, { kind: 'combine', ids: ['a', ' a '], text: 'x' }, { kind: 'combine', ids: ['a', 'b'], text: ' x ', reason: 'r\nr' },
      { kind: 'keep_one', keep: 'a', retire: ['b'] }, { kind: 'keep_one', keep: 'a', retire: ['a'] }, { kind: 'keep_one', retire: ['b'] }, { kind: 'drop' }, null,
      { kind: 'set_aside', ids: ['x'.repeat(257)] },
    ] as never[];
    for (const item of items) expect(run(() => conn.tidyShape(item, false))).toEqual(run(() => core.tidyShape(item, false)));
  });
  it('rows', () => {
    const row = (id: string, content: string, extra: Record<string, unknown> = {}) => ({ id, content, type: 'semantic', scope: 'harbor', ...extra });
    const a = row('a', 'Built in 1931');
    const b = row('b', 'Built in 1932');
    const combine = (text: string) => conn.tidyShape({ kind: 'combine', ids: ['a', 'b'], text }, false);
    const cases: Array<[conn.TidyShape, ReturnType<typeof row>[], ReturnType<typeof row> | null]> = [
      [combine('Built 1931 or 1932'), [a, b], null], [combine('Built 1940'), [a, b], null], [combine('Built in 1931.'), [a, b], null],
      [combine('x'), [a, row('b', 'y', { type: 'episodic' })], null], [combine('x'), [a, row('b', 'y', { scope: 'boats' })], null],
      [combine('x'), [row('a', 'doc', { type: 'working', scope: 'project:dock' }), row('b', 'doc', { type: 'working', scope: 'project:dock' })], null],
    ];
    for (const [shape, changed, keep] of cases) expect(conn.tidyRowsProblem(shape, changed, keep)).toBe(core.tidyRowsProblem(shape, changed as never, keep as never));
  });
});
