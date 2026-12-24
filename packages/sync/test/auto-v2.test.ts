import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  deriveMasterKey,
  derivePersonalScopeKey,
  deriveScopeId,
  deriveScopeIdKey,
  deriveVaultControlScopeId,
  deriveVaultSyncKey,
  generateDeviceSecret,
  KDF_INTERACTIVE,
  Vault,
  VaultAuthError,
} from '@northkeep/core';
import { AutoSync, type AutoSyncEvent } from '../src/auto.js';
import { syncState } from '../src/client.js';
import { setSyncServer } from '../src/config.js';
import { ConnectorAutoPush } from '../src/connector-auto.js';
import { ConnectorStalePushError } from '../src/connector-client.js';
import { setConnectorServer } from '../src/connector-config.js';
import { manualConnectorPush, pushSnapshot, snapshotSharedScopes, vaultServerHash } from '../src/connector-push.js';
import { deriveSyncCreds } from '../src/creds.js';
import {
  compactOplogV2,
  enqueueSealedV2Op,
  migrateVaultToV2,
  pushOplogV2,
  seedInitialStagedMarkers,
  syncPersonalV2Cycle,
  unpackEncryptedV2Snapshot,
  v2DownloadSnapshot,
} from '../src/v2/index.js';
import { startFakeConnector } from './fake-connector.js';
import { createSyncServer } from '../../../apps/sync-server/dist/server.js';
import { InMemoryStorage } from '../../../apps/sync-server/dist/storage.js';

describe('AutoSync v2 op-log & UpgradeRequired (426) handling', () => {
  const passphrase = 'auto v2 test passphrase';
  const deviceSecret = generateDeviceSecret();
  const savedEnv = { ...process.env };
  let dirA: string;
  let dirB: string;
  let server: import('node:http').Server;
  let serverUrl: string;
  let engine: AutoSync | null = null;

  beforeEach(async () => {
    dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-autov2-a-'));
    dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-autov2-b-'));
    process.env.NORTHKEEP_SYNC_OPEN = '1';
    server = createSyncServer(new InMemoryStorage(), null);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    engine?.stop();
    engine = null;
    process.env = { ...savedEnv };
    await new Promise((r) => server.close(r));
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  });

  it('auto-stages Vault mutations and syncs bidirectionally across two migrated peers (including 410 rebase)', async () => {
    process.env.NORTHKEEP_HOME = dirA;
    const vaultA = path.join(dirA, 'vault.nkv');
    const vaultB = path.join(dirB, 'vault.nkv');
    const vInit = Vault.create({ path: vaultA, passphrase, deviceSecret });
    vInit.remember({ content: 'Seed baseline', type: 'semantic', scope: 'personal' });
    vInit.save();
    vInit.close();
    fs.copyFileSync(vaultA, vaultB);

    const hdr = Vault.readHeader(vaultA);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);
    const vaultSyncKey = deriveVaultSyncKey(masterKey);
    const { accountId, token } = deriveSyncCreds(deviceSecret);
    setSyncServer(serverUrl, accountId);

    const vOpenA = Vault.openWithKey(vaultA, Buffer.from(masterKey));
    await migrateVaultToV2({
      vault: vOpenA,
      opts: { serverUrl, token },
      accountId,
      masterKey,
      vaultSyncKey,
      expectedV1Version: 0,
      deviceId: 'mac-auto',
    });
    vOpenA.close();

    // Device B (copied before migration) also registers its local v2 state pointing at targetId
    const vOpenB = Vault.openWithKey(vaultB, Buffer.from(masterKey));
    vOpenB.setSyncMeta('oplog_v2_target_id', accountId);
    vOpenB.setSyncMeta('oplog_v2_device_id', 'iphone-auto');
    vOpenB.setSyncMeta('oplog_v2_cursor', '0');
    vOpenB.setSyncMeta(
      'oplog_v2_staged_ops',
      JSON.stringify(vOpenB.list({ includeForgotten: true, includeSuperseded: true }).map((e) => `rem:${e.id}`)),
    );
    vOpenB.remember({ content: 'Created on phone via ordinary Vault.remember()', type: 'semantic', scope: 'personal' });
    vOpenB.save();
    vOpenB.close();

    // Phone runs syncPersonalV2Cycle -> auto-stages its ordinary remember() and pushes!
    const phoneCycle = await syncPersonalV2Cycle({ vaultPath: vaultB, masterKey, deviceSecret, serverUrl });
    expect(phoneCycle.pushedCount).toBe(1);

    // Mac runs AutoSync wake() -> delegates cleanly to v2 and pulls phone's entry!
    const events: AutoSyncEvent[] = [];
    engine = new AutoSync({
      vaultPath: vaultA,
      getMasterKey: () => Buffer.from(masterKey),
      loadDeviceSecret: () => Buffer.from(deviceSecret),
      onEvent: (ev) => events.push(ev),
    });
    await engine.wake();
    expect(events.some((e) => e.type === 'pulled')).toBe(true);

    const macAfter = Vault.openWithKey(vaultA, Buffer.from(masterKey));
    expect(macAfter.list().map((e) => e.content)).toContain('Created on phone via ordinary Vault.remember()');
    // Write on Mac -> flush via AutoSync push -> compact -> lagging B still rebases!
    const macNote = macAfter.remember({ content: 'Written on Mac AutoSync', type: 'semantic', scope: 'personal' });
    macAfter.save();
    macAfter.close();

    engine.notifyWrite(vaultA);
    await engine.flush();
    expect(engine.status().phase).toBe('synced');

    // Compact at seq 2 so a brand new v2 vault at cursor 0 hits 410 and rebases
    const vCompact = Vault.openWithKey(vaultA, Buffer.from(masterKey));
    await compactOplogV2(vCompact, { serverUrl, token }, {
      targetId: accountId,
      snapshotSeq: 2,
      epoch: 1,
      key: vaultSyncKey,
    });
    vCompact.close();

    const phoneAfter = Vault.openWithKey(vaultB, Buffer.from(masterKey));
    phoneAfter.setSyncMeta('oplog_v2_cursor', '0'); // force 410 against compacted_before_seq=2
    phoneAfter.save();
    phoneAfter.close();

    const phoneRebase = await syncPersonalV2Cycle({ vaultPath: vaultB, masterKey, deviceSecret, serverUrl });
    expect(phoneRebase.rebased).toBe(true);
    const phoneFinal = Vault.openWithKey(vaultB, Buffer.from(masterKey));
    expect(phoneFinal.list().some((e) => e.id === macNote.id)).toBe(true);
    phoneFinal.close();
  });

  it('pauses legacy v1 AutoSync cleanly with pausedReason="upgrade" when server returns HTTP 426', async () => {
    process.env.NORTHKEEP_HOME = dirA;
    const vaultA = path.join(dirA, 'vault.nkv');
    const vaultLegacy = path.join(dirB, 'vault.nkv');
    const vInit = Vault.create({ path: vaultA, passphrase, deviceSecret });
    vInit.save();
    vInit.close();
    fs.copyFileSync(vaultA, vaultLegacy);

    const hdr = Vault.readHeader(vaultA);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);
    const vaultSyncKey = deriveVaultSyncKey(masterKey);
    const { accountId, token } = deriveSyncCreds(deviceSecret);
    setSyncServer(serverUrl, accountId);

    const vOpenA = Vault.openWithKey(vaultA, Buffer.from(masterKey));
    await migrateVaultToV2({
      vault: vOpenA,
      opts: { serverUrl, token },
      accountId,
      masterKey,
      vaultSyncKey,
      expectedV1Version: 0,
      deviceId: 'mac-mig',
    });
    vOpenA.close();

    // Legacy v1 AutoSync (not yet migrated to v2) wakes against upgraded account -> pauses with 'upgrade'!
    const events: AutoSyncEvent[] = [];
    engine = new AutoSync({
      vaultPath: vaultLegacy,
      allowAnyVault: true,
      getMasterKey: () => Buffer.from(masterKey),
      loadDeviceSecret: () => Buffer.from(deviceSecret),
      onEvent: (ev) => events.push(ev),
    });
    await engine.wake();
    expect(engine.status().phase).toBe('paused');
    expect(engine.status().pausedReason).toBe('upgrade');
    expect(events).toContainEqual({ type: 'paused', reason: 'upgrade' });
  });

  it('uses multipart upload and download when migrating a >1.5 MB genesis vault', async () => {
    process.env.NORTHKEEP_HOME = dirA;
    const vaultA = path.join(dirA, 'vault.nkv');
    const vInit = Vault.create({ path: vaultA, passphrase, deviceSecret });
    for (let i = 0; i < 180; i += 1) {
      vInit.remember({ content: `entry-${i}-${randomBytes(10_000).toString('hex')}`, type: 'semantic', scope: 'personal' });
    }
    vInit.save();
    vInit.close();

    const hdr = Vault.readHeader(vaultA);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);
    const vaultSyncKey = deriveVaultSyncKey(masterKey);
    const { accountId, token } = deriveSyncCreds(deviceSecret);
    setSyncServer(serverUrl, accountId);

    const seenRequests: Array<{ url: string; method: string; hasSnapshotB64?: boolean; snapshotParts?: number }> = [];
    const spyingFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v2/migrate-from-v1') && typeof init?.body === 'string') {
        const parsed = JSON.parse(init.body) as { snapshot_b64?: unknown; snapshot_parts?: number };
        seenRequests.push({
          url,
          method: init.method ?? 'GET',
          hasSnapshotB64: parsed.snapshot_b64 !== undefined,
          snapshotParts: parsed.snapshot_parts,
        });
      } else {
        seenRequests.push({ url, method: init?.method ?? 'GET' });
      }
      return fetch(input, init);
    };

    const vOpenA = Vault.openWithKey(vaultA, Buffer.from(masterKey));
    const mig = await migrateVaultToV2({
      vault: vOpenA,
      opts: { serverUrl, token, fetchImpl: spyingFetch },
      accountId,
      masterKey,
      vaultSyncKey,
      expectedV1Version: 0,
      deviceId: 'mac-large',
    });
    vOpenA.close();

    const migReq = seenRequests.find((r) => r.url.endsWith('/api/v2/migrate-from-v1'));
    expect(migReq?.hasSnapshotB64).toBe(false);
    expect(migReq?.snapshotParts).toBeGreaterThanOrEqual(2);
    expect(seenRequests.some((r) => r.method === 'PUT' && r.url.includes('/api/v2/snapshots/uploads/'))).toBe(true);

    const dl = await v2DownloadSnapshot({ serverUrl, token, fetchImpl: spyingFetch }, mig.genesisSnapshotId);
    expect(seenRequests.some((r) => r.method === 'GET' && r.url.endsWith('/parts/0'))).toBe(true);
    const unpacked = unpackEncryptedV2Snapshot({
      blob: dl.bytes,
      expectedSha256: dl.sha256,
      targetId: accountId,
      snapshotSeq: dl.snapshotSeq,
      epoch: dl.epoch,
      key: vaultSyncKey,
    });
    expect(unpacked.kind).toBe('personal_snapshot_v1');
  });

  it('returns protocol="v2" and in-sync/behind from syncState without hitting v1 426 on a migrated default vault', async () => {
    process.env.NORTHKEEP_HOME = dirA;
    const vaultA = path.join(dirA, 'vault.nkv');
    const vaultB = path.join(dirB, 'vault.nkv');
    const vInit = Vault.create({ path: vaultA, passphrase, deviceSecret });
    vInit.remember({ content: 'Seed entry for syncState v2 test', type: 'semantic', scope: 'personal' });
    vInit.save();
    vInit.close();
    fs.copyFileSync(vaultA, vaultB);

    const hdr = Vault.readHeader(vaultA);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);
    const vaultSyncKey = deriveVaultSyncKey(masterKey);
    const { accountId, token } = deriveSyncCreds(deviceSecret);
    setSyncServer(serverUrl, accountId);

    const vOpenA = Vault.openWithKey(vaultA, Buffer.from(masterKey));
    await migrateVaultToV2({
      vault: vOpenA,
      opts: { serverUrl, token },
      accountId,
      masterKey,
      vaultSyncKey,
      expectedV1Version: 0,
      deviceId: 'mac-syncstate',
    });
    vOpenA.close();
    await syncPersonalV2Cycle({ vaultPath: vaultA, masterKey, deviceSecret, serverUrl });

    const s1 = await syncState({ vaultPath: vaultA, deviceSecret });
    expect(s1.protocol).toBe('v2');
    expect(s1.state).toBe('in-sync');

    // Second peer writes and pushes a delta; vaultA's syncState reports 'behind' cleanly without 426.
    const vOpenB = Vault.openWithKey(vaultB, Buffer.from(masterKey));
    vOpenB.setSyncMeta('oplog_v2_target_id', accountId);
    vOpenB.setSyncMeta('oplog_v2_device_id', 'peer-syncstate');
    vOpenB.setSyncMeta('oplog_v2_cursor', '0');
    vOpenB.remember({ content: 'Peer delta making A behind', type: 'semantic', scope: 'personal' });
    vOpenB.save();
    vOpenB.close();
    process.env.NORTHKEEP_HOME = dirB;
    await syncPersonalV2Cycle({ vaultPath: vaultB, masterKey, deviceSecret, serverUrl });

    process.env.NORTHKEEP_HOME = dirA;
    const s2 = await syncState({ vaultPath: vaultA, deviceSecret });
    expect(s2.protocol).toBe('v2');
    expect(s2.state).toBe('behind');
    expect(s2.remoteVersion).toBeGreaterThan(s2.localVersion);
  });

  it('a vault moved to v2 still updates Cloud Connect, whose last accepted push carried a higher v1 version', async () => {
    process.env.NORTHKEEP_HOME = dirA;
    const vaultA = path.join(dirA, 'vault.nkv');
    const vInit = Vault.create({ path: vaultA, passphrase, deviceSecret });
    vInit.remember({ content: 'The ferry leaves at noon', type: 'semantic', scope: 'work' });
    vInit.setScopeShared('work', true);
    vInit.save();
    vInit.close();
    const hdr = Vault.readHeader(vaultA);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);
    const { accountId, token } = deriveSyncCreds(deviceSecret);
    setSyncServer(serverUrl, accountId);
    const conn = await startFakeConnector();
    try {
      setConnectorServer(conn.url());
      const withVault = async <T>(fn: (v: Vault) => T | Promise<T>): Promise<T> => {
        const v = Vault.openWithKey(vaultA, Buffer.from(masterKey));
        try {
          return await fn(v);
        } finally {
          v.close();
        }
      };
      const push = { server: conn.url(), deviceSecret, vaultPath: vaultA, masterKey, withVault };
      // The last push before the move, as a v1 client sent it.
      const before = await withVault((v) => snapshotSharedScopes(v));
      await pushSnapshot({ server: conn.url(), deviceSecret, snapshot: before, vaultStamp: { server: vaultServerHash(serverUrl), version: 900 } });

      await withVault((vault) =>
        migrateVaultToV2({ vault, opts: { serverUrl, token }, accountId, masterKey, vaultSyncKey: deriveVaultSyncKey(masterKey), expectedV1Version: 0, deviceId: 'mac-connector' }),
      );
      await syncPersonalV2Cycle({ vaultPath: vaultA, masterKey, deviceSecret, serverUrl });
      const write = (content: string) => withVault((v) => {
        v.remember({ content, type: 'semantic', scope: 'work' });
        v.save();
      });

      // By itself, after the vault synced.
      await write('The ferry leaves at one');
      await syncPersonalV2Cycle({ vaultPath: vaultA, masterKey, deviceSecret, serverUrl });
      const auto = new ConnectorAutoPush({ vaultPath: vaultA, getMasterKey: () => Buffer.from(masterKey), loadDeviceSecret: () => Buffer.from(deviceSecret), entitlement: async () => undefined });
      expect(await auto.runOnce()).toMatchObject({ phase: 'idle', reason: null });
      const first = conn.vaultPair()!;
      expect(first.version).toBeLessThan(900);

      // By hand, pushing the vault first.
      await write('The ferry leaves at two');
      expect((await manualConnectorPush(push))!.pushed).toBe(3);
      expect(conn.vaultPair()!.server).toBe(first.server);
      expect(conn.vaultPair()!.version).toBeGreaterThan(first.version);

      // An older v2 copy is still refused.
      await expect(pushSnapshot({ server: conn.url(), deviceSecret, snapshot: before, vaultStamp: first })).rejects.toBeInstanceOf(ConnectorStalePushError);
    } finally {
      await conn.close();
    }
  });

  it('pulls custom scope ops cleanly even when vault_control scope_mark appears after scope_op on the same page', async () => {
    process.env.NORTHKEEP_HOME = dirA;
    const vaultA = path.join(dirA, 'vault.nkv');
    const vaultB = path.join(dirB, 'vault.nkv');
    const vInit = Vault.create({ path: vaultA, passphrase, deviceSecret });
    vInit.remember({ content: 'Seed baseline', type: 'semantic', scope: 'personal' });
    vInit.save();
    vInit.close();
    fs.copyFileSync(vaultA, vaultB);

    const hdr = Vault.readHeader(vaultA);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);
    const vaultSyncKey = deriveVaultSyncKey(masterKey);
    const scopeIdKey = deriveScopeIdKey(masterKey);
    const ctrlScopeId = deriveVaultControlScopeId(scopeIdKey);
    const { accountId, token } = deriveSyncCreds(deviceSecret);
    setSyncServer(serverUrl, accountId);

    const vOpenA = Vault.openWithKey(vaultA, Buffer.from(masterKey));
    await migrateVaultToV2({
      vault: vOpenA,
      opts: { serverUrl, token },
      accountId,
      masterKey,
      vaultSyncKey,
      expectedV1Version: 0,
      deviceId: 'mac-ooo',
    });

    const vOpenB = Vault.openWithKey(vaultB, Buffer.from(masterKey));
    vOpenB.setSyncMeta('oplog_v2_target_id', accountId);
    vOpenB.setSyncMeta('oplog_v2_device_id', 'iphone-ooo');
    vOpenB.setSyncMeta('oplog_v2_cursor', '0');
    seedInitialStagedMarkers(vOpenB);
    vOpenB.save();
    vOpenB.close();

    // Manually construct an out-of-order server batch where scope_op gets server_seq 1
    // and vault_control scope_mark gets server_seq 2 on the same page.
    const customScope = 'project:late-announce';
    const customScopeId = deriveScopeId(customScope, scopeIdKey);
    const customScopeKey = derivePersonalScopeKey(customScope, 1, vaultSyncKey);
    const entry = vOpenA.remember({ content: 'Late announced custom scope entry', type: 'semantic', scope: customScope });
    vOpenA.save();

    enqueueSealedV2Op(vOpenA, {
      envelopeKind: 'scope_op',
      targetId: accountId,
      scopeId: customScopeId,
      epoch: 1,
      deviceId: 'mac-ooo',
      opId: `op-rem-${entry.id}`,
      scopeKey: customScopeKey,
      opPayload: { kind: 'remember', scope: customScope, data: { entry } },
    });
    enqueueSealedV2Op(vOpenA, {
      envelopeKind: 'vault_control',
      targetId: accountId,
      scopeId: ctrlScopeId,
      epoch: 1,
      deviceId: 'mac-ooo',
      opId: `op-scope-ann-${customScopeId}`,
      scopeKey: vaultSyncKey,
      opPayload: { kind: 'scope_mark', scope: 'personal', data: { scope: customScope, shared: false, announce_only: true } },
    });
    const pendingRaw = vOpenA.listOplogPending(accountId);
    const dataFirst = pendingRaw.find((p) => p.op_id === `op-rem-${entry.id}`)!;
    const ctrlSecond = pendingRaw.find((p) => p.op_id === `op-scope-ann-${customScopeId}`)!;
    const postRes = await fetch(`${serverUrl}/api/v2/ops`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        target_id: accountId,
        client_cursor: 0,
        ops: [
          {
            op_id: dataFirst.op_id,
            scope_id: dataFirst.scope_id,
            epoch: dataFirst.epoch,
            device_id: dataFirst.envelope.device_id,
            device_seq: dataFirst.envelope.device_seq,
            envelope_json: JSON.stringify(dataFirst.envelope),
          },
          {
            op_id: ctrlSecond.op_id,
            scope_id: ctrlSecond.scope_id,
            epoch: ctrlSecond.epoch,
            device_id: ctrlSecond.envelope.device_id,
            device_seq: ctrlSecond.envelope.device_seq,
            envelope_json: JSON.stringify(ctrlSecond.envelope),
          },
        ],
      }),
    });
    expect(postRes.ok).toBe(true);
    vOpenA.close();

    const peerCycle = await syncPersonalV2Cycle({ vaultPath: vaultB, masterKey, deviceSecret, serverUrl });
    expect(peerCycle.pulledCount).toBe(2);
    const vBCheck = Vault.openWithKey(vaultB, Buffer.from(masterKey));
    expect(vBCheck.list({ scope: customScope }).some((e) => e.id === entry.id)).toBe(true);
    expect(vBCheck.knownPersonalScopeNames()).toContain(customScope);
    vBCheck.close();
  });

  it('scans ahead across >200 ops for vault_control scope_mark without double-applying ops', async () => {
    process.env.NORTHKEEP_HOME = dirA;
    const vaultA = path.join(dirA, 'vault.nkv');
    const vaultB = path.join(dirB, 'vault.nkv');
    const vInit = Vault.create({ path: vaultA, passphrase, deviceSecret });
    vInit.remember({ content: 'Seed baseline', type: 'semantic', scope: 'personal' });
    vInit.save();
    vInit.close();
    fs.copyFileSync(vaultA, vaultB);

    const hdr = Vault.readHeader(vaultA);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);
    const vaultSyncKey = deriveVaultSyncKey(masterKey);
    const scopeIdKey = deriveScopeIdKey(masterKey);
    const ctrlScopeId = deriveVaultControlScopeId(scopeIdKey);
    const { accountId, token } = deriveSyncCreds(deviceSecret);
    setSyncServer(serverUrl, accountId);

    const vOpenA = Vault.openWithKey(vaultA, Buffer.from(masterKey));
    await migrateVaultToV2({
      vault: vOpenA,
      opts: { serverUrl, token },
      accountId,
      masterKey,
      vaultSyncKey,
      expectedV1Version: 0,
      deviceId: 'mac-page2',
    });

    const vOpenB = Vault.openWithKey(vaultB, Buffer.from(masterKey));
    vOpenB.setSyncMeta('oplog_v2_target_id', accountId);
    vOpenB.setSyncMeta('oplog_v2_device_id', 'iphone-page2');
    vOpenB.setSyncMeta('oplog_v2_cursor', '0');
    seedInitialStagedMarkers(vOpenB);
    vOpenB.save();
    vOpenB.close();

    // Push custom scope_op at seq 1, 205 personal filler ops (seqs 2..206), then scope_mark at seq 207 (page 2).
    const customScope = 'project:page-two';
    const customScopeId = deriveScopeId(customScope, scopeIdKey);
    const customScopeKey = derivePersonalScopeKey(customScope, 1, vaultSyncKey);
    const personalScopeId = deriveScopeId('personal', scopeIdKey);
    const personalScopeKey = derivePersonalScopeKey('personal', 1, vaultSyncKey);

    const targetEntry = vOpenA.remember({ content: 'Cross-page custom scope entry', type: 'semantic', scope: customScope });
    enqueueSealedV2Op(vOpenA, {
      envelopeKind: 'scope_op',
      targetId: accountId,
      scopeId: customScopeId,
      epoch: 1,
      deviceId: 'mac-page2',
      opId: `op-rem-${targetEntry.id}`,
      scopeKey: customScopeKey,
      opPayload: { kind: 'remember', scope: customScope, data: { entry: targetEntry } },
    });
    for (let i = 0; i < 205; i += 1) {
      const filler = vOpenA.remember({ content: `filler-${i}`, type: 'semantic', scope: 'personal' });
      enqueueSealedV2Op(vOpenA, {
        envelopeKind: 'scope_op',
        targetId: accountId,
        scopeId: personalScopeId,
        epoch: 1,
        deviceId: 'mac-page2',
        opId: `op-rem-${filler.id}`,
        scopeKey: personalScopeKey,
        opPayload: { kind: 'remember', scope: 'personal', data: { entry: filler } },
      });
    }
    enqueueSealedV2Op(vOpenA, {
      envelopeKind: 'vault_control',
      targetId: accountId,
      scopeId: ctrlScopeId,
      epoch: 1,
      deviceId: 'mac-page2',
      opId: `op-scope-ann-${customScopeId}`,
      scopeKey: vaultSyncKey,
      opPayload: { kind: 'scope_mark', scope: 'personal', data: { scope: customScope, shared: false, announce_only: true } },
    });
    const allPending = vOpenA.listOplogPending(accountId);
    const bodyOps = allPending.map((p) => ({
      op_id: p.op_id,
      scope_id: p.scope_id,
      epoch: p.epoch,
      device_id: p.envelope.device_id,
      device_seq: p.envelope.device_seq,
      envelope_json: JSON.stringify(p.envelope),
    }));
    const postRes = await fetch(`${serverUrl}/api/v2/ops`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ target_id: accountId, client_cursor: 0, ops: bodyOps }),
    });
    expect(postRes.ok).toBe(true);
    vOpenA.close();

    const peerCycle = await syncPersonalV2Cycle({ vaultPath: vaultB, masterKey, deviceSecret, serverUrl });
    expect(peerCycle.pulledCount).toBe(207);
    expect(peerCycle.latestSeq).toBe(207);
    const vBCheck = Vault.openWithKey(vaultB, Buffer.from(masterKey));
    expect(vBCheck.list({ scope: customScope }).some((e) => e.id === targetEntry.id)).toBe(true);
    expect(vBCheck.list()).toHaveLength(207);
    vBCheck.close();
  });

  it('repairs a missing custom scope announcement even when oplog_v2_staged_ops already marked scope:<name>, and fails closed if never announced', async () => {
    process.env.NORTHKEEP_HOME = dirA;
    const vaultA = path.join(dirA, 'vault.nkv');
    const vaultB = path.join(dirB, 'vault.nkv');
    const vInit = Vault.create({ path: vaultA, passphrase, deviceSecret });
    vInit.remember({ content: 'Seed baseline', type: 'semantic', scope: 'personal' });
    vInit.save();
    vInit.close();
    fs.copyFileSync(vaultA, vaultB);

    const hdr = Vault.readHeader(vaultA);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);
    const vaultSyncKey = deriveVaultSyncKey(masterKey);
    const scopeIdKey = deriveScopeIdKey(masterKey);
    const { accountId, token } = deriveSyncCreds(deviceSecret);
    setSyncServer(serverUrl, accountId);

    const vOpenA = Vault.openWithKey(vaultA, Buffer.from(masterKey));
    await migrateVaultToV2({
      vault: vOpenA,
      opts: { serverUrl, token },
      accountId,
      masterKey,
      vaultSyncKey,
      expectedV1Version: 0,
      deviceId: 'mac-repair',
    });

    const vOpenB = Vault.openWithKey(vaultB, Buffer.from(masterKey));
    vOpenB.setSyncMeta('oplog_v2_target_id', accountId);
    vOpenB.setSyncMeta('oplog_v2_device_id', 'iphone-repair');
    vOpenB.setSyncMeta('oplog_v2_cursor', '0');
    seedInitialStagedMarkers(vOpenB);
    vOpenB.save();
    vOpenB.close();

    // Simulate legacy process pushing a custom-scope scope_op WITHOUT op-scope-ann,
    // and pollute oplog_v2_staged_ops with `scope:<name>` like pre-fix seedInitialStagedMarkers did.
    const customScope = 'project:unannounced-legacy';
    const customScopeId = deriveScopeId(customScope, scopeIdKey);
    const customScopeKey = derivePersonalScopeKey(customScope, 1, vaultSyncKey);
    const entry = vOpenA.remember({ content: 'Unannounced custom scope item', type: 'semantic', scope: customScope });
    enqueueSealedV2Op(vOpenA, {
      envelopeKind: 'scope_op',
      targetId: accountId,
      scopeId: customScopeId,
      epoch: 1,
      deviceId: 'mac-repair',
      opId: `op-rem-${entry.id}`,
      scopeKey: customScopeKey,
      opPayload: { kind: 'remember', scope: customScope, data: { entry } },
    });
    await pushOplogV2(vOpenA, { serverUrl, token }, { targetId: accountId, clientCursor: 0 });
    const prevStaged = JSON.parse(vOpenA.getSyncMeta('oplog_v2_staged_ops') ?? '[]') as string[];
    vOpenA.setSyncMeta('oplog_v2_staged_ops', JSON.stringify([...prevStaged, `scope:${customScope}`, `rem:${entry.id}`]));
    vOpenA.setSyncMeta('oplog_v2_cursor', '1');
    vOpenA.save();
    vOpenA.close();

    // While genuinely unannounced, peer MUST still fail closed with VaultAuthError!
    await expect(
      syncPersonalV2Cycle({ vaultPath: vaultB, masterKey, deviceSecret, serverUrl }),
    ).rejects.toThrow(VaultAuthError);

    // Sender runs syncPersonalV2Cycle -> Pass 0 emits missing op-scope-ann despite stale staged marker.
    const macRepair = await syncPersonalV2Cycle({ vaultPath: vaultA, masterKey, deviceSecret, serverUrl });
    expect(macRepair.pushedCount).toBe(1);

    // Lagging peer now pulls cleanly (applying op-scope-ann at seq 2 before scope_op at seq 1)!
    const peerFixed = await syncPersonalV2Cycle({ vaultPath: vaultB, masterKey, deviceSecret, serverUrl });
    expect(peerFixed.pulledCount).toBe(2);
    const vBCheck = Vault.openWithKey(vaultB, Buffer.from(masterKey));
    expect(vBCheck.list({ scope: customScope }).some((e) => e.id === entry.id)).toBe(true);
    vBCheck.close();
  });

  it.each([
    ['with its own edit to push', true],
    ['with nothing to push', false],
  ])('still receives an edit another device pushes between its pull and its push, %s', async (_name, ownEdit) => {
    process.env.NORTHKEEP_HOME = dirA;
    const vaultA = path.join(dirA, 'vault.nkv');
    const vaultB = path.join(dirB, 'vault.nkv');
    const init = Vault.create({ path: vaultA, passphrase, deviceSecret });
    init.remember({ content: 'Seed baseline', type: 'semantic', scope: 'personal' });
    init.save();
    init.close();

    const hdr = Vault.readHeader(vaultA);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);
    const { accountId, token } = deriveSyncCreds(deviceSecret);
    setSyncServer(serverUrl, accountId);
    const migrating = Vault.openWithKey(vaultA, Buffer.from(masterKey));
    await migrateVaultToV2({
      vault: migrating,
      opts: { serverUrl, token },
      accountId,
      masterKey,
      vaultSyncKey: deriveVaultSyncKey(masterKey),
      expectedV1Version: 0,
      deviceId: 'mac-race',
    });
    migrating.close();
    fs.copyFileSync(vaultA, vaultB);

    const write = (file: string, content: string) => {
      const v = Vault.openWithKey(file, Buffer.from(masterKey));
      v.remember({ content, type: 'semantic', scope: 'personal' });
      v.save();
      v.close();
    };
    const contents = (file: string) => {
      const v = Vault.openWithKey(file, Buffer.from(masterKey));
      const out = v.list().map((e) => e.content).sort();
      v.close();
      return out;
    };
    const cycle = (vaultPath: string, fetchImpl?: typeof fetch) =>
      syncPersonalV2Cycle({ vaultPath, masterKey, deviceSecret, serverUrl, fetchImpl });

    if (ownEdit) write(vaultA, 'From A');
    write(vaultB, 'From B');
    let pulled = false;
    let raced = false;
    const racingFetch: typeof fetch = async (input, init) => {
      const isPull = String(input).includes('/api/v2/ops?');
      if (pulled && !raced && !isPull) {
        raced = true;
        await cycle(vaultB);
      }
      const res = await fetch(input, init);
      if (isPull) pulled = true;
      return res;
    };
    await cycle(vaultA, racingFetch);
    if (!raced) await cycle(vaultB);
    await cycle(vaultA);
    await cycle(vaultB);

    const expected = ownEdit ? ['From A', 'From B', 'Seed baseline'] : ['From B', 'Seed baseline'];
    expect(contents(vaultA)).toEqual(expected);
    expect(contents(vaultB)).toEqual(expected);
  });
});
