import { thisDevicePhrase } from '@northkeep/core';
import { timeoutSignal } from './abort.js';
import { deriveConnectorToken, deriveSyncCreds, tokenHash } from './creds.js';

/**
 * Deleting hosted data (ADR 0107), shared by the phone and the Mac. Closes the
 * account on each service; each server erases it about an hour later.
 */

export type HostedService = 'cloud' | 'sync';
export interface HostedServer {
  service: HostedService;
  url: string;
}

/** NorthKeep's own two services are always closed, whatever address is saved now. */
export const NORTHKEEP_SERVERS: readonly HostedServer[] = [
  { service: 'cloud', url: 'https://northkeep-connector-server.vercel.app' },
  { service: 'sync', url: 'https://northkeep-sync-server.vercel.app' },
];
/** Other names that reach the same two services. */
const ALIASES: Record<string, string> = {
  'https://mcp.northkeep.ai': NORTHKEEP_SERVERS[0]!.url,
  'https://sync.northkeep.ai': NORTHKEEP_SERVERS[1]!.url,
};

export interface Waiting {
  entries: number;
  page_edits: number;
  answers: number;
  replaces: number;
}
export interface HostedStatus {
  state: 'open' | 'closing' | 'deleted';
  closed_at: string | null;
  deleted_at: string | null;
  /** Sync only. */
  brains_owned: number;
  /** Cloud Connect only. */
  waiting: Waiting;
}

export interface ClosedServer extends HostedServer {
  closed_at: string;
  deleted_at: string | null;
}
/** What this device remembers. Addresses and times only, never a secret. */
export interface HostedRecord {
  /** Servers this device was moved away from, which may still hold its data. */
  moved_from: HostedServer[];
  closed: ClosedServer[];
  /** Whose record this is: a short one-way mark of the vault's identity. */
  account?: string;
  /** Set until sync and sharing are fully off here, so a run cut short can finish. */
  turning_off?: boolean;
}

/** A record made under another identity says nothing about this one, so it starts again empty. */
export function recordFor(record: HostedRecord, deviceSecret: Buffer): HostedRecord {
  const account = tokenHash(`hosted-record ${deriveSyncCreds(deviceSecret).token}`).slice(0, 16);
  if (record.account === account) return record;
  if (record.account === undefined && record.closed.length === 0) return { ...record, account };
  return { moved_from: [], closed: [], account };
}

const TIMEOUT_MS = 30_000;

/** What every surface says when a server answers that the account was deleted. */
export function hostedDataDeletedMessage(): string {
  return `Your hosted data was deleted, so syncing has stopped. Everything on ${thisDevicePhrase()} is still here.`;
}

export class HostedDataDeletedError extends Error {
  constructor() {
    super(hostedDataDeletedMessage());
    this.name = 'HostedDataDeletedError';
  }
}

/** Throws if this refusal says the account was deleted. Any other refusal is the caller's to report. */
export async function throwIfDeleted(res: { status: number; json(): Promise<unknown> }): Promise<void> {
  if (res.status !== 403) return;
  const body = await res.json().catch(() => null);
  if (body !== null && typeof body === 'object' && (body as { deleted?: unknown }).deleted === true) throw new HostedDataDeletedError();
}

export const waitingTotal = (w: Waiting): number => w.entries + w.page_edits + w.answers + w.replaces;

/** One spelling per server, so two names for NorthKeep are never shown as two servers. */
export function canonicalServer(url: string): string {
  let plain = url.trim().replace(/\/+$/, '');
  try {
    const u = new URL(plain);
    plain = `${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, '');
  } catch {
    // Not a URL: compared as typed.
  }
  return ALIASES[plain] ?? plain;
}

export const sameServer = (a: HostedServer, b: HostedServer): boolean =>
  a.service === b.service && canonicalServer(a.url) === canonicalServer(b.url);

export const isNorthKeeps = (s: HostedServer): boolean => NORTHKEEP_SERVERS.some((n) => sameServer(n, s));

export function serverName(s: HostedServer): string {
  if (isNorthKeeps(s)) return s.service === 'cloud' ? 'NorthKeep Cloud Connect' : 'NorthKeep sync';
  const host = canonicalServer(s.url).replace(/^https?:\/\//, '');
  return s.service === 'cloud' ? `Cloud Connect on ${host}` : `Sync on ${host}`;
}

export function parseHostedRecord(raw: string | null): HostedRecord {
  const record: HostedRecord = { moved_from: [], closed: [] };
  let parsed: { moved_from?: unknown; closed?: unknown; account?: unknown; turning_off?: unknown };
  try {
    parsed = (JSON.parse(raw ?? 'null') ?? {}) as typeof parsed;
  } catch {
    return record;
  }
  if (typeof parsed.account === 'string') record.account = parsed.account;
  if (parsed.turning_off === true) record.turning_off = true;
  for (const s of serversIn(parsed.moved_from)) record.moved_from.push({ service: s.service, url: s.url });
  for (const s of serversIn(parsed.closed)) {
    const c = s as Partial<ClosedServer> & HostedServer;
    if (typeof c.closed_at !== 'string') continue;
    record.closed.push({ service: c.service, url: c.url, closed_at: c.closed_at, deleted_at: typeof c.deleted_at === 'string' ? c.deleted_at : null });
  }
  return record;
}

function serversIn(value: unknown): HostedServer[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (s): s is HostedServer => s !== null && typeof s === 'object' && (s.service === 'cloud' || s.service === 'sync') && typeof s.url === 'string',
  );
}

/** Call when a saved address changes. NorthKeep's own are always closed, so they need no remembering. */
export function rememberMove(record: HostedRecord, from: HostedServer, to: string | null): HostedRecord {
  if (isNorthKeeps(from) || (to !== null && sameServer(from, { service: from.service, url: to }))) return record;
  if (record.moved_from.some((s) => sameServer(s, from)) || record.closed.some((s) => sameServer(s, from))) return record;
  return { ...record, moved_from: [...record.moved_from, { service: from.service, url: canonicalServer(from.url) }] };
}

export const forgetServer = (record: HostedRecord, server: HostedServer): HostedRecord => ({
  ...record,
  moved_from: record.moved_from.filter((s) => !sameServer(s, server)),
});

/** What one tap closes: NorthKeep's two, then the saved servers when they are others. */
export function serversToClose(saved: { cloud: string | null; sync: string | null }): HostedServer[] {
  const out = [...NORTHKEEP_SERVERS];
  for (const service of ['cloud', 'sync'] as const) {
    const url = saved[service];
    if (url !== null && !isNorthKeeps({ service, url })) out.push({ service, url: canonicalServer(url) });
  }
  return out;
}

async function call(server: HostedServer, deviceSecret: Buffer, method: 'GET' | 'DELETE', query = ''): Promise<{ status: number; body: Record<string, unknown> }> {
  const token = server.service === 'cloud' ? deriveConnectorToken(deviceSecret) : deriveSyncCreds(deviceSecret).token;
  const path = server.service === 'cloud' ? '/client/account' : '/api/account';
  const res = await fetch(`${canonicalServer(server.url)}${path}${query}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: timeoutSignal(TIMEOUT_MS),
  });
  const body: unknown = await res.json().catch(() => null);
  return { status: res.status, body: body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {} };
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0);
const time = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);

function waitingIn(value: unknown): Waiting {
  const w = (value !== null && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  return { entries: count(w.entries), page_edits: count(w.page_edits), answers: count(w.answers), replaces: count(w.replaces) };
}

/** Null unless the server plainly said what state the account is in. */
function statusIn(body: Record<string, unknown>): HostedStatus | null {
  const closedAt = time(body.closed_at);
  const deletedAt = time(body.deleted_at);
  const ok =
    body.state === 'open' || (body.state === 'closing' && closedAt !== null) || (body.state === 'deleted' && closedAt !== null && deletedAt !== null);
  if (!ok) return null;
  return {
    state: body.state as HostedStatus['state'],
    closed_at: closedAt,
    deleted_at: deletedAt,
    brains_owned: count(body.brains_owned),
    waiting: waitingIn(body.waiting),
  };
}

/** Null when the server could not be asked, or does not offer deletion. */
export async function hostedStatus(server: HostedServer, deviceSecret: Buffer): Promise<HostedStatus | null> {
  try {
    const reply = await call(server, deviceSecret, 'GET');
    return reply.status === 200 ? statusIn(reply.body) : null;
  } catch {
    return null;
  }
}

export type CloseResult = HostedServer &
  (
    | { outcome: 'closed'; closed_at: string; deleted_at: string | null }
    /** More saves are waiting than the person was shown. Nothing was closed here. */
    | { outcome: 'waiting'; waiting: Waiting }
    | { outcome: 'failed'; reason: 'unreachable' | 'unsupported' | 'refused' }
  );

/**
 * Close each account in order. `shown` is the number of waiting saves the person
 * was shown for `countedAt`, or for every server without it; 'any' once asked
 * twice. A server that counts more stops the run before anything else closes.
 */
export async function closeHosted(opts: {
  servers: readonly HostedServer[];
  deviceSecret: Buffer;
  shown: number | 'any';
  countedAt?: HostedServer | null;
}): Promise<CloseResult[]> {
  const results: CloseResult[] = [];
  for (const server of opts.servers) {
    const counted = opts.shown === 'any' || opts.countedAt === undefined || (opts.countedAt !== null && sameServer(opts.countedAt, server));
    const result = await closeOne(server, opts.deviceSecret, counted ? opts.shown : 0);
    results.push({ ...server, ...result } as CloseResult);
    if (result.outcome === 'waiting') break;
  }
  return results;
}

type Outcome = CloseResult extends infer R ? (R extends HostedServer ? Omit<R, keyof HostedServer> : never) : never;

async function closeOne(server: HostedServer, deviceSecret: Buffer, shown: number | 'any'): Promise<Outcome> {
  let reply: Awaited<ReturnType<typeof call>>;
  try {
    reply = await call(server, deviceSecret, 'DELETE', server.service === 'cloud' ? `?waiting=${shown}` : '');
  } catch {
    return { outcome: 'failed', reason: 'unreachable' };
  }
  if (server.service === 'cloud' && reply.status === 409 && reply.body.waiting !== undefined) {
    return { outcome: 'waiting', waiting: waitingIn(reply.body.waiting) };
  }
  if (reply.status === 404 || reply.status === 405) return { outcome: 'failed', reason: 'unsupported' };
  const status = reply.status === 200 ? statusIn(reply.body) : null;
  if (status === null || status.state === 'open') return { outcome: 'failed', reason: 'refused' };
  return { outcome: 'closed', closed_at: status.closed_at!, deleted_at: status.deleted_at };
}

export function recordResults(record: HostedRecord, results: readonly CloseResult[]): HostedRecord {
  let next = record;
  for (const r of results) {
    if (r.outcome !== 'closed') continue;
    next = {
      ...next,
      moved_from: next.moved_from.filter((s) => !sameServer(s, r)),
      closed: [
        ...next.closed.filter((s) => !sameServer(s, r)),
        { service: r.service, url: canonicalServer(r.url), closed_at: r.closed_at, deleted_at: r.deleted_at },
      ],
    };
  }
  return next;
}

/** True once both of NorthKeep's services have confirmed, which is when the device turns sync and sharing off. */
export const hostedDone = (record: HostedRecord): boolean => NORTHKEEP_SERVERS.every((n) => record.closed.some((c) => sameServer(c, n)));

/** Ask every closed server how far it is. A server that says open belongs to an older vault, so it is dropped. */
export async function refreshClosed(record: HostedRecord, deviceSecret: Buffer): Promise<{ record: HostedRecord; unanswered: HostedServer[] }> {
  const unanswered: HostedServer[] = [];
  const closed: ClosedServer[] = [];
  const answers = await Promise.all(record.closed.map((s) => hostedStatus(s, deviceSecret)));
  record.closed.forEach((server, i) => {
    const status = answers[i]!;
    if (status === null) {
      unanswered.push(server);
      closed.push(server);
    } else if (status.state !== 'open') {
      closed.push({ ...server, closed_at: status.closed_at!, deleted_at: status.deleted_at });
    }
  });
  return { record: { ...record, closed }, unanswered };
}

export interface HostedPreview {
  servers: HostedServer[];
  /** Null when a server could not be asked. */
  brains_owned: number | null;
  waiting: Waiting | null;
}

/** What closing these servers would end, read before the person is asked. */
export async function previewClose(servers: readonly HostedServer[], deviceSecret: Buffer): Promise<HostedPreview> {
  const answers = await Promise.all(servers.map((s) => hostedStatus(s, deviceSecret)));
  let brains: number | null = 0;
  let waiting: Waiting | null = { entries: 0, page_edits: 0, answers: 0, replaces: 0 };
  servers.forEach((server, i) => {
    const status = answers[i]!;
    if (server.service === 'sync') brains = status === null || brains === null ? null : brains + status.brains_owned;
    else waiting = status === null || waiting === null ? null : addWaiting(waiting, status.waiting);
  });
  return { servers: [...servers], brains_owned: brains, waiting };
}

const addWaiting = (a: Waiting, b: Waiting): Waiting => ({
  entries: a.entries + b.entries,
  page_edits: a.page_edits + b.page_edits,
  answers: a.answers + b.answers,
  replaces: a.replaces + b.replaces,
});

// --- the words both screens show ---

const many = (n: number, one: string, more = `${one}s`): string => `${n} ${n === 1 ? one : more}`;

/** "2 memories and 1 page edit" */
export function waitingWords(w: Waiting): string {
  const parts = [
    ...(w.entries > 0 ? [many(w.entries, 'memory', 'memories')] : []),
    ...(w.page_edits > 0 ? [many(w.page_edits, 'page edit')] : []),
    ...(w.answers > 0 ? [many(w.answers, 'answer')] : []),
    ...(w.replaces > 0 ? [many(w.replaces, 'replacement')] : []),
  ];
  return parts.length < 2 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** How bringing in what AI apps saved went, just before the person is asked. */
export type TookIn = 'done' | 'lapsed' | 'failed';

export interface NoticeOptions {
  device: 'phone' | 'computer';
  tookIn: TookIn;
  /** The synced copy holds changes this device does not have. Null when it could not be checked. */
  behind: boolean | null;
  /** NorthKeep's services this device does not use now. Nothing is sent to them until the person confirms. */
  unasked?: readonly HostedServer[];
}

export interface DeletionNotice {
  goes: string[];
  stays: string[];
  /** Read before confirming. The ones that lose something come first. */
  warnings: string[];
  closes: string[];
}

export function deletionNotice(preview: HostedPreview, opts: NoticeOptions): DeletionNotice {
  const here = thisDevicePhrase();
  const warnings: string[] = [];
  const total = preview.waiting === null ? null : waitingTotal(preview.waiting);
  if (total === null) {
    warnings.push(`We could not check whether your AI apps saved anything that has not reached ${here}. Anything still waiting will be erased.`);
  } else if (total > 0) {
    warnings.push(
      `${waitingWords(preview.waiting!)} your AI apps saved ${total === 1 ? 'has' : 'have'} not reached ${here} and will be erased. ${keepHint(preview.waiting!, opts)}`.trim(),
    );
  }
  if (opts.behind === true) warnings.push(`The synced copy has changes that are not on ${here}. Sync first if you want to keep them.`);
  if (opts.behind === null) warnings.push(`We could not check whether ${here} has the newest copy of your vault.`);
  if (preview.brains_owned === null) {
    warnings.push('We could not check whether you own any shared brains. Any you own will end for every member.');
  } else if (preview.brains_owned > 0) {
    warnings.push(`You own ${many(preview.brains_owned, 'shared brain')}. ${preview.brains_owned === 1 ? 'It' : 'They'} will end for every member.`);
  }
  if (opts.unasked !== undefined && opts.unasked.length > 0) {
    const names = opts.unasked.map(serverName).join(' and ');
    const them = opts.unasked.length === 1 ? 'it' : 'them';
    warnings.push(
      `${here[0]!.toUpperCase()}${here.slice(1)} does not use ${names} now, so we have not asked ${them} anything. We close ${them} in case you used ${them} before.${opts.unasked.some((s) => s.service === 'sync') ? ' Any shared brains you own there will end for every member.' : ''}`,
    );
  }
  warnings.push(
    `If ${here} is your only device, it will hold the only copy of your vault.`,
    'Syncing stops on all your devices now. Our copy is erased in about an hour. The recovery history our database provider keeps lasts longer than that.',
    `This cannot be undone. This vault and the devices linked to it can never use hosted sync or Cloud Connect again${opts.device === 'computer' ? ', even with a new vault' : ''}.`,
    'This does not cancel a subscription.',
  );
  return {
    goes: ['The synced copy of your vault', 'Everything you share through Cloud Connect', 'The sign-ins of your connected AI apps'],
    stays: [`The vault on ${here}`, 'The vault on every other device you linked'],
    warnings,
    closes: preview.servers.map(serverName),
  };
}

/** The way to keep what is still waiting, if there is one. */
function keepHint(w: Waiting, opts: NoticeOptions): string {
  const them = waitingTotal(w) === 1 ? 'it' : 'them';
  if (opts.tookIn === 'lapsed') return `${them === 'it' ? 'It' : 'They'} can only be brought in with an active subscription.`;
  if (opts.device === 'computer') return `To keep ${them}, open Cloud, choose Sync now, and review ${them} first.`;
  if (w.page_edits + w.answers + w.replaces > 0) return `To keep ${them}, open NorthKeep on your computer first and choose Sync now.`;
  return `Bringing ${them} in did not work just now. Try again in a minute to keep ${them}.`;
}

/** One line per closed server, as the screen shows it afterwards. */
export function closedLine(server: ClosedServer, now: Date = new Date()): string {
  const started = new Date(server.closed_at);
  const day = (d: Date): string => d.toLocaleDateString(undefined, { day: 'numeric', month: 'long' });
  if (server.deleted_at !== null) return `Deleted on ${day(new Date(server.deleted_at))}`;
  const clock = started.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const when = started.toDateString() === now.toDateString() ? clock : `${day(started)}, ${clock}`;
  return `Deleting. Started ${when}, usually done within about an hour`;
}

export function failedLine(r: Extract<CloseResult, { outcome: 'failed' }>): string {
  switch (r.reason) {
    case 'unreachable': return 'Could not be reached. Nothing was deleted there.';
    case 'unsupported': return 'This server does not offer deletion. Ask whoever runs it.';
    case 'refused': return 'The server did not confirm it. Try again.';
  }
}
