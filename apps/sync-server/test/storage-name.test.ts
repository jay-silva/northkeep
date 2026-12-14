import { createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleSync, type SyncResponse } from '../src/handler.js';
import { NeonStorage } from '../src/neon-storage.js';
import { accountStorageName } from '../src/storage-name.js';
import { InMemoryStorage, type Storage } from '../src/storage.js';

/** ADR 0109: one token's rows are never reachable through another token's ids. */
const ANA = 'ana-token-'.padEnd(40, 'a');
const BEN = 'ben-token-'.padEnd(40, 'b');
const ID = '1'.repeat(64);
const hex = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');

function asNeon(db: PGlite): NeonQueryFunction<false, false> {
  return ((strings: TemplateStringsArray | string, ...values: unknown[]) => {
    if (typeof strings === 'string') return db.query(strings).then((r) => r.rows);
    const text = strings.reduce((t, s, i) => `${t}$${i}${s}`);
    return db.query(text, values).then((r) => r.rows);
  }) as unknown as NeonQueryFunction<false, false>;
}

const op = (id: string) => ({
  op_id: id,
  scope_id: '3'.repeat(64),
  epoch: 1,
  device_id: 'd',
  device_seq: 1,
  envelope_json: `{"${id}":1}`,
});

/** Token hashes with a subscription, or null when billing is off. */
let paid: Set<string> | null = null;
afterEach(() => {
  paid = null;
});

function caller(storage: () => Storage) {
  return (token: string, method: string, url: string, body?: unknown): Promise<SyncResponse> => {
    const [path, query] = url.split('?');
    return handleSync(
      {
        method,
        path,
        query: query ? `?${query}` : '',
        token,
        baseVersion: null,
        body: body ? Buffer.from(JSON.stringify(body)) : null,
      } as Parameters<typeof handleSync>[0],
      storage(),
      paid ? { subscriptionActive: async (h) => paid!.has(h) } : {},
    );
  };
}

describe.each(['memory', 'postgres'])('account ids belong to the token that sent them (%s)', (kind) => {
  let db: PGlite | null;
  let storage: Storage;
  const call = caller(() => storage);

  beforeEach(() => {
    db = kind === 'postgres' ? new PGlite() : null;
    storage = db ? new NeonStorage(asNeon(db)) : new InMemoryStorage();
  });
  afterEach(async () => {
    await db?.close();
  });

  const upgrade = (token: string, snapshotId: string, text = snapshotId, v1Version = 0) =>
    call(token, 'POST', '/api/v2/migrate-from-v1', {
      account_id: ID,
      snapshot_id: snapshotId,
      expected_v1_version: v1Version,
      snapshot_sha256: hex(text),
      snapshot_b64: Buffer.from(text).toString('base64'),
    });
  const push = (token: string, ids: string[], cursor = 0) =>
    call(token, 'POST', '/api/v2/ops', { target_id: ID, client_cursor: cursor, ops: ids.map(op) });
  const pull = (token: string) => call(token, 'GET', `/api/v2/ops?target_id=${ID}&since=0`);
  const commit = (token: string, snapshotId: string, seq: number, text: string) =>
    call(token, 'POST', `/api/v2/snapshots/uploads/${snapshotId}/commit`, {
      target_id: ID,
      snapshot_seq: seq,
      epoch: 1,
      sha256: hex(text),
      size_bytes: text.length,
      parts: 0,
      blob_b64: Buffer.from(text).toString('base64'),
    });
  const makeBrain = (token: string, brainId = ID) =>
    call(token, 'POST', '/api/v2/brains', {
      brain_id: brainId,
      scope_id: '4'.repeat(64),
      owner_member_id: 'm',
      owner_signing_pk: 'p',
      owner_kx_pk: 'k',
    });

  it('lets two tokens use the same account id without sharing anything', async () => {
    expect((await upgrade(BEN, 'ben-first')).status).toBe(200);
    const ana = await upgrade(ANA, 'ana-first');
    expect(ana.status).toBe(200);
    expect((ana.body as { status: { account_id: string } }).status.account_id).toBe(ID);

    expect((await push(ANA, ['ana-1', 'ana-2'])).status).toBe(200);
    expect((await push(BEN, ['ben-1'])).status).toBe(200);
    const seen = (await pull(ANA)).body as { ops: Array<{ op_id: string; target_id: string }> };
    expect(seen.ops.map((o) => [o.op_id, o.target_id])).toEqual([
      ['ana-1', ID],
      ['ana-2', ID],
    ]);
    const bens = (await pull(BEN)).body as { ops: Array<{ op_id: string }> };
    expect(bens.ops.map((o) => o.op_id)).toEqual(['ben-1']);
    expect((await call(ANA, 'GET', '/api/v2/snapshots/ben-first')).status).toBe(403);
    expect((await call(ANA, 'GET', `/api/v2/status?target_id=${ID}`)).body).toMatchObject({
      account_id: ID,
      latest_seq: 2,
    });
  });

  it('keeps a shared brain apart from an account that uses the same id', async () => {
    await upgrade(ANA, 'ana-first');
    await push(ANA, ['ana-1', 'ana-2']);
    expect((await commit(ANA, 'ana-second', 2, 'backup')).status).toBe(200);
    await makeBrain(BEN);
    await push(BEN, ['ben-1']);
    await commit(BEN, 'ben-second', 1, 'junk');
    const bens = (await pull(BEN)).body as { ops?: Array<{ op_id: string }> };
    expect(bens.ops?.map((o) => o.op_id) ?? []).not.toContain('ana-1');
    const kept = await call(ANA, 'GET', '/api/v2/snapshots/ana-second');
    expect([kept.status, String(kept.body)]).toEqual([200, 'backup']);
    expect((await push(ANA, ['ana-3'], 2)).status).toBe(200);
  });

  it('refuses to replace a snapshot that another token uploaded', async () => {
    await upgrade(ANA, 'ana-first', 'real backup');
    expect((await upgrade(BEN, 'ana-first', 'junk')).status).toBe(409);
    expect((await upgrade(BEN, 'ben-first')).status).toBe(200);
    await push(BEN, ['ben-1']);
    expect((await commit(BEN, 'ana-first', 1, 'junk')).status).toBe(409);
    expect(String((await call(ANA, 'GET', '/api/v2/snapshots/ana-first')).body)).toBe('real backup');
    expect((await call(BEN, 'GET', `/api/v2/status?target_id=${ID}`)).body).toMatchObject({
      latest_snapshot_id: 'ben-first',
      compacted_before_seq: 0,
    });
  });

  it('refuses to open an upload or rotate a brain onto a snapshot id that is in use', async () => {
    await upgrade(ANA, 'ana-first', 'real backup');
    const open = await call(BEN, 'POST', '/api/v2/snapshots/uploads', { target_id: ID, snapshot_id: 'ana-first', is_genesis: true });
    expect(open.status).toBe(409);
    expect((await makeBrain(BEN, '2'.repeat(64))).status).toBe(200);
    const rotate = await call(BEN, 'POST', `/api/v2/brains/${'2'.repeat(64)}/rotate`, {
      expected_epoch: 1,
      control_op_id: 'c',
      control_envelope_json: '{}',
      new_snapshot_id: 'ana-first',
      new_snapshot_b64: Buffer.from('junk').toString('base64'),
    });
    expect(rotate.status).toBe(409);
    expect(rotate.body).toMatchObject({ min_active_epoch: 1 });
    expect(String((await call(ANA, 'GET', '/api/v2/snapshots/ana-first')).body)).toBe('real backup');
  });

  it('keeps storage names out of reach of brain ids and query strings', async () => {
    await upgrade(ANA, 'ana-first');
    const name = accountStorageName(hex(ANA), ID);
    expect((await makeBrain(BEN, name)).status).toBe(400);
    expect((await call(BEN, 'GET', `/api/v2/status?target_id=${encodeURIComponent(name)}`)).status).toBe(400);
  });

  it('charges the caller, not the owner of a brain named in the query', async () => {
    await makeBrain(BEN, '2'.repeat(64));
    paid = new Set([hex(BEN)]);
    const free = await call(ANA, 'POST', `/api/v2/migrate-from-v1?target_id=${'2'.repeat(64)}`, {});
    expect(free.status).toBe(402);
  });

  it.each([0, 1])('lets an app finish an upgrade that was cut short at version %i', async (version) => {
    if (!db) return;
    const old = Buffer.from('old vault');
    await storage.put(hex(ANA), old, hex(old), 0);
    await db.query('UPDATE sync_blobs SET migrated_to_v2 = true, version = $1', [version]);
    const status = await call(ANA, 'GET', '/api/status');
    // Version 0 is an account that never saved, so it reads as empty.
    expect(status.status).toBe(version === 0 ? 404 : 200);
    const retry = await call(ANA, 'POST', '/api/v2/migrate-from-v1', {
      account_id: ID,
      snapshot_id: 'retry',
      expected_v1_version: version,
      snapshot_sha256: hex('x'),
      snapshot_b64: Buffer.from('x').toString('base64'),
    });
    expect(retry.status).toBe(200);
    expect((await call(ANA, 'GET', '/api/status')).status).toBe(426);
  });

  it('never reports an old-style save as kept when the account upgraded meanwhile', async () => {
    const vault = Buffer.concat([Buffer.from('NKV1'), Buffer.alloc(200)]);
    const racing: Storage = Object.create(storage);
    racing.put = async (...args) => {
      const saved = await storage.put(...args);
      await upgrade(ANA, 'ana-first', 'backup', 1);
      return saved;
    };
    const res = await handleSync(
      { method: 'PUT', path: '/api/blob', query: '', token: ANA, baseVersion: 0, body: vault },
      racing,
      {},
    );
    expect(res.status).toBe(426);
  });

  it('takes an old-style save after an upgrade was cut short before any save', async () => {
    if (!db) return;
    expect(await storage.get(hex(ANA))).toBeNull();
    await db.query(
      "INSERT INTO sync_blobs (token_hash, blob_b64, version, ciphertext_sha256, size_bytes, migrated_to_v2) VALUES ($1, '', 0, '', 0, true)",
      [hex(ANA)],
    );
    expect(await storage.get(hex(ANA))).toBeNull();
    const vault = Buffer.from('vault');
    expect(await storage.put(hex(ANA), vault, hex(vault), 0)).toEqual({ ok: true, version: 1 });
  });

  it('leaves the old account usable when the first snapshot is missing', async () => {
    const old = Buffer.from('old vault');
    await storage.put(hex(ANA), old, hex(old), 0);
    const bad = await call(ANA, 'POST', '/api/v2/migrate-from-v1', {
      account_id: ID,
      snapshot_id: 'never-sent',
      expected_v1_version: 1,
      snapshot_sha256: hex('x'),
      snapshot_size_bytes: 1,
      snapshot_parts: 1,
    });
    expect(bad.status).toBe(400);
    const again = await call(ANA, 'POST', '/api/v2/migrate-from-v1', {
      account_id: ID,
      snapshot_id: 'sent-now',
      expected_v1_version: 1,
      snapshot_sha256: hex('x'),
      snapshot_b64: Buffer.from('x').toString('base64'),
    });
    expect(again.status).toBe(200);
  });
});

describe('accounts upgraded before ADR 0109', () => {
  let db: PGlite;
  let storage: NeonStorage;
  const call = caller(() => storage);
  const pushOne = (token: string, id: string) =>
    call(token, 'POST', '/api/v2/ops', { target_id: ID, client_cursor: 0, ops: [op(id)] });

  beforeEach(async () => {
    db = new PGlite();
    storage = new NeonStorage(asNeon(db));
    const first = Buffer.from('first');
    await storage.migrateFromV1(hex(ANA), {
      accountId: ID,
      snapshotId: 'old',
      expectedV1Version: 0,
      snapshotSha256: hex(first),
      snapshotSizeBytes: first.length,
      snapshotParts: 0,
      snapshotBlob: first,
    });
  });
  afterEach(() => db.close());

  it('keep working under their plain id', async () => {
    expect((await pushOne(ANA, 'a')).body).toMatchObject({ latest_seq: 1 });
    expect((await call(ANA, 'GET', '/api/v2/snapshots/old')).status).toBe(200);
  });

  it('cannot be shadowed by a new shared brain', async () => {
    const res = await storage.createSharedBrain(hex(BEN), {
      brainId: ID,
      scopeId: '4'.repeat(64),
      ownerMemberId: 'm',
      ownerSigningPk: 'p',
      ownerKxPk: 'k',
    });
    expect(res).toMatchObject({ ok: false, code: 409 });
  });

  it('win over a shared brain that already has the same id', async () => {
    await db.query(
      `INSERT INTO shared_brains (brain_id, scope_id, owner_token_hash, owner_signing_pk) VALUES ($1, 's', $2, 'p')`,
      [ID, hex(BEN)],
    );
    await db.query(`INSERT INTO shared_brain_members VALUES ($1, 'm', $2, 'p', 'k', 'owner', 1)`, [ID, hex(BEN)]);
    expect((await pushOne(ANA, 'a')).status).toBe(200);
    expect((await call(BEN, 'GET', `/api/v2/ops?target_id=${ID}&since=0`)).status).toBe(403);
    expect((await pushOne(BEN, 'b')).status).toBe(403);
    expect(await storage.getSharedBrainOwnerTokenHash(ID)).toBeNull();
  });
});
