import { loadDeviceSecret } from '@northkeep/core';
import {
  approveBrainMemberClient,
  createSharedBrainClient,
  deriveSyncCreds,
  joinApprovedBrainClient,
  loadSyncConfig,
  respondBrainPairingClient,
  revokeAndRotateBrainClient,
  startBrainPairingClient,
  syncSharedBrainClient,
  type V2ClientOptions,
} from '@northkeep/sync';
import type { WithVault } from './shareCmd.js';

function getSyncClientOpts(fail: (m: string) => never): V2ClientOptions {
  const cfg = loadSyncConfig();
  if (!cfg) {
    fail('Sync is not configured. Run: northkeep sync config --server <url>');
  }
  const secret = loadDeviceSecret();
  const { token } = deriveSyncCreds(secret);
  return { serverUrl: cfg.serverUrl, token };
}

export async function brainCreateCmd(
  localScope: string,
  options: { json?: boolean },
  withVault: WithVault,
  fail: (m: string) => never,
): Promise<void> {
  if (!localScope || !localScope.trim()) {
    fail('Provide a local scope name for the shared brain.');
  }
  const opts = getSyncClientOpts(fail);
  const res = await withVault((vault) =>
    createSharedBrainClient({ vault, opts, localScopeName: localScope.trim() }),
  );
  if (options.json) {
    console.log(JSON.stringify({
      brain_id: res.brainId,
      scope_id: res.scopeId,
      local_scope: localScope.trim(),
      owner_member_id: res.ownerMemberId,
      owner_signing_pk: res.ownerSigningPk,
    }, null, 2));
    return;
  }
  console.log(`Created shared brain ${res.brainId} (local scope: ${localScope.trim()})`);
  console.log(`  Owner signing key: ${res.ownerSigningPk}`);
}

export async function brainListCmd(
  options: { json?: boolean },
  withVault: WithVault,
): Promise<void> {
  const list = await withVault((vault) => vault.listBrainIdentities());
  if (options.json) {
    console.log(JSON.stringify(list.map((b) => ({
      brain_id: b.brain_id,
      scope_id: b.scope_id,
      local_scope: b.local_scope_name,
      role: b.role,
      member_id: b.member_id,
      epoch: b.current_epoch,
      revoked: b.revoked,
    })), null, 2));
    return;
  }
  if (list.length === 0) {
    console.log('No shared brains configured.');
    return;
  }
  for (const b of list) {
    const status = b.revoked ? 'REVOKED' : `epoch ${b.current_epoch}`;
    console.log(`${b.brain_id.slice(0, 12)}...  scope=${b.local_scope_name}  role=${b.role}  ${status}`);
  }
}

export async function brainInviteCmd(
  brainId: string,
  options: { json?: boolean },
  withVault: WithVault,
  fail: (m: string) => never,
): Promise<void> {
  const opts = getSyncClientOpts(fail);
  const res = await withVault((vault) => {
    const identity = vault.getBrainIdentity(brainId);
    if (!identity) fail(`Shared brain not found: ${brainId}`);
    return startBrainPairingClient({ opts, identity });
  });
  if (options.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(`Pairing created for brain ${res.brainId}`);
  console.log(`  pairing_id: ${res.pairingId}`);
  console.log(`  owner_signing_pk: ${res.initiatorSigningPk}`);
}

export async function brainApproveCmd(
  brainId: string,
  pairingId: string,
  options: { json?: boolean },
  withVault: WithVault,
  fail: (m: string) => never,
): Promise<void> {
  const opts = getSyncClientOpts(fail);
  const res = await withVault((vault) => {
    const identity = vault.getBrainIdentity(brainId);
    if (!identity) fail(`Shared brain not found: ${brainId}`);
    return approveBrainMemberClient({ vault, opts, identity, pairingId });
  });
  if (options.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(`Approved member ${res.memberId} (SAS: ${res.sas.digits} / ${res.sas.words.join(' ')})`);
}

export async function brainJoinCmd(
  brainId: string,
  pairingId: string,
  localScope: string,
  options: { ownerPk?: string; scopeId?: string; complete?: boolean; json?: boolean },
  withVault: WithVault,
  fail: (m: string) => never,
): Promise<void> {
  const opts = getSyncClientOpts(fail);
  const pairMetaKey = `brain_pair:${brainId}:${pairingId}`;
  if (options.complete) {
    const res = await withVault((vault) => {
      const savedRaw = vault.getSyncMeta(pairMetaKey);
      if (!savedRaw) {
        fail('No pending pairing keypair stored in vault. Run without --complete first.');
      }
      const saved = JSON.parse(savedRaw) as {
        memberId: string;
        signingPk: string;
        signingSkB64: string;
        kxPk: string;
        kxSkB64: string;
        ownerSigningPk: string;
      };
      return joinApprovedBrainClient({
        vault,
        opts,
        brainId,
        scopeId: options.scopeId ?? brainId,
        localScopeName: localScope,
        pinnedOwnerSigningPk: options.ownerPk ?? saved.ownerSigningPk,
        memberId: saved.memberId,
        memberSigningPk: saved.signingPk,
        memberSigningSkB64: saved.signingSkB64,
        memberKxPk: saved.kxPk,
        memberKxSkB64: saved.kxSkB64,
      });
    });
    if (options.json) {
      console.log(JSON.stringify({ brain_id: res.identity.brain_id, epoch: res.epoch }, null, 2));
      return;
    }
    console.log(`Joined shared brain ${brainId} as ${localScope} (epoch ${res.epoch}).`);
    return;
  }

  const res = await respondBrainPairingClient({ opts, brainId, pairingId });
  if (options.ownerPk && options.ownerPk !== res.ownerSigningPk) {
    fail('Owner signing key returned by server does not match pinned --owner-pk.');
  }
  await withVault((vault) => {
    vault.setSyncMeta(
      pairMetaKey,
      JSON.stringify({
        memberId: res.memberId,
        signingPk: res.signingPk,
        signingSkB64: res.signingSkB64,
        kxPk: res.kxPk,
        kxSkB64: res.kxSkB64,
        ownerSigningPk: res.ownerSigningPk,
      }),
    );
    vault.save();
  });
  if (options.json) {
    console.log(JSON.stringify({ member_id: res.memberId, sas: res.sas }, null, 2));
    return;
  }
  console.log(`Responded to pairing ${pairingId} as member ${res.memberId}`);
  console.log(`  SAS verification code: ${res.sas.digits} (${res.sas.words.join(' ')})`);
  console.log(`Ask the owner to confirm the matching SAS and approve, then run with --complete.`);
}

export async function brainRevokeCmd(
  brainId: string,
  memberId: string,
  options: { json?: boolean },
  withVault: WithVault,
  fail: (m: string) => never,
): Promise<void> {
  const opts = getSyncClientOpts(fail);
  const res = await withVault((vault) => {
    const identity = vault.getBrainIdentity(brainId);
    if (!identity) fail(`Shared brain not found: ${brainId}`);
    return revokeAndRotateBrainClient({ vault, opts, identity, revokeMemberIds: [memberId] });
  });
  if (options.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(`Revoked member ${memberId} and rotated to epoch ${res.nextEpoch}.`);
}

export async function brainSyncCmd(
  brainId: string,
  options: { json?: boolean },
  withVault: WithVault,
  fail: (m: string) => never,
): Promise<void> {
  const opts = getSyncClientOpts(fail);
  let res: Awaited<ReturnType<typeof syncSharedBrainClient>>;
  try {
    res = await withVault((vault) =>
      syncSharedBrainClient({ vault, opts, brainId }),
    );
  } catch (err) {
    if ((err as { status?: number })?.status === 403) {
      fail('Access denied: your membership in this Shared Brain was revoked or you are no longer an active member.');
    }
    throw err;
  }
  if (options.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (res.status === 'removed') {
    console.log(`Shared brain ${brainId}: removed (your membership was revoked by the owner).`);
    return;
  }
  console.log(`Shared brain ${brainId}: ${res.status} (epoch ${res.epoch}, seq ${res.latestSeq}, pulled ${res.pulledOps}, pushed ${res.pushedOps})`);
}
