import { createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleSync, type SyncResponse } from '../src/handler.js';
import { NeonStorage } from '../src/neon-storage.js';
import { InMemoryStorage, type Storage } from '../src/storage.js';

const TOKEN_OWNER = 'a'.repeat(64);
const TOKEN_OTHER = 'b'.repeat(64);
const TOKEN_RYAN = 'c'.repeat(64);
const ACCOUNT_ID = '1'.repeat(64);
const BRAIN_ID = '2'.repeat(64);
const SCOPE_ID = '3'.repeat(64);

function sha256(s: string | Buffer): string {
  return createHash('sha256').update(s).digest('hex');
}

function pgliteAsNeon(db: PGlite): NeonQueryFunction<false, false> {
  return ((strings: TemplateStringsArray | string, ...values: unknown[]) => {
    if (typeof strings === 'string') return db.query(strings).then((r) => r.rows);
    let text = strings[0] ?? '';
    for (let i = 0; i < values.length; i++) text += `$${i + 1}${strings[i + 1] ?? ''}`;
    return db.query(text, values).then((r) => r.rows);
  }) as unknown as NeonQueryFunction<false, false>;
}

function nkvBlob(seed = 1): Buffer {
  const b = Buffer.alloc(128, seed);
  Buffer.from('NKV1', 'ascii').copy(b, 0);
  return b;
}

const backends: Array<[string, () => Promise<{ storage: Storage; db: PGlite | null; close: () => Promise<void> }>]> = [
  ['InMemoryStorage', async () => ({ storage: new InMemoryStorage(), db: null, close: async () => {} })],
  [
    'NeonStorage (PGlite)',
    async () => {
      const db = new PGlite();
      return { storage: new NeonStorage(pgliteAsNeon(db)), db, close: async () => { await db.close(); } };
    },
  ],
];

describe.each(backends)('ADR 0103 v2 op-log & Shared Brains server (%s)', (_name, createBackend) => {
  let storage: Storage;
  let db: PGlite | null;
  let close: () => Promise<void>;
  let lapsedBilling = false;

  beforeEach(async () => {
    lapsedBilling = false;
    const setup = await createBackend();
    storage = setup.storage;
    db = setup.db;
    close = setup.close;
  });

  afterEach(async () => {
    await close();
  });

  async function call(method: string, path: string, token: string, jsonOrBuf?: unknown, baseVersion: number | null = null): Promise<SyncResponse> {
    const body =
      jsonOrBuf === undefined
        ? null
        : Buffer.isBuffer(jsonOrBuf)
          ? jsonOrBuf
          : Buffer.from(JSON.stringify(jsonOrBuf), 'utf8');
    return handleSync(
      { method, path, token, baseVersion, body },
      storage,
      {
        allowedTokenHashes: new Set([sha256(TOKEN_OWNER)]),
        subscriptionActive: async (th) => (th === sha256(TOKEN_OWNER) ? !lapsedBilling : false),
      },
    );
  }

  it('handles expected_v1_version=0 migration and locks all 7 v1 routes with HTTP 426', async () => {
    const snapBytes = Buffer.from('encrypted-genesis-snapshot');
    const mig = await call('POST', '/api/v2/migrate-from-v1', TOKEN_OWNER, {
      account_id: ACCOUNT_ID,
      snapshot_id: 'snap-gen-0',
      expected_v1_version: 0,
      snapshot_sha256: sha256(snapBytes),
      snapshot_size_bytes: snapBytes.length,
      snapshot_parts: 0,
      snapshot_b64: snapBytes.toString('base64'),
    });
    expect(mig.status).toBe(200);

    // Concurrent/duplicate migration race returns 409.
    const dup = await call('POST', '/api/v2/migrate-from-v1', TOKEN_OWNER, {
      account_id: ACCOUNT_ID,
      snapshot_id: 'snap-gen-0b',
      expected_v1_version: 0,
      snapshot_sha256: sha256(snapBytes),
      snapshot_size_bytes: snapBytes.length,
      snapshot_parts: 0,
      snapshot_b64: snapBytes.toString('base64'),
    });
    expect(dup.status).toBe(409);

    // All 7 v1 routes must return 426 Upgrade Required.
    const fakeUploadId = '0123456789abcdef0123456789abcdef';
    const routes: Array<[string, string, Buffer | null, number | null]> = [
      ['GET', '/api/status', null, null],
      ['GET', '/api/blob', null, null],
      ['PUT', '/api/blob', nkvBlob(), 0],
      ['POST', '/api/blob/uploads', null, null],
      ['PUT', `/api/blob/uploads/${fakeUploadId}/0`, Buffer.from('part'), null],
      ['POST', `/api/blob/uploads/${fakeUploadId}/commit`, Buffer.from('{}'), null],
      ['GET', `/api/blob/uploads/${fakeUploadId}/parts/0`, null, null],
    ];
    for (const [m, p, b, bv] of routes) {
      const res = await call(m, p, TOKEN_OWNER, b ?? undefined, bv);
      expect(res.status, `${m} ${p}`).toBe(426);
      expect((res.body as Record<string, unknown>).upgrade_required).toBe(true);
    }
  });

  it('migrates v1>0 blobs, serializes concurrent op pushes, dedups op_id, and prunes pre-forget ops on compaction with 410', async () => {
    const v1Put = await call('PUT', '/api/blob', TOKEN_OWNER, nkvBlob(5), 0);
    expect(v1Put.status).toBe(200);

    const genBytes = Buffer.from('genesis-from-v1');
    const badExp = await call('POST', '/api/v2/migrate-from-v1', TOKEN_OWNER, {
      account_id: ACCOUNT_ID,
      snapshot_id: 'gen-1',
      expected_v1_version: 0, // wrong, current v1 version is 1
      snapshot_sha256: sha256(genBytes),
      snapshot_size_bytes: genBytes.length,
      snapshot_b64: genBytes.toString('base64'),
    });
    expect(badExp.status).toBe(409);

    const okMig = await call('POST', '/api/v2/migrate-from-v1', TOKEN_OWNER, {
      account_id: ACCOUNT_ID,
      snapshot_id: 'gen-1',
      expected_v1_version: 1,
      snapshot_sha256: sha256(genBytes),
      snapshot_size_bytes: genBytes.length,
      snapshot_b64: genBytes.toString('base64'),
    });
    expect(okMig.status).toBe(200);

    // Cross-account access returns 403.
    const forbidden = await call('POST', '/api/v2/ops', TOKEN_OTHER, {
      target_id: ACCOUNT_ID,
      client_cursor: 0,
      ops: [],
    });
    // TOKEN_OTHER lacks billing unless allowlisted; verify 402/403 refusal.
    expect([402, 403]).toContain(forbidden.status);

    // Concurrent pushes serialize cleanly without losing sequence numbers.
    const opA = { op_id: 'op-a', scope_id: SCOPE_ID, epoch: 1, device_id: 'd1', device_seq: 1, envelope_json: '{"canary":"SECRET_PRE_FORGET"}' };
    const opB = { op_id: 'op-b', scope_id: SCOPE_ID, epoch: 1, device_id: 'd2', device_seq: 1, envelope_json: '{"canary":"SECOND"}' };
    const [p1, p2] = await Promise.all([
      call('POST', '/api/v2/ops', TOKEN_OWNER, { target_id: ACCOUNT_ID, client_cursor: 0, ops: [opA] }),
      call('POST', '/api/v2/ops', TOKEN_OWNER, { target_id: ACCOUNT_ID, client_cursor: 0, ops: [opB] }),
    ]);
    expect(p1.status).toBe(200);
    expect(p2.status).toBe(200);

    // Retry of opA is idempotent and does not inflate latest_seq.
    const retry = await call('POST', '/api/v2/ops', TOKEN_OWNER, { target_id: ACCOUNT_ID, client_cursor: 0, ops: [opA] });
    expect(retry.status).toBe(200);
    const statusBefore = await call('GET', `/api/v2/status?target_id=${ACCOUNT_ID}`, TOKEN_OWNER);
    expect((statusBefore.body as any).latest_seq).toBe(2);

    // Commit compaction snapshot at seq 2 -> deletes sync_v2_ops <= 2 (genesis snapshot remains intact).
    const compactBytes = Buffer.from('post-forget-snapshot');
    const up = await call('POST', '/api/v2/snapshots/uploads', TOKEN_OWNER, {
      snapshot_id: 'snap-2',
      target_id: ACCOUNT_ID,
      snapshot_seq: 2,
      epoch: 1,
    });
    expect(up.status).toBe(200);
    const commit = await call('POST', '/api/v2/snapshots/uploads/snap-2/commit', TOKEN_OWNER, {
      target_id: ACCOUNT_ID,
      snapshot_seq: 2,
      epoch: 1,
      sha256: sha256(compactBytes),
      size_bytes: compactBytes.length,
      parts: 0,
      blob_b64: compactBytes.toString('base64'),
    });
    expect(commit.status).toBe(200);
    expect((commit.body as any).compacted_before_seq).toBe(2);

    if (db) {
      const remainingOps = await db.query('SELECT COUNT(*)::int AS n FROM sync_v2_ops WHERE target_id = $1', [ACCOUNT_ID]);
      expect((remainingOps.rows[0] as any).n).toBe(0);
      const genStillThere = await db.query('SELECT state FROM sync_v2_snapshots WHERE snapshot_id = $1', ['gen-1']);
      expect((genStillThere.rows[0] as any).state).toBe('committed');
    }

    // Stale GET and POST return 410 CompactionRequired.
    const stalePull = await call('GET', `/api/v2/ops?target_id=${ACCOUNT_ID}&since=0`, TOKEN_OWNER);
    expect(stalePull.status).toBe(410);
    expect((stalePull.body as any).latest_snapshot_id).toBe('snap-2');

    const stalePush = await call('POST', '/api/v2/ops', TOKEN_OWNER, {
      target_id: ACCOUNT_ID,
      client_cursor: 0,
      ops: [{ op_id: 'op-c', scope_id: SCOPE_ID, epoch: 1, device_id: 'd1', device_seq: 2, envelope_json: '{}' }],
    });
    expect(stalePush.status).toBe(410);
  });

  it('enforces Shared Brain owner auth, expected_epoch CAS, immediate member revocation 403, and 409 EpochStale', async () => {
    const createRes = await call('POST', '/api/v2/brains', TOKEN_OWNER, {
      brain_id: BRAIN_ID,
      scope_id: SCOPE_ID,
      owner_member_id: 'jay',
      owner_signing_pk: 'jay-sign-pk',
      owner_kx_pk: 'jay-kx-pk',
      initial_control_op_id: 'ctrl-0',
      initial_control_envelope_json: '{"epoch":1}',
    });
    expect(createRes.status).toBe(200);

    // Pair & add Ryan.
    const pair = await call('POST', `/api/v2/brains/${BRAIN_ID}/pairing`, TOKEN_OWNER, {
      pairing_id: 'pair-1',
      initiator_signing_pk: 'jay-sign-pk',
      initiator_kx_pk: 'jay-kx-pk',
    });
    expect(pair.status).toBe(200);

    const ryanResp = await call('POST', `/api/v2/brains/${BRAIN_ID}/pairing/pair-1/respond`, TOKEN_RYAN, {
      peer_member_id: 'ryan',
      peer_signing_pk: 'ryan-sign-pk',
      peer_kx_pk: 'ryan-kx-pk',
    });
    expect(ryanResp.status).toBe(200);

    const addRyan = await call('POST', `/api/v2/brains/${BRAIN_ID}/members`, TOKEN_OWNER, {
      member_id: 'ryan',
      member_token_hash: sha256(TOKEN_RYAN),
      member_signing_pk: 'ryan-sign-pk',
      member_kx_pk: 'ryan-kx-pk',
      control_op_id: 'ctrl-1',
      control_envelope_json: '{"kind":"brain_member_add"}',
      wrapped_scope_key: 'wrapped-epoch-1',
      pairing_id: 'pair-1',
    });
    expect(addRyan.status).toBe(200);

    // Ryan can push an op at epoch 1 under owner's active allowlist.
    const ryanOp = await call('POST', '/api/v2/ops', TOKEN_RYAN, {
      target_id: BRAIN_ID,
      client_cursor: 0,
      ops: [{ op_id: 'ryan-op-1', scope_id: SCOPE_ID, epoch: 1, device_id: 'ryan-dev', device_seq: 1, envelope_json: '{}' }],
    });
    expect(ryanOp.status).toBe(200);

    // Non-owner (Ryan) cannot rotate/revoke (403).
    const ryanRevokeSelf = await call('POST', `/api/v2/brains/${BRAIN_ID}/revoke`, TOKEN_RYAN, {
      expected_epoch: 1,
      revoke_member_ids: ['jay'],
      control_op_id: 'ctrl-bad',
      control_envelope_json: '{}',
    });
    expect(ryanRevokeSelf.status).toBe(403);

    // Owner revokes Ryan & rotates to epoch 2.
    const epoch2Snap = Buffer.from('epoch-2-live-snapshot');
    const revokeRes = await call('POST', `/api/v2/brains/${BRAIN_ID}/revoke`, TOKEN_OWNER, {
      expected_epoch: 1,
      revoke_member_ids: ['ryan'],
      control_op_id: 'ctrl-2',
      control_envelope_json: '{"epoch":2}',
      new_snapshot_id: 'brain-snap-2',
      new_snapshot_seq: 1,
      new_snapshot_b64: epoch2Snap.toString('base64'),
    });
    expect(revokeRes.status).toBe(200);
    expect((revokeRes.body as any).min_active_epoch).toBe(2);

    // Stale expected_epoch CAS on second rotation returns 409.
    const staleCas = await call('POST', `/api/v2/brains/${BRAIN_ID}/rotate`, TOKEN_OWNER, {
      expected_epoch: 1,
      revoke_member_ids: [],
      control_op_id: 'ctrl-stale',
      control_envelope_json: '{}',
    });
    expect(staleCas.status).toBe(409);

    // Revoked Ryan immediately gets 403 on ops and control.
    const ryanBlocked = await call('POST', '/api/v2/ops', TOKEN_RYAN, {
      target_id: BRAIN_ID,
      client_cursor: 1,
      ops: [{ op_id: 'ryan-op-2', scope_id: SCOPE_ID, epoch: 2, device_id: 'ryan-dev', device_seq: 2, envelope_json: '{}' }],
    });
    expect(ryanBlocked.status).toBe(403);
    const ryanCtrlBlocked = await call('GET', `/api/v2/brains/${BRAIN_ID}/control`, TOKEN_RYAN);
    expect(ryanCtrlBlocked.status).toBe(403);

    // Active owner device pushing stale epoch 1 receives 409 EpochStale.
    const jayStale = await call('POST', '/api/v2/ops', TOKEN_OWNER, {
      target_id: BRAIN_ID,
      client_cursor: 1,
      ops: [{ op_id: 'jay-stale', scope_id: SCOPE_ID, epoch: 1, device_id: 'jay-dev', device_seq: 1, envelope_json: '{}' }],
    });
    expect(jayStale.status).toBe(409);
    expect((jayStale.body as any).min_active_epoch).toBe(2);
  });

  it('supports multipart pre-uploaded genesis snapshot in migrate-from-v1 without duplicating or returning inline body', async () => {
    const part0 = Buffer.from('genesis-part-zero-payload-');
    const part1 = Buffer.from('genesis-part-one-payload');
    const full = Buffer.concat([part0, part1]);

    const createUp = await call('POST', '/api/v2/snapshots/uploads', TOKEN_OWNER, {
      snapshot_id: 'gen-mp-1',
      target_id: ACCOUNT_ID,
      snapshot_seq: 0,
      epoch: 1,
      is_genesis: true,
    });
    expect(createUp.status).toBe(200);

    const p0 = await call('PUT', '/api/v2/snapshots/uploads/gen-mp-1/0', TOKEN_OWNER, part0);
    expect(p0.status).toBe(200);
    const p1 = await call('PUT', '/api/v2/snapshots/uploads/gen-mp-1/1', TOKEN_OWNER, part1);
    expect(p1.status).toBe(200);

    const commit = await call('POST', '/api/v2/snapshots/uploads/gen-mp-1/commit', TOKEN_OWNER, {
      target_id: ACCOUNT_ID,
      snapshot_seq: 0,
      epoch: 1,
      is_genesis: true,
      sha256: sha256(full),
      size_bytes: full.length,
      parts: 2,
    });
    expect(commit.status).toBe(200);

    const mig = await call('POST', '/api/v2/migrate-from-v1', TOKEN_OWNER, {
      account_id: ACCOUNT_ID,
      snapshot_id: 'gen-mp-1',
      expected_v1_version: 0,
      snapshot_sha256: sha256(full),
      snapshot_size_bytes: full.length,
      snapshot_parts: 2,
    });
    expect(mig.status).toBe(200);
    expect((mig.body as any).status.genesis_snapshot_id).toBe('gen-mp-1');

    if (db) {
      const snapRow = await db.query('SELECT parts, blob_b64 FROM sync_v2_snapshots WHERE snapshot_id = $1', ['gen-mp-1']);
      expect((snapRow.rows[0] as any).parts).toBe(2);
      expect((snapRow.rows[0] as any).blob_b64).toBe('');
    }

    const metaGet = await call('GET', '/api/v2/snapshots/gen-mp-1', TOKEN_OWNER);
    expect(metaGet.status).toBe(200);
    expect(Buffer.isBuffer(metaGet.body) ? metaGet.body.length : 0).toBe(0);
    expect(metaGet.headers?.['x-parts']).toBe('2');
    expect(metaGet.headers?.['x-sha256']).toBe(sha256(full));

    const dl0 = await call('GET', '/api/v2/snapshots/gen-mp-1/parts/0', TOKEN_OWNER);
    const dl1 = await call('GET', '/api/v2/snapshots/gen-mp-1/parts/1', TOKEN_OWNER);
    expect(dl0.status).toBe(200);
    expect(dl1.status).toBe(200);
    const reassembled = Buffer.concat([dl0.body as Buffer, dl1.body as Buffer]);
    expect(reassembled.equals(full)).toBe(true);
  });
});
