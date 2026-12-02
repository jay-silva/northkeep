/**
 * Second-brain routes for Living Pages, Gardener & Inbox triage, Delta Sync (v2),
 * and Shared Brains. Inherits session-token checks from server.ts and error
 * mapping from api.ts.
 */
import {
  buildGardenerReport,
  deriveVaultSyncKey,
  formatGardenerBriefLines,
  isMemoryType,
  isProjectScope,
  loadDeviceSecret,
  memzero,
  MEMORY_TYPES,
  type LivingPageKind,
  type LivingPageSectionUpdate,
  type MemoryEntry,
  type MemoryType,
} from '@northkeep/core';
import {
  approveBrainMemberClient,
  createSharedBrainClient,
  deriveSyncCreds,
  isV2MigratedVault,
  joinApprovedBrainClient,
  loadSyncConfig,
  migrateVaultToV2,
  respondBrainPairingClient,
  revokeAndRotateBrainClient,
  startBrainPairingClient,
  syncPersonalV2Cycle,
  syncSharedBrainClient,
  syncState,
  type V2ClientOptions,
} from '@northkeep/sync';
import { LockedError, type UiSession } from './session.js';

export interface SecondBrainApiResponse {
  status: number;
  body: unknown;
}

const ok = (body: unknown): SecondBrainApiResponse => ({ status: 200, body });
const bad = (status: number, message: string): SecondBrainApiResponse => ({
  status,
  body: { error: message },
});

const VALID_KINDS = new Set<LivingPageKind>(['me', 'person', 'org', 'property', 'topic']);
const SCOPE_RE = /^[a-z0-9:_.-]{1,64}$/i;

function parseJsonBody<T>(body: Buffer): T {
  if (body.length === 0) return {} as T;
  try {
    return JSON.parse(body.toString('utf8')) as T;
  } catch {
    throw new SecondBrainRequestError(400, 'Invalid JSON body.');
  }
}

export class SecondBrainRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'SecondBrainRequestError';
    this.status = status;
  }
}

function parseBoolParam(raw: string | null): boolean {
  return raw === '1' || raw === 'true';
}

function parseBoundedInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function requireSyncSetup(): { serverUrl: string; deviceSecret: Buffer; accountId: string; token: string; opts: V2ClientOptions } {
  const cfg = loadSyncConfig();
  if (!cfg) {
    throw new SecondBrainRequestError(400, 'Sync is not configured.');
  }
  let deviceSecret: Buffer;
  try {
    deviceSecret = loadDeviceSecret();
  } catch {
    throw new SecondBrainRequestError(400, 'No device secret found. Run "northkeep init" first.');
  }
  const { accountId, token } = deriveSyncCreds(deviceSecret);
  return {
    serverUrl: cfg.serverUrl,
    deviceSecret,
    accountId,
    token,
    opts: { serverUrl: cfg.serverUrl, token },
  };
}

function publicCapturedMemory(entry: MemoryEntry) {
  return {
    id: entry.id,
    content: entry.content,
    type: entry.type,
    scope: entry.scope,
    source: entry.source,
    created_at: entry.created_at,
    due_at: entry.due_at,
    expires_at: entry.expires_at,
    review_after: entry.review_after,
  };
}

function parseOptionalIsoDate(raw: unknown, field: string): string | null | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new SecondBrainRequestError(400, `${field} must be an ISO timestamp string.`);
  }
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) {
    throw new SecondBrainRequestError(400, `${field} must be a valid ISO timestamp.`);
  }
  return new Date(parsed).toISOString();
}

export async function handleSecondBrainApi(
  session: UiSession,
  method: string,
  route: string,
  query: URLSearchParams,
  body: Buffer,
): Promise<SecondBrainApiResponse | null> {
  // --- Living Pages (ADR 0101) ---

  if (method === 'GET' && route === '/api/pages') {
    const kindRaw = query.get('kind')?.trim();
    const kind = kindRaw && VALID_KINDS.has(kindRaw as LivingPageKind) ? (kindRaw as LivingPageKind) : undefined;
    if (kindRaw && !kind) return bad(400, 'kind must be one of: me, person, org, property, topic.');
    const scope = query.get('scope')?.trim() || undefined;
    const staleOnly = parseBoolParam(query.get('stale_only'));
    const limit = parseBoundedInt(query.get('limit'), 100, 1, 200);
    return ok(
      await session.withVault((vault) =>
        vault.listLivingPages({ kind, scope, staleOnly, limit }),
      ),
    );
  }

  if (method === 'GET' && route === '/api/pages/get') {
    const key = query.get('key')?.trim() ?? '';
    if (!key) return bad(400, 'key query parameter is required.');
    const scope = query.get('scope')?.trim() || undefined;
    const history = parseBoolParam(query.get('history'));
    return ok(
      await session.withVault((vault) =>
        vault.getLivingPage({ key, scope }, { history }),
      ),
    );
  }

  if (method === 'POST' && route === '/api/pages/update') {
    const req = parseJsonBody<{
      key?: string;
      scope?: string;
      title?: string;
      entity_kind?: string | null;
      sections?: LivingPageSectionUpdate;
      content?: string;
      expected_revision?: string | null;
    }>(body);
    const key = typeof req.key === 'string' ? req.key.trim() : '';
    const title = typeof req.title === 'string' ? req.title.trim() : '';
    if (!key) return bad(400, 'key is required.');
    if (!title) return bad(400, 'title is required.');
    if (req.content === undefined && req.sections === undefined) {
      return bad(400, 'content or sections is required.');
    }
    return ok(
      await session.withVault((vault) => {
        const view = vault.updateLivingPage({
          key,
          scope: typeof req.scope === 'string' ? req.scope.trim() || 'personal' : undefined,
          title,
          entityKind: req.entity_kind ?? undefined,
          sections: req.sections,
          content: req.content,
          expectedRevision: req.expected_revision ?? null,
          actor: 'owner',
          source: 'web:owner',
        });
        vault.save();
        return view;
      }),
    );
  }

  if (method === 'GET' && route === '/api/brief') {
    return ok(
      await session.withVault((vault) => ({
        brief: vault.buildBrainBriefData(),
      })),
    );
  }

  // --- Gardener & Inbox (ADR 0102) ---

  if (method === 'GET' && route === '/api/gardener') {
    const withinDays = parseBoundedInt(query.get('within_days'), 14, 1, 365);
    const staleDays = parseBoundedInt(query.get('stale_days'), 14, 1, 365);
    const includeInbox = query.has('include_inbox') ? parseBoolParam(query.get('include_inbox')) : true;
    return ok(
      await session.withVault((vault) => {
        const report = buildGardenerReport(vault, {
          withinDays,
          staleDays,
          includeInbox,
          includeInboxPreviews: true,
        });
        return {
          ...report,
          lines: formatGardenerBriefLines(report),
        };
      }),
    );
  }

  if (method === 'POST' && route === '/api/capture') {
    const req = parseJsonBody<{
      content?: string;
      type?: string;
      due_at?: string | null;
      expires_at?: string | null;
      review_after?: string | null;
    }>(body);
    const trimmed = typeof req.content === 'string' ? req.content.trim() : '';
    if (!trimmed) return bad(400, 'Capture content must not be empty.');
    if (trimmed.length > 8000) return bad(400, 'Capture content is too long (8000 characters max).');
    const typeRaw = typeof req.type === 'string' && req.type.trim() ? req.type.trim() : 'semantic';
    if (!isMemoryType(typeRaw)) {
      return bad(400, `type must be one of: ${MEMORY_TYPES.join(', ')}.`);
    }
    const dueAt = parseOptionalIsoDate(req.due_at, 'due_at');
    const expiresAt = parseOptionalIsoDate(req.expires_at, 'expires_at');
    const reviewAfter = parseOptionalIsoDate(req.review_after, 'review_after');
    return ok({
      memory: await session.withVault((vault) => {
        const entry = vault.remember({
          content: trimmed,
          type: typeRaw as MemoryType,
          scope: 'inbox',
          source: 'web:capture',
          sourceModel: null,
          confidence: 1.0,
          dueAt: dueAt ?? null,
          expiresAt: expiresAt ?? null,
          reviewAfter: reviewAfter ?? null,
        });
        vault.save();
        return publicCapturedMemory(entry);
      }),
    });
  }

  if (method === 'POST' && route === '/api/inbox/promote') {
    const req = parseJsonBody<{ id?: string; target_scope?: string }>(body);
    const id = typeof req.id === 'string' ? req.id.trim() : '';
    const targetScope = typeof req.target_scope === 'string' ? req.target_scope.trim() : '';
    if (!id) return bad(400, 'id is required.');
    if (!targetScope || !SCOPE_RE.test(targetScope) || targetScope === 'inbox' || isProjectScope(targetScope)) {
      return bad(400, 'target_scope must be a collection scope such as personal, work, or client:name.');
    }
    return ok({
      ok: true,
      memory: await session.withVault((vault) => {
        const entry = vault.rescope(id, targetScope);
        vault.save();
        return publicCapturedMemory(entry);
      }),
    });
  }

  // --- Delta Sync (v2) & Shared Brains (ADR 0103) ---

  if (method === 'GET' && route === '/api/sync/v2/status') {
    const cfg = loadSyncConfig();
    const auto = session.autoSync.status();
    if (!session.isUnlocked()) {
      return ok({
        configured: Boolean(cfg),
        server_url: cfg?.serverUrl ?? null,
        locked: true,
        migrated: null,
        paused_reason: auto.pausedReason,
      });
    }
    return ok(
      await session.withVault((vault) => ({
        configured: Boolean(cfg),
        server_url: cfg?.serverUrl ?? null,
        locked: false,
        migrated: isV2MigratedVault(vault),
        target_id: vault.getSyncMeta('oplog_v2_target_id'),
        device_id: vault.getSyncMeta('oplog_v2_device_id'),
        cursor: Number.parseInt(vault.getSyncMeta('oplog_v2_cursor') ?? '0', 10) || 0,
        paused_reason: auto.pausedReason,
      })),
    );
  }

  if (method === 'POST' && route === '/api/sync/v2/migrate') {
    if (!session.isUnlocked()) throw new LockedError();
    const { serverUrl, deviceSecret, accountId, opts } = requireSyncSetup();
    const state = await syncState({ vaultPath: session.vaultPath, deviceSecret });
    const masterKey = Buffer.from(session.keyHex(), 'hex');
    const vaultSyncKey = deriveVaultSyncKey(masterKey);
    try {
      const result = await session.autoSync.runManual(() =>
        session.withVault((vault) => {
          const deviceId = vault.getSyncMeta('oplog_v2_device_id') ?? `nk-${accountId.slice(0, 12)}`;
          return migrateVaultToV2({
            vault,
            opts,
            accountId,
            masterKey,
            vaultSyncKey,
            expectedV1Version: state.remoteVersion ?? 0,
            deviceId,
          });
        }),
      );
      return ok({
        ok: true,
        server_url: serverUrl,
        backup_path: result.backupPath,
        genesis_snapshot_id: result.genesisSnapshotId,
        status: result.status,
      });
    } finally {
      memzero(vaultSyncKey);
      memzero(masterKey);
    }
  }

  if (method === 'POST' && route === '/api/sync/v2/sync') {
    if (!session.isUnlocked()) throw new LockedError();
    const { serverUrl, deviceSecret } = requireSyncSetup();
    const masterKey = Buffer.from(session.keyHex(), 'hex');
    try {
      const res = await session.autoSync.runManual(() =>
        syncPersonalV2Cycle({
          vaultPath: session.vaultPath,
          masterKey,
          deviceSecret,
          serverUrl,
        }),
      );
      return ok({ ok: true, ...res });
    } finally {
      memzero(masterKey);
    }
  }

  if (method === 'GET' && route === '/api/brains') {
    return ok(
      await session.withVault((vault) => ({
        brains: vault.listBrainIdentities().map((b) => ({
          brain_id: b.brain_id,
          scope_id: b.scope_id,
          local_scope: b.local_scope_name,
          role: b.role,
          member_id: b.member_id,
          epoch: b.current_epoch,
          revoked: b.revoked,
        })),
      })),
    );
  }

  if (method === 'POST' && route === '/api/brains/create') {
    const req = parseJsonBody<{ local_scope?: string }>(body);
    const localScopeName = typeof req.local_scope === 'string' ? req.local_scope.trim() : '';
    if (!localScopeName || !SCOPE_RE.test(localScopeName) || isProjectScope(localScopeName)) {
      return bad(400, 'local_scope must be a valid collection scope name.');
    }
    const { opts } = requireSyncSetup();
    const res = await session.withVault((vault) =>
      createSharedBrainClient({ vault, opts, localScopeName }),
    );
    return ok({
      ok: true,
      brain_id: res.brainId,
      scope_id: res.scopeId,
      local_scope: localScopeName,
      owner_member_id: res.ownerMemberId,
      owner_signing_pk: res.ownerSigningPk,
    });
  }

  if (method === 'POST' && route === '/api/brains/invite') {
    const req = parseJsonBody<{ brain_id?: string }>(body);
    const brainId = typeof req.brain_id === 'string' ? req.brain_id.trim() : '';
    if (!brainId) return bad(400, 'brain_id is required.');
    const { opts } = requireSyncSetup();
    const res = await session.withVault((vault) => {
      const identity = vault.getBrainIdentity(brainId);
      if (!identity) throw new SecondBrainRequestError(404, `Shared brain not found: ${brainId}`);
      return startBrainPairingClient({ opts, identity });
    });
    return ok({ ok: true, ...res });
  }

  if (method === 'POST' && route === '/api/brains/join') {
    const req = parseJsonBody<{
      brain_id?: string;
      pairing_id?: string;
      local_scope?: string;
      owner_pk?: string;
      scope_id?: string;
      complete?: boolean;
    }>(body);
    const brainId = typeof req.brain_id === 'string' ? req.brain_id.trim() : '';
    const pairingId = typeof req.pairing_id === 'string' ? req.pairing_id.trim() : '';
    if (!brainId || !pairingId) return bad(400, 'brain_id and pairing_id are required.');
    const { opts } = requireSyncSetup();
    const pairMetaKey = `brain_pair:${brainId}:${pairingId}`;

    if (req.complete === true) {
      const localScopeName = typeof req.local_scope === 'string' ? req.local_scope.trim() : '';
      if (!localScopeName || !SCOPE_RE.test(localScopeName) || isProjectScope(localScopeName)) {
        return bad(400, 'local_scope is required to complete joining.');
      }
      const res = await session.withVault((vault) => {
        const savedRaw = vault.getSyncMeta(pairMetaKey);
        if (!savedRaw) {
          throw new SecondBrainRequestError(400, 'No pending pairing keypair stored in vault. Respond to pairing first.');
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
          scopeId: req.scope_id?.trim() || brainId,
          localScopeName,
          pinnedOwnerSigningPk: req.owner_pk?.trim() || saved.ownerSigningPk,
          memberId: saved.memberId,
          memberSigningPk: saved.signingPk,
          memberSigningSkB64: saved.signingSkB64,
          memberKxPk: saved.kxPk,
          memberKxSkB64: saved.kxSkB64,
        });
      });
      return ok({ ok: true, brain_id: res.identity.brain_id, epoch: res.epoch, local_scope: res.identity.local_scope_name });
    }

    const res = await respondBrainPairingClient({ opts, brainId, pairingId });
    if (req.owner_pk?.trim() && req.owner_pk.trim() !== res.ownerSigningPk) {
      return bad(409, 'Owner signing key returned by server does not match pinned owner_pk.');
    }
    await session.withVault((vault) => {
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
    return ok({ ok: true, member_id: res.memberId, sas: res.sas, owner_signing_pk: res.ownerSigningPk });
  }

  if (method === 'POST' && route === '/api/brains/approve') {
    const req = parseJsonBody<{ brain_id?: string; pairing_id?: string }>(body);
    const brainId = typeof req.brain_id === 'string' ? req.brain_id.trim() : '';
    const pairingId = typeof req.pairing_id === 'string' ? req.pairing_id.trim() : '';
    if (!brainId || !pairingId) return bad(400, 'brain_id and pairing_id are required.');
    const { opts } = requireSyncSetup();
    const res = await session.withVault((vault) => {
      const identity = vault.getBrainIdentity(brainId);
      if (!identity) throw new SecondBrainRequestError(404, `Shared brain not found: ${brainId}`);
      return approveBrainMemberClient({ vault, opts, identity, pairingId });
    });
    return ok({ ok: true, ...res });
  }

  if (method === 'POST' && route === '/api/brains/revoke') {
    const req = parseJsonBody<{ brain_id?: string; member_id?: string }>(body);
    const brainId = typeof req.brain_id === 'string' ? req.brain_id.trim() : '';
    const memberId = typeof req.member_id === 'string' ? req.member_id.trim() : '';
    if (!brainId || !memberId) return bad(400, 'brain_id and member_id are required.');
    const { opts } = requireSyncSetup();
    const res = await session.withVault((vault) => {
      const identity = vault.getBrainIdentity(brainId);
      if (!identity) throw new SecondBrainRequestError(404, `Shared brain not found: ${brainId}`);
      return revokeAndRotateBrainClient({ vault, opts, identity, revokeMemberIds: [memberId] });
    });
    return ok({ ok: true, ...res });
  }

  if (method === 'POST' && route === '/api/brains/sync') {
    const req = parseJsonBody<{ brain_id?: string }>(body);
    const brainId = typeof req.brain_id === 'string' ? req.brain_id.trim() : '';
    if (!brainId) return bad(400, 'brain_id is required.');
    const { opts } = requireSyncSetup();
    try {
      const res = await session.withVault((vault) => syncSharedBrainClient({ vault, opts, brainId }));
      return ok({ ok: true, ...res });
    } catch (err) {
      if ((err as { status?: number })?.status === 403) {
        return bad(403, 'Access denied: membership in this Shared Brain was revoked or is no longer active.');
      }
      throw err;
    }
  }

  return null;
}
