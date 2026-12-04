import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  deriveMasterKey,
  derivePersonalScopeKey,
  deriveScopeId,
  deriveScopeIdKey,
  deriveVaultSyncKey,
  generateDeviceSecret,
  getPlatform,
  KDF_INTERACTIVE,
  Vault,
  VaultAuthError,
} from '@northkeep/core';
import {
  compactOplogV2,
  deriveSyncCreds,
  enqueueSealedV2Op,
  migrateVaultToV2,
  pushOplogV2,
  readV2SnapshotKdfHeader,
  syncPersonalV2Cycle,
  v2DownloadSnapshot,
  v2GetStatus,
} from '@northkeep/sync';
import { createSyncServer } from '../../sync-server/dist/server.js';
import { InMemoryStorage } from '../../sync-server/dist/storage.js';
import { captureToInbox, promoteInboxItem, saveMobileLivingPage } from '../src/lib/second-brain.js';
import {
  adoptV2FromServerMobile,
  bootstrapFreshV2VaultMobile,
  isVaultOnV2,
  syncMobileV2OnVault,
  upgradeLocalVaultToV2Mobile,
} from '../src/lib/sync-v2-core.js';

const mobileSha256Hex = (bytes: Uint8Array): string => bytesToHex(sha256(bytes));

describe('mobile Delta Sync (v2) end-to-end', () => {
  const passphrase = 'mobile-v2-delta-passphrase';
  const deviceSecret = generateDeviceSecret();
  const savedEnv = { ...process.env };
  let macDir: string;
  let phoneDir: string;
  let freshDir: string;
  let server: http.Server;
  let serverUrl: string;

  beforeEach(async () => {
    macDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-mobv2-mac-'));
    phoneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-mobv2-phone-'));
    freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-mobv2-fresh-'));
    process.env.NORTHKEEP_SYNC_OPEN = '1';
    server = createSyncServer(new InMemoryStorage(), null);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    process.env = { ...savedEnv };
    await new Promise((r) => server.close(r));
    fs.rmSync(macDir, { recursive: true, force: true });
    fs.rmSync(phoneDir, { recursive: true, force: true });
    fs.rmSync(freshDir, { recursive: true, force: true });
  });

  it('adopts v2 seamlessly from a lagging v1 phone vault, preserving offline edits and pulling Mac deltas', async () => {
    const macPath = path.join(macDir, 'vault.nkv');
    const phonePath = path.join(phoneDir, 'vault.nkv');
    const vInit = Vault.create({ path: macPath, passphrase, deviceSecret });
    vInit.remember({ content: 'Baseline shared before upgrade', type: 'semantic', scope: 'personal' });
    vInit.save();
    vInit.close();
    fs.copyFileSync(macPath, phonePath);

    const hdr = Vault.readHeader(macPath);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);
    const vaultSyncKey = deriveVaultSyncKey(masterKey);
    const { accountId, token } = deriveSyncCreds(deviceSecret);

    // Mac upgrades account to v2 and pushes a new memory.
    const macVault = Vault.openWithKey(macPath, Buffer.from(masterKey));
    await migrateVaultToV2({
      vault: macVault,
      opts: { serverUrl, token },
      accountId,
      masterKey,
      vaultSyncKey,
      expectedV1Version: 0,
      deviceId: 'mac-owner',
    });
    macVault.remember({ content: 'Added on Mac right after v2 upgrade', type: 'semantic', scope: 'personal' });
    macVault.save();
    macVault.close();
    await syncPersonalV2Cycle({ vaultPath: macPath, masterKey, deviceSecret, serverUrl });

    // Phone still on v1 writes an offline capture while unaware of Mac's upgrade.
    let phoneVault = Vault.openWithKey(phonePath, Buffer.from(masterKey));
    expect(isVaultOnV2(phoneVault)).toBe(false);
    const offlinePhoneMem = captureToInbox(phoneVault, { content: 'Captured offline on iPhone before adopt' });

    const adoptRes = await adoptV2FromServerMobile({
      vault: phoneVault,
      masterKey,
      deviceSecret,
      serverUrl,
      sha256Hex: mobileSha256Hex,
      onVaultReplaced: (next) => {
        phoneVault = next;
      },
    });
    phoneVault = adoptRes.vault;
    expect(isVaultOnV2(phoneVault)).toBe(true);
    expect(adoptRes.pulledCount).toBe(1);
    expect(adoptRes.pushedCount).toBe(1);
    const phoneContents = phoneVault.list().map((e) => e.content);
    expect(phoneContents).toContain('Added on Mac right after v2 upgrade');
    expect(phoneContents).toContain('Captured offline on iPhone before adopt');
    phoneVault.close();

    // Mac syncs and receives the iPhone offline memory.
    await syncPersonalV2Cycle({ vaultPath: macPath, masterKey, deviceSecret, serverUrl });
    const macFinal = Vault.openWithKey(macPath, Buffer.from(masterKey));
    expect(macFinal.list().some((e) => e.id === offlinePhoneMem.id)).toBe(true);
    macFinal.close();
  });

  it('syncs Living Pages, Quick Capture, rescope promote, custom scopes, edits, and forget bidirectionally', async () => {
    const macPath = path.join(macDir, 'vault.nkv');
    const phonePath = path.join(phoneDir, 'vault.nkv');
    const vInit = Vault.create({ path: macPath, passphrase, deviceSecret });
    const seedMem = vInit.remember({ content: 'Dialing in a La Marzocco Linea Micra', type: 'semantic', scope: 'personal' });
    vInit.save();
    vInit.close();
    fs.copyFileSync(macPath, phonePath);

    const hdr = Vault.readHeader(macPath);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);
    const vaultSyncKey = deriveVaultSyncKey(masterKey);
    const { accountId, token } = deriveSyncCreds(deviceSecret);

    const macVault = Vault.openWithKey(macPath, Buffer.from(masterKey));
    await migrateVaultToV2({
      vault: macVault,
      opts: { serverUrl, token },
      accountId,
      masterKey,
      vaultSyncKey,
      expectedV1Version: 0,
      deviceId: 'mac-bi',
    });
    macVault.close();

    let phoneVault = Vault.openWithKey(phonePath, Buffer.from(masterKey));
    const adopted = await adoptV2FromServerMobile({
      vault: phoneVault,
      masterKey,
      deviceSecret,
      serverUrl,
      sha256Hex: mobileSha256Hex,
      onVaultReplaced: (n) => {
        phoneVault = n;
      },
    });
    phoneVault = adopted.vault;

    // Phone creates a Quick Capture, promotes another capture to work, writes a Living Page, and adds a custom scope entry.
    const cap1 = captureToInbox(phoneVault, { content: 'Order 18g VST basket', dueAt: '2026-12-20T00:00:00Z' });
    const cap2 = captureToInbox(phoneVault, { content: 'Review Q1 engineering roadmap' });
    const promoted = promoteInboxItem(phoneVault, cap2.id, 'work');
    saveMobileLivingPage(phoneVault, {
      key: 'topic:espresso',
      scope: 'personal',
      title: 'Espresso Setup',
      content: `## Setup\n- Primary machine [m:${seedMem.id}]\n`,
      expectedRevision: null,
    });
    const customEntry = phoneVault.remember({
      content: 'Custom project scope entry from iPhone',
      type: 'semantic',
      scope: 'project:espresso-bar',
    });
    phoneVault.save();

    const phonePush = await syncMobileV2OnVault({
      vault: phoneVault,
      masterKey,
      deviceSecret,
      serverUrl,
      sha256Hex: mobileSha256Hex,
      onVaultReplaced: (n) => {
        phoneVault = n;
      },
    });
    phoneVault = phonePush.vault;
    expect(phonePush.pushedCount).toBeGreaterThanOrEqual(5);

    // Mac pulls all phone changes including the custom scope and Living Page.
    await syncPersonalV2Cycle({ vaultPath: macPath, masterKey, deviceSecret, serverUrl });
    const macAfter = Vault.openWithKey(macPath, Buffer.from(masterKey));
    expect(macAfter.list({ scope: 'inbox' }).some((m) => m.id === cap1.id)).toBe(true);
    expect(macAfter.list({ scope: 'work' }).some((m) => m.id === promoted.id)).toBe(true);
    expect(macAfter.list({ scope: 'project:espresso-bar' }).some((m) => m.id === customEntry.id)).toBe(true);
    const macPage = macAfter.getLivingPage({ key: 'topic:espresso', scope: 'personal' });
    expect(macPage.title).toBe('Espresso Setup');
    expect(macPage.cited_ids).toContain(seedMem.id);

    // Mac edits an entry and forgets cap1; phone pulls supersede + forget cleanly.
    const edited = macAfter.editMemory(
      customEntry.id,
      { content: 'Updated project scope entry from Mac' },
      { actor: 'owner', source: 'cli' },
    );
    macAfter.forget(cap1.id, { actor: 'owner' });
    macAfter.save();
    macAfter.close();
    await syncPersonalV2Cycle({ vaultPath: macPath, masterKey, deviceSecret, serverUrl });

    const phonePull = await syncMobileV2OnVault({
      vault: phoneVault,
      masterKey,
      deviceSecret,
      serverUrl,
      sha256Hex: mobileSha256Hex,
      onVaultReplaced: (n) => {
        phoneVault = n;
      },
    });
    phoneVault = phonePull.vault;
    const phoneLive = phoneVault.list();
    expect(phoneLive.some((m) => m.id === edited.id && m.content === 'Updated project scope entry from Mac')).toBe(true);
    expect(phoneLive.some((m) => m.id === cap1.id)).toBe(false);
    phoneVault.close();
  });

  it('rebases on 410 CompactionRequiredError on iPhone without losing unpushed local edits', async () => {
    const macPath = path.join(macDir, 'vault.nkv');
    const phonePath = path.join(phoneDir, 'vault.nkv');
    const vInit = Vault.create({ path: macPath, passphrase, deviceSecret });
    vInit.remember({ content: 'Genesis item', type: 'semantic', scope: 'personal' });
    vInit.save();
    vInit.close();
    fs.copyFileSync(macPath, phonePath);

    const hdr = Vault.readHeader(macPath);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);
    const vaultSyncKey = deriveVaultSyncKey(masterKey);
    const { accountId, token } = deriveSyncCreds(deviceSecret);

    const macVault = Vault.openWithKey(macPath, Buffer.from(masterKey));
    await migrateVaultToV2({
      vault: macVault,
      opts: { serverUrl, token },
      accountId,
      masterKey,
      vaultSyncKey,
      expectedV1Version: 0,
      deviceId: 'mac-compact',
    });
    macVault.close();

    let phoneVault = Vault.openWithKey(phonePath, Buffer.from(masterKey));
    const adopted = await adoptV2FromServerMobile({
      vault: phoneVault,
      masterKey,
      deviceSecret,
      serverUrl,
      sha256Hex: mobileSha256Hex,
      onVaultReplaced: (n) => {
        phoneVault = n;
      },
    });
    phoneVault = adopted.vault;

    // Mac writes 2 ops, pushes, then compacts at seq 2.
    const macEdit = Vault.openWithKey(macPath, Buffer.from(masterKey));
    const macItem = macEdit.remember({ content: 'Mac note preserved across compaction', type: 'semantic', scope: 'personal' });
    macEdit.remember({ content: 'Second Mac note', type: 'semantic', scope: 'personal' });
    macEdit.save();
    macEdit.close();
    const macCycle = await syncPersonalV2Cycle({ vaultPath: macPath, masterKey, deviceSecret, serverUrl });

    const macCompactor = Vault.openWithKey(macPath, Buffer.from(masterKey));
    await compactOplogV2(macCompactor, { serverUrl, token }, {
      targetId: accountId,
      snapshotSeq: macCycle.latestSeq,
      epoch: 1,
      key: vaultSyncKey,
    });
    macCompactor.close();

    // Phone writes offline before syncing, hits 410 on pull, rebases cleanly, and preserves its offline edit!
    const phoneOffline = phoneVault.remember({ content: 'Phone offline note during compaction', type: 'semantic', scope: 'personal' });
    phoneVault.save();

    const rebasedSync = await syncMobileV2OnVault({
      vault: phoneVault,
      masterKey,
      deviceSecret,
      serverUrl,
      sha256Hex: mobileSha256Hex,
      onVaultReplaced: (n) => {
        phoneVault = n;
      },
    });
    phoneVault = rebasedSync.vault;
    expect(rebasedSync.rebased).toBe(true);
    expect(rebasedSync.pushedCount).toBe(1);
    const liveIds = phoneVault.list().map((m) => m.id);
    expect(liveIds).toContain(macItem.id);
    expect(liveIds).toContain(phoneOffline.id);
    phoneVault.close();
  });

  it('bootstraps a fresh phone on v2 from an NK2K snapshot + tail ops and verifies passphrase / KDF AAD integrity', async () => {
    const macPath = path.join(macDir, 'vault.nkv');
    const freshPath = path.join(freshDir, 'vault.nkv');
    const vInit = Vault.create({ path: macPath, passphrase, deviceSecret });
    vInit.remember({ content: 'Created before v2 migration', type: 'semantic', scope: 'personal' });
    vInit.save();
    vInit.close();

    const hdr = Vault.readHeader(macPath);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);
    const vaultSyncKey = deriveVaultSyncKey(masterKey);
    const { accountId, token } = deriveSyncCreds(deviceSecret);

    const macVault = Vault.openWithKey(macPath, Buffer.from(masterKey));
    const mig = await migrateVaultToV2({
      vault: macVault,
      opts: { serverUrl, token },
      accountId,
      masterKey,
      vaultSyncKey,
      expectedV1Version: 0,
      deviceId: 'mac-nk2k',
    });
    // Add tail op + custom scope op after genesis NK2K snapshot
    macVault.remember({ content: 'Tail op in custom scope after migration', type: 'semantic', scope: 'project:apollo' });
    macVault.save();
    macVault.close();
    await syncPersonalV2Cycle({ vaultPath: macPath, masterKey, deviceSecret, serverUrl });

    // Wrong passphrase rejects cleanly with VaultAuthError
    await expect(
      bootstrapFreshV2VaultMobile({
        vaultPath: freshPath,
        passphrase: 'completely-wrong-passphrase',
        deviceSecret,
        serverUrl,
        sha256Hex: mobileSha256Hex,
      }),
    ).rejects.toThrow(VaultAuthError);
    expect(fs.existsSync(freshPath)).toBe(false);

    // Tampered NK2K KDF salt/header triggers AAD verification failure even if header bytes parse inside bounds
    const st = await v2GetStatus({ serverUrl, token }, accountId);
    const dl = await v2DownloadSnapshot({ serverUrl, token }, mig.genesisSnapshotId);
    const parsedHdr = readV2SnapshotKdfHeader(dl.bytes);
    expect(parsedHdr).not.toBeNull();
    const tampered = Buffer.from(dl.bytes);
    tampered[6] = tampered[6]! ^ 0xff; // flip a salt byte inside NK2K KDF header
    expect(readV2SnapshotKdfHeader(tampered)).not.toBeNull();
    const origSalt = parsedHdr!.salt;
    const tamHdr = readV2SnapshotKdfHeader(tampered)!;
    const tamperedKey = deriveVaultSyncKey(deriveMasterKey(passphrase, deviceSecret, tamHdr.salt, tamHdr.kdf));
    expect(Buffer.compare(origSalt, tamHdr.salt)).not.toBe(0);
    // Also re-test AEAD binding against real vaultSyncKey on tampered NK2K bytes directly:
    const { unpackEncryptedV2Snapshot } = await import('@northkeep/sync');
    expect(() =>
      unpackEncryptedV2Snapshot({
        blob: tampered,
        targetId: accountId,
        snapshotSeq: 0,
        epoch: 1,
        key: vaultSyncKey,
        sha256Hex: mobileSha256Hex,
      }),
    ).toThrow();
    void tamperedKey;

    // Valid fresh phone bootstrap unlocks and replays tail ops into freshPath
    const boot = await bootstrapFreshV2VaultMobile({
      vaultPath: freshPath,
      passphrase,
      deviceSecret,
      serverUrl,
      sha256Hex: mobileSha256Hex,
    });
    expect(isVaultOnV2(boot.vault)).toBe(true);
    expect(boot.latestSeq).toBe(st.latest_seq);
    const freshContents = boot.vault.list().map((m) => m.content);
    expect(freshContents).toContain('Created before v2 migration');
    expect(freshContents).toContain('Tail op in custom scope after migration');
    boot.vault.close();
  });

  it('upgrades a synced account to v2 directly from iPhone and syncs deltas cleanly with Mac', async () => {
    const phonePath = path.join(phoneDir, 'vault.nkv');
    const macPath = path.join(macDir, 'vault.nkv');
    const vInit = Vault.create({ path: phonePath, passphrase, deviceSecret });
    vInit.remember({ content: 'Phone-initiated vault baseline', type: 'semantic', scope: 'personal' });
    vInit.save();
    vInit.close();
    fs.copyFileSync(phonePath, macPath);

    const hdr = Vault.readHeader(phonePath);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);

    let phoneVault = Vault.openWithKey(phonePath, Buffer.from(masterKey));
    const upgraded = await upgradeLocalVaultToV2Mobile({
      vault: phoneVault,
      masterKey,
      deviceSecret,
      serverUrl,
      expectedV1Version: 0,
      sha256Hex: mobileSha256Hex,
    });
    expect(upgraded.genesisSnapshotId).toBeTruthy();
    expect(isVaultOnV2(phoneVault)).toBe(true);

    const phoneDelta = phoneVault.remember({ content: 'First delta after phone upgrade', type: 'semantic', scope: 'personal' });
    phoneVault.save();
    const push = await syncMobileV2OnVault({
      vault: phoneVault,
      masterKey,
      deviceSecret,
      serverUrl,
      sha256Hex: mobileSha256Hex,
      onVaultReplaced: (n) => {
        phoneVault = n;
      },
    });
    phoneVault = push.vault;
    expect(push.pushedCount).toBe(1);
    phoneVault.close();

    // Fresh Mac adopts and receives the phone's delta via NK2K bootstrap or adopt
    const macBoot = await bootstrapFreshV2VaultMobile({
      vaultPath: path.join(freshDir, 'mac-boot.nkv'),
      passphrase,
      deviceSecret,
      serverUrl,
      sha256Hex: mobileSha256Hex,
    });
    expect(macBoot.vault.list().some((m) => m.id === phoneDelta.id)).toBe(true);
    macBoot.vault.close();
  });

  it('upgrades a lagging makeSchemaSteps: false (Schema 0.4) phone vault onto v2 genesis + Mac deltas + offline phone edits', async () => {
    const macPath = path.join(macDir, 'vault.nkv');
    const phonePath = path.join(phoneDir, 'vault.nkv');
    const phonePlatform = { ...getPlatform(), makeSchemaSteps: false };

    // Initial vault created on mobile (Schema 0.4) and copied to Mac.
    const vInit = Vault.create({ path: phonePath, passphrase, deviceSecret, platform: phonePlatform });
    vInit.remember({ content: 'Baseline shared memory', type: 'semantic', scope: 'personal' });
    vInit.save();
    expect(vInit.hasSchema10Support()).toBe(false);
    vInit.close();
    fs.copyFileSync(phonePath, macPath);

    const hdr = Vault.readHeader(macPath);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);
    const vaultSyncKey = deriveVaultSyncKey(masterKey);
    const { accountId, token } = deriveSyncCreds(deviceSecret);

    // Mac upgrades to Schema 1.0, adds a pre-migration memory, migrates to v2, then adds a post-migration delta.
    const macVault = Vault.openWithKey(macPath, Buffer.from(masterKey));
    macVault.remember({ content: 'Mac pre-migration memory in genesis', type: 'semantic', scope: 'personal' });
    macVault.save();
    await migrateVaultToV2({
      vault: macVault,
      opts: { serverUrl, token },
      accountId,
      masterKey,
      vaultSyncKey,
      expectedV1Version: 0,
      deviceId: 'mac-owner',
    });
    macVault.remember({ content: 'Mac post-migration delta op', type: 'semantic', scope: 'personal' });
    macVault.save();
    macVault.close();
    await syncPersonalV2Cycle({ vaultPath: macPath, masterKey, deviceSecret, serverUrl });

    // Phone still on Schema 0.4 writes an offline memory while makeSchemaSteps: false.
    let phoneVault = Vault.openWithKey(phonePath, Buffer.from(masterKey), phonePlatform);
    expect(phoneVault.hasSchema10Support()).toBe(false);
    expect(isVaultOnV2(phoneVault)).toBe(false);
    const phoneOffline = phoneVault.remember({ content: 'Phone offline memory on 0.4', type: 'semantic', scope: 'personal' });
    phoneVault.save();

    const adopted = await adoptV2FromServerMobile({
      vault: phoneVault,
      masterKey,
      deviceSecret,
      serverUrl,
      sha256Hex: mobileSha256Hex,
      platform: phonePlatform,
      onVaultReplaced: (n) => {
        phoneVault = n;
      },
    });
    phoneVault = adopted.vault;
    expect(phoneVault.hasSchema10Support()).toBe(true);
    expect(isVaultOnV2(phoneVault)).toBe(true);
    const phoneContents = phoneVault.list().map((m) => m.content);
    expect(phoneContents).toContain('Baseline shared memory');
    expect(phoneContents).toContain('Mac pre-migration memory in genesis');
    expect(phoneContents).toContain('Mac post-migration delta op');
    expect(phoneContents).toContain('Phone offline memory on 0.4');
    phoneVault.close();

    // Mac syncs and receives the phone's offline memory.
    await syncPersonalV2Cycle({ vaultPath: macPath, masterKey, deviceSecret, serverUrl });
    const macAfter = Vault.openWithKey(macPath, Buffer.from(masterKey));
    expect(macAfter.list().some((m) => m.id === phoneOffline.id)).toBe(true);
    macAfter.close();
  });

  it('recovers a half-adopted build-38 Schema 0.4 phone vault via both adoptV2FromServerMobile and syncMobileV2OnVault', async () => {
    const macPath = path.join(macDir, 'vault.nkv');
    const phonePathAdopt = path.join(phoneDir, 'vault-adopt.nkv');
    const phonePathDirect = path.join(phoneDir, 'vault-direct.nkv');
    const phonePlatform = { ...getPlatform(), makeSchemaSteps: false };

    const vInit = Vault.create({ path: phonePathAdopt, passphrase, deviceSecret, platform: phonePlatform });
    vInit.remember({ content: 'Half-adopted shared baseline', type: 'semantic', scope: 'personal' });
    vInit.save();
    vInit.close();
    fs.copyFileSync(phonePathAdopt, macPath);

    const hdr = Vault.readHeader(macPath);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);
    const vaultSyncKey = deriveVaultSyncKey(masterKey);
    const { accountId, token } = deriveSyncCreds(deviceSecret);

    // Simulate half-adopted build-38 state on phone: oplog_v2_target_id stamped on a Schema 0.4 vault.
    let phoneAdopt = Vault.openWithKey(phonePathAdopt, Buffer.from(masterKey), phonePlatform);
    phoneAdopt.setSyncMeta('oplog_v2_target_id', accountId);
    phoneAdopt.setSyncMeta('oplog_v2_cursor', '0');
    phoneAdopt.save();
    phoneAdopt.close();
    fs.copyFileSync(phonePathAdopt, phonePathDirect);

    // Mac adds memories, migrates, and pushes a delta.
    const macVault = Vault.openWithKey(macPath, Buffer.from(masterKey));
    macVault.remember({ content: 'Mac genesis memory for recovery', type: 'semantic', scope: 'personal' });
    macVault.save();
    await migrateVaultToV2({
      vault: macVault,
      opts: { serverUrl, token },
      accountId,
      masterKey,
      vaultSyncKey,
      expectedV1Version: 0,
      deviceId: 'mac-owner',
    });
    macVault.remember({ content: 'Mac tail memory for recovery', type: 'semantic', scope: 'personal' });
    macVault.save();
    macVault.close();
    await syncPersonalV2Cycle({ vaultPath: macPath, masterKey, deviceSecret, serverUrl });

    // Recovery 1: via adoptV2FromServerMobile (when isVaultOnV2 correctly returns false).
    phoneAdopt = Vault.openWithKey(phonePathAdopt, Buffer.from(masterKey), phonePlatform);
    expect(phoneAdopt.hasSchema10Support()).toBe(false);
    expect(isVaultOnV2(phoneAdopt)).toBe(false);
    const resAdopt = await adoptV2FromServerMobile({
      vault: phoneAdopt,
      masterKey,
      deviceSecret,
      serverUrl,
      sha256Hex: mobileSha256Hex,
      platform: phonePlatform,
      onVaultReplaced: (n) => {
        phoneAdopt = n;
      },
    });
    phoneAdopt = resAdopt.vault;
    expect(phoneAdopt.hasSchema10Support()).toBe(true);
    expect(isVaultOnV2(phoneAdopt)).toBe(true);
    expect(phoneAdopt.list().map((m) => m.content)).toEqual(
      expect.arrayContaining([
        'Half-adopted shared baseline',
        'Mac genesis memory for recovery',
        'Mac tail memory for recovery',
      ]),
    );
    phoneAdopt.close();

    // Recovery 2: via direct syncMobileV2OnVault defense-in-depth redirect.
    let phoneDirect = Vault.openWithKey(phonePathDirect, Buffer.from(masterKey), phonePlatform);
    expect(isVaultOnV2(phoneDirect)).toBe(false);
    const resDirect = await syncMobileV2OnVault({
      vault: phoneDirect,
      masterKey,
      deviceSecret,
      serverUrl,
      sha256Hex: mobileSha256Hex,
      platform: phonePlatform,
      onVaultReplaced: (n) => {
        phoneDirect = n;
      },
    });
    phoneDirect = resDirect.vault;
    expect(phoneDirect.hasSchema10Support()).toBe(true);
    expect(isVaultOnV2(phoneDirect)).toBe(true);
    expect(phoneDirect.list().map((m) => m.content)).toEqual(
      expect.arrayContaining([
        'Half-adopted shared baseline',
        'Mac genesis memory for recovery',
        'Mac tail memory for recovery',
      ]),
    );
    phoneDirect.close();
  });

  it('upgrades a Schema 0.4 makeSchemaSteps: false vault via upgradeLocalVaultToV2Mobile', async () => {
    const phonePath = path.join(phoneDir, 'vault-upgrade-04.nkv');
    const phonePlatform = { ...getPlatform(), makeSchemaSteps: false };
    const vInit = Vault.create({ path: phonePath, passphrase, deviceSecret, platform: phonePlatform });
    vInit.remember({ content: 'Phone 0.4 upgrade baseline', type: 'semantic', scope: 'personal' });
    vInit.save();
    expect(vInit.hasSchema10Support()).toBe(false);
    vInit.close();

    const hdr = Vault.readHeader(phonePath);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);
    let phoneVault = Vault.openWithKey(phonePath, Buffer.from(masterKey), phonePlatform);
    expect(phoneVault.hasSchema10Support()).toBe(false);

    const upgraded = await upgradeLocalVaultToV2Mobile({
      vault: phoneVault,
      masterKey,
      deviceSecret,
      serverUrl,
      expectedV1Version: 0,
      sha256Hex: mobileSha256Hex,
      platform: phonePlatform,
    });
    expect(upgraded.genesisSnapshotId).toBeTruthy();
    expect(phoneVault.hasSchema10Support()).toBe(true);
    expect(isVaultOnV2(phoneVault)).toBe(true);

    const next = phoneVault.remember({ content: 'Post-upgrade delta on phone', type: 'semantic', scope: 'personal' });
    phoneVault.save();
    const syncRes = await syncMobileV2OnVault({
      vault: phoneVault,
      masterKey,
      deviceSecret,
      serverUrl,
      sha256Hex: mobileSha256Hex,
      platform: phonePlatform,
      onVaultReplaced: (n) => {
        phoneVault = n;
      },
    });
    phoneVault = syncRes.vault;
    expect(syncRes.pushedCount).toBe(1);
    expect(phoneVault.list().some((m) => m.id === next.id)).toBe(true);
    phoneVault.close();
  });

  it('recovers iPhone sync when Mac repairs an unannounced custom scope earlier in the op-log', async () => {
    const macPath = path.join(macDir, 'vault.nkv');
    const phonePath = path.join(phoneDir, 'vault.nkv');
    const vInit = Vault.create({ path: macPath, passphrase, deviceSecret });
    vInit.remember({ content: 'Baseline before custom scope', type: 'semantic', scope: 'personal' });
    vInit.save();
    vInit.close();
    fs.copyFileSync(macPath, phonePath);

    const hdr = Vault.readHeader(macPath);
    const masterKey = deriveMasterKey(passphrase, deviceSecret, hdr.salt, hdr.kdf ?? KDF_INTERACTIVE);
    const vaultSyncKey = deriveVaultSyncKey(masterKey);
    const scopeIdKey = deriveScopeIdKey(masterKey);
    const { accountId, token } = deriveSyncCreds(deviceSecret);

    const macVault = Vault.openWithKey(macPath, Buffer.from(masterKey));
    await migrateVaultToV2({
      vault: macVault,
      opts: { serverUrl, token },
      accountId,
      masterKey,
      vaultSyncKey,
      expectedV1Version: 0,
      deviceId: 'mac-owner',
    });

    let phoneVault = Vault.openWithKey(phonePath, Buffer.from(masterKey));
    const adopted = await adoptV2FromServerMobile({
      vault: phoneVault,
      masterKey,
      deviceSecret,
      serverUrl,
      sha256Hex: mobileSha256Hex,
      onVaultReplaced: (n) => {
        phoneVault = n;
      },
    });
    phoneVault = adopted.vault;

    // Simulate an older Mac MCP client pushing a custom scope op without op-scope-ann
    // and leaving `scope:<name>` marked as staged.
    const customScope = 'project:legacy-mcp';
    const customScopeId = deriveScopeId(customScope, scopeIdKey);
    const customScopeKey = derivePersonalScopeKey(customScope, 1, vaultSyncKey);
    const mcpEntry = macVault.remember({ content: 'Legacy MCP scope memory', type: 'semantic', scope: customScope });
    enqueueSealedV2Op(macVault, {
      envelopeKind: 'scope_op',
      targetId: accountId,
      scopeId: customScopeId,
      epoch: 1,
      deviceId: 'mac-owner',
      opId: `op-rem-${mcpEntry.id}`,
      scopeKey: customScopeKey,
      opPayload: { kind: 'remember', scope: customScope, data: { entry: mcpEntry } },
    });
    await pushOplogV2(macVault, { serverUrl, token }, { targetId: accountId, clientCursor: 0 });
    const prevStaged = JSON.parse(macVault.getSyncMeta('oplog_v2_staged_ops') ?? '[]') as string[];
    macVault.setSyncMeta('oplog_v2_staged_ops', JSON.stringify([...prevStaged, `scope:${customScope}`, `rem:${mcpEntry.id}`]));
    macVault.setSyncMeta('oplog_v2_cursor', '1');
    macVault.save();
    macVault.close();

    // iPhone initially fails closed while server truly lacks the announcement.
    await expect(
      syncMobileV2OnVault({
        vault: phoneVault,
        masterKey,
        deviceSecret,
        serverUrl,
        sha256Hex: mobileSha256Hex,
        onVaultReplaced: (n) => {
          phoneVault = n;
        },
      }),
    ).rejects.toThrow(/Missing scope key for scope/);

    // Mac runs one v2 sync cycle, emitting the missing scope announcement at seq 2.
    const macRepair = await syncPersonalV2Cycle({ vaultPath: macPath, masterKey, deviceSecret, serverUrl });
    expect(macRepair.pushedCount).toBe(1);

    // iPhone now self-heals on pull (applying seq 2 vault_control before seq 1 scope_op).
    const phoneRecovered = await syncMobileV2OnVault({
      vault: phoneVault,
      masterKey,
      deviceSecret,
      serverUrl,
      sha256Hex: mobileSha256Hex,
      onVaultReplaced: (n) => {
        phoneVault = n;
      },
    });
    phoneVault = phoneRecovered.vault;
    expect(phoneRecovered.pulledCount).toBe(2);
    expect(phoneVault.list({ scope: customScope }).some((m) => m.id === mcpEntry.id)).toBe(true);
    phoneVault.close();
  });
});
