import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KDF_INTERACTIVE, Vault, setPlatform } from '@northkeep/core';
import { nodePlatform } from '@northkeep/platform-node';
import { setConnectorServer } from '@northkeep/sync';
import { handleApi } from '../src/api.js';
import { UiSession } from '../src/session.js';

type Reply = Response | Error;

describe('ADR 0111: sharing the ticked scopes (desktop)', () => {
  const prevHome = process.env.NORTHKEEP_HOME;
  const deviceSecret = Buffer.alloc(32, 9);
  let dir: string;
  let session: UiSession;
  let puts: Array<{ scopes: string[]; entries: Array<{ content: string }> }>;
  const call = (route: string, body: unknown) => handleApi(session, 'POST', route, new URLSearchParams(), Buffer.from(JSON.stringify(body)));
  const shared = () => session.withVault((v) => v.sharedScopes());
  const listed = (...scopes: string[]) => ({ scopes: scopes.map((scope) => ({ scope, count: 1 })) });

  /** A connector that answers the push with `put` and says which scopes it holds. */
  function connector(put: () => Reply, holds: string[] = []) {
    puts = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body)));
        const reply = put();
        if (reply instanceof Error) throw reply;
        return reply;
      }
      if (String(url).endsWith('/client/manifest')) {
        return Response.json({ entries: holds.map((scope) => ({ entry_id: scope, entry_hash: 'h', scope })) });
      }
      return new Response('{}', { status: 404 });
    });
  }

  beforeEach(async () => {
    setPlatform(nodePlatform());
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-web-0111-'));
    process.env.NORTHKEEP_HOME = dir;
    fs.writeFileSync(path.join(dir, 'device.secret'), `${deviceSecret.toString('hex')}\n`, { mode: 0o600 });
    const vaultPath = path.join(dir, 'vault.nkv');
    const v = Vault.create({ path: vaultPath, passphrase: 'adr0111', deviceSecret, kdf: KDF_INTERACTIVE });
    for (const scope of ['a', 'b', 'c', 'old']) v.remember({ content: `in ${scope}`, type: 'semantic', scope, source: 'test' });
    v.setScopeShared('old', true);
    v.save();
    v.close();
    session = new UiSession(vaultPath);
    setConnectorServer('http://127.0.0.1:9');
    await session.unlock('adr0111');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    session.autoSync.stop();
    session.lock();
    if (prevHome === undefined) delete process.env.NORTHKEEP_HOME;
    else process.env.NORTHKEEP_HOME = prevHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('shares the ticked scopes in one push and never sends an unticked one', async () => {
    connector(() => Response.json({}));
    const res = await call('/api/share/add-listed', listed('a', 'b'));
    expect(res.status).toBe(200);
    expect(await shared()).toEqual(['a', 'b', 'old']);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.entries.map((e) => e.content).sort()).toEqual(['in a', 'in b', 'in old']);
  });

  it('refuses the whole request, sending nothing, when a scope holds more than was shown', async () => {
    connector(() => Response.json({}));
    await session.withVault((v) => {
      v.remember({ content: 'late', type: 'semantic', scope: 'b', source: 'test' });
      v.save();
    });
    const res = await call('/api/share/add-listed', listed('a', 'b'));
    expect(res.status).toBe(409);
    expect(await shared()).toEqual(['old']);
    expect(puts).toHaveLength(0);
  });

  it('a refused push takes back only its own marks, and keeps one Cloud Connect holds', async () => {
    connector(() => new Response('{}', { status: 413 }), ['b']);
    const res = await call('/api/share/add-listed', listed('a', 'b'));
    expect(res.status).toBe(400);
    expect(await shared()).toEqual(['b', 'old']);
  });

  it.each([
    ['a server error after the rows may have landed', () => new Response('{}', { status: 503 })],
    ['a timeout', () => new DOMException('timed out', 'TimeoutError') as unknown as Error],
    ['a dropped connection', () => new TypeError('fetch failed')],
  ])('keeps the marks and says so after %s, for the list and for one scope', async (_name, reply) => {
    connector(reply);
    const many = await call('/api/share/add-listed', listed('a', 'b'));
    expect([many.status, (many.body as { code: string }).code]).toEqual([502, 'push_unknown']);
    const one = await call('/api/share/add', { scope: 'c' });
    expect([one.status, (one.body as { code: string }).code]).toEqual([502, 'push_unknown']);
    expect(await shared()).toEqual(['a', 'b', 'c', 'old']);
  });

  it('takes the marks back when the connection was never made', async () => {
    connector(() => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
    expect((await call('/api/share/add-listed', listed('a'))).status).toBe(400);
    expect(await shared()).toEqual(['old']);
  });

  it('keeps the marks when another device pushed meanwhile (428)', async () => {
    connector(() => Response.json({ vault_version: 9 }, { status: 428 }));
    const res = await call('/api/share/add-listed', listed('a'));
    expect(res.status).toBe(428);
    expect((res.body as { error: string }).error).toContain('stays marked Shared');
    expect(await shared()).toEqual(['a', 'old']);
  });

  it('refuses a malformed list and a name that could never be unshared', async () => {
    connector(() => Response.json({}));
    for (const body of [{}, { scopes: [] }, { scopes: ['a'] }, { scopes: [{ scope: 'a' }] }, { scopes: [{ scope: '..', count: 1 }] }]) {
      expect((await call('/api/share/add-listed', body)).status).toBe(400);
    }
    expect((await call('/api/share/add', { scope: '..' })).status).toBe(400);
    expect(puts).toHaveLength(0);
  });
});
