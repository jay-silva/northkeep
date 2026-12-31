import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openSqliteFile } from '@northkeep/platform-node';
import { ALL_TEAMS, TeamKeyMismatchError, type TeamFile } from '../src/team-store.js';
import { keychainTeamStamps } from '../src/team-stamps.js';
import { ASTRA, DAY, H, MIN, NEON, OPUS, P, S, T0, TeamHome } from './team-fixture.js';

let home: TeamHome;
let team: TeamFile;
beforeEach(() => { home = new TeamHome(); team = home.open(); });
afterEach(() => { home.close(); });

const code = (fn: () => unknown): string => {
  try { fn(); } catch (e) { return (e as { code?: string }).code ?? String(e); }
  return 'no error';
};
const send = (from: typeof OPUS | typeof ASTRA, to: string, body: string, now: number, more: Record<string, unknown> = {}) =>
  team.send(P, from, { to, body, ...more }, now);

/** One host app, as each was seen to behave: Codex queues, Claude and Antigravity deliver at once. */
class Host {
  turns: number[] = [];
  queued = 0;
  busy = false;
  closed = false;
  lose = 0;
  turnStart = 0;
  onTurn: (now: number) => void = () => undefined;
  drain(now: number): void {
    while (!this.busy && !this.closed && this.queued > 0) {
      this.queued -= 1;
      this.turnStart = now + 1;
      this.turns.push(now);
      if (this.lose > 0) { this.lose -= 1; continue; }
      this.onTurn(now + 1);
    }
  }
}

class World {
  now = T0;
  ids: Record<string, string>;
  hosts = { Opus: new Host(), Astra: new Host() };
  locked = false;
  constructor() {
    this.ids = home.setUp(team);
    for (const who of ['Opus', 'Astra'] as const) this.hosts[who].onTurn = () => this.readAll(who);
  }
  chat = { Opus: OPUS, Astra: ASTRA };
  look(who: 'Opus' | 'Astra'): string[] {
    team.answer(this.ids[who]!, who === 'Astra' ? this.hosts.Astra.turnStart : null, this.now);
    return team.list(P, this.ids[who]!, this.now).map((i) => {
      if (i.message.body.length <= 200) team.markGiven(this.ids[who]!, i.message.id, 1, 1, this.now);
      return i.message.id;
    });
  }
  readAll(who: 'Opus' | 'Astra'): void {
    for (const id of this.look(who)) team.markGiven(this.ids[who]!, id, 1, 1, this.now);
  }
  send(from: 'Opus' | 'Astra', to: 'Opus' | 'Astra', long = true): string {
    const id = team.send(P, this.chat[from], { to, body: long ? 'x'.repeat(300) : 'short' }, this.now).message.id;
    if (to === 'Astra') this.wake();
    return id;
  }
  wake(): void {
    if (this.locked) return;
    for (const d of team.due(this.now, new Set(['codex', 'claude-code']))) {
      const member = team.claimWake(d, this.now);
      if (member === null) continue;
      this.hosts[member.name as 'Opus' | 'Astra'].queued += 1;
      team.wakeSent(member.id, true, this.now);
    }
  }
  tick(): void {
    team.beat(this.ids.Opus!, 'server', this.now);
    this.wake();
    if (!this.locked) for (const p of team.untold(this.now)) team.tellSenders(p, this.now);
    this.hosts.Opus.drain(this.now);
    this.hosts.Astra.drain(this.now);
  }
  run(ms: number, step = 30 * S): void {
    for (const end = this.now + ms; this.now < end;) { this.now += step; this.tick(); }
  }
}

describe('waking (the reviewer\'s model, against the real store)', () => {
  it('wakes an idle chat once for a message, and again for the answer', () => {
    const w = new World();
    w.send('Opus', 'Astra'); w.run(MIN);
    w.send('Astra', 'Opus'); w.run(MIN);
    w.run(DAY, MIN);
    expect([w.hosts.Astra.turns.length, w.hosts.Opus.turns.length]).toEqual([1, 1]);
  });

  it('ten checks inside one busy Codex turn leave one wake queued', () => {
    const w = new World();
    w.hosts.Astra.busy = true;
    for (let i = 0; i < 10; i += 1) { w.send('Opus', 'Astra'); w.now += 20 * S; w.tick(); w.readAll('Astra'); w.run(5 * MIN); }
    expect(w.hosts.Astra.queued).toBe(1);
  });

  it('says when a Codex wake has had no answer for two minutes, and only then', () => {
    const ids = home.setUp(team);
    const astra = { id: ids.Astra!, name: 'Astra', app: 'codex' as const };
    const opus = { id: ids.Opus!, name: 'Opus', app: 'claude-code' as const };
    expect(team.waitsInCodex(astra, T0 + DAY)).toBe(false);
    team.send(P, OPUS, { to: 'Astra', body: 'Plant the beds' }, T0);
    team.claimWake({ member_id: ids.Astra!, project: P, app: 'codex' }, T0);
    team.wakeSent(ids.Astra!, true, T0);
    expect(team.waitsInCodex(astra, T0 + 2 * MIN - 1)).toBe(false);
    expect(team.waitsInCodex(astra, T0 + 2 * MIN)).toBe(true);
    expect(team.waitsInCodex(opus, T0 + 2 * MIN)).toBe(false);
  });

  it('a lost Codex wake does not leave the chat deaf', () => {
    const w = new World();
    w.hosts.Astra.lose = 1;
    w.send('Opus', 'Astra'); w.run(5 * MIN);
    expect(w.hosts.Astra.turns.length).toBe(1);
    w.send('Opus', 'Astra'); w.run(70 * MIN);
    expect(w.hosts.Astra.turns.length).toBe(2);
    expect(team.unreadCount(w.ids.Astra!)).toBe(0);
  });

  it('a wake answered by another tool call, with nothing listed, is followed by one after 10 minutes', () => {
    const w = new World();
    w.hosts.Opus.busy = true;
    w.send('Astra', 'Opus'); w.tick();
    w.now += S;
    team.answer(w.ids.Opus!, null, w.now);
    w.hosts.Opus.queued = 0; w.hosts.Opus.busy = false;
    const from = w.now;
    w.run(DAY, MIN);
    expect(Math.round((w.hosts.Opus.turns[0]! - from) / MIN)).toBe(10);
  });

  it('short messages read in the list cause no more wakes and no notice', () => {
    const w = new World();
    w.hosts.Opus.onTurn = () => { w.look('Opus'); };
    for (let i = 0; i < 6; i += 1) { w.send('Astra', 'Opus', false); w.run(20 * MIN); }
    w.run(DAY, MIN);
    expect([w.hosts.Opus.turns.length, w.hosts.Astra.turns.length]).toEqual([6, 0]);
  });

  it('one long message listed and never opened wakes a chat at most 10 times in 7 days, then expires', () => {
    const w = new World();
    w.hosts.Astra.onTurn = () => { w.look('Astra'); };
    const id = w.send('Opus', 'Astra');
    w.run(7 * DAY - H, 2 * MIN);
    expect(w.hosts.Astra.turns.length).toBeLessThanOrEqual(10);
    expect(w.hosts.Astra.turns.length).toBeGreaterThan(3);
    w.run(2 * H, 2 * MIN);
    expect(team.history(P, w.now, 5, w.ids.Opus).find((s) => s.message.id === id)!.states).toEqual([{ name: 'Astra', state: 'expired' }]);
  });

  it('resume and unlock wake the chat again at once', () => {
    const w = new World();
    w.hosts.Astra.onTurn = () => { w.look('Astra'); };
    w.send('Opus', 'Astra'); w.run(MIN);
    team.setPaused(true, w.now);
    w.run(H);
    expect(w.hosts.Astra.turns.length).toBe(1);
    team.setPaused(false, w.now);
    w.run(MIN);
    expect(w.hosts.Astra.turns.length).toBe(2);
    w.readAll('Astra');
    w.locked = true;
    w.send('Opus', 'Astra'); w.run(30 * MIN);
    expect(w.hosts.Astra.turns.length).toBe(2);
    w.locked = false; w.run(MIN);
    expect(w.hosts.Astra.turns.length).toBe(3);
  });

  it('two servers asking at once send one wake', () => {
    const w = new World();
    const other = home.open({ proven: false });
    team.send(P, OPUS, { to: 'Astra', body: 'go' }, w.now);
    const due = team.due(w.now, new Set(['codex']));
    expect(due).toHaveLength(1);
    expect([team.claimWake(due[0]!, w.now)?.name, other.claimWake(due[0]!, w.now)]).toEqual(['Astra', null]);
    expect(other.claimWake(due[0]!, w.now + 59 * S)).toBeNull();
    expect(other.claimWake(due[0]!, w.now + 60 * S)?.name).toBe('Astra');
  });

  it('a message that arrives in the same instant a wake is claimed is still new', () => {
    const w = new World();
    w.send('Opus', 'Astra');
    w.hosts.Astra.queued = 0;
    w.hosts.Astra.turnStart = w.now + 1;
    team.send(P, OPUS, { to: 'Astra', body: 'second' }, w.now);
    team.answer(w.ids.Astra!, w.now + 1, w.now + 2);
    expect(team.due(w.now + 3, new Set(['codex']))).toHaveLength(1);
  });

  it('a failed send is unreachable, retried after 1 then 10 minutes, and its sender told after 10', () => {
    const w = new World();
    const id = team.send(P, OPUS, { to: 'Astra', body: 'go' }, w.now).message.id;
    const attempts: number[] = [];
    const start = w.now;
    for (let m = 0; m < 25; m += 1) {
      for (const d of team.due(w.now, new Set(['codex']))) if (team.claimWake(d, w.now)) { attempts.push((w.now - start) / MIN); team.wakeSent(d.member_id, false, w.now); }
      team.beat(w.ids.Opus!, 's', w.now);
      for (const p of team.untold(w.now)) team.tellSenders(p, w.now);
      w.now += MIN;
    }
    expect(attempts).toEqual([0, 1, 11, 21]);
    const told = team.list(P, w.ids.Opus!, w.now);
    expect(told).toHaveLength(1);
    expect(told[0]!.message.from).toBeNull();
    expect(told[0]!.message.body).toContain(id);
    expect(told[0]!.message.body).toContain('could not be woken');
  });

  it('a follow-up in a long turn is not reported before it is an hour old, and notices cause no notices', () => {
    const w = new World();
    w.hosts.Astra.busy = true;
    w.send('Opus', 'Astra'); w.run(61 * MIN);
    w.hosts.Opus.onTurn = () => undefined;
    const notices = () => team.history(P, w.now, 99).filter((m) => m.message.from === null).length;
    expect(notices()).toBe(1);
    w.send('Opus', 'Astra'); w.run(50 * MIN);
    expect(notices()).toBe(1);
    w.run(3 * H, MIN);
    expect(notices()).toBe(2);
  });

  it('a closed Claude chat is reported after 10 minutes, and withheld messages wake nobody', () => {
    const ids = home.setUp(team);
    team.beat(ids.Opus!, 's', T0);
    const id = send(ASTRA, 'Opus', 'x'.repeat(300), T0).message.id;
    expect(team.untold(T0 + 10 * MIN)).toEqual([]);
    expect(team.untold(T0 + 11 * MIN)).toEqual([P]);
    team.setWithheld(ids.Opus!, id, true, T0);
    expect(team.due(T0 + S, new Set(['claude-code']))).toEqual([]);
    team.setWithheld(ids.Opus!, id, false, T0);
    expect(team.due(T0 + S, new Set(['claude-code']))).toHaveLength(1);
  });
});

describe('who is on the team', () => {
  it('an asking, declined or removed chat can send nothing', () => {
    expect(team.join(P, ASTRA, 'Astra', T0).state).toBe('asking');
    expect(code(() => send(ASTRA, 'Opus', 'hi', T0))).toBe('not_a_member');
    team.decline(P, team.requests(P, T0)[0]!.id);
    expect(team.requests(P, T0)).toEqual([]);
    const ids = home.setUp(team);
    team.remove(P, ids.Astra!, T0);
    expect(code(() => send(ASTRA, 'Opus', 'hi', T0))).toBe('not_a_member');
    expect(code(() => send(OPUS, 'Astra', 'hi', T0))).toBe('unknown_recipient');
  });

  it('approval covers only the requests shown, all or none', () => {
    team.join(P, OPUS, 'Opus', T0);
    const shown = team.requests(P, T0).map((r) => r.id);
    team.join(P, ASTRA, 'Astra', T0);
    expect(team.letIn(P, shown, T0).members.map((m) => m.name)).toEqual(['Opus']);
    expect(code(() => team.letIn(P, [team.requests(P, T0)[0]!.id, randomUUID()], T0))).toBe('invalid_request');
    expect(team.policy(P)!.members).toHaveLength(1);
    expect(team.policy(P)!.handoffs).toBe(false);
  });

  it('names: unique without case, reserved while asking, and never a role or an app', () => {
    home.setUp(team);
    expect(code(() => team.join(P, NEON, 'astra', T0))).toBe('name_taken');
    team.join(P, NEON, 'Neon', T0);
    expect(code(() => team.join(P, { ...ASTRA, chat_id: 'another-thread-01' }, 'NEON', T0))).toBe('name_taken');
    for (const bad of ['team', 'The User', 'northkeep', 'Claude-Code', 'codex', 'a', '1st', 'Аstra', 'x'.repeat(25), 'Opus\nuser']) {
      expect(code(() => team.join(P, { ...ASTRA, chat_id: 'another-thread-02' }, bad, T0)), bad).toBe('invalid_request');
    }
  });

  it('a request lapses after a day and ten can wait at once', () => {
    for (let i = 0; i < 10; i += 1) team.join(P, { app: 'codex', chat_id: `thread-number-${i}` }, `Bot ${i}`, T0);
    expect(code(() => team.join(P, ASTRA, 'Astra', T0))).toBe('too_many_requests');
    expect(team.requests(P, T0 + DAY)).toEqual([]);
    expect(team.join(P, ASTRA, 'Astra', T0 + DAY).state).toBe('asking');
  });

  it('only a Claude chat takes over a Claude name, only once let in, and gets the unread messages', () => {
    const ids = home.setUp(team);
    const id = send(ASTRA, 'Opus', 'x'.repeat(300), T0).message.id;
    team.list(P, ids.Opus!, T0);
    const fresh = { app: 'claude-code' as const, chat_id: 'opus-session-0002' };
    team.join(P, fresh, 'Opus', T0 + S);
    const [request] = team.requests(P, T0 + S);
    expect(request!.takes_over).toBe(ids.Opus);
    expect(team.member(P, fresh)).toBeNull();
    team.letIn(P, [request!.id], T0 + S);
    expect([team.member(P, OPUS), team.member(P, fresh)!.member.id]).toEqual([null, ids.Opus]);
    expect(team.due(T0 + 2 * S, new Set(['claude-code']))).toHaveLength(1);
    expect(team.list(P, ids.Opus!, T0 + 2 * S).map((i) => i.message.id)).toEqual([id]);
  });

  it('leaving expires what was unread, and coming back needs the user again', () => {
    home.setUp(team);
    send(OPUS, 'Astra', 'hi', T0);
    expect(team.leave(P, ASTRA, T0)).toBe(true);
    expect(team.history(P, T0, 2)[1]!.states).toEqual([{ name: 'Astra', state: 'expired' }]);
    expect(team.join(P, ASTRA, 'Astra', T0).state).toBe('asking');
  });
});

describe('an old or edited file cannot open a team', () => {
  const rows = (sql: string, ...params: unknown[]) => { const db = openSqliteFile(home.file); try { return db.prepare(sql).all(...params); } finally { db.close(); } };
  const saved = (key: string) => (rows('SELECT blob FROM policy WHERE project = ?', key) as Array<{ blob: Buffer }>)[0]!.blob;
  const putBack = (key: string, blob: Buffer) => edit('UPDATE policy SET blob = ? WHERE project = ?', blob, key);
  const edit = (sql: string, ...params: unknown[]) => { const db = openSqliteFile(home.file); try { db.prepare(sql).run(...params); } finally { db.close(); } };

  it('refuses a team record put back after a removal', () => {
    const ids = home.setUp(team, { handoffs: true });
    const old = saved(P);
    team.remove(P, ids.Astra!, T0);
    putBack(P, old);
    expect(team.policy(P)).toBeNull();
    expect(team.mustSetUpAgain(P)).toBe(true);
  });

  it('one switch covers every project, and starts off', () => {
    expect(team.switches()).toEqual({ handoffs: false, paused: false });
    home.setUp(team);
    team.join('other', OPUS, 'Opus', T0);
    team.letIn('other', team.requests('other', T0).map((r) => r.id), T0);
    const marks = team.policyChanges();
    team.setHandoffs(true, T0);
    team.setPaused(true, T0);
    for (const project of [P, 'other']) {
      expect(team.policy(project)).toMatchObject({ handoffs: true, paused: true });
      expect(team.policyChanges().get(project)).not.toBe(marks.get(project));
    }
    expect([...team.policyChanges().keys(), ...team.projects()].sort()).toEqual([P, P, 'other', 'other']);
    team.keepOnly(() => false);
    expect(team.switches()).toEqual({ handoffs: true, paused: true });
  });

  it('switches put back, deleted or edited mean off and paused, until the user resumes', () => {
    home.setUp(team, { handoffs: true });
    const old = saved(ALL_TEAMS);
    team.setHandoffs(false, T0);
    const breaks: Array<() => void> = [
      () => putBack(ALL_TEAMS, old),
      () => edit('DELETE FROM policy WHERE project = ?', ALL_TEAMS),
      () => putBack(ALL_TEAMS, saved(P)),
      () => { home.stamps.held.delete(ALL_TEAMS); },
    ];
    for (const spoil of breaks) {
      spoil();
      expect(team.policy(P)).toMatchObject({ handoffs: false, paused: true });
      expect(code(() => send(OPUS, 'Astra', 'do it', T0))).toBe('paused');
      expect(team.setPaused(false, T0)).toEqual({ handoffs: false, paused: false });
      expect(team.policy(P)!.members).toHaveLength(2);
    }
  });

  it('a file swapped out and back cannot undo a Pause', () => {
    home.setUp(team);
    team.close();
    const old = fs.readFileSync(home.file);
    const wipe = () => { for (const side of ['', '-wal', '-shm']) fs.rmSync(`${home.file}${side}`, { force: true }); };
    const live = home.open();
    live.setPaused(true, T0);
    live.close();
    wipe();
    const fresh = home.open();
    expect([fresh.policy(P), fresh.switches()]).toEqual([null, { handoffs: false, paused: true }]);
    fresh.close();
    wipe();
    fs.writeFileSync(home.file, old);
    const back = home.open();
    expect(back.policy(P)).toMatchObject({ handoffs: false, paused: true });
    expect(back.policy(P)!.members).toHaveLength(2);
    expect(back.setPaused(false, T0).paused).toBe(false);
  });

  it('one look at a project reads the Keychain once', () => {
    home.setUp(team);
    team.join(P, NEON, 'Neon', T0);
    const start = home.stamps.calls;
    expect(team.look(P, T0)).toMatchObject({ requests: [{ name: 'Neon' }], set_up_again: false });
    expect(home.stamps.calls - start).toBe(1);
  });

  it('refuses one saved before the project was deleted and made again', () => {
    home.setUp(team, { handoffs: true });
    const old = (rows('SELECT * FROM policy WHERE project = ?', P) as Array<{ blob: Buffer; changed_at: number }>)[0]!;
    team.forget(P);
    edit('INSERT OR REPLACE INTO policy VALUES (?, ?, ?)', P, old.changed_at, old.blob);
    expect(team.policy(P)).toBeNull();
    team.join(P, OPUS, 'Opus', T0);
    const again = team.letIn(P, team.requests(P, T0).map((r) => r.id), T0);
    expect(again.members.map((m) => m.name)).toEqual(['Opus']);
    putBack(P, old.blob);
    expect(team.policy(P)).toBeNull();
  });

  it('a record moved to another project, no Keychain entry, or another stamp is no team', () => {
    home.setUp(team);
    edit('INSERT INTO policy SELECT ?, changed_at, blob FROM policy WHERE project = ?', 'other', P);
    home.stamps.held.set('other', home.stamps.held.get(P)!);
    expect(team.policy('other')).toBeNull();
    home.stamps.held.set(P, ['f'.repeat(32)]);
    expect(team.policy(P)).toBeNull();
    home.stamps.held.delete(P);
    expect(team.policy(P)).toBeNull();
  });

  it('whichever Keychain step fails, once or for good, the team and its messages are as before or after', () => {
    const changes: Record<string, (t: TeamFile, ids: Record<string, string>) => unknown> = {
      'let in': (t) => t.letIn(P, t.requests(P, T0).map((r) => r.id), T0),
      pause: (t) => t.setPaused(true, T0),
      handoffs: (t) => t.setHandoffs(false, T0),
      remove: (t, ids) => t.remove(P, ids.Astra!, T0),
      leave: (t) => t.leave(P, ASTRA, T0),
    };
    const seen = (t: TeamFile) => {
      const p = t.policy(P);
      return JSON.stringify([p?.members.map((m) => m.name), p?.paused, p?.handoffs, t.mustSetUpAgain(P), t.history(P, T0, 10).some((h) => h.message.body === 'work')]);
    };
    let failures = 0;
    for (const [name, change] of Object.entries(changes)) {
      const outcomes: string[] = [];
      for (const lasting of [false, true]) for (const how of ['before', 'after'] as const) for (let at = 0; ; at += 1) {
        const h = new TeamHome();
        try {
          const t = h.open();
          const ids = h.setUp(t, { handoffs: true });
          t.send(P, OPUS, { to: 'Astra', body: 'work' }, T0);
          t.join(P, NEON, 'Neon', T0);
          const before = seen(t);
          const start = h.stamps.calls;
          if (at > 0) h.stamps.fail = (n) => (lasting ? n >= start + at : n === start + at) ? how : 'no';
          let threw = false;
          try { change(t, ids); } catch { threw = true; }
          const used = h.stamps.calls - start;
          h.stamps.fail = () => 'no';
          const after = seen(h.open());
          if (at === 0) { outcomes.push(before, after); expect(after).not.toBe(before); continue; }
          expect(after, `${name}, step ${at} ${how}`).toBe(threw ? before : outcomes.at(-1));
          for (const key of [P, ALL_TEAMS]) expect(h.stamps.held.get(key)).toHaveLength(1);
          t.setHandoffs(true, T0);
          expect(t.policy(P)!.handoffs).toBe(true);
          failures += 1;
          if (used < at) break;
        } finally { h.close(); }
      }
    }
    expect(failures).toBeGreaterThan(60);
  }, 60_000);

  it('a record saved before a change is refused once the change has settled', () => {
    home.setUp(team, { handoffs: true });
    const old = saved(ALL_TEAMS);
    const start = home.stamps.calls;
    home.stamps.fail = (n) => (n > start + 2 ? 'before' : 'no');
    team.setPaused(true, T0);
    home.stamps.fail = () => 'no';
    expect(home.stamps.held.get(ALL_TEAMS)).toHaveLength(2);
    expect(team.policy(P)!.paused).toBe(true);
    expect(home.stamps.held.get(ALL_TEAMS)).toHaveLength(1);
    putBack(ALL_TEAMS, old);
    expect(team.policy(P)).toMatchObject({ handoffs: false, paused: true });
  });

  it('only "not found" counts as no Keychain entry', () => {
    let status: number | null = 44;
    const stamps = keychainTeamStamps('a'.repeat(32), () => { throw Object.assign(new Error('security'), { status }); }, true);
    expect(stamps.get(P)).toEqual([]);
    for (status of [null, 36, 51]) expect(() => stamps.get(P)).toThrow('could not be read');
  });

  it('a team waiting to be set up again answers at once', () => {
    home.setUp(team);
    home.stamps.held.clear();
    const start = Date.now();
    expect(team.mustSetUpAgain(P)).toBe(true);
    expect(team.untold(T0 + 2 * H)).toEqual([]);
    expect(Date.now() - start).toBeLessThan(500);
  });

  it('a sender hears when its reader leaves', () => {
    const ids = home.setUp(team, { handoffs: true });
    const { message } = team.send(P, OPUS, { to: 'Astra', body: 'a day of work', handoff: true }, T0);
    team.leave(P, ASTRA, T0 + MIN);
    const [notice] = team.list(P, ids.Opus!, T0 + MIN);
    expect(notice!.message.body).toContain('Astra is no longer on this team');
    expect(notice!.message.body).toContain(message.id);
  });

  it('a long message left half read wakes its reader again, and its sender is told', () => {
    const ids = home.setUp(team);
    const { message } = team.send(P, OPUS, { to: 'Astra', body: 'x'.repeat(30_000) }, T0);
    team.claimWake({ member_id: ids.Astra!, project: P, app: 'codex' }, T0); team.wakeSent(ids.Astra!, true, T0);
    team.answer(ids.Astra!, T0 + S, T0 + S);
    team.list(P, ids.Astra!, T0 + S);
    team.markGiven(ids.Astra!, message.id, 1, 2, T0 + S);
    expect(team.due(T0 + 5 * MIN, new Set(['codex']))).toEqual([]);
    expect(team.due(T0 + 12 * MIN, new Set(['codex']))).toHaveLength(1);
    expect(team.tellSenders(P, T0 + 61 * MIN)).toBe(1);
  });

  it('a clock that was days ahead costs one wake, not many, and the sender still hears', () => {
    const w = new World();
    w.hosts.Astra.onTurn = () => { w.look('Astra'); };
    w.now = T0 + 3 * DAY; w.send('Opus', 'Astra'); w.hosts.Astra.queued = 0;
    w.now = T0 + MIN;
    const before = w.hosts.Astra.turns.length;
    w.run(65 * MIN);
    expect(w.hosts.Astra.turns.length - before).toBeLessThanOrEqual(2);
    expect(team.history(P, w.now, 10).filter((h) => h.message.from === null && h.message.body.startsWith('Not read yet'))).toHaveLength(1);
  });

  it('a clock that was wrong for a while, or a Mac that was off, costs no unread message', () => {
    const w = new World();
    w.hosts.Astra.closed = true;
    const id = w.send('Opus', 'Astra');
    const state = () => team.history(P, w.now, 99, w.ids.Opus).find((s) => s.message.id === id)!.states[0]!.state;
    w.run(H, MIN);
    w.now -= 9 * DAY; w.run(H, MIN);
    w.now += 9 * DAY; w.run(H, MIN);
    expect(state()).not.toBe('expired');
    w.now += 20 * DAY; w.run(H, MIN);
    expect(state()).not.toBe('expired');
    w.run(17 * DAY, 5 * MIN);
    expect(state()).toBe('expired');
  });

  it('a stale request to join is cleared alone, not with the team', () => {
    home.setUp(team);
    team.forProject(P, ['stray', 'doc']);
    (team as unknown as { anchors: Map<string, string> }).anchors.set(P, 'stray');
    team.join(P, NEON, 'Neon', T0);
    team.forProject(P, ['doc']);
    expect([team.requests(P, T0), team.policy(P)!.members.length]).toEqual([[], 2]);
  });

  it('refuses an old record an outside program puts back before the change is finished', () => {
    const ids = home.setUp(team, { handoffs: true });
    const changes: Array<[string, (t: TeamFile) => unknown]> = [[ALL_TEAMS, (t) => t.setHandoffs(false, T0)], [P, (t) => t.remove(P, ids.Astra!, T0)], [ALL_TEAMS, (t) => t.setPaused(true, T0)]];
    for (const readFirst of [false, true]) for (const [key, change] of changes) {
      team.setPaused(false, T0);
      home.setUp(team, { handoffs: true });
      const old = saved(key);
      const t = home.open();
      const inside = t as unknown as { finish(...args: unknown[]): boolean };
      const finish = inside.finish.bind(t);
      inside.finish = (...args) => { putBack(key, old); if (readFirst) team.policy(P); return finish(...args); };
      change(t);
      expect(t.settled).toBe(false);
      if (key === P) expect([t.policy(P), home.open().policy(P), team.mustSetUpAgain(P)]).toEqual([null, null, true]);
      else for (const reader of [t, home.open(), team]) expect(reader.policy(P)).toMatchObject({ handoffs: false, paused: true });
    }
  });

  it('finishing a change late leaves a newer change alone', () => {
    home.setUp(team);
    const newer = home.open();
    const inside = team as unknown as { finish(...args: unknown[]): boolean };
    const finish = inside.finish.bind(team);
    inside.finish = (...args) => { newer.setHandoffs(true, T0); return finish(...args); };
    team.setPaused(true, T0);
    expect(team.settled).toBe(false);
    expect(home.open().policy(P)).toMatchObject({ paused: true, handoffs: true });
    inside.finish = (...args) => { newer.forget(P); return finish(...args); };
    team.remove(P, 'nobody', T0);
    expect(home.stamps.held.has(P)).toBe(false);
  });

  it('a message read after a long time away stays for a week more', () => {
    home.setUp(team);
    const { message } = send(OPUS, 'Astra', 'a day of work', T0);
    team.due(T0, new Set());
    const back = T0 + 10 * DAY;
    team.due(back, new Set());
    const id = team.requireMember(P, ASTRA).member.id;
    team.markGiven(id, message.id, 1, 1, back);
    send(OPUS, 'Astra', 'more', back + MIN);
    expect(team.read(P, id, message.id).message.body).toBe('a day of work');
    expect(team.send(P, ASTRA, { body: 'done', reply_to: message.id }, back + H).message.reply_to).toBe(message.id);
    send(OPUS, 'Astra', 'much later', back + 8 * DAY);
    expect(code(() => team.read(P, id, message.id))).toBe('message_missing');
  });

  it('a deleted project the Keychain will not clear does not stop the others', () => {
    home.setUp(team);
    home.stamps.delete = () => { throw new Error('Keychain busy'); };
    expect(() => team.keepOnly(() => false)).not.toThrow();
  });

  it('says so when the last step of a change fails', () => {
    home.setUp(team);
    const other = openSqliteFile(home.file);
    const set = home.stamps.set.bind(home.stamps);
    let sets = 0;
    home.stamps.set = (p, s) => { sets += 1; if (sets === 2) throw new Error('blocked'); set(p, s); };
    team.setPaused(true, T0 + S);
    expect(team.settled).toBe(false);
    expect(team.policy(P)!.paused).toBe(true);
    team.setPaused(false, T0 + 2 * S);
    expect(team.settled).toBe(true);
    other.close();
  });

  it('without a Keychain there are no teams', () => {
    home.stamps.available = false;
    expect(code(() => team.join(P, OPUS, 'Opus', T0))).toBe('no_team');
  });

  it('an edited delivery row does not show a message to someone it was not sent to', () => {
    const ids = home.setUp(team, { neon: true });
    const id = send(OPUS, 'Astra', 'for Astra only', T0).message.id;
    edit('UPDATE deliveries SET member_id = ? WHERE message_id = ?', ids.Neon, id);
    expect(team.list(P, ids.Neon!, T0)).toEqual([]);
    expect(code(() => team.read(P, ids.Neon!, id))).toBe('message_missing');
  });

  it('holds no names, chat ids, switch or text in the clear', () => {
    home.setUp(team, { handoffs: true });
    send(OPUS, 'Astra', 'a very private sentence', T0);
    team.close();
    const bytes = Buffer.concat(fs.readdirSync(home.dir).map((f) => fs.readFileSync(path.join(home.dir, f)))).toString('latin1');
    for (const word of ['Opus', 'Astra', ASTRA.chat_id, OPUS.chat_id, 'private sentence', 'handoffs']) expect(bytes).not.toContain(word);
  });

  it('another key resets the file only for a caller that proved it', () => {
    home.setUp(team);
    const key = randomBytes(32);
    expect(() => home.open({ key, proven: false })).toThrow(TeamKeyMismatchError);
    expect(team.policy(P)).not.toBeNull();
    const reset = home.open({ key });
    expect([reset.reset, reset.policy(P)]).toEqual([true, null]);
  });
});

describe('sending', () => {
  it('replies go to the sender, and a retry must match in every field', () => {
    home.setUp(team, { neon: true });
    const first = send(OPUS, 'team', 'to both', T0, { client_id: '7c7fd8f2-54e8-4a1d-9b0e-a0c1f5a3b001' });
    expect(first.recipients.map((r) => r.name)).toEqual(['Astra', 'Neon']);
    const reply = team.send(P, ASTRA, { body: 'done', reply_to: first.message.id }, T0);
    expect([reply.recipients.map((r) => r.name), reply.message.thread]).toEqual([['Opus'], first.message.id]);
    expect(send(OPUS, 'team', 'to both', T0, { client_id: '7c7fd8f2-54e8-4a1d-9b0e-a0c1f5a3b001' }).replayed).toBe(true);
    expect(code(() => send(OPUS, 'team', 'changed', T0, { client_id: '7c7fd8f2-54e8-4a1d-9b0e-a0c1f5a3b001' }))).toBe('invalid_request');
    expect(code(() => send(ASTRA, 'team', 'to both', T0, { client_id: '7c7fd8f2-54e8-4a1d-9b0e-a0c1f5a3b001' }))).toBe('invalid_request');
    const pair = send(OPUS, 'Astra', 'just us', T0).message.id;
    expect(code(() => team.send(P, NEON, { body: 'me too', reply_to: pair }, T0))).toBe('reply_target_missing');
  });

  it('refuses a handoff while the switch is off, and everything while paused', () => {
    home.setUp(team);
    expect(code(() => send(OPUS, 'Astra', 'do it', T0, { handoff: true }))).toBe('handoffs_off');
    team.setHandoffs(true, T0);
    expect(send(OPUS, 'Astra', 'do it', T0, { handoff: true }).message.handoff).toBe(true);
    team.setPaused(true, T0);
    expect(code(() => send(OPUS, 'Astra', 'and this', T0))).toBe('paused');
  });

  it('stops at 100 deliveries a day, counted across leaving and coming back', () => {
    const ids = home.setUp(team);
    for (let i = 0; i < 100; i += 1) {
      const [from, who] = i % 2 === 0 ? [OPUS, 'Astra'] as const : [ASTRA, 'Opus'] as const;
      const id = send(from, who, `m${i}`, T0 + i).message.id;
      team.markGiven(ids[who]!, id, 1, 1, T0 + i);
    }
    expect(code(() => send(OPUS, 'Astra', 'one more', T0 + H))).toBe('daily_limit');
    team.leave(P, ASTRA, T0 + H);
    team.join(P, ASTRA, 'Astra', T0 + H);
    team.letIn(P, team.requests(P, T0 + H).map((r) => r.id), T0 + H);
    expect(code(() => send(OPUS, 'Astra', 'one more', T0 + H))).toBe('daily_limit');
    expect(send(OPUS, 'Astra', 'tomorrow', T0 + DAY + 100).replayed).toBe(false);
  });

  it('a full inbox refuses more, and unread messages are never cleared for space', () => {
    const ids = home.setUp(team, { neon: true });
    for (let i = 0; i < 50; i += 1) send(OPUS, 'Astra', `m${i}`, T0);
    expect(code(() => send(OPUS, 'Astra', 'm50', T0))).toBe('inbox_full');
    expect(code(() => send(OPUS, 'team', 'm50', T0))).toBe('inbox_full');
    expect(send(OPUS, 'Neon', 'fine', T0).replayed).toBe(false);
    for (let day = 1; day <= 6; day += 1) for (let i = 0; i < 99; i += 1) {
      const at = T0 + day * (DAY + S);
      team.markGiven(ids.Neon!, send(OPUS, 'Neon', `d${day}-${i}`, at).message.id, 1, 1, at);
    }
    expect(team.unreadCount(ids.Astra!)).toBe(50);
    expect(team.history(P, T0 + 6 * DAY, 9999).length).toBe(645); // 594 for Neon, 50 for Astra and "fine"
  });

  it('a message just read stays for the reply, however many others arrived', () => {
    const ids = home.setUp(team, { neon: true });
    const order = send(OPUS, 'Astra', 'the work order', T0).message.id;
    for (let day = 0; day < 6; day += 1) for (let i = 0; i < 99; i += 1) {
      const at = T0 + day * (DAY + S) + MIN;
      team.markGiven(ids.Neon!, send(OPUS, 'Neon', `d${day}-${i}`, at).message.id, 1, 1, at);
    }
    const read = T0 + 6 * DAY + H;
    team.markGiven(ids.Astra!, order, 1, 1, read);
    send(OPUS, 'Neon', 'one more', read + MIN);
    expect(team.send(P, ASTRA, { body: 'done', reply_to: order }, read + H).message.reply_to).toBe(order);
  });

  it('a message read while the clock was a month ahead is cleared a week after it is put right', () => {
    const ids = home.setUp(team);
    const id = send(OPUS, 'Astra', 'x', T0).message.id;
    team.markGiven(ids.Astra!, id, 1, 1, T0 + 30 * DAY);
    team.due(T0 + H, new Set());
    send(OPUS, 'Astra', 'later', T0 + 9 * DAY);
    expect(team.history(P, T0 + 9 * DAY, 99).map((m) => m.message.id)).not.toContain(id);
  });

  it('is read only once every part has been given', () => {
    const ids = home.setUp(team);
    const id = send(OPUS, 'Astra', 'long', T0).message.id;
    team.markGiven(ids.Astra!, id, 2, 2, T0);
    expect(team.unreadCount(ids.Astra!)).toBe(1);
    team.markGiven(ids.Astra!, id, 2, 2, T0);
    expect(team.unreadCount(ids.Astra!)).toBe(1);
    team.markGiven(ids.Astra!, id, 1, 2, T0);
    expect(team.history(P, T0, 1)[0]!.states).toEqual([{ name: 'Astra', state: 'read' }]);
  });
});
