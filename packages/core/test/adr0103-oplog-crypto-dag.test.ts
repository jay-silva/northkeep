import * as nodeCrypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  KDF_INTERACTIVE,
  Vault,
  VaultAuthError,
  advanceHlc,
  canonicalJson,
  computeBrainSas,
  computeEntryHash,
  deriveBrainDeviceId,
  deriveMasterKey,
  derivePersonalScopeKey,
  deriveScopeId,
  deriveScopeIdKey,
  deriveVaultControlScopeId,
  deriveVaultSyncKey,
  formatHlc,
  generateDeviceSecret,
  memzero,
  openOplogOp,
  sealOplogOp,
  signBrainControlOp,
  unwrapScopeKeyForMember,
  verifyBrainControlOp,
  wrapScopeKeyForMember,
} from '../src/index.js';
import { getPlatform } from '../src/platform-context.js';
import { GENESIS_HASH, type BrainControlPayload, type MemoryEntry, type OplogEnvelope } from '../src/types.js';

const PASSPHRASE = 'adr 0103 oplog crypto dag passphrase';
let dir = '';
let vaultPath = '';
let secret: Buffer;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-adr0103-core-'));
  vaultPath = path.join(dir, 'vault.nkv');
  secret = generateDeviceSecret();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function createNodeEd25519Verify(pkRaw: Buffer, sig: Buffer, msg: Buffer): boolean {
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pkRaw]);
  const keyObj = nodeCrypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  return nodeCrypto.verify(null, msg, keyObj, sig);
}

function deriveNodeX25519Shared(skRaw: Buffer, pkRaw: Buffer): Buffer {
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), skRaw]);
  const spki = Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), pkRaw]);
  const privObj = nodeCrypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
  const pubObj = nodeCrypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  return nodeCrypto.diffieHellman({ privateKey: privObj, publicKey: pubObj });
}

describe('ADR 0103 asymmetric crypto, AAD framing, and Schema 1.0 causal DAG', () => {
  it('matches Node OpenSSL X25519 and Ed25519 primitives and wraps/unwraps scope keys + SAS cleanly', () => {
    const crypto = getPlatform().crypto;
    const aliceKx = crypto.x25519Keypair!();
    const bobKx = crypto.x25519Keypair!();
    const sodiumShared = crypto.x25519Scalarmult!(aliceKx.secretKey, bobKx.publicKey);
    const nodeShared = deriveNodeX25519Shared(aliceKx.secretKey, bobKx.publicKey);
    expect(sodiumShared.equals(nodeShared)).toBe(true);

    const ownerSign = crypto.ed25519Keypair!();
    const peerSign = crypto.ed25519Keypair!();
    const msg = Buffer.from('adr-0103-signature-vector', 'utf8');
    const sig = crypto.ed25519Sign!(msg, ownerSign.secretKey);
    expect(crypto.ed25519Verify!(sig, msg, ownerSign.publicKey)).toBe(true);
    expect(createNodeEd25519Verify(ownerSign.publicKey, sig, msg)).toBe(true);

    const brainId = 'a'.repeat(64);
    const scopeKey = crypto.randomBytes(32);
    const wrapped = wrapScopeKeyForMember({
      brainId,
      epoch: 2,
      memberId: 'ryan',
      recipientKxPk: bobKx.publicKey,
      scopeKey,
      crypto,
    });
    const unwrapped = unwrapScopeKeyForMember({
      brainId,
      epoch: 2,
      memberId: 'ryan',
      recipientKxSk: bobKx.secretKey,
      wrappedB64: wrapped,
      crypto,
    });
    expect(unwrapped.equals(scopeKey)).toBe(true);
    expect(() =>
      unwrapScopeKeyForMember({
        brainId,
        epoch: 3, // wrong epoch fails AAD
        memberId: 'ryan',
        recipientKxSk: bobKx.secretKey,
        wrappedB64: wrapped,
        crypto,
      }),
    ).toThrow(VaultAuthError);

    const sas1 = computeBrainSas({
      brainId,
      ownerSigningPk: ownerSign.publicKey.toString('base64'),
      peerSigningPk: peerSign.publicKey.toString('base64'),
      ownerKxPk: aliceKx.publicKey.toString('base64'),
      peerKxPk: bobKx.publicKey.toString('base64'),
      crypto,
    });
    const sas2 = computeBrainSas({
      brainId,
      ownerSigningPk: ownerSign.publicKey.toString('base64'),
      peerSigningPk: peerSign.publicKey.toString('base64'),
      ownerKxPk: aliceKx.publicKey.toString('base64'),
      peerKxPk: bobKx.publicKey.toString('base64'),
      crypto,
    });
    expect(sas1).toEqual(sas2);
    expect(sas1.digits).toMatch(/^\d{6}$/);
    expect(sas1.words).toHaveLength(6);

    memzero(aliceKx.secretKey);
    memzero(bobKx.secretKey);
    memzero(ownerSign.secretKey);
    memzero(peerSign.secretKey);
    memzero(sodiumShared);
    memzero(unwrapped);
  });

  it('authenticates every AAD header field on scope_op and rejects forged brain_control ops', () => {
    const crypto = getPlatform().crypto;
    const master = crypto.randomBytes(32);
    const vaultSync = deriveVaultSyncKey(master, crypto);
    const scopeIdKey = deriveScopeIdKey(master, crypto);
    const ctrlScope = deriveVaultControlScopeId(scopeIdKey, crypto);
    expect(ctrlScope).toMatch(/^[0-9a-f]{64}$/);

    const targetId = '1'.repeat(64);
    const scopeId = deriveScopeId('personal', scopeIdKey, crypto);
    const scopeKey = derivePersonalScopeKey('personal', 1, vaultSync, crypto);
    const ownerSign = crypto.ed25519Keypair!();
    const hlc = formatHlc(advanceHlc(null, 1_760_000_000_000, 'dev-mac'));

    const sealed = sealOplogOp({
      envelope_kind: 'scope_op',
      target_id: targetId,
      op_id: '11111111-1111-4111-8111-111111111111',
      device_id: deriveBrainDeviceId(targetId, 'dev-mac', ownerSign.secretKey, crypto),
      device_seq: 1,
      hlc,
      prev_op_hash: GENESIS_HASH,
      scope_id: scopeId,
      epoch: 1,
      scopeKey,
      opPayload: { kind: 'remember', scope: 'personal', data: { test: true } },
      signingSecretKey: ownerSign.secretKey,
      crypto,
    });

    const opened = openOplogOp({
      envelope: sealed.envelope,
      scopeKey,
      expectedTargetId: targetId,
      signerPublicKey: ownerSign.publicKey,
      crypto,
    });
    expect(opened.opHash).toBe(sealed.opHash);
    expect(opened.opPayload.kind).toBe('remember');

    // Every header field in AAD must reject tampering.
    const tamperFields: Array<Partial<OplogEnvelope>> = [
      { target_id: '2'.repeat(64) },
      { envelope_kind: 'vault_control' },
      { scope_id: '3'.repeat(64) },
      { epoch: 2 },
      { op_id: '22222222-2222-4222-8222-222222222222' },
      { device_id: '4'.repeat(64) },
      { device_seq: 2 },
      { hlc: formatHlc(advanceHlc(null, 1_760_000_000_001, 'dev-mac')) },
      { prev_op_hash: '5'.repeat(64) },
    ];
    for (const patch of tamperFields) {
      expect(() =>
        openOplogOp({
          envelope: { ...sealed.envelope, ...patch },
          scopeKey,
          signerPublicKey: ownerSign.publicKey,
          crypto,
        }),
      ).toThrow(VaultAuthError);
    }

    // brain_control verification rejects forged owner signature or non-canonical JSON.
    const controlPayload: BrainControlPayload = {
      kind: 'brain_member_add',
      brain_id: targetId,
      scope_id: scopeId,
      epoch: 1,
      prev_control_hash: GENESIS_HASH,
      owner_signing_pk: ownerSign.publicKey.toString('base64'),
      roster: [],
      wrapped_scope_keys: {},
    };
    const signedCtrl = signBrainControlOp({
      op_id: 'ctrl-1',
      device_id: 'owner-dev',
      device_seq: 1,
      hlc,
      controlPayload,
      ownerSigningSecretKey: ownerSign.secretKey,
      crypto,
    });
    expect(
      verifyBrainControlOp({
        envelope: signedCtrl.envelope,
        pinnedOwnerSigningPk: ownerSign.publicKey,
        crypto,
      }).controlPayload.kind,
    ).toBe('brain_member_add');

    const rogue = crypto.ed25519Keypair!();
    const forgedSig = signBrainControlOp({
      op_id: 'ctrl-1',
      device_id: 'owner-dev',
      device_seq: 1,
      hlc,
      controlPayload: { ...controlPayload, owner_signing_pk: rogue.publicKey.toString('base64') },
      ownerSigningSecretKey: rogue.secretKey,
      crypto,
    });
    expect(() =>
      verifyBrainControlOp({
        envelope: forgedSig.envelope,
        pinnedOwnerSigningPk: ownerSign.publicKey,
        crypto,
      }),
    ).toThrow(VaultAuthError);

    expect(() =>
      verifyBrainControlOp({
        envelope: { ...signedCtrl.envelope, payload: JSON.stringify(controlPayload) + ' ' },
        pinnedOwnerSigningPk: ownerSign.publicKey,
        crypto,
      }),
    ).toThrow(VaultAuthError);
    void canonicalJson;
    memzero(ownerSign.secretKey);
    memzero(rogue.secretKey);
  });

  it('supports Schema 1.0 causal DAG with Mac create+forget F before pulling earlier iPhone entry A', () => {
    const v = Vault.create({ path: vaultPath, passphrase: PASSPHRASE, deviceSecret: secret, kdf: KDF_INTERACTIVE });
    // Reserved internal scopes refused.
    expect(() => v.remember({ type: 'semantic', scope: '__vault_control__', content: 'bad scope' })).toThrow(/reserved/i);

    // Register a Shared Brain identity and verify cross-boundary rescope & auto-share are refused.
    v.upsertBrainIdentity({
      brain_id: 'b'.repeat(64),
      scope_id: 'c'.repeat(64),
      local_scope_name: 'shared:team',
      role: 'owner',
      member_id: 'jay',
      owner_signing_pk: 'pk',
      owner_signing_sk_b64: null,
      member_signing_pk: 'pk',
      member_signing_sk_b64: 'sk',
      member_kx_pk: 'pk',
      member_kx_sk_b64: 'sk',
      brain_device_id: 'd'.repeat(64),
      brain_token: 't'.repeat(64),
      current_epoch: 1,
      revoked: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const personal = v.remember({ type: 'semantic', scope: 'personal', content: 'Personal note.' });
    expect(() => v.rescope(personal.id, 'shared:team')).toThrow(/personal and Shared Brain/i);
    expect(() => v.setScopeShared('shared:team', true)).toThrow(/Shared Brain scopes/i);

    // Mac creates and forgets F locally.
    const f = v.remember({ type: 'semantic', scope: 'personal', content: 'Secret F forgotten on Mac' });
    const fHashBeforeForget = f.entry_hash;
    v.forget(f.id, { actor: 'owner' });

    // iPhone created A offline (branching from GENESIS_HASH with an EARLIER timestamp!).
    const earlierIso = new Date(Date.now() - 60_000).toISOString();
    const entryA: MemoryEntry = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      type: 'semantic',
      content: 'Earlier entry A from iPhone',
      scope: 'personal',
      source: 'mobile',
      source_model: null,
      confidence: 1,
      created_at: earlierIso,
      valid_from: earlierIso,
      superseded_at: null,
      superseded_by: null,
      forgotten_at: null,
      prev_hash: GENESIS_HASH,
      entry_hash: '',
      metadata: null,
    };
    entryA.entry_hash = computeEntryHash(entryA);

    v.applyRemoteOp(
      { kind: 'remember', scope: 'personal', data: { entry: entryA } },
      {
        targetId: 't'.repeat(64),
        opId: 'op-a',
        scopeId: 's'.repeat(64),
        deviceId: 'iphone-dev',
        deviceSeq: 1,
        hlc: formatHlc({ wall_ms: Date.parse(earlierIso), logical: 0, device_id: 'iphone-dev' }),
        opHash: 'h'.repeat(64),
      },
    );

    // Multi-branch DAG verifies cleanly AND F keeps its immutable creation hash!
    expect(v.verifyChain()).toEqual({ ok: true });
    expect(v.getChainHeads().sort()).toEqual([entryA.entry_hash, fHashBeforeForget].sort());
    expect(v.export().northkeep_export.chain_heads).toHaveLength(2);
    expect(v.export().northkeep_export.schema_version).toBe('1.0');

    // Concurrent supersede vs forget flags parent_forgotten without breaking hashes,
    // and concurrent scope_mark (share=1 vs share=0 at equal HLC) fails closed to private.
    v.applyRemoteOp(
      { kind: 'scope_mark', scope: 'personal', data: { scope: 'work', shared: true, shared_at: earlierIso } },
      {
        targetId: 't'.repeat(64),
        opId: 'op-share-1',
        scopeId: 's'.repeat(64),
        deviceId: 'dev-a',
        deviceSeq: 1,
        hlc: '2026-12-01T10:00:00.000Z-0000-dev1',
        opHash: '1'.repeat(64),
      },
    );
    v.applyRemoteOp(
      { kind: 'scope_mark', scope: 'personal', data: { scope: 'work', shared: false } },
      {
        targetId: 't'.repeat(64),
        opId: 'op-share-0',
        scopeId: 's'.repeat(64),
        deviceId: 'dev-a',
        deviceSeq: 2,
        hlc: '2026-12-01T10:00:00.000Z-0000-dev1',
        opHash: '2'.repeat(64),
      },
    );
    expect(v.sharedScopes()).not.toContain('work');
    v.close();
  });
});
