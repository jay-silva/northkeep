import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  advanceHlc,
  computeBrainSas,
  deriveMasterKey,
  derivePersonalScopeKey,
  deriveScopeId,
  deriveScopeIdKey,
  deriveVaultSyncKey,
  formatHlc,
  generateDeviceSecret,
  signBrainControlOp,
  Vault,
  VaultAuthError,
  verifyBrainControlOp,
} from '@northkeep/core';
import {
  approveBrainMemberClient,
  compactOplogV2,
  CompactionRequiredError,
  createSharedBrainClient,
  deriveSyncCreds,
  enqueueSealedV2Op,
  joinApprovedBrainClient,
  migrateVaultToV2,
  pullOplogV2,
  pushOplogV2,
  rebaseOn410Or409,
  respondBrainPairingClient,
  revokeAndRotateBrainClient,
  startBrainPairingClient,
  SubscriptionRequiredError,
  syncSharedBrainClient,
  tokenHash,
  unpackEncryptedV2Snapshot,
  v2DownloadSnapshot,
  v2GetStatus,
  type V2ClientOptions,
} from '../packages/sync/dist/index.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PASSPHRASE = 'e2e oplog sync second brain passphrase';

function pgliteAsNeon(db: { query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }> }) {
  return ((strings: TemplateStringsArray | string, ...values: unknown[]) => {
    if (typeof strings === 'string') return db.query(strings).then((r) => r.rows);
    let text = strings[0] ?? '';
    for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1] ?? ''}`;
    return db.query(text, values).then((r) => r.rows);
  }) as unknown;
}

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function fakeBilling() {
  return {
    config: { priceId: 'price_test', publicBaseUrl: 'https://nk.test' },
    gateway: {
      async createCheckoutSession() { return { url: 'https://checkout.stripe.test/s' }; },
      async createPortalSession() { return { url: 'https://billing.stripe.test/p' }; },
      async retrieveSubscription() { return { status: 'active', currentPeriodEnd: Math.floor(Date.now() / 1000) + 3600 }; },
      async listOpenSubscriptions() { return []; },
      async subscriptionOwner() { return { tokenHash: null, customerId: null }; },
      verifyWebhook() { throw new Error('unused'); },
    },
  };
}

describe('ADR 0103 E2E encrypted op-log sync, 410 compaction/rebase, & Shared Brains (real HTTP + Neon PGlite)', () => {
  let tmpDir: string;
  let db: { query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>; close: () => Promise<void> };
  let server: import('node:http').Server;
  let serverUrl: string;
  const priorAllowlist = process.env.NORTHKEEP_SYNC_ALLOWED_TOKEN_HASHES;
  const priorOpen = process.env.NORTHKEEP_SYNC_OPEN;

  let jayDeviceSecret: Buffer;
  let jayCreds: { accountId: string; token: string };
  let jayTokenHash: string;
  let jayOpts: V2ClientOptions;

  let ryanDeviceSecret: Buffer;
  let ryanCreds: { accountId: string; token: string };
  let ryanOpts: V2ClientOptions;

  let carolDeviceSecret: Buffer;
  let carolCreds: { accountId: string; token: string };
  let carolOpts: V2ClientOptions;

  beforeAll(async () => {
    delete process.env.NORTHKEEP_SYNC_ALLOWED_TOKEN_HASHES;
    delete process.env.NORTHKEEP_SYNC_OPEN;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-e2e-oplog-'));

    const pgliteMod = await import(
      path.join(repoRoot, 'apps/sync-server/node_modules/@electric-sql/pglite/dist/index.js')
    );
    const PGlite = pgliteMod.PGlite as new () => {
      query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
      close: () => Promise<void>;
    };
    const { NeonStorage } = await import(path.join(repoRoot, 'apps/sync-server/dist/neon-storage.js'));
    const { createSyncServer } = await import(path.join(repoRoot, 'apps/sync-server/dist/server.js'));

    db = new PGlite();
    const storage = new NeonStorage(pgliteAsNeon(db));

    jayDeviceSecret = generateDeviceSecret();
    jayCreds = deriveSyncCreds(jayDeviceSecret);
    jayTokenHash = tokenHash(jayCreds.token);

    ryanDeviceSecret = generateDeviceSecret();
    ryanCreds = deriveSyncCreds(ryanDeviceSecret);

    carolDeviceSecret = generateDeviceSecret();
    carolCreds = deriveSyncCreds(carolDeviceSecret);

    // Only Jay pays ($10/mo subscription); Ryan and Carol are unpaid peers!
    await storage.upsertSubscription({
      tokenHash: jayTokenHash,
      stripeCustomerId: 'cus_jay_e2e',
      stripeSubscriptionId: 'sub_jay_e2e',
      status: 'active',
      currentPeriodEnd: Math.floor(Date.now() / 1000) + 86400,
    });

    server = createSyncServer(storage, fakeBilling());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    jayOpts = { serverUrl, token: jayCreds.token };
    ryanOpts = { serverUrl, token: ryanCreds.token };
    carolOpts = { serverUrl, token: carolCreds.token };
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.close();
    if (priorAllowlist === undefined) delete process.env.NORTHKEEP_SYNC_ALLOWED_TOKEN_HASHES;
    else process.env.NORTHKEEP_SYNC_ALLOWED_TOKEN_HASHES = priorAllowlist;
    if (priorOpen === undefined) delete process.env.NORTHKEEP_SYNC_OPEN;
    else process.env.NORTHKEEP_SYNC_OPEN = priorOpen;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('migrates v1->v2 (locking legacy GET /api/vault with 426), converges create+forget F before earlier A, purges pre-forget ops on compaction, and rebases lagging 410 iPad', async () => {
    const macVaultPath = path.join(tmpDir, 'mac.nkv');
    const iphoneVaultPath = path.join(tmpDir, 'iphone.nkv');
    const ipadVaultPath = path.join(tmpDir, 'ipad.nkv');

    const macInit = Vault.create({ path: macVaultPath, passphrase: PASSPHRASE, deviceSecret: jayDeviceSecret });
    macInit.remember({ content: 'Initial baseline note', type: 'semantic', scope: 'personal', source: 'cli' });
    macInit.save();
    macInit.close();

    // Clone initial v1 vault onto iPhone and iPad before v2 migration
    fs.copyFileSync(macVaultPath, iphoneVaultPath);
    fs.copyFileSync(macVaultPath, ipadVaultPath);

    const header = Vault.readHeader(macVaultPath);
    const masterKey = deriveMasterKey(PASSPHRASE, jayDeviceSecret, header.salt, header.kdf);
    const vaultSyncKey = deriveVaultSyncKey(masterKey);
    const scopeIdKey = deriveScopeIdKey(masterKey);
    const personalScopeId = deriveScopeId('personal', scopeIdKey);
    const personalScopeKey = derivePersonalScopeKey('personal', 1, vaultSyncKey);

    let macVault = Vault.openWithKey(macVaultPath, Buffer.from(masterKey));
    const mig = await migrateVaultToV2({
      vault: macVault,
      opts: jayOpts,
      accountId: jayCreds.accountId,
      masterKey,
      vaultSyncKey,
      expectedV1Version: 0,
      deviceId: 'mac-dev',
    });
    expect(fs.existsSync(mig.backupPath)).toBe(true);

    // Pre-v2 clients hit HTTP 426 on all v1 vault routes after migration
    const legacyBlobRes = await fetch(`${serverUrl}/api/blob`, {
      headers: { authorization: `Bearer ${jayCreds.token}` },
    });
    expect(legacyBlobRes.status).toBe(426);
    const legacyStatusRes = await fetch(`${serverUrl}/api/status`, {
      headers: { authorization: `Bearer ${jayCreds.token}` },
    });
    expect(legacyStatusRes.status).toBe(426);

    // Offline iPhone creates earlier entry A
    const iphoneVault = Vault.openWithKey(iphoneVaultPath, Buffer.from(masterKey));
    const earlierMs = Date.now() - 60_000;
    const entryA = iphoneVault.remember({
      content: 'Earlier iPhone decision',
      type: 'semantic',
      scope: 'personal',
      source: 'cli',
    });
    enqueueSealedV2Op(iphoneVault, {
      envelopeKind: 'scope_op',
      targetId: jayCreds.accountId,
      scopeId: personalScopeId,
      epoch: 1,
      deviceId: 'iphone-dev',
      opId: randomUUID(),
      scopeKey: personalScopeKey,
      opPayload: { kind: 'remember', scope: 'personal', data: { entry: entryA } },
      hlcOverride: formatHlc({ wall_ms: earlierMs, logical: 0, device_id: 'iphone-dev' }),
    });
    iphoneVault.save();

    // Offline Mac creates F and IMMEDIATELY forgets F before seeing earlier entry A
    const entryF = macVault.remember({
      content: 'Short lived secret to forget',
      type: 'semantic',
      scope: 'personal',
      source: 'cli',
    });
    const forgottenF = macVault.forget(entryF.id, { actor: 'owner' });
    enqueueSealedV2Op(macVault, {
      envelopeKind: 'scope_op',
      targetId: jayCreds.accountId,
      scopeId: personalScopeId,
      epoch: 1,
      deviceId: 'mac-dev',
      opId: randomUUID(),
      scopeKey: personalScopeKey,
      opPayload: { kind: 'remember', scope: 'personal', data: { entry: entryF } },
    });
    enqueueSealedV2Op(macVault, {
      envelopeKind: 'scope_op',
      targetId: jayCreds.accountId,
      scopeId: personalScopeId,
      epoch: 1,
      deviceId: 'mac-dev',
      opId: randomUUID(),
      scopeKey: personalScopeKey,
      opPayload: { kind: 'forget', scope: 'personal', data: { id: entryF.id, forgotten_at: forgottenF.forgotten_at } },
    });
    macVault.save();

    // Push iPhone -> Push Mac -> Both pull & converge!
    const pushIphone = await pushOplogV2(iphoneVault, jayOpts, { targetId: jayCreds.accountId, clientCursor: 0 });
    expect(pushIphone.latestSeq).toBe(1);

    // Mac pulls earlier A BEFORE pushing F (tests create+forget F vs earlier A)
    const macPull = await pullOplogV2(macVault, jayOpts, {
      targetId: jayCreds.accountId,
      since: 0,
      resolveScopeKey: () => Buffer.from(personalScopeKey),
    });
    expect(macPull.appliedCount).toBe(1);
    const pushMac = await pushOplogV2(macVault, jayOpts, { targetId: jayCreds.accountId, clientCursor: 1 });
    expect(pushMac.latestSeq).toBe(3);
    macVault.save();

    const iphonePull = await pullOplogV2(iphoneVault, jayOpts, {
      targetId: jayCreds.accountId,
      since: 1,
      resolveScopeKey: () => Buffer.from(personalScopeKey),
    });
    expect(iphonePull.appliedCount).toBe(2);
    iphoneVault.save();

    expect(macVault.verifyChain()).toEqual({ ok: true });
    expect(iphoneVault.verifyChain()).toEqual({ ok: true });
    const iphoneF = iphoneVault.list({ includeForgotten: true }).find((e) => e.id === entryF.id)!;
    expect(iphoneF.content).toBe('');
    expect(iphoneF.forgotten_at).not.toBeNull();
    expect(iphoneF.entry_hash).toBe(entryF.entry_hash);

    // Rows live under a per-token name (ADR 0109), so ask the account row for it.
    const account = await db.query('SELECT account_id FROM sync_v2_accounts WHERE token_hash = $1', [jayTokenHash]);
    const stored = (account.rows[0] as { account_id: string }).account_id;
    const opsStored = await db.query('SELECT COUNT(*)::int AS c FROM sync_v2_ops WHERE target_id = $1', [stored]);
    expect((opsStored.rows[0] as { c: number }).c).toBeGreaterThan(0);

    // Compact on Mac at seq 3 -> server purges pre-forget ops from sync_v2_ops while keeping genesis snapshot!
    const compact = await compactOplogV2(macVault, jayOpts, {
      targetId: jayCreds.accountId,
      snapshotSeq: 3,
      epoch: 1,
      key: vaultSyncKey,
    });
    expect(compact.compactedBeforeSeq).toBe(3);

    const remainingOps = await db.query(
      'SELECT COUNT(*)::int AS c FROM sync_v2_ops WHERE target_id = $1 AND server_seq <= 3',
      [stored],
    );
    expect((remainingOps.rows[0] as { c: number }).c).toBe(0);
    const genesisRows = await db.query(
      'SELECT snapshot_id FROM sync_v2_snapshots WHERE target_id = $1 AND is_genesis = TRUE',
      [stored],
    );
    expect(genesisRows.rows).toHaveLength(1);

    // Lagging 3rd device (iPad) creates offline entry I at cursor 0 -> hits 410 -> rebases cleanly!
    const ipadVault = Vault.openWithKey(ipadVaultPath, Buffer.from(masterKey));
    const entryI = ipadVault.remember({
      content: 'Offline iPad note across compaction',
      type: 'semantic',
      scope: 'personal',
      source: 'cli',
    });
    enqueueSealedV2Op(ipadVault, {
      envelopeKind: 'scope_op',
      targetId: jayCreds.accountId,
      scopeId: personalScopeId,
      epoch: 1,
      deviceId: 'ipad-dev',
      opId: randomUUID(),
      scopeKey: personalScopeKey,
      opPayload: { kind: 'remember', scope: 'personal', data: { entry: entryI } },
    });
    ipadVault.save();

    await expect(
      pushOplogV2(ipadVault, jayOpts, { targetId: jayCreds.accountId, clientCursor: 0 }),
    ).rejects.toThrow(CompactionRequiredError);

    const rb = await rebaseOn410Or409({
      vault: ipadVault,
      opts: jayOpts,
      targetId: jayCreds.accountId,
      deviceId: 'ipad-dev',
      masterKey,
      vaultSyncKey,
    });
    expect(rb.status).toBe('rebased');
    expect(rb.rebasedPendingCount).toBe(1);
    const rebasedIpad = rb.vault;
    ipadVault.close();

    const ipadPush = await pushOplogV2(rebasedIpad, jayOpts, {
      targetId: jayCreds.accountId,
      clientCursor: rb.latestSeq,
    });
    expect(ipadPush.latestSeq).toBe(4);
    rebasedIpad.save();

    await pullOplogV2(macVault, jayOpts, {
      targetId: jayCreds.accountId,
      since: 3,
      resolveScopeKey: () => Buffer.from(personalScopeKey),
    });
    expect(macVault.list().some((e) => e.id === entryI.id)).toBe(true);
    expect(rebasedIpad.verifyChain()).toEqual({ ok: true });
    expect(macVault.verifyChain()).toEqual({ ok: true });

    macVault.close();
    iphoneVault.close();
    rebasedIpad.close();
  });

  it('runs full Shared Brain flow (Jay paid + Ryan/Carol unpaid): SAS match, signed ops, forged-control rejection, zero personal bleed, revoke+rotate epoch 2, and offline peer 409/410 rebase', async () => {
    // Unpaid Ryan cannot open a personal v2 vault without subscribing (402)
    await expect(v2GetStatus(ryanOpts)).rejects.toThrow(SubscriptionRequiredError);

    const jayVaultPath = path.join(tmpDir, 'jay-brain.nkv');
    const ryanVaultPath = path.join(tmpDir, 'ryan-brain.nkv');
    const carolVaultPath = path.join(tmpDir, 'carol-brain.nkv');

    const jInit = Vault.create({ path: jayVaultPath, passphrase: PASSPHRASE, deviceSecret: jayDeviceSecret });
    jInit.remember({ content: 'My private PIN 4829', type: 'semantic', scope: 'personal', source: 'cli' });
    jInit.save();
    jInit.close();

    Vault.create({ path: ryanVaultPath, passphrase: PASSPHRASE, deviceSecret: ryanDeviceSecret }).close();
    Vault.create({ path: carolVaultPath, passphrase: PASSPHRASE, deviceSecret: carolDeviceSecret }).close();

    const jayHdr = Vault.readHeader(jayVaultPath);
    const ryanHdr = Vault.readHeader(ryanVaultPath);
    const carolHdr = Vault.readHeader(carolVaultPath);

    const jayVault = Vault.openWithKey(jayVaultPath, deriveMasterKey(PASSPHRASE, jayDeviceSecret, jayHdr.salt, jayHdr.kdf));
    const ryanVault = Vault.openWithKey(ryanVaultPath, deriveMasterKey(PASSPHRASE, ryanDeviceSecret, ryanHdr.salt, ryanHdr.kdf));
    const carolVault = Vault.openWithKey(carolVaultPath, deriveMasterKey(PASSPHRASE, carolDeviceSecret, carolHdr.salt, carolHdr.kdf));

    const jayPersonal = jayVault.list()[0]!;

    // 1. Jay creates Shared Brain 'family'
    const created = await createSharedBrainClient({
      vault: jayVault,
      opts: jayOpts,
      localScopeName: 'family',
    });

    // Cross-boundary rescope refusal (ST-4)
    expect(() => jayVault.rescope(jayPersonal.id, 'family')).toThrow(/Shared Brain boundaries/i);

    // 2. Pair Ryan with SAS confirmation (both sides match 6 digits + 6 words)
    const pRyan = await startBrainPairingClient({ opts: jayOpts, identity: created.identity });
    const rRyan = await respondBrainPairingClient({ opts: ryanOpts, brainId: created.brainId, pairingId: pRyan.pairingId });
    const aRyan = await approveBrainMemberClient({ vault: jayVault, opts: jayOpts, identity: created.identity, pairingId: pRyan.pairingId });
    expect(aRyan.sas.digits).toBe(rRyan.sas.digits);
    expect(aRyan.sas.words).toEqual(rRyan.sas.words);

    const joinedRyan = await joinApprovedBrainClient({
      vault: ryanVault,
      opts: ryanOpts,
      brainId: created.brainId,
      scopeId: created.scopeId,
      localScopeName: 'family',
      pinnedOwnerSigningPk: created.ownerSigningPk,
      memberId: rRyan.memberId,
      memberSigningPk: rRyan.signingPk,
      memberSigningSkB64: rRyan.signingSkB64,
      memberKxPk: rRyan.kxPk,
      memberKxSkB64: rRyan.kxSkB64,
    });
    expect(joinedRyan.epoch).toBe(1);

    // 3. Pair Carol too (so we can verify an active 3rd offline peer rebasing across Ryan's revocation!)
    const pCarol = await startBrainPairingClient({ opts: jayOpts, identity: created.identity });
    const rCarol = await respondBrainPairingClient({ opts: carolOpts, brainId: created.brainId, pairingId: pCarol.pairingId });
    await approveBrainMemberClient({ vault: jayVault, opts: jayOpts, identity: created.identity, pairingId: pCarol.pairingId });
    const joinedCarol = await joinApprovedBrainClient({
      vault: carolVault,
      opts: carolOpts,
      brainId: created.brainId,
      scopeId: created.scopeId,
      localScopeName: 'family',
      pinnedOwnerSigningPk: created.ownerSigningPk,
      memberId: rCarol.memberId,
      memberSigningPk: rCarol.signingPk,
      memberSigningSkB64: rCarol.signingSkB64,
      memberKxPk: rCarol.kxPk,
      memberKxSkB64: rCarol.kxSkB64,
    });

    // 4. Ryan (UNPAID) pushes a signed Shared Brain op -> succeeds via Jay's owner billing!
    const ryanBrainKey = Buffer.from(ryanVault.getScopeKey(created.scopeId, 1)!.scope_key_b64, 'base64');
    const ryanSk = Buffer.from(joinedRyan.identity.member_signing_sk_b64, 'base64');
    const ryanEntry = ryanVault.remember({
      content: 'Weekend dinner at 7pm',
      type: 'semantic',
      scope: 'family',
      source: 'cli',
    });
    enqueueSealedV2Op(ryanVault, {
      envelopeKind: 'scope_op',
      targetId: created.brainId,
      scopeId: created.scopeId,
      epoch: 1,
      deviceId: joinedRyan.identity.brain_device_id,
      opId: randomUUID(),
      scopeKey: ryanBrainKey,
      signingSecretKey: ryanSk,
      opPayload: { kind: 'remember', scope: 'family', data: { entry: ryanEntry } },
    });
    ryanVault.save();

    const syncR = await syncSharedBrainClient({ vault: ryanVault, opts: ryanOpts, brainId: created.brainId });
    expect(syncR.pushedOps).toBe(1);

    const syncJ = await syncSharedBrainClient({ vault: jayVault, opts: jayOpts, brainId: created.brainId });
    expect(syncJ.pulledOps).toBe(1);
    expect(jayVault.list({ scope: 'family' }).map((e) => e.content)).toContain('Weekend dinner at 7pm');
    expect(jayVault.verifyChain()).toEqual({ ok: true });
    expect(ryanVault.verifyChain()).toEqual({ ok: true });

    // 5. Forged brain_control op signed by Ryan's key instead of pinned owner_signing_pk MUST fail!
    const { envelope: forgedEnv } = signBrainControlOp({
      op_id: randomUUID(),
      device_id: 'attacker-dev',
      device_seq: 99,
      hlc: formatHlc(advanceHlc(null, Date.now(), 'attacker-dev')),
      ownerSigningSecretKey: ryanSk,
      controlPayload: {
        kind: 'brain_epoch_rotate',
        brain_id: created.brainId,
        scope_id: created.scopeId,
        epoch: 99,
        prev_control_hash: '0'.repeat(64),
        owner_signing_pk: created.ownerSigningPk,
        roster: [],
        wrapped_scope_keys: {},
      },
    });
    expect(() =>
      verifyBrainControlOp({
        envelope: forgedEnv,
        pinnedOwnerSigningPk: Buffer.from(created.ownerSigningPk, 'base64'),
      }),
    ).toThrow(VaultAuthError);

    // 6. Carol writes an offline op on epoch 1 BEFORE Jay revokes Ryan and rotates to epoch 2!
    const carolKey1 = Buffer.from(carolVault.getScopeKey(created.scopeId, 1)!.scope_key_b64, 'base64');
    const carolSk = Buffer.from(joinedCarol.identity.member_signing_sk_b64, 'base64');
    const carolOfflineEntry = carolVault.remember({
      content: 'Carol brings dessert',
      type: 'semantic',
      scope: 'family',
      source: 'cli',
    });
    enqueueSealedV2Op(carolVault, {
      envelopeKind: 'scope_op',
      targetId: created.brainId,
      scopeId: created.scopeId,
      epoch: 1,
      deviceId: joinedCarol.identity.brain_device_id,
      opId: randomUUID(),
      scopeKey: carolKey1,
      signingSecretKey: carolSk,
      opPayload: { kind: 'remember', scope: 'family', data: { entry: carolOfflineEntry } },
    });
    carolVault.save();

    // Jay revokes Ryan -> server rotates to epoch 2 & commits new brain_snapshot_v1
    const rev = await revokeAndRotateBrainClient({
      vault: jayVault,
      opts: jayOpts,
      identity: jayVault.getBrainIdentity(created.brainId)!,
      revokeMemberIds: [rRyan.memberId],
    });
    expect(rev.nextEpoch).toBe(2);

    // Verify zero personal bleed in encrypted epoch-2 Shared Brain snapshot!
    const dlBrainSnap = await v2DownloadSnapshot(jayOpts, rev.snapshotId);
    const jayKey2 = Buffer.from(jayVault.getScopeKey(created.scopeId, 2)!.scope_key_b64, 'base64');
    const decodedSnap = unpackEncryptedV2Snapshot({
      blob: dlBrainSnap.bytes,
      expectedSha256: dlBrainSnap.sha256,
      targetId: created.brainId,
      snapshotSeq: dlBrainSnap.snapshotSeq,
      epoch: dlBrainSnap.epoch,
      key: jayKey2,
    });
    expect(decodedSnap.kind).toBe('brain_snapshot_v1');
    expect(JSON.stringify(decodedSnap)).not.toContain('My private PIN 4829');
    expect(JSON.stringify(decodedSnap)).toContain('Weekend dinner at 7pm');

    // Ryan's subsequent push is rejected (HTTP 403 revoked)!
    const ryanAfterEntry = ryanVault.remember({ content: 'After revoke', type: 'semantic', scope: 'family', source: 'cli' });
    enqueueSealedV2Op(ryanVault, {
      envelopeKind: 'scope_op',
      targetId: created.brainId,
      scopeId: created.scopeId,
      epoch: 1,
      deviceId: joinedRyan.identity.brain_device_id,
      opId: randomUUID(),
      scopeKey: ryanBrainKey,
      signingSecretKey: ryanSk,
      opPayload: { kind: 'remember', scope: 'family', data: { entry: ryanAfterEntry } },
    });
    await expect(
      pushOplogV2(ryanVault, ryanOpts, { targetId: created.brainId, clientCursor: 1 }),
    ).rejects.toThrow(/HTTP 403/);

    // Carol syncs: fetches /control FIRST, unwraps epoch 2 key, rebases & re-signs offline op under epoch 2, pushes!
    const carolSync = await syncSharedBrainClient({ vault: carolVault, opts: carolOpts, brainId: created.brainId });
    expect(carolSync.epoch).toBe(2);
    expect(carolSync.pushedOps).toBe(1);

    const jayPullCarol = await syncSharedBrainClient({ vault: jayVault, opts: jayOpts, brainId: created.brainId });
    expect(jayPullCarol.pulledOps).toBe(1);
    expect(jayVault.list({ scope: 'family' }).map((e) => e.content)).toContain('Carol brings dessert');
    expect(jayVault.verifyChain()).toEqual({ ok: true });
    expect(carolVault.verifyChain()).toEqual({ ok: true });

    jayVault.close();
    ryanVault.close();
    carolVault.close();
  });
});
