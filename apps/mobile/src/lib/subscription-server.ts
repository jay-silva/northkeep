import { Buffer } from 'buffer';
import { fetch } from 'expo/fetch';
import { deriveSyncCreds } from '@northkeep/sync';
import { createDeadline } from './deadline';
import { loadDeviceSecretHex, loadSyncServerUrl } from './secure-store';
import type { ServerPort } from './subscription-flow';
import { DEFAULT_SYNC_SERVER_URL } from './sync-setup-flow';

const TIMEOUT_MS = 20_000;

/** The sync server this phone uses, or NorthKeep's when sync is not on yet. */
export const subscriptionServer: ServerPort = async (method, path, body) => {
  const secret = await loadDeviceSecretHex();
  if (!secret) throw new Error('This phone has no vault yet.');
  const { token } = deriveSyncCreds(Buffer.from(secret, 'hex'));
  const base = ((await loadSyncServerUrl()) ?? DEFAULT_SYNC_SERVER_URL).replace(/\/+$/, '');
  const deadline = createDeadline(TIMEOUT_MS, 'The sync server took too long to answer.');
  try {
    const res = await deadline.race(
      fetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
        redirect: 'error',
        signal: deadline.signal,
      }),
    );
    const parsed: unknown = await deadline.race(res.json()).catch(() => ({}));
    return {
      status: res.status,
      body: parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {},
    };
  } finally {
    deadline.done();
  }
};
