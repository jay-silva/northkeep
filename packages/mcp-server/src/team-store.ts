/**
 * The team message file (ADR 0113): one SQLite file per vault, beside the notes
 * file and never synced. Who is on a team, the handoff switch and Pause live in
 * one sealed record per project. Plain columns hold ids, app, times, counts and
 * wake state, so any server can see that a wake is due without the vault key.
 */
import crypto, { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  NO_WAKE,
  TEAM_BEAT_STALE_MS,
  TEAM_DAILY_LIMIT,
  TEAM_EXPIRED_KEEP_MS,
  TEAM_INBOX_LIMIT,
  TEAM_MESSAGE_MS,
  TEAM_REQUEST_LIMIT,
  TEAM_REQUEST_MS,
  TEAM_TO_ALL,
  TEAM_USAGE_MS,
  TeamError,
  Vault,
  keyCheckMatches,
  memberReach,
  northkeepHome,
  openTeamRow,
  sealKeyCheck,
  sealTeamRow,
  teamBody,
  teamName,
  teamNameKey,
  tellSenderDue,
  wakeAnswered,
  wakeDue,
  type MemberReach,
  type TeamApp,
  type TeamMember,
  type TeamMessage,
  type TeamPolicy,
  type TeamRecord,
  type TeamRequest,
  type TeamSwitches,
  type WakeRow,
} from '@northkeep/core';
import { openSqliteFile, type SqliteFile } from '@northkeep/platform-node';
import { keychainTeamStamps, type TeamStamps } from './team-stamps.js';

/** The vault's identity without its key, under a label of its own. Null when the header cannot be read. */
export function teamFingerprint(vaultPath: string): string | null {
  try {
    const { salt } = Vault.readHeader(vaultPath);
    return crypto.createHash('sha256').update('northkeep-team-vault\0').update(salt).digest('hex').slice(0, 32);
  } catch {
    return null;
  }
}

export function teamFilePath(vaultPath: string): string | null {
  const fp = teamFingerprint(vaultPath);
  return fp === null ? null : path.join(northkeepHome(), `team-${fp}.db`);
}

export function defaultTeamStamps(vaultPath: string): TeamStamps {
  return keychainTeamStamps(teamFingerprint(vaultPath) ?? '');
}

export interface TeamChat {
  app: TeamApp;
  chat_id: string;
}

export interface PendingRequest extends TeamRequest {
  id: string;
  asked_at: number;
  /** The member whose name and unread messages this chat would take over. */
  takes_over: string | null;
}

export interface SendRequest {
  to?: string;
  body: string;
  reply_to?: string;
  handoff?: boolean;
  client_id?: string;
}

export interface Recipient {
  id: string;
  name: string;
  app: TeamApp;
}

export type SentState = 'read' | 'unread' | 'closed' | 'unreachable' | 'withheld' | 'expired';

export interface StoredTeamMessage extends TeamMessage {
  id: string;
  created_at: number;
}

export interface InboxItem {
  message: StoredTeamMessage;
  opened_at: number | null;
  read_at: number | null;
}

export interface SentItem {
  message: StoredTeamMessage;
  states: Array<{ name: string; state: SentState }>;
}

interface DeliveryRow {
  message_id: string;
  member_id: string;
  project: string;
  notice: number;
  created_at: number;
  listed_at: number | null;
  opened_at: number | null;
  read_at: number | null;
  withheld_at: number | null;
  expired_at: number | null;
  told_at: number | null;
  parts: number;
  expires_at: number;
}

interface MessageRow {
  id: string;
  project: string;
  seq: number;
  created_at: number;
  client_id: string;
  blob: Buffer;
}

interface WakeTableRow extends WakeRow {
  member_id: string;
  project: string;
  app: TeamApp;
}

export interface DueMember {
  member_id: string;
  project: string;
  app: TeamApp;
}

export class TeamKeyMismatchError extends Error {
  constructor() {
    super('The team message file was written under a different key.');
    this.name = 'TeamKeyMismatchError';
  }
}

/** The switches' own row and Keychain entry. No project can have this name. */
export const ALL_TEAMS = '_all';
interface SwitchRecord extends TeamSwitches { v: 1; stamp: string }

const CLOCK_SLACK_MS = 5 * 60_000;
const LOOK_NOTE_MS = 10 * 60_000;
const CODEX_SLOW_MS = 2 * 60_000;
const LOOK_GAP_MS = 60 * 60_000;
const OPEN_DELIVERY = 'read_at IS NULL AND expired_at IS NULL';
/** A long message someone began and did not finish still counts. */
const UNOPENED = `${OPEN_DELIVERY} AND withheld_at IS NULL`;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS policy (project TEXT PRIMARY KEY, changed_at INTEGER NOT NULL, blob BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, project TEXT NOT NULL, asked_at INTEGER NOT NULL, blob BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS wakes (
    member_id TEXT PRIMARY KEY, project TEXT NOT NULL, app TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'none',
    sent_at INTEGER NOT NULL DEFAULT 0, answered_at INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0,
    fails INTEGER NOT NULL DEFAULT 0, failed_since INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, project TEXT NOT NULL,
    created_at INTEGER NOT NULL, client_id TEXT NOT NULL, blob BLOB NOT NULL, UNIQUE (project, client_id)
  );
  CREATE TABLE IF NOT EXISTS deliveries (
    message_id TEXT NOT NULL, member_id TEXT NOT NULL, project TEXT NOT NULL, notice INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, listed_at INTEGER, opened_at INTEGER, read_at INTEGER, withheld_at INTEGER,
    expired_at INTEGER, told_at INTEGER, parts INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL, PRIMARY KEY (message_id, member_id)
  );
  CREATE INDEX IF NOT EXISTS deliveries_member ON deliveries (member_id, read_at);
  CREATE TABLE IF NOT EXISTS usage (project TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS usage_project ON usage (project, at);
  CREATE TABLE IF NOT EXISTS presence (member_id TEXT NOT NULL, server_id TEXT NOT NULL, beat_at INTEGER NOT NULL, PRIMARY KEY (member_id, server_id));
`;

/** What can be seen and done without the vault key. */
class TeamPlain {
  constructor(protected readonly db: SqliteFile) {}

  close(): void {
    this.db.close();
  }

  protected inTx = false;

  protected tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    this.inTx = true;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* SQLite already rolled back. */ }
      throw err;
    } finally {
      this.inTx = false;
    }
  }

  protected wake(memberId: string): WakeRow {
    return (this.db.prepare('SELECT * FROM wakes WHERE member_id = ?').get(memberId) as WakeRow | undefined) ?? { ...NO_WAKE };
  }

  protected unopened(memberId: string): Array<{ created_at: number; listed_at: number | null }> {
    return this.db.prepare(`SELECT created_at, listed_at FROM deliveries WHERE member_id = ? AND ${UNOPENED}`).all(memberId) as Array<{ created_at: number; listed_at: number | null }>;
  }

  protected lastBeat(memberId: string): number | null {
    return (this.db.prepare('SELECT MAX(beat_at) AS at FROM presence WHERE member_id = ?').get(memberId) as { at: number | null }).at;
  }

  /** Times written while the clock was ahead would keep a chat asleep, or wake it over and over, until they came round. */
  private healClock(now: number): void {
    const ahead = now + CLOCK_SLACK_MS;
    const found = this.db.prepare(`SELECT EXISTS (SELECT 1 FROM deliveries WHERE MAX(created_at, COALESCE(listed_at, 0), COALESCE(told_at, 0), COALESCE(read_at, 0)) > ?)
      OR EXISTS (SELECT 1 FROM wakes WHERE MAX(sent_at, answered_at, failed_since) > ?)
      OR EXISTS (SELECT 1 FROM presence WHERE beat_at > ?) OR EXISTS (SELECT 1 FROM usage WHERE at > ?) AS found`).get(ahead, ahead, ahead, ahead) as { found: number };
    if (found.found === 0) return;
    this.tx(() => {
      this.db.prepare('UPDATE deliveries SET created_at = MIN(created_at, ?), listed_at = MIN(listed_at, ?), told_at = MIN(told_at, ?), read_at = MIN(read_at, ?)').run(now, now, now, now);
      this.db.prepare('UPDATE wakes SET sent_at = CASE WHEN sent_at > ? THEN 0 ELSE sent_at END, answered_at = MIN(answered_at, ?), failed_since = MIN(failed_since, ?)').run(ahead, now, now);
      this.db.prepare('UPDATE messages SET created_at = MIN(created_at, ?)').run(now);
      this.db.prepare('UPDATE usage SET at = MIN(at, ?)').run(now);
      this.db.prepare('DELETE FROM presence WHERE beat_at > ?').run(ahead);
    });
  }

  /**
   * Time nobody was looking does not count toward a message's 7 days: the Mac
   * was off, or its clock was wrong and has been put right.
   */
  private holdExpiry(now: number): void {
    const lastLook = () => (this.db.prepare("SELECT v FROM meta WHERE k = 'looked_at'").get() as { v: number } | undefined)?.v;
    const last = lastLook();
    if (last !== undefined && Math.abs(now - last) < LOOK_NOTE_MS) return;
    this.tx(() => {
      const gap = now - (lastLook() ?? now);
      if (gap > LOOK_GAP_MS) this.db.prepare(`UPDATE deliveries SET expires_at = expires_at + ? WHERE ${OPEN_DELIVERY}`).run(gap);
      this.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('looked_at', ?)").run(now);
    });
  }

  due(now: number, apps: ReadonlySet<TeamApp>): DueMember[] {
    this.holdExpiry(now);
    this.healClock(now);
    const rows = this.db.prepare(`SELECT * FROM wakes w WHERE EXISTS (SELECT 1 FROM deliveries d WHERE d.member_id = w.member_id AND ${UNOPENED.replace(/(\w+_at)/g, 'd.$1')})`).all() as WakeTableRow[];
    return rows
      .filter((row) => apps.has(row.app) && wakeDue(row.app, row, this.unopened(row.member_id), now) !== null)
      .map(({ member_id, project, app }) => ({ member_id, project, app }));
  }

  /** Projects where a sender should be told, or a message has expired. */
  untold(now: number): string[] {
    const rows = this.db.prepare(`SELECT d.member_id, d.project, d.created_at, w.app FROM deliveries d JOIN wakes w ON w.member_id = d.member_id
      WHERE d.told_at IS NULL AND d.notice = 0 AND d.read_at IS NULL AND d.expired_at IS NULL`).all() as Array<{ member_id: string; project: string; created_at: number; app: TeamApp }>;
    const out = new Set<string>();
    for (const row of rows) {
      if (!out.has(row.project) && tellSenderDue(row.app, row.created_at, this.wake(row.member_id), this.lastBeat(row.member_id), now)) out.add(row.project);
    }
    const old = this.db.prepare(`SELECT DISTINCT project FROM deliveries WHERE ${OPEN_DELIVERY} AND expires_at <= ?`).all(now) as Array<{ project: string }>;
    for (const { project } of old) out.add(project);
    return [...out];
  }

  beat(memberId: string, serverId: string, now: number): void {
    this.db.prepare('INSERT INTO presence (member_id, server_id, beat_at) VALUES (?, ?, ?) ON CONFLICT (member_id, server_id) DO UPDATE SET beat_at = excluded.beat_at').run(memberId, serverId, now);
  }

  endBeats(serverId: string): void {
    this.db.prepare('DELETE FROM presence WHERE server_id = ?').run(serverId);
  }

  /** Project to a mark that changes whenever its team record or the switches do. */
  policyChanges(): Map<string, string> {
    const rows = this.db.prepare('SELECT project, changed_at FROM policy').all() as Array<{ project: string; changed_at: number }>;
    const all = rows.find((r) => r.project === ALL_TEAMS)?.changed_at ?? 0;
    return new Map(rows.filter((r) => r.project !== ALL_TEAMS).map((r) => [r.project, `${r.changed_at}.${all}`]));
  }

  protected clearRows(project: string, options: { requests: boolean }): void {
    for (const table of ['policy', 'wakes', 'messages', 'deliveries', ...(options.requests ? ['requests'] : [])]) {
      if (table === 'wakes') this.db.prepare('DELETE FROM presence WHERE member_id IN (SELECT member_id FROM wakes WHERE project = ?)').run(project);
      this.db.prepare(`DELETE FROM ${table} WHERE project = ?`).run(project);
    }
  }

  /** The stamp goes first: without it, nothing left behind is a team. */
  forgetWith(project: string, stamps: TeamStamps): void {
    stamps.delete(project);
    this.tx(() => this.clearRows(project, { requests: true }));
  }

  /** Counts anything a waiting chat would want to look for. */
  waiting(memberId: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM deliveries WHERE member_id = ? AND ${UNOPENED} AND listed_at IS NULL`).get(memberId) as { n: number }).n;
  }
}

/** Null when there is no file yet or it has no team tables. Never creates one. */
export function openTeamPlain(filePath: string): TeamPlain | null {
  if (!fs.existsSync(filePath)) return null;
  let db: SqliteFile;
  try {
    db = openSqliteFile(filePath);
  } catch {
    return null;
  }
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'presence'").get() !== undefined) return new TeamPlain(db);
  } catch {
    // Unreadable: the same as no file for a caller without the key.
  }
  db.close();
  return null;
}
export type { TeamPlain };

/** The file itself is not a database any more, as opposed to busy or locked. */
export function isDamaged(err: unknown): boolean {
  const code = String((err as { code?: unknown } | null)?.code ?? '');
  return code === 'SQLITE_NOTADB' || code.startsWith('SQLITE_CORRUPT');
}

export class TeamFile extends TeamPlain {
  private constructor(db: SqliteFile, private readonly key: Buffer, private readonly stamps: TeamStamps, readonly reset: boolean) {
    super(db);
  }

  /**
   * The caller keeps ownership of `key`. `proven` says the key opened the vault
   * just now; only then may a file written under another key be emptied.
   */
  static open(filePath: string, key: Buffer, stamps: TeamStamps, options: { proven: boolean }): TeamFile {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    try {
      return TeamFile.openOnce(filePath, key, stamps, options);
    } catch (err) {
      if (!options.proven || !isDamaged(err)) throw err;
      fs.renameSync(filePath, `${filePath}.damaged-${Date.now()}`);
      for (const side of ['-wal', '-shm']) fs.rmSync(`${filePath}${side}`, { force: true });
      return TeamFile.openOnce(filePath, key, stamps, options);
    }
  }

  private static openOnce(filePath: string, key: Buffer, stamps: TeamStamps, options: { proven: boolean }): TeamFile {
    const db = openSqliteFile(filePath);
    try {
      db.exec(SCHEMA);
      let reset = false;
      db.exec('BEGIN IMMEDIATE');
      try {
        const check = db.prepare('SELECT v FROM meta WHERE k = ?').get('key_check') as { v: Buffer } | undefined;
        if (check === undefined || !keyCheckMatches(check.v, key)) {
          if (!options.proven) throw new TeamKeyMismatchError();
          reset = check !== undefined;
          db.exec('DELETE FROM policy; DELETE FROM requests; DELETE FROM wakes; DELETE FROM messages; DELETE FROM deliveries; DELETE FROM presence;');
          db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run('key_check', sealKeyCheck(key));
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return new TeamFile(db, key, stamps, reset);
    } catch (err) {
      db.close();
      throw err;
    }
  }

  private readonly unsettled = new Set<string>();
  private confirmed = true;

  /** False when the last change made here may not be the one that stayed. */
  get settled(): boolean {
    return this.confirmed && this.unsettled.size === 0;
  }

  /**
   * Ends this change. True only when its own record is the stored one and the
   * only one accepted. If an outside program put an older record back, that
   * record is refused, and the user has to set the team up again.
   */
  private finish(project: string, before: readonly string[], mine: string): boolean {
    try {
      return this.tx(() => {
        const stored = this.readRecord(project)?.stamp;
        const current = this.stamps.get(project);
        // A stamp from neither side of this change is a newer change, and an empty list a deleted team.
        const newer = current.length === 0 || current.some((stamp) => stamp !== mine && !before.includes(stamp));
        if (newer) return false;
        this.stamps.set(project, [mine]);
        this.unsettled.delete(project);
        return stored === mine;
      });
    } catch {
      return false;
    }
  }

  /** Tidies up after a change that never finished: only the stored record's stamp stays current. */
  private settle(project: string): void {
    try {
      this.tx(() => {
        const record = this.readRecord(project);
        if (record !== null && this.unsettled.has(project)) this.stamps.set(project, [record.stamp]);
      });
      this.unsettled.delete(project);
    } catch {
      // Both stamps still match their own record; the next read tries again.
    }
  }

  private readRecord<R extends { v: 1; stamp: string } = TeamRecord>(project: string): R | null {
    const row = this.db.prepare('SELECT blob FROM policy WHERE project = ?').get(project) as { blob: Buffer } | undefined;
    if (row === undefined) return null;
    const record = openTeamRow<R>(row.blob, 'policy', project, project, this.key);
    if (record === null) return null;
    const stamps = this.stamps.get(project);
    if (stamps.length > 1) this.unsettled.add(project);
    else this.unsettled.delete(project);
    return stamps.includes(record.stamp) ? record : null;
  }

  private hasRecord(project: string): boolean {
    return this.db.prepare('SELECT 1 FROM policy WHERE project = ?').get(project) !== undefined;
  }

  /**
   * The team, or null for none. A change holds the write lock from the Keychain
   * write to the record write, so a mismatch seen under that lock is real.
   */
  private record(project: string): TeamRecord | null {
    const record = this.readRecord(project);
    if (this.inTx || !this.hasRecord(project)) return record;
    if (record !== null) {
      if (this.unsettled.has(project)) this.settle(project);
      return record;
    }
    return this.tx(() => this.readRecord(project));
  }

  /** The project's chats under the switches, or null for no team. */
  policy(project: string): TeamPolicy | null {
    const record = this.record(project);
    return record === null ? null : { members: record.members, ...this.switches() };
  }

  /** Never set: off and running. Set, and the record is gone or an old one is back: off and paused, until the user resumes. */
  private readSwitches(): { found: boolean; value: TeamSwitches } {
    const record = this.readRecord<SwitchRecord>(ALL_TEAMS);
    if (record !== null) return { found: true, value: { handoffs: record.handoffs, paused: record.paused } };
    const lost = this.hasRecord(ALL_TEAMS) || this.stamps.get(ALL_TEAMS).length > 0;
    return { found: !lost, value: { handoffs: false, paused: lost } };
  }

  switches(): TeamSwitches {
    const read = this.readSwitches();
    if (this.inTx) return read.value;
    if (this.unsettled.has(ALL_TEAMS)) this.settle(ALL_TEAMS);
    return read.found ? read.value : this.tx(() => this.readSwitches()).value;
  }

  /** True when a record exists but is not the current one. */
  mustSetUpAgain(project: string): boolean {
    return this.hasRecord(project) && this.record(project) === null;
  }

  private readonly anchors = new Map<string, string>();

  private anchor(project: string): string {
    const anchor = this.anchors.get(project);
    if (anchor === undefined) throw new Error('forProject was not called.');
    return anchor;
  }

  /** Call before using a team: clears one left by an earlier project of this name. */
  forProject(project: string, lineage: readonly string[]): void {
    const oldest = lineage.at(-1);
    if (oldest === undefined) throw new TeamError('no_team', 'This project has no document, so it has no team.');
    this.anchors.set(project, oldest);
    const stale = (table: 'policy' | 'requests', id: string): string[] => (this.db.prepare(`SELECT ${id} AS id, blob FROM ${table} WHERE project = ?`).all(project) as Array<{ id: string; blob: Buffer }>)
      .filter((row) => {
        const opened = openTeamRow<TeamRecord | TeamRequest>(row.blob, table, row.id, project, this.key);
        return opened !== null && !lineage.includes(opened.anchor);
      }).map((row) => row.id);
    if (stale('policy', 'project').length > 0) this.forget(project);
    else for (const id of stale('requests', 'id')) this.decline(project, id);
  }

  /** The Keychain drops the old stamp next, so a power cut must not lose the new record. Too slow for every write. */
  private onDisk<T>(fn: () => T): T {
    this.db.pragma('synchronous = FULL');
    this.db.pragma('fullfsync = ON');
    try {
      return fn();
    } finally {
      this.db.pragma('fullfsync = OFF');
      this.db.pragma('synchronous = NORMAL');
    }
  }

  /**
   * The only way a team record changes. The write lock is held from the read to
   * the write. The Keychain first allows both the old and the new stamp, then
   * the record changes, then only the new one stays. Whichever step fails, the
   * stored record still matches and the team is as it was before or after.
   */
  private change<R extends { v: 1; stamp: string }>(project: string, now: number, blank: () => R, fn: (record: R) => void): R {
    if (!this.stamps.available) throw new TeamError('no_team', 'Teams need the macOS Keychain, which is not available here.');
    let before: string[] = [];
    let mine = '';
    const done = this.onDisk(() => this.tx(() => {
      const stored = this.readRecord<R>(project);
      before = stored === null ? [] : [stored.stamp];
      const record = stored ?? blank();
      fn(record);
      record.stamp = mine = randomBytes(16).toString('hex');
      this.stamps.set(project, [...before, record.stamp]);
      const changedAt = (this.db.prepare('SELECT changed_at FROM policy WHERE project = ?').get(project) as { changed_at: number } | undefined)?.changed_at ?? 0;
      this.db.prepare('INSERT OR REPLACE INTO policy (project, changed_at, blob) VALUES (?, ?, ?)')
        .run(project, Math.max(now, changedAt + 1), sealTeamRow(record, 'policy', project, project, this.key));
      return record;
    }));
    this.confirmed = this.finish(project, before, mine);
    return done;
  }

  private readonly noTeam = (): never => {
    throw new TeamError('no_team', 'This project has no team yet. The user lets chats in from NorthKeep on this Mac.');
  };

  private changeSwitches(now: number, fn: (switches: SwitchRecord) => void): TeamSwitches {
    const { handoffs, paused } = this.change<SwitchRecord>(ALL_TEAMS, now, () => ({ v: 1, stamp: '', ...this.readSwitches().value }), fn);
    return { handoffs, paused };
  }

  member(project: string, chat: TeamChat): { policy: TeamPolicy; member: TeamMember } | null {
    const policy = this.policy(project);
    const member = policy?.members.find((m) => m.app === chat.app && m.chat_id === chat.chat_id);
    return policy !== null && member !== undefined ? { policy, member } : null;
  }

  requireMember(project: string, chat: TeamChat): { policy: TeamPolicy; member: TeamMember } {
    const found = this.member(project, chat);
    if (found !== null) return found;
    const asking = this.requests(project, Date.now()).some((r) => r.app === chat.app && r.chat_id === chat.chat_id);
    throw new TeamError('not_a_member', asking
      ? 'This chat has asked to join and is waiting for the user to let it in, on the Messages page in NorthKeep on this Mac.'
      : 'This chat is not on this project\'s team. If the user wants it to be, call team_join.');
  }

  /** One project for a screen, with a single Keychain read. The switches are read apart, once for all. */
  look(project: string, now: number): { members: TeamMember[] | null; requests: PendingRequest[]; set_up_again: boolean } {
    const members = this.record(project)?.members ?? null;
    return { members, requests: this.pending(project, now, () => members ?? []), set_up_again: members === null && this.hasRecord(project) };
  }

  requests(project: string, now: number): PendingRequest[] {
    return this.pending(project, now, () => this.record(project)?.members ?? []);
  }

  private pending(project: string, now: number, team: () => TeamMember[]): PendingRequest[] {
    const rows = this.db.prepare('SELECT * FROM requests WHERE project = ? AND asked_at > ? ORDER BY asked_at, rowid').all(project, now - TEAM_REQUEST_MS) as Array<{ id: string; asked_at: number; blob: Buffer }>;
    const members = rows.length === 0 ? [] : team();
    return rows.flatMap((row) => {
      const request = openTeamRow<TeamRequest>(row.blob, 'requests', row.id, project, this.key);
      if (request === null) return [];
      const holder = members.find((m) => teamNameKey(m.name) === teamNameKey(request.name));
      return [{ ...request, id: row.id, asked_at: row.asked_at, takes_over: holder?.id ?? null }];
    });
  }

  join(project: string, chat: TeamChat, rawName: string, now: number): { state: 'joined' | 'asking'; name: string } {
    if (!this.stamps.available) throw new TeamError('no_team', 'Teams need the macOS Keychain, which is not available here.');
    const name = teamName(rawName);
    const members = this.record(project)?.members ?? [];
    return this.tx(() => {
      const mine = members.find((m) => m.app === chat.app && m.chat_id === chat.chat_id);
      if (mine !== undefined) {
        if (teamNameKey(mine.name) === teamNameKey(name)) return { state: 'joined', name: mine.name };
        throw new TeamError('invalid_request', `This chat is already on the team as ${mine.name}. To change its name, leave and ask again.`);
      }
      this.db.prepare('DELETE FROM requests WHERE asked_at <= ?').run(now - TEAM_REQUEST_MS);
      const pending = this.requests(project, now);
      const same = pending.find((r) => r.app === chat.app && r.chat_id === chat.chat_id);
      if (same !== undefined && same.name === name) return { state: 'asking', name };
      const holder = members.find((m) => teamNameKey(m.name) === teamNameKey(name));
      const reserved = pending.some((r) => r !== same && teamNameKey(r.name) === teamNameKey(name));
      if (reserved || (holder !== undefined && !(holder.app === 'claude-code' && chat.app === 'claude-code'))) {
        throw new TeamError('name_taken', `Another chat already uses the name ${name}. Ask the user for a different one.`);
      }
      if (same !== undefined) this.db.prepare('DELETE FROM requests WHERE id = ?').run(same.id);
      else if (pending.length >= TEAM_REQUEST_LIMIT) throw new TeamError('too_many_requests', 'Too many chats are already waiting for the user on this project.');
      const id = randomUUID();
      const request: TeamRequest = { v: 1, app: chat.app, chat_id: chat.chat_id, name, anchor: this.anchor(project) };
      this.db.prepare('INSERT INTO requests (id, project, asked_at, blob) VALUES (?, ?, ?, ?)').run(id, project, now, sealTeamRow(request, 'requests', id, project, this.key));
      return { state: 'asking', name };
    });
  }

  /** The user's yes. Covers exactly the request ids shown on screen; the caller has checked the passphrase. */
  letIn(project: string, requestIds: readonly string[], now: number): TeamRecord {
    const blank = (): TeamRecord => {
      const anchor = this.anchor(project);
      this.clearRows(project, { requests: false });
      return { v: 1, stamp: '', anchor, members: [] };
    };
    return this.change(project, now, blank, (policy) => {
      for (const id of new Set(requestIds)) {
        const row = this.db.prepare('SELECT * FROM requests WHERE id = ? AND project = ? AND asked_at > ?').get(id, project, now - TEAM_REQUEST_MS) as { blob: Buffer } | undefined;
        const request = row === undefined ? null : openTeamRow<TeamRequest>(row.blob, 'requests', id, project, this.key);
        if (request === null) throw new TeamError('invalid_request', 'One of these chats is no longer asking to join. Nothing was changed; check the list and try again.');
        const holder = policy.members.find((m) => teamNameKey(m.name) === teamNameKey(request.name));
        if (holder !== undefined) {
          if (holder.app !== 'claude-code' || request.app !== 'claude-code') throw new TeamError('name_taken', `Another chat already uses the name ${request.name}.`);
          holder.chat_id = request.chat_id;
          this.db.prepare('DELETE FROM presence WHERE member_id = ?').run(holder.id);
          this.startOver(holder.id);
        } else {
          const member: TeamMember = { id: randomUUID(), app: request.app, chat_id: request.chat_id, name: request.name };
          policy.members.push(member);
          this.db.prepare('INSERT INTO wakes (member_id, project, app) VALUES (?, ?, ?)').run(member.id, project, member.app);
        }
        this.db.prepare('DELETE FROM requests WHERE id = ?').run(id);
      }
    });
  }

  decline(project: string, requestId: string): void {
    this.db.prepare('DELETE FROM requests WHERE id = ? AND project = ?').run(requestId, project);
  }

  /** For every project at once. */
  setHandoffs(on: boolean, now: number): TeamSwitches {
    return this.changeSwitches(now, (switches) => { switches.handoffs = on; });
  }

  /** For every project at once. */
  setPaused(paused: boolean, now: number): TeamSwitches {
    return this.changeSwitches(now, (switches) => {
      if (switches.paused && !paused) for (const { member_id } of this.db.prepare('SELECT member_id FROM wakes').all() as Array<{ member_id: string }>) this.startOver(member_id);
      switches.paused = paused;
    });
  }

  remove(project: string, memberId: string, now: number): TeamRecord {
    return this.change<TeamRecord>(project, now, this.noTeam, (policy) => {
      const gone = policy.members.find((m) => m.id === memberId);
      if (gone === undefined) return;
      policy.members = policy.members.filter((m) => m.id !== memberId);
      const lines = new Map<string, string[]>();
      const unread = this.db.prepare(`SELECT message_id FROM deliveries WHERE member_id = ? AND notice = 0 AND ${OPEN_DELIVERY} ORDER BY created_at`).all(memberId) as Array<{ message_id: string }>;
      for (const { message_id } of unread) {
        const from = this.message(project, message_id)?.from ?? null;
        if (from !== null) lines.set(from, [...(lines.get(from) ?? []), `- Message ${message_id}`]);
      }
      this.notify(project, policy, lines, `${gone.name} is no longer on this team and did not finish reading:`,
        'It will not see them. Nobody is doing that work unless you send it to someone else. Tell the user if it matters.', now);
      this.db.prepare(`UPDATE deliveries SET expired_at = ? WHERE member_id = ? AND ${OPEN_DELIVERY}`).run(now, memberId);
      this.db.prepare('DELETE FROM wakes WHERE member_id = ?').run(memberId);
      this.db.prepare('DELETE FROM presence WHERE member_id = ?').run(memberId);
    });
  }

  leave(project: string, chat: TeamChat, now: number): boolean {
    for (const r of this.requests(project, now)) if (r.app === chat.app && r.chat_id === chat.chat_id) this.decline(project, r.id);
    const found = this.member(project, chat);
    if (found === null) return false;
    this.remove(project, found.member.id, now);
    return true;
  }

  private startOver(memberId: string): void {
    this.db.prepare('UPDATE deliveries SET listed_at = NULL WHERE member_id = ? AND read_at IS NULL').run(memberId);
    this.db.prepare("UPDATE wakes SET state = 'none', sent_at = 0, answered_at = 0, tries = 0, fails = 0, failed_since = 0 WHERE member_id = ?").run(memberId);
  }

  private openMessage(row: MessageRow): StoredTeamMessage | null {
    const message = openTeamRow<TeamMessage>(row.blob, 'messages', row.id, row.project, this.key);
    return message === null ? null : { ...message, id: row.id, created_at: row.created_at };
  }

  private message(project: string, id: string): StoredTeamMessage | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ? AND project = ?').get(id, project) as MessageRow | undefined;
    return row === undefined ? null : this.openMessage(row);
  }

  private store(project: string, message: TeamMessage, clientId: string, now: number, notice: boolean): StoredTeamMessage {
    const id = randomUUID();
    const stored = { ...message, thread: message.thread === '' ? id : message.thread };
    this.db.prepare('INSERT INTO messages (id, project, created_at, client_id, blob) VALUES (?, ?, ?, ?, ?)')
      .run(id, project, now, clientId, sealTeamRow(stored, 'messages', id, project, this.key));
    for (const memberId of message.to) {
      // Later than any wake already sent, so this message can never look covered by it.
      const at = Math.max(now, this.wake(memberId).sent_at + 1);
      this.db.prepare('INSERT INTO deliveries (message_id, member_id, project, notice, created_at, told_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, memberId, project, notice ? 1 : 0, at, notice ? now : null, now + TEAM_MESSAGE_MS);
    }
    return { ...stored, id, created_at: now };
  }

  send(project: string, chat: TeamChat, request: SendRequest, now: number): { message: StoredTeamMessage; replayed: boolean; recipients: Recipient[] } {
    const body = teamBody(request.body);
    this.requireMember(project, chat);
    return this.tx(() => {
      const { policy, member: me } = this.requireMember(project, chat);
      if (policy.paused) throw new TeamError('paused', 'The user has paused all team messages. Nothing was sent.');
      const parent = request.reply_to === undefined ? null : this.message(project, request.reply_to);
      if (request.reply_to !== undefined && (parent === null || (parent.from !== me.id && !parent.to.includes(me.id)))) {
        throw new TeamError('reply_target_missing', 'There is no message with that id for this chat; it may have been cleared.');
      }
      const to = this.recipients(policy, me, request.to, parent);
      const handoff = request.handoff === true;
      const message: TeamMessage = {
        v: 1, from: me.id, from_name: me.name, to: to.map((m) => m.id), to_names: to.map((m) => m.name), body,
        thread: parent?.thread ?? '', ...(parent !== null ? { reply_to: parent.id } : {}), handoff,
      };
      const recipients = to.map(({ id, name, app }) => ({ id, name, app }));
      const clientId = request.client_id ?? randomUUID();
      const prior = this.db.prepare('SELECT * FROM messages WHERE project = ? AND client_id = ?').get(project, clientId) as MessageRow | undefined;
      if (prior !== undefined) {
        const was = this.openMessage(prior);
        const same = was !== null && was.from === me.id && was.body === body && was.handoff === handoff && was.reply_to === message.reply_to
          && was.to.length === message.to.length && was.to.every((id) => message.to.includes(id));
        if (!same) throw new TeamError('invalid_request', 'That client_id was already used for a different message. Send a new one.');
        return { message: was, replayed: true, recipients };
      }
      if (handoff && !policy.handoffs) {
        throw new TeamError('handoffs_off', 'The user has not let agents hand each other work, so nothing was sent. They can turn it on from the Messages page in NorthKeep. You can still send it as information, without handoff.');
      }
      this.db.prepare('DELETE FROM usage WHERE at <= ?').run(now - TEAM_USAGE_MS);
      const used = (this.db.prepare('SELECT COUNT(*) AS n FROM usage WHERE project = ?').get(project) as { n: number }).n;
      if (used + to.length > TEAM_DAILY_LIMIT) throw new TeamError('daily_limit', `This team has used its ${TEAM_DAILY_LIMIT} messages for the last 24 hours. Nothing was sent. Tell the user.`);
      for (const m of to) {
        const unread = (this.db.prepare(`SELECT COUNT(*) AS n FROM deliveries WHERE member_id = ? AND notice = 0 AND withheld_at IS NULL AND ${OPEN_DELIVERY}`).get(m.id) as { n: number }).n;
        if (unread >= TEAM_INBOX_LIMIT) throw new TeamError('inbox_full', `${m.name} has ${unread} unread messages, so nothing was sent. Tell the user.`);
      }
      const stored = this.store(project, message, clientId, now, false);
      const use = this.db.prepare('INSERT INTO usage (project, at) VALUES (?, ?)');
      for (let i = 0; i < to.length; i += 1) use.run(project, now);
      this.prune(project, now);
      return { message: stored, replayed: false, recipients };
    });
  }

  private recipients(policy: TeamPolicy, me: TeamMember, rawTo: string | undefined, parent: StoredTeamMessage | null): TeamMember[] {
    const others = policy.members.filter((m) => m.id !== me.id);
    const names = others.map((m) => m.name).join(', ') || 'nobody else yet';
    if (rawTo === undefined) {
      const back = parent === null ? undefined : others.find((m) => m.id === parent.from);
      if (back !== undefined) return [back];
      throw new TeamError('unknown_recipient', `Say who this is for. On this team: ${names}.`);
    }
    const to = teamNameKey(rawTo.trim().replace(/ {2,}/g, ' '));
    if (to === TEAM_TO_ALL) {
      if (others.length === 0) throw new TeamError('no_recipients', 'No other chat is on this team yet.');
      return others;
    }
    const found = others.find((m) => teamNameKey(m.name) === to);
    if (found === undefined) throw new TeamError('unknown_recipient', `No other chat on this team has that name. On this team: ${names}.`);
    return [found];
  }

  /** The caller's turn has looked at its messages: ends the wake that asked it to. */
  answer(memberId: string, turnStartedAt: number | null, now: number): void {
    this.tx(() => {
      const row = this.db.prepare('SELECT * FROM wakes WHERE member_id = ?').get(memberId) as WakeTableRow | undefined;
      if (row === undefined || !wakeAnswered(row.app, row, turnStartedAt)) return;
      this.db.prepare("UPDATE wakes SET state = 'none', answered_at = ?, fails = 0, failed_since = 0 WHERE member_id = ?").run(now, memberId);
    });
  }

  /** Unread messages, oldest first, marked as listed in the same transaction that reads them. */
  list(project: string, memberId: string, now: number): InboxItem[] {
    return this.tx(() => {
      const rows = this.db.prepare(`SELECT m.*, d.opened_at, d.read_at FROM deliveries d JOIN messages m ON m.id = d.message_id
        WHERE d.member_id = ? AND d.project = ? AND d.read_at IS NULL AND d.expired_at IS NULL ORDER BY m.seq`).all(memberId, project) as Array<MessageRow & { opened_at: number | null; read_at: number | null }>;
      const out: InboxItem[] = [];
      for (const row of rows) {
        const message = this.openMessage(row);
        if (message === null || !message.to.includes(memberId)) {
          this.setWithheld(memberId, row.id, true, now);
          continue;
        }
        out.push({ message, opened_at: row.opened_at, read_at: row.read_at });
        this.db.prepare('UPDATE deliveries SET listed_at = COALESCE(listed_at, ?) WHERE message_id = ? AND member_id = ?').run(now, row.id, memberId);
      }
      return out;
    });
  }

  /** One message this member was sent, read or not. */
  read(project: string, memberId: string, messageId: string): InboxItem {
    const d = this.db.prepare('SELECT * FROM deliveries WHERE message_id = ? AND member_id = ? AND project = ?').get(messageId, memberId, project) as DeliveryRow | undefined;
    const message = d === undefined ? null : this.message(project, messageId);
    if (d === undefined || message === null || !message.to.includes(memberId)) {
      throw new TeamError('message_missing', 'There is no message with that id for this chat; it may have been cleared.');
    }
    return { message, opened_at: d.opened_at, read_at: d.read_at };
  }

  /** Records what this member was given: one part of a message, out of `parts`. */
  markGiven(memberId: string, messageId: string, part: number, parts: number, now: number): void {
    this.tx(() => {
      const d = this.db.prepare('SELECT * FROM deliveries WHERE message_id = ? AND member_id = ?').get(messageId, memberId) as DeliveryRow | undefined;
      if (d === undefined) return;
      const seen = d.parts | (1 << (part - 1));
      const all = (1 << parts) - 1;
      this.db.prepare('UPDATE deliveries SET parts = ?, listed_at = COALESCE(listed_at, ?), opened_at = COALESCE(opened_at, ?), withheld_at = NULL, read_at = CASE WHEN ? THEN COALESCE(read_at, ?) ELSE read_at END WHERE message_id = ? AND member_id = ?')
        .run(seen, now, now, (seen & all) === all ? 1 : 0, now, messageId, memberId);
      if (d.opened_at === null) this.db.prepare('UPDATE wakes SET tries = 0 WHERE member_id = ?').run(memberId);
    });
  }

  setWithheld(memberId: string, messageId: string, withheld: boolean, now: number): void {
    this.db.prepare(`UPDATE deliveries SET withheld_at = ${withheld ? 'COALESCE(withheld_at, ?)' : 'NULL'} WHERE message_id = ? AND member_id = ?`)
      .run(...(withheld ? [now] : []), messageId, memberId);
  }

  private stateOf(d: DeliveryRow, now: number): SentState {
    if (d.read_at !== null) return 'read';
    if (d.expired_at !== null) return 'expired';
    if (d.withheld_at !== null) return 'withheld';
    const wake = this.db.prepare('SELECT * FROM wakes WHERE member_id = ?').get(d.member_id) as WakeTableRow | undefined;
    if (wake === undefined) return 'expired';
    const reach: MemberReach = memberReach(wake.app, wake, this.lastBeat(d.member_id), now);
    return reach === 'waking' ? 'unread' : reach;
  }

  /** Newest first. `from` limits it to one member's own messages. */
  history(project: string, now: number, limit: number, from?: string): SentItem[] {
    const rows = this.db.prepare('SELECT * FROM messages WHERE project = ? ORDER BY seq DESC').all(project) as MessageRow[];
    const out: SentItem[] = [];
    for (const row of rows) {
      if (out.length >= limit) break;
      const message = this.openMessage(row);
      if (message === null || (from !== undefined && message.from !== from)) continue;
      const deliveries = this.db.prepare('SELECT * FROM deliveries WHERE message_id = ?').all(row.id) as DeliveryRow[];
      out.push({
        message,
        states: message.to.flatMap((id, i) => {
          const d = deliveries.find((x) => x.member_id === id);
          return d === undefined ? [] : [{ name: message.to_names[i] ?? '', state: this.stateOf(d, now) }];
        }),
      });
    }
    return out;
  }

  reach(member: Recipient, now: number): MemberReach {
    return memberReach(member.app, this.wake(member.id), this.lastBeat(member.id), now);
  }

  /** Codex took the wake and nothing came of it yet: the chat is working, or ChatGPT does not have it loaded. */
  waitsInCodex(member: Recipient, now: number): boolean {
    const wake = this.wake(member.id);
    return member.app === 'codex' && wake.state === 'out' && now - wake.sent_at >= CODEX_SLOW_MS && this.unreadCount(member.id) > 0;
  }

  unreadCount(memberId: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM deliveries WHERE member_id = ? AND ${OPEN_DELIVERY}`).get(memberId) as { n: number }).n;
  }

  /**
   * Takes the right to send one wake. Null when it is no longer due, or the
   * team is paused or the member gone. Several servers can ask; one gets it.
   */
  claimWake(due: DueMember, now: number): TeamMember | null {
    const policy = this.policy(due.project);
    const member = policy?.members.find((m) => m.id === due.member_id);
    if (policy === null || policy.paused || member === undefined) return null;
    return this.tx(() => {
      const kind = wakeDue(member.app, this.wake(member.id), this.unopened(member.id), now);
      if (kind === null) return null;
      this.db.prepare("UPDATE wakes SET state = 'sending', sent_at = ?, tries = tries + ? WHERE member_id = ?").run(now, kind === 'reminder' ? 1 : 0, member.id);
      return member;
    });
  }

  /** Only a wake still marked as being sent changes, so an answer that came first is kept. */
  wakeSent(memberId: string, ok: boolean, now: number): void {
    if (ok) this.db.prepare("UPDATE wakes SET state = 'out', fails = 0, failed_since = 0 WHERE member_id = ? AND state = 'sending'").run(memberId);
    else this.db.prepare("UPDATE wakes SET state = 'failed', fails = fails + 1, failed_since = CASE WHEN failed_since = 0 THEN ? ELSE failed_since END WHERE member_id = ? AND state = 'sending'").run(now, memberId);
  }

  /** Expires old messages and tells each sender, in one notice, what has not been opened. */
  tellSenders(project: string, now: number): number {
    const policy = this.record(project);
    if (policy === null) return 0;
    return this.tx(() => {
      const lines = new Map<string, string[]>();
      const rows = this.db.prepare(`SELECT * FROM deliveries WHERE project = ? AND ${OPEN_DELIVERY} ORDER BY created_at`).all(project) as DeliveryRow[];
      for (const d of rows) {
        const app = policy.members.find((m) => m.id === d.member_id)?.app;
        const expired = d.expires_at <= now;
        if (expired) this.db.prepare('UPDATE deliveries SET expired_at = ? WHERE message_id = ? AND member_id = ?').run(now, d.message_id, d.member_id);
        const wake = this.wake(d.member_id);
        const late = app !== undefined && d.told_at === null && tellSenderDue(app, d.created_at, wake, this.lastBeat(d.member_id), now);
        if (d.notice === 1 || (!expired && !late)) continue;
        this.db.prepare('UPDATE deliveries SET told_at = ? WHERE message_id = ? AND member_id = ?').run(now, d.message_id, d.member_id);
        const message = this.message(project, d.message_id);
        if (message === null || message.from === null || !policy.members.some((m) => m.id === message.from)) continue;
        const name = message.to_names[message.to.indexOf(d.member_id)] ?? 'a chat';
        const state = expired ? 'expired' : this.stateOf(d, now);
        const line = {
          closed: `${name}'s chat is closed.`,
          unreachable: `${name}'s chat could not be woken.`,
          expired: `It was not read within 7 days and has expired.`,
        }[state as string] ?? 'The chat may be busy, paused, locked or not open.';
        lines.set(message.from, [...(lines.get(message.from) ?? []), `- Message ${message.id} to ${name}. ${line}`]);
      }
      this.notify(project, policy, lines, 'Not read yet:', 'Unless one says it has expired, the messages are still there. Do not send the work again. Tell the user if it matters.', now);
      this.prune(project, now);
      return lines.size;
    });
  }

  /** One message from NorthKeep to each member named, about their own messages. */
  private notify(project: string, policy: TeamRecord, lines: ReadonlyMap<string, string[]>, head: string, tail: string, now: number): void {
    for (const [memberId, items] of lines) {
      const to = policy.members.find((m) => m.id === memberId);
      if (to === undefined) continue;
      const shown = items.slice(0, 20);
      const more = items.length > shown.length ? `\n- And ${items.length - shown.length} more.` : '';
      this.store(project, {
        v: 1, from: null, from_name: 'NorthKeep', to: [to.id], to_names: [to.name], body: `${head}\n${shown.join('\n')}${more}\n${tail}`, thread: '', handoff: false,
      }, randomUUID(), now, true);
    }
  }

  private dropMessage(id: string): void {
    this.db.prepare('DELETE FROM deliveries WHERE message_id = ?').run(id);
    this.db.prepare('DELETE FROM messages WHERE id = ?').run(id);
  }

  /** Only messages nobody still has to read are cleared, and not while a chat that read one late may be working on it. */
  private prune(project: string, now: number): void {
    const open = `EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.read_at IS NULL AND d.expired_at IS NULL)`;
    const old = this.db.prepare(`SELECT id FROM messages m WHERE project = ? AND NOT ${open} AND created_at <= ?
      AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND (d.expired_at > ? OR d.read_at > ?))`).all(project, now - TEAM_MESSAGE_MS - TEAM_EXPIRED_KEEP_MS, now - TEAM_EXPIRED_KEEP_MS, now - TEAM_MESSAGE_MS) as Array<{ id: string }>;
    for (const { id } of old) this.dropMessage(id);
    this.db.prepare('DELETE FROM presence WHERE beat_at < ?').run(now - TEAM_BEAT_STALE_MS * 1000);
  }

  forget(project: string): void {
    this.forgetWith(project, this.stamps);
  }

  /** Every project with a team, a chat asking to join, or messages. */
  projects(): string[] {
    const rows = this.db.prepare('SELECT project FROM policy UNION SELECT project FROM requests UNION SELECT project FROM messages').all() as Array<{ project: string }>;
    return rows.map((r) => r.project).filter((project) => project !== ALL_TEAMS);
  }

  /** Clears teams of projects deleted by another Mac, whose chats would go on being woken. */
  keepOnly(live: (project: string) => boolean): void {
    for (const project of this.projects()) {
      if (live(project)) continue;
      // Tried again on the next call; a healthy project must not wait for it.
      try { this.forget(project); } catch { /* The Keychain or the file was busy. */ }
    }
  }
}

/**
 * Clears the team of a project being deleted. Needs no key. Best effort: the
 * tie to the project's document already keeps an old team out of a new one, and a
 * delete must not fail because of this file.
 */
export function forgetTeam(vaultPath: string, project: string, stamps: TeamStamps = defaultTeamStamps(vaultPath)): void {
  const file = teamFilePath(vaultPath);
  const plain = file === null ? null : openTeamPlain(file);
  if (plain === null) return;
  try {
    plain.forgetWith(project, stamps);
  } catch {
    // Left for the next team call, which finds the document is another one.
  } finally {
    plain.close();
  }
}
