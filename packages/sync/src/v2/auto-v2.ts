import { createHash } from 'node:crypto';
import fs from 'node:fs';
import {
  derivePersonalScopeKey,
  deriveScopeId,
  deriveScopeIdKey,
  deriveVaultControlScopeId,
  deriveVaultSyncKey,
  getPlatform,
  memzero,
  parseProjectSlug,
  Vault,
  withFileLock,
  type OplogOpPayload,
  type Platform,
} from '@northkeep/core';
import { loadSyncConfig, saveSyncConfig } from '../config.js';
import { deriveSyncCreds } from '../creds.js';
import {
  CompactionRequiredError,
  enqueueSealedV2Op,
  pullOplogV2,
  pushOplogV2,
  type V2ClientOptions,
} from './client.js';
import { rebaseOn410Or409 } from './rebase.js';

export interface V2SyncCycleResult {
  latestSeq: number;
  pulledCount: number;
  pushedCount: number;
  rebased: boolean;
}

export function isV2MigratedVault(vault: Vault): boolean {
  return Boolean(vault.getSyncMeta('oplog_v2_target_id')) && vault.hasSchema10Support();
}

export const BUILTIN_PERSONAL_SCOPES = new Set([
  'personal',
  'work',
  'inbox',
  'home',
  'health',
  'finance',
  'learning',
]);

export function seedInitialStagedMarkers(vault: Vault): void {
  const entries = vault.list({ includeForgotten: true, includeSuperseded: true });
  const markers: string[] = [];
  const announced = new Set<string>();
  for (const e of entries) {
    markers.push(`rem:${e.id}`);
    if (e.forgotten_at !== null) markers.push(`fgt:${e.id}`);
    if (e.superseded_by) markers.push(`sup:${e.id}:${e.superseded_by}`);
    if (e.scope && !BUILTIN_PERSONAL_SCOPES.has(e.scope) && !announced.has(e.scope)) {
      announced.add(e.scope);
      markers.push(`scope:${e.scope}`);
    }
  }
  vault.setSyncMeta('oplog_v2_staged_ops', JSON.stringify(markers));
}

function resolvePersonalScopeKeyFromSet(
  scopeNames: Iterable<string>,
  targetScopeId: string,
  epoch: number,
  vaultSyncKey: Buffer,
  scopeIdKey: Buffer,
  vaultCtrlScopeId: string,
  crypto: Platform['crypto'],
): Buffer | null {
  if (targetScopeId === vaultCtrlScopeId) return Buffer.from(vaultSyncKey);
  for (const s of scopeNames) {
    if (deriveScopeId(s, scopeIdKey, crypto) === targetScopeId) {
      return derivePersonalScopeKey(s, epoch, vaultSyncKey, crypto);
    }
  }
  return null;
}

/**
 * Diffs any new/edited/forgotten local entries written through ordinary `Vault` methods
 * since last staging and appends sealed `v2` envelopes into `oplog_pending`.
 */
export function stageLocalPersonalV2Ops(
  vault: Vault,
  params: {
    targetId: string;
    deviceId: string;
    masterKey: Buffer;
    vaultSyncKey: Buffer;
    epoch?: number;
    platform?: Platform;
  },
): number {
  const platform = params.platform ?? getPlatform();
  const crypto = platform.crypto;
  const epoch = params.epoch ?? 1;
  const scopeIdKey = deriveScopeIdKey(params.masterKey, crypto);
  const ctrlScopeId = deriveVaultControlScopeId(scopeIdKey, crypto);
  const entries = vault.list({ includeForgotten: true, includeSuperseded: true });
  const byId = new Map(entries.map((e) => [e.id, e]));
  const stagedRaw = vault.getSyncMeta('oplog_v2_staged_ops');
  const staged = new Set<string>(stagedRaw ? (JSON.parse(stagedRaw) as string[]) : []);
  const pendingIds = new Set(vault.listOplogPending(params.targetId).map((p) => p.op_id));
  const brains = new Set(vault.listBrainIdentities().map((b) => b.local_scope_name));
  let added = 0;

  try {
    for (const e of entries) {
      if (brains.has(e.scope)) continue;
      const scopeId = deriveScopeId(e.scope, scopeIdKey, crypto);
      const scopeKey = derivePersonalScopeKey(e.scope, epoch, params.vaultSyncKey, crypto);
      try {
        const scopeMarker = `scope:${e.scope}`;
        const scopeOpId = `op-scope-ann-${scopeId}`;
        if (
          !BUILTIN_PERSONAL_SCOPES.has(e.scope) &&
          !staged.has(scopeMarker) &&
          !vault.isOplogApplied(params.targetId, scopeOpId) &&
          !pendingIds.has(scopeOpId)
        ) {
          staged.add(scopeMarker);
          const shared = vault.isScopeShared(e.scope);
          const ctrlKey = Buffer.from(params.vaultSyncKey);
          try {
            enqueueSealedV2Op(vault, {
              envelopeKind: 'vault_control',
              targetId: params.targetId,
              scopeId: ctrlScopeId,
              epoch,
              deviceId: params.deviceId,
              opId: scopeOpId,
              scopeKey: ctrlKey,
              opPayload: {
                kind: 'scope_mark',
                scope: 'personal',
                data: { scope: e.scope, shared, announce_only: !shared },
              },
              platform,
            });
          } finally {
            memzero(ctrlKey, crypto);
          }
          pendingIds.add(scopeOpId);
          added += 1;
        } else if (!BUILTIN_PERSONAL_SCOPES.has(e.scope)) {
          staged.add(scopeMarker);
        }
        const remKey = `rem:${e.id}`;
        const remOpId = `op-rem-${e.id}`;
        if (!staged.has(remKey)) {
          staged.add(remKey);
          if (!vault.isOplogApplied(params.targetId, remOpId) && !pendingIds.has(remOpId)) {
            // Insert every node without a forward `superseded_by` FK edge; Pass 2 applies `supersede` once targets exist.
            const cleanEntry = e.superseded_by || e.superseded_at ? { ...e, superseded_at: null, superseded_by: null } : e;
            const proj = parseProjectSlug(e.scope);
            const payload: OplogOpPayload =
              proj && e.type === 'working'
                ? { kind: 'page_edit', scope: e.scope, data: { project: proj, entry: cleanEntry, base_revision: null } }
                : { kind: 'remember', scope: e.scope, data: { entry: cleanEntry } };
            enqueueSealedV2Op(vault, {
              envelopeKind: 'scope_op',
              targetId: params.targetId,
              scopeId,
              epoch,
              deviceId: params.deviceId,
              opId: remOpId,
              scopeKey,
              opPayload: payload,
              platform,
            });
            pendingIds.add(remOpId);
            added += 1;
          }
        }
      } finally {
        memzero(scopeKey, crypto);
      }
    }

    // Pass 2: supersede & forget edges run only after all nodes exist in `memories`.
    for (const e of entries) {
      if (brains.has(e.scope)) continue;
      if (!e.superseded_by && e.forgotten_at === null) continue;
      const scopeId = deriveScopeId(e.scope, scopeIdKey, crypto);
      const scopeKey = derivePersonalScopeKey(e.scope, epoch, params.vaultSyncKey, crypto);
      try {
        if (e.superseded_by) {
          const supKey = `sup:${e.id}:${e.superseded_by}`;
          const supOpId = `op-sup-${e.id}-${e.superseded_by}`;
          if (!staged.has(supKey)) {
            staged.add(supKey);
            const nextEntry = byId.get(e.superseded_by);
            if (nextEntry && !vault.isOplogApplied(params.targetId, supOpId) && !pendingIds.has(supOpId)) {
              const cleanNext = nextEntry.superseded_by || nextEntry.superseded_at
                ? { ...nextEntry, superseded_at: null, superseded_by: null }
                : nextEntry;
              enqueueSealedV2Op(vault, {
                envelopeKind: 'scope_op',
                targetId: params.targetId,
                scopeId,
                epoch,
                deviceId: params.deviceId,
                opId: supOpId,
                scopeKey,
                opPayload: {
                  kind: 'supersede',
                  scope: e.scope,
                  data: {
                    old_id: e.id,
                    entry: cleanNext,
                    superseded_at: e.superseded_at ?? nextEntry.created_at,
                  },
                },
                platform,
              });
              pendingIds.add(supOpId);
              added += 1;
            }
          }
        }

        if (e.forgotten_at !== null) {
          const fgtKey = `fgt:${e.id}`;
          const fgtOpId = `op-fgt-${e.id}`;
          if (!staged.has(fgtKey)) {
            staged.add(fgtKey);
            if (!vault.isOplogApplied(params.targetId, fgtOpId) && !pendingIds.has(fgtOpId)) {
              enqueueSealedV2Op(vault, {
                envelopeKind: 'scope_op',
                targetId: params.targetId,
                scopeId,
                epoch,
                deviceId: params.deviceId,
                opId: fgtOpId,
                scopeKey,
                opPayload: { kind: 'forget', scope: e.scope, data: { id: e.id, forgotten_at: e.forgotten_at } },
                platform,
              });
              pendingIds.add(fgtOpId);
              added += 1;
            }
          }
        }
      } finally {
        memzero(scopeKey, crypto);
      }
    }
    if (added > 0 || !stagedRaw) {
      vault.setSyncMeta('oplog_v2_staged_ops', JSON.stringify([...staged]));
    }
  } finally {
    memzero(scopeIdKey, crypto);
  }
  return added;
}

export async function trySyncPersonalV2IfMigrated(params: {
  vaultPath: string;
  masterKey: Buffer;
  deviceSecret: Buffer;
  serverUrl: string;
  fetchImpl?: typeof fetch;
  platform?: Platform;
}): Promise<V2SyncCycleResult | null> {
  const platform = params.platform ?? getPlatform();
  const crypto = platform.crypto;
  const { accountId, token } = deriveSyncCreds(params.deviceSecret);
  const opts: V2ClientOptions = { serverUrl: params.serverUrl, token, fetchImpl: params.fetchImpl };

  return withFileLock(params.vaultPath, async () => {
    let vault: Vault = Vault.openWithKey(params.vaultPath, Buffer.from(params.masterKey), platform);
    const targetId = vault.getSyncMeta('oplog_v2_target_id');
    if (!targetId) {
      vault.close();
      return null;
    }

    const vaultSyncKey = deriveVaultSyncKey(params.masterKey, crypto);
    const scopeIdKey = deriveScopeIdKey(params.masterKey, crypto);
    const ctrlScopeId = deriveVaultControlScopeId(scopeIdKey, crypto);
    const deviceId = vault.getSyncMeta('oplog_v2_device_id') ?? `nk-${accountId.slice(0, 12)}`;
    let cursor = Number.parseInt(vault.getSyncMeta('oplog_v2_cursor') ?? '0', 10) || 0;
    let pulledCount = 0;
    let pushedCount = 0;
    let rebased = false;

    const knownScopes = (): Set<string> => new Set<string>(vault.knownPersonalScopeNames());

    try {
      stageLocalPersonalV2Ops(vault, {
        targetId,
        deviceId,
        masterKey: params.masterKey,
        vaultSyncKey,
        platform,
      });

      try {
        const pull = await pullOplogV2(vault, opts, {
          targetId,
          since: cursor,
          resolveScopeKey: (scopeId, epoch) =>
            resolvePersonalScopeKeyFromSet(knownScopes(), scopeId, epoch, vaultSyncKey, scopeIdKey, ctrlScopeId, crypto),
          platform,
        });
        cursor = pull.latestSeq;
        pulledCount = pull.appliedCount;
      } catch (err) {
        if (!(err instanceof CompactionRequiredError)) throw err;
        const rb = await rebaseOn410Or409({
          vault,
          opts,
          targetId,
          deviceId,
          masterKey: params.masterKey,
          vaultSyncKey,
          platform,
        });
        vault.close();
        vault = rb.vault;
        cursor = rb.latestSeq;
        rebased = true;
      }

      try {
        const push = await pushOplogV2(vault, opts, { targetId, clientCursor: cursor });
        cursor = push.latestSeq;
        pushedCount = push.pushedCount;
      } catch (err) {
        if (!(err instanceof CompactionRequiredError)) throw err;
        const rb = await rebaseOn410Or409({
          vault,
          opts,
          targetId,
          deviceId,
          masterKey: params.masterKey,
          vaultSyncKey,
          platform,
        });
        vault.close();
        vault = rb.vault;
        cursor = rb.latestSeq;
        rebased = true;
        const retry = await pushOplogV2(vault, opts, { targetId, clientCursor: cursor });
        cursor = retry.latestSeq;
        pushedCount = retry.pushedCount;
      }

      vault.setSyncMeta('oplog_v2_target_id', targetId);
      vault.setSyncMeta('oplog_v2_device_id', deviceId);
      vault.setSyncMeta('oplog_v2_cursor', String(cursor));
      seedInitialStagedMarkers(vault);
      vault.save();

      const cfg = loadSyncConfig();
      if (cfg) {
        let sha: string | null = cfg.lastSha;
        try {
          sha = createHash('sha256').update(fs.readFileSync(params.vaultPath)).digest('hex');
        } catch {
          // ignore for :memory:
        }
        saveSyncConfig({
          ...cfg,
          protocol: 'v2',
          lastVersion: cursor,
          lastSha: sha,
          lastSyncedAt: new Date().toISOString(),
        });
      }

      return { latestSeq: cursor, pulledCount, pushedCount, rebased };
    } finally {
      memzero(vaultSyncKey, crypto);
      memzero(scopeIdKey, crypto);
      vault.close();
    }
  });
}

export async function syncPersonalV2Cycle(params: {
  vaultPath: string;
  masterKey: Buffer;
  deviceSecret: Buffer;
  serverUrl: string;
  fetchImpl?: typeof fetch;
  platform?: Platform;
}): Promise<V2SyncCycleResult> {
  const res = await trySyncPersonalV2IfMigrated(params);
  if (!res) {
    throw new Error('Vault has not been migrated to v2 op-log sync yet.');
  }
  return res;
}
