import {
  NORTHKEEP_SERVERS,
  closeHosted,
  deletionNotice,
  forgetServer,
  hostedDone,
  previewClose,
  recordFor,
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
  type HostedService,
  type TookIn,
} from './hosted-account.js';

/** The steps of "Delete my hosted data" (ADR 0107 section 6). Each app supplies its storage and its vault. */
export interface DeletionPorts {
  device: 'phone' | 'computer';
  deviceSecret(): Promise<Buffer>;
  /** The addresses saved now. Null when none is. */
  saved(): Promise<{ cloud: string | null; sync: string | null }>;
  /** True when this device uses NorthKeep's Cloud Connect without a saved address. Decides who is asked, never what is turned off. */
  usesDefaultCloud?(): Promise<boolean>;
  loadRecord(): Promise<HostedRecord>;
  saveRecord(record: HostedRecord): Promise<void>;
  /** Bring in what AI apps added. Additions only: a change to something here still needs the person's review. */
  takeIn(): Promise<TookIn>;
  /** Does the synced copy hold changes this device lacks? Null when it cannot be checked. */
  behind(): Promise<boolean | null>;
  /** Forget these services' saved addresses, and for Cloud Connect unmark what was shared. False when it has to wait for the vault. */
  turnOff(services: readonly HostedService[]): Promise<boolean>;
}

export interface DeletionPrompt {
  notice: DeletionNotice;
  /** Sent with the close, so the server can tell when more has arrived since. */
  waiting: number;
}

type Saved = Awaited<ReturnType<DeletionPorts['saved']>>;
const SERVICES = ['cloud', 'sync'] as const;
const inUse = (saved: Saved): HostedServer[] => SERVICES.flatMap((service) => (saved[service] === null ? [] : [{ service, url: saved[service]! }]));
const includes = (list: readonly HostedServer[], s: HostedServer): boolean => list.some((x) => sameServer(x, s));

async function inUseNow(ports: DeletionPorts): Promise<Saved> {
  const saved = await ports.saved();
  const byDefault = saved.cloud === null && (await ports.usesDefaultCloud?.()) === true;
  return byDefault ? { ...saved, cloud: NORTHKEEP_SERVERS.find((s) => s.service === 'cloud')!.url } : saved;
}

/** Asks only the servers in use that are still open. The rest hear from this device after the person confirms. */
export async function prepareDeletion(ports: DeletionPorts): Promise<DeletionPrompt> {
  const secret = await ports.deviceSecret();
  const saved = await inUseNow(ports);
  const { closed } = recordFor(await ports.loadRecord(), secret);
  const open = serversToClose(saved).filter((s) => !includes(closed, s));
  const servers = open.filter((s) => includes(inUse(saved), s));
  let preview = await previewClose(servers, secret);
  let tookIn: TookIn = 'done';
  if (preview.waiting === null || waitingTotal(preview.waiting) > 0) {
    tookIn = await ports.takeIn();
    preview = await previewClose(servers, secret);
  }
  const behind = servers.some((s) => s.service === 'sync') ? await ports.behind() : false;
  const unasked = open.filter((s) => !servers.includes(s));
  const notice = deletionNotice({ ...preview, servers: open }, { device: ports.device, tookIn, behind, unasked });
  return { notice, waiting: preview.waiting === null ? 0 : waitingTotal(preview.waiting) };
}

export interface DeletionRun {
  results: CloseResult[];
  /** Both of NorthKeep's services confirmed, so sync and sharing are off here. */
  done: boolean;
}

export async function runDeletion(ports: DeletionPorts, shown: number | 'any'): Promise<DeletionRun> {
  const saved = await inUseNow(ports);
  const servers = serversToClose(saved);
  const secret = await ports.deviceSecret();
  const countedAt: HostedServer | null = saved.cloud === null ? null : { service: 'cloud', url: saved.cloud };
  const results = await closeHosted({ servers, deviceSecret: secret, shown, countedAt });
  const record = recordResults(recordFor(await ports.loadRecord(), secret), results);
  const done = hostedDone(record);
  // The record first: if this stops here, the next look at the progress turns the rest off.
  await ports.saveRecord(done ? { ...keepUnclosed(record, servers), turning_off: true } : record);
  if (done) await finishTurningOff(ports, SERVICES);
  return { results, done };
}

async function finishTurningOff(ports: DeletionPorts, services: readonly HostedService[]): Promise<void> {
  if (!(await ports.turnOff(services))) return;
  const { turning_off: wasOn, ...rest } = await ports.loadRecord();
  if (wasOn) await ports.saveRecord(rest);
}

/** A server in use that did not confirm goes on the list the person can come back to. */
function keepUnclosed(record: HostedRecord, servers: readonly HostedServer[]): HostedRecord {
  const left = servers.filter((s) => ![...record.closed, ...record.moved_from].some((k) => sameServer(k, s)));
  return left.length === 0 ? record : { ...record, moved_from: [...record.moved_from, ...left] };
}

/** One server from the remembered list, only when the person picks it. */
export async function deleteRemembered(ports: DeletionPorts, server: HostedServer, shown: number | 'any'): Promise<CloseResult> {
  const secret = await ports.deviceSecret();
  const [result] = await closeHosted({ servers: [server], deviceSecret: secret, shown });
  await ports.saveRecord(recordResults(recordFor(await ports.loadRecord(), secret), [result!]));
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
  if ((await ports.loadRecord()).closed.length === 0) return { done: false, closed: [], remembered: [] };
  const secret = await ports.deviceSecret();
  const before = recordFor(await ports.loadRecord(), secret);
  const { record: answers, unanswered } = await refreshClosed(before, secret);
  // A deletion may have finished while the servers were answering, so the answers go onto the record as it is now.
  const now = recordFor(await ports.loadRecord(), secret);
  const record: HostedRecord = {
    ...now,
    closed: now.closed.flatMap((c) => {
      if (!before.closed.some((b) => sameServer(b, c) && b.closed_at === c.closed_at)) return [c];
      return answers.closed.filter((a) => sameServer(a, c));
    }),
  };
  await ports.saveRecord(record);

  const done = hostedDone(record);
  const saved = await ports.saved();
  if (done) {
    const off = SERVICES.filter((service) => {
      const url = saved[service];
      if (url === null) return record.turning_off === true;
      const server = { service, url };
      // A server of the person's own, set after the deletion, is theirs to keep.
      return includes(record.closed, server) || (record.turning_off === true && includes(record.moved_from, server));
    });
    if (off.length > 0) await finishTurningOff(ports, off);
  }
  const left = inUse(await ports.saved());
  return {
    done,
    closed: record.closed.map((c) => ({ ...c, answered: !includes(unanswered, c) })),
    remembered: record.moved_from.filter((s) => !includes(left, s)),
  };
}
