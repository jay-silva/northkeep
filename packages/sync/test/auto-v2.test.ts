import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  deriveMasterKey,
  deriveVaultSyncKey,
  generateDeviceSecret,
  KDF_INTERACTIVE,
  Vault,
} from '@northkeep/core';
import { AutoSync, type AutoSyncEvent } from '../src/auto.js';
import { syncState } from '../src/client.js';
import { setSyncServer } from '../src/config.js';
import { deriveSyncCreds } from '../src/creds.js';
import {
  compactOplogV2,
  migrateVaultToV2,
  syncPersonalV2Cycle,
  unpackEncryptedV2Snapshot,
  v2DownloadSnapshot,
} from '../src/v2/index.js';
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
});
