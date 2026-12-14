import {
  closeHosted,
  deletionNotice,
  forgetServer,
  hostedDone,
  previewClose,
  recordResults,
  refreshClosed,
  sameServer,
  serversToClose,
  waitingTotal,
  type ClosedServer,
  type CloseResult,
  type DeletionNotice,
  type HostedRecord,
  type HostedServer,
  type TookIn,
} from './hosted-account.js';

/** The steps of "Delete my hosted data" (ADR 0107 section 6). Each app supplies its storage and its vault. */
export interface DeletionPorts {
  device: 'phone' | 'computer';
  deviceSecret(): Promise<Buffer>;
  /** The addresses in use now. Null when that service is not set up. */
  saved(): Promise<{ cloud: string | null; sync: string | null }>;
  loadRecord(): Promise<HostedRecord>;
  saveRecord(record: HostedRecord): Promise<void>;
  /** Bring in what AI apps added. Additions only: a change to something here still needs the person's review. */
  takeIn(): Promise<TookIn>;
  /** Does the synced copy hold changes this device lacks? Null when it cannot be checked. */
  behind(): Promise<boolean | null>;
  /** Forget the saved addresses and unmark what was shared, so nothing here contacts a server again. */
  turnOff(): Promise<void>;
}

export interface DeletionPrompt {
  notice: DeletionNotice;
  /** Sent with the close, so the server can tell when more has arrived since. */
  waiting: number;
}

export async function prepareDeletion(ports: DeletionPorts): Promise<DeletionPrompt> {
  const secret = await ports.deviceSecret();
  const servers = serversToClose(await ports.saved());
  let preview = await previewClose(servers, secret);
  let tookIn: TookIn = 'done';
  if (preview.waiting === null || waitingTotal(preview.waiting) > 0) {
    tookIn = await ports.takeIn();
    preview = await previewClose(servers, secret);
  }
  const notice = deletionNotice(preview, { device: ports.device, tookIn, behind: await ports.behind() });
  return { notice, waiting: preview.waiting === null ? 0 : waitingTotal(preview.waiting) };
}

export interface DeletionRun {
  results: CloseResult[];
  /** Both of NorthKeep's services confirmed, so sync and sharing are off here. */
  done: boolean;
}

export async function runDeletion(ports: DeletionPorts, shown: number | 'any'): Promise<DeletionRun> {
  const saved = await ports.saved();
  const servers = serversToClose(saved);
  const results = await closeHosted({ servers, deviceSecret: await ports.deviceSecret(), shown });
  let record = recordResults(await ports.loadRecord(), results);
  const done = hostedDone(record);
  if (done) record = keepUnclosed(record, servers);
  // The record first: if this stops here, the next look at the progress turns the rest off.
  await ports.saveRecord(record);
  if (done) await ports.turnOff();
  return { results, done };
}

/** A server in use that did not confirm goes on the list the person can come back to. */
function keepUnclosed(record: HostedRecord, servers: readonly HostedServer[]): HostedRecord {
  const left = servers.filter((s) => ![...record.closed, ...record.moved_from].some((k) => sameServer(k, s)));
  return left.length === 0 ? record : { ...record, moved_from: [...record.moved_from, ...left] };
}

/** One server from the remembered list, only when the person picks it. */
export async function deleteRemembered(ports: DeletionPorts, server: HostedServer, shown: number | 'any'): Promise<CloseResult> {
  const [result] = await closeHosted({ servers: [server], deviceSecret: await ports.deviceSecret(), shown });
  await ports.saveRecord(recordResults(await ports.loadRecord(), [result!]));
  return result!;
}

export async function removeRemembered(ports: DeletionPorts, server: HostedServer): Promise<void> {
  await ports.saveRecord(forgetServer(await ports.loadRecord(), server));
}

export interface DeletionProgress {
  done: boolean;
  closed: Array<ClosedServer & { answered: boolean }>;
  /** Servers used before, offered once both of NorthKeep's are closed. */
  remembered: HostedServer[];
}

/** Asks every closed server how far it is. Nothing is sent when nothing was closed. */
export async function deletionProgress(ports: DeletionPorts): Promise<DeletionProgress> {
  const before = await ports.loadRecord();
  const saved = await ports.saved();
  const inUse: HostedServer[] = (['cloud', 'sync'] as const).flatMap((service) => (saved[service] === null ? [] : [{ service, url: saved[service]! }]));
  const remembered = (record: HostedRecord): HostedServer[] => record.moved_from.filter((s) => !inUse.some((u) => sameServer(u, s)));
  if (before.closed.length === 0) return { done: false, closed: [], remembered: remembered(before) };
  const { record, unanswered } = await refreshClosed(before, await ports.deviceSecret());
  await ports.saveRecord(record);
  const done = hostedDone(record);
  if (done && inUse.some((u) => record.closed.some((c) => sameServer(c, u)))) await ports.turnOff();
  return {
    done,
    closed: record.closed.map((c) => ({ ...c, answered: !unanswered.some((u) => sameServer(u, c)) })),
    remembered: remembered(record),
  };
}
