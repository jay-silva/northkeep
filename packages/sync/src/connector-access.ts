import { timeoutSignal } from './abort.js';
import { httpError } from './connector-client.js';
import { assertConnectorUrl } from './connector-config.js';
import { deriveConnectorToken, deriveConnectorTokenV2 } from './creds.js';
import { ConnectorMovedError, HostedDataDeletedError, canonicalServer, isNorthKeeps, type HostedRecord } from './hosted-account.js';

/** Which credential to use with a Cloud Connect server (ADR 0116). The design record is docs/design/connecting-needs-the-password.md. */
export type Standing =
  /** The server has no swaps, or this account has not swapped. The recovery key's credential is right. */
  | { kind: 'before'; can_swap: boolean }
  /** The account opens only with the password too. `old_open`: an earlier copy, moved away from this vault, is still open. */
  | { kind: 'ready'; old_open: boolean }
  /** No account yet, under either credential. */
  | { kind: 'none' }
  /** Another vault, or someone with the recovery key, moved it. */
  | { kind: 'moved' }
  /** This vault's account was closed. `old_open`: another one made with the same key is not. */
  | { kind: 'closed'; old_open: boolean };

/** A copy of the master key, made only when it is needed. The caller of the function wipes it. */
export type GetMasterKey = () => Buffer | Promise<Buffer>;

export interface AccessOptions {
  server: string;
  deviceSecret: Buffer;
  masterKey: GetMasterKey;
  /** Sent with every request, because a server may ask for it on all of them. */
  entitlement?: string;
}

const TIMEOUT_MS = 30_000;

interface Asked {
  known: boolean | null;
  role: string | null;
  open: boolean;
  /** The server remembers a deletion, even with no account left to know. */
  gone: boolean;
  left_open: boolean;
}

async function send(address: string, bearer: string, method: 'GET' | 'POST', route = '', body?: unknown, entitlement?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const server = canonicalServer(assertConnectorUrl(address).toString());
  const res = await fetch(`${server}/client/account${route}`, {
    method,
    headers: {
      authorization: `Bearer ${bearer}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(entitlement ? { 'x-nb-entitlement': entitlement } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'error',
    signal: timeoutSignal(TIMEOUT_MS),
  });
  const reply: unknown = await res.json().catch(() => null);
  return { status: res.status, body: reply !== null && typeof reply === 'object' ? (reply as Record<string, unknown>) : {} };
}

/** `known` is null when the server is older than swaps. Any other refusal throws, so a busy server is never taken for an old one. */
async function ask(opts: AccessOptions, bearer: string): Promise<Asked> {
  const reply = await send(opts.server, bearer, 'GET', '', undefined, opts.entitlement);
  if (reply.status === 404 || reply.status === 405) return { known: null, role: null, open: false, gone: false, left_open: false };
  if (reply.status !== 200) throw httpError(reply.status, 'account');
  const { known, role, state, left_open } = reply.body;
  return { known: typeof known === 'boolean' ? known : null, role: typeof role === 'string' ? role : null, open: state === 'open', gone: state === 'closing' || state === 'deleted', left_open: left_open === true };
}

async function newToken(masterKey: GetMasterKey): Promise<string> {
  const key = await masterKey();
  try {
    return deriveConnectorTokenV2(key);
  } finally {
    key.fill(0);
  }
}

/** The recovery key's credential is asked first, so the vault is needed only once an account has moved past it. */
export async function connectorStanding(opts: AccessOptions): Promise<Standing> {
  const old = await ask(opts, deriveConnectorToken(opts.deviceSecret));
  if (old.known === null) return { kind: 'before', can_swap: false };
  if (old.known && old.role === 'full' && old.open) return { kind: 'before', can_swap: true };
  const mine = await ask(opts, await newToken(opts.masterKey));
  if (mine.known === true) return { kind: mine.open ? 'ready' : 'closed', old_open: mine.left_open };
  if (!old.known) return old.gone ? { kind: 'closed', old_open: false } : { kind: 'none' };
  return old.open ? { kind: 'moved' } : { kind: 'closed', old_open: false };
}

/** Which page to show: "Make your key safer", "Your online copy was moved or closed", or neither. */
export function keyPage(standing: Standing, sharing: boolean): 'safer' | 'moved' | null {
  if (standing.kind === 'moved' || standing.kind === 'closed') return 'moved';
  return standing.kind === 'before' && standing.can_swap && sharing ? 'safer' : null;
}

/**
 * True only when nothing shared is known to open without the password: this
 * server says so, no other copy is open, and none was left on another server.
 * The recovery key page keeps its stronger warning for everything else.
 */
export const keyNeedsPassword = (standing: Standing, server: string, record: HostedRecord): boolean =>
  standing.kind === 'ready' && !standing.old_open && isNorthKeeps({ service: 'cloud', url: server }) && !record.moved_from.some((s) => s.service === 'cloud');

/**
 * The bearer for one piece of work. `open: true` for a push or a connecting
 * code, which may start an online copy. Anything else gets null when there is none.
 */
export function connectorBearer(opts: AccessOptions & { open: true }): Promise<string>;
export function connectorBearer(opts: AccessOptions & { open?: boolean }): Promise<string | null>;
export async function connectorBearer(opts: AccessOptions & { open?: boolean }): Promise<string | null> {
  const standing = await connectorStanding(opts);
  switch (standing.kind) {
    case 'before':
      return deriveConnectorToken(opts.deviceSecret);
    case 'ready':
      return newToken(opts.masterKey);
    case 'none':
      return opts.open === true ? create(opts, false) : null;
    case 'moved':
      throw new ConnectorMovedError();
    case 'closed':
      throw new HostedDataDeletedError();
  }
}

async function create(opts: AccessOptions, confirmed: boolean): Promise<string> {
  const old = deriveConnectorToken(opts.deviceSecret);
  const bearer = await newToken(opts.masterKey);
  const reply = await send(opts.server, bearer, 'POST', '/create', { old, confirmed }, opts.entitlement);
  if (reply.status === 200) return bearer;
  // An app without this change opened the account in between.
  if (reply.status === 409 && reply.body.swap_instead === true) return old;
  if (reply.status === 409 && reply.body.deleted === true) throw new HostedDataDeletedError();
  if (reply.status === 403) throw new ConnectorMovedError();
  throw httpError(reply.status, 'account');
}

export type SwapResult = 'done' | 'moved' | 'closed' | 'not_needed';

/** "Make your key safer". Safe to repeat: a swap whose answer was lost says done the second time. */
export async function swapConnector(opts: AccessOptions): Promise<SwapResult> {
  const standing = await connectorStanding(opts);
  if (standing.kind === 'ready') return 'done';
  if (standing.kind === 'moved' || standing.kind === 'closed') return standing.kind;
  if (standing.kind === 'none' || !standing.can_swap) return 'not_needed';
  const reply = await send(opts.server, deriveConnectorToken(opts.deviceSecret), 'POST', '/swap', { new: await newToken(opts.masterKey) }, opts.entitlement);
  if (reply.status === 200) return 'done';
  if (reply.status === 409 && reply.body.moved_elsewhere === true) return 'moved';
  if (reply.status === 403 && reply.body.deleted === true) return 'closed';
  throw new Error(`Connector server returned HTTP ${reply.status} on making the key safer. Try again.`);
}

/**
 * A new online copy after the last one was moved or closed. The caller pushes
 * next. `old_open`: the copy left behind can still be closed from here.
 */
export async function startAgainConnector(opts: AccessOptions): Promise<{ bearer: string; old_open: boolean }> {
  const standing = await connectorStanding(opts);
  if (standing.kind === 'before') return { bearer: deriveConnectorToken(opts.deviceSecret), old_open: false };
  // Also the second try after the first one's answer was lost.
  if (standing.kind === 'ready') return { bearer: await newToken(opts.masterKey), old_open: standing.old_open };
  const oldOpen = standing.kind === 'moved' || (standing.kind === 'closed' && standing.old_open);
  return { bearer: await create(opts, true), old_open: oldOpen };
}

/**
 * Closes the copy left behind. After an ordinary swap the recovery key's
 * credential closes this vault's own copy, so the server is asked first.
 * False when there was none to close.
 */
export async function closeOldConnector(opts: AccessOptions): Promise<boolean> {
  const standing = await connectorStanding(opts);
  const left = standing.kind === 'moved' || ((standing.kind === 'ready' || standing.kind === 'closed') && standing.old_open);
  if (!left) return false;
  const res = await fetch(`${canonicalServer(opts.server)}/client/account?waiting=any`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${deriveConnectorToken(opts.deviceSecret)}` },
    redirect: 'error',
    signal: timeoutSignal(TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => ({}))) as { own_closed?: unknown };
  if (res.status === 200 || (res.status === 409 && body.own_closed === true)) return true;
  throw new Error(`Connector server returned HTTP ${res.status}. The old online copy is still open. Try again.`);
}
