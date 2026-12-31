import fs from 'node:fs';
import { loadDeviceSecret } from '@northkeep/core';
import {
  NORTHKEEP_SERVERS,
  applyDownSync,
  closedLine,
  connectorBearer,
  connectorConfigPath,
  deleteRemembered,
  deletionProgress,
  deriveConnectorTokenV2,
  deriveSyncCreds,
  failedLine,
  fetchEntitlement,
  foldSidecarScopesIntoVault,
  isV2MigratedVault,
  loadConnectorConfig,
  loadHostedRecord,
  loadSyncConfig,
  portalUrl,
  prepareDeletion,
  removeRemembered,
  runDeletion,
  sameServer,
  saveHostedRecord,
  serverName,
  subscriptionStatus,
  syncConfigPath,
  syncState,
  v2GetStatus,
  waitingWords,
  type CloseResult,
  type DeletionPorts,
} from '@northkeep/sync';
import type { ApiResponse } from './api.js';
import type { UiSession } from './session.js';

const NORTHKEEP_SYNC = NORTHKEEP_SERVERS.find((s) => s.service === 'sync')!.url;

export async function handleHostedApi(session: UiSession, method: string, route: string, body: Buffer): Promise<ApiResponse | null> {
  if (!route.startsWith('/api/hosted/')) return null;
  const ports = portsFor(session);

  if (method === 'GET' && route === '/api/hosted/progress') {
    const p = await deletionProgress(ports);
    return ok({
      done: p.done,
      closed: p.closed.map((c) => ({ name: serverName(c), line: closedLine(c), answered: c.answered })),
      remembered: p.done ? p.remembered.map((s) => ({ ...s, name: serverName(s) })) : [],
      may_bill: p.done && (await stillBilled()),
    });
  }
  if (method !== 'POST') return null;

  if (route === '/api/hosted/billing') {
    const url = await portalUrl({ deviceSecret: loadDeviceSecret(), serverUrl: NORTHKEEP_SYNC });
    return url ? ok({ url }) : bad(404, 'No subscription found for this account.');
  }
  if (!session.isUnlocked()) return bad(423, 'Vault is locked.');

  if (route === '/api/hosted/prepare') return ok(await prepareDeletion(ports));

  const input = parse(body);
  const shown = input.waiting === 'any' ? 'any' : Number.isInteger(input.waiting) && (input.waiting as number) >= 0 ? (input.waiting as number) : null;
  if (route === '/api/hosted/delete') {
    if (shown === null) return bad(400, 'waiting must be a number or "any".');
    const run = await runDeletion(ports, shown);
    return ok({ done: run.done, results: run.results.map(describe) });
  }
  if (route === '/api/hosted/other') {
    const server = (await ports.loadRecord()).moved_from.find(
      (s) => typeof input.url === 'string' && (input.service === 'cloud' || input.service === 'sync') && sameServer(s, { service: input.service, url: input.url }),
    );
    if (!server) return bad(404, 'That server is not on the list.');
    if (input.action === 'remove') {
      await removeRemembered(ports, server);
      return ok({ removed: true });
    }
    if (input.action !== 'delete' || shown === null) return bad(400, 'action must be "delete" or "remove".');
    return ok(describe(await deleteRemembered(ports, server, shown)));
  }
  return null;
}

function portsFor(session: UiSession): DeletionPorts {
  return {
    device: 'computer',
    deviceSecret: async () => loadDeviceSecret(),
    cloudToken: async () => {
      if (!session.isUnlocked()) return null;
      const key = session.masterKeyCopy();
      try {
        return deriveConnectorTokenV2(key);
      } finally {
        key.fill(0);
      }
    },
    saved: async () => ({ cloud: loadConnectorConfig()?.server ?? null, sync: loadSyncConfig()?.serverUrl ?? null }),
    loadRecord: async () => loadHostedRecord(),
    saveRecord: async (record) => saveHostedRecord(record),
    takeIn: async () => {
      const deviceSecret = loadDeviceSecret();
      const sync = loadSyncConfig();
      const cloud = loadConnectorConfig();
      if (!cloud) return 'done';
      try {
        const entitlement = sync
          ? await fetchEntitlement({ syncServer: sync.serverUrl, syncToken: deriveSyncCreds(deviceSecret).token }).catch(() => null)
          : null;
        const bearer = await connectorBearer({ server: cloud.server, deviceSecret, masterKey: () => session.masterKeyCopy() });
        await session.withVault((vault) =>
          applyDownSync({
            server: cloud.server,
            deviceSecret,
            bearer,
            vault,
            additiveOnly: true,
            ...(entitlement ? { entitlement } : {}),
          }),
        );
        return 'done';
      } catch (err) {
        return /\b402\b/.test(err instanceof Error ? err.message : '') ? 'lapsed' : 'failed';
      }
    },
    behind: async () => {
      const sync = loadSyncConfig();
      if (!sync) return false;
      const deviceSecret = loadDeviceSecret();
      try {
        const v2 = await session.withVault((vault) =>
          isV2MigratedVault(vault)
            ? { target: vault.getSyncMeta('oplog_v2_target_id')!, cursor: Number.parseInt(vault.getSyncMeta('oplog_v2_cursor') ?? '0', 10) || 0 }
            : null,
        );
        if (v2) {
          const remote = await v2GetStatus({ serverUrl: sync.serverUrl, token: deriveSyncCreds(deviceSecret).token }, v2.target);
          return remote.latest_seq > v2.cursor;
        }
        const { state } = await syncState({ vaultPath: session.vaultPath, deviceSecret });
        return state === 'behind' || state === 'diverged';
      } catch {
        return null;
      }
    },
    turnOff: async (services) => {
      if (services.includes('cloud')) {
        if (!session.isUnlocked()) return false;
        await session.withVault((vault) => {
          foldSidecarScopesIntoVault(vault);
          const shared = vault.sharedScopes();
          for (const scope of shared) vault.setScopeShared(scope, false);
          if (shared.length > 0) vault.save();
        });
      }
      if (services.includes('sync')) fs.rmSync(syncConfigPath(), { force: true });
      if (services.includes('cloud')) fs.rmSync(connectorConfigPath(), { force: true });
      session.autoSync.resume();
      session.connectorAutoPush.resume();
      return true;
    },
  };
}

async function stillBilled(): Promise<boolean> {
  try {
    const s = await subscriptionStatus({ deviceSecret: loadDeviceSecret(), serverUrl: NORTHKEEP_SYNC });
    return s.status !== null && !['none', 'canceled', 'incomplete_expired'].includes(s.status);
  } catch {
    return true;
  }
}

function describe(r: CloseResult): Record<string, unknown> {
  return {
    name: serverName(r),
    outcome: r.outcome,
    ...(r.outcome === 'closed' && r.other_open ? { other_open: r.other_open, url: r.url } : {}),
    ...(r.outcome === 'failed' ? { line: failedLine(r) } : {}),
    ...(r.outcome === 'waiting' ? { line: `${waitingWords(r.waiting)} your AI apps saved did not reach this device and will be erased.` } : {}),
  };
}

function parse(body: Buffer): Record<string, unknown> {
  try {
    const value: unknown = body.length === 0 ? {} : JSON.parse(body.toString('utf8'));
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const ok = (body: unknown): ApiResponse => ({ status: 200, body });
const bad = (status: number, message: string): ApiResponse => ({ status, body: { error: message } });
