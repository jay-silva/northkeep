import { createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleSync, type SyncResponse } from '../src/handler.js';
import { NeonStorage } from '../src/neon-storage.js';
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
      {},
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

  const upgrade = (token: string, snapshotId: string, text = snapshotId) =>
    call(token, 'POST', '/api/v2/migrate-from-v1', {
      account_id: ID,
      snapshot_id: snapshotId,
      expected_v1_version: 0,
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
  const makeBrain = (token: string) =>
    call(token, 'POST', '/api/v2/brains', {
      brain_id: ID,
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
