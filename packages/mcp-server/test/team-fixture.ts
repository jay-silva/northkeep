import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { TeamError } from '@northkeep/core';
import type { TeamStamps } from '../src/team-stamps.js';
import { TeamFile } from '../src/team-store.js';

/** Counts every Keychain read and write; `fail` names the ones that fail. A failed write may still have landed, as with a real read-back. */
export class FakeStamps implements TeamStamps {
  available = true;
  readonly held = new Map<string, string[]>();
  calls = 0;
  fail: (call: number) => 'no' | 'before' | 'after' = () => 'no';
  private step(write: () => void): void {
    this.calls += 1;
    const how = this.fail(this.calls);
    if (how !== 'before') write();
    if (how !== 'no') throw new TeamError('team_unreadable', 'Keychain busy');
  }
  get(project: string): string[] { this.step(() => undefined); return [...(this.held.get(project) ?? [])]; }
  set(project: string, stamps: readonly string[]): void { this.step(() => this.held.set(project, [...stamps])); }
  delete(project: string): void { this.step(() => this.held.delete(project)); }
}

export const S = 1000;
export const MIN = 60 * S;
export const H = 60 * MIN;
export const DAY = 24 * H;
export const T0 = 1_800_000_000_000;

export const OPUS = { app: 'claude-code' as const, chat_id: 'opus-session-0001' };
export const ASTRA = { app: 'codex' as const, chat_id: 'astra-thread-0001' };
export const NEON = { app: 'antigravity' as const, chat_id: 'neon-conversation-0001' };
export const P = 'bird-garden';

export class TeamHome {
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'northkeep-0113-'));
  readonly file = path.join(this.dir, 'team.db');
  readonly key = randomBytes(32);
  readonly stamps = new FakeStamps();
  private readonly open_: TeamFile[] = [];
  open(options: { key?: Buffer; proven?: boolean; file?: string } = {}): TeamFile {
    const team = TeamFile.open(options.file ?? this.file, options.key ?? this.key, this.stamps, { proven: options.proven ?? true });
    for (const project of [P, 'other']) team.forProject(project, ['doc']);
    this.open_.push(team);
    return team;
  }
  /** A team of Opus, Astra and, if asked, Neon. Returns member ids by name. */
  setUp(team: TeamFile, options: { handoffs?: boolean; neon?: boolean; now?: number } = {}): Record<string, string> {
    const now = options.now ?? T0;
    team.join(P, OPUS, 'Opus', now);
    team.join(P, ASTRA, 'Astra', now);
    if (options.neon) team.join(P, NEON, 'Neon', now);
    const policy = team.letIn(P, team.requests(P, now).map((r) => r.id), now);
    if (options.handoffs !== undefined) team.setHandoffs(options.handoffs, now);
    return Object.fromEntries(policy.members.map((m) => [m.name, m.id]));
  }
  close(): void {
    for (const t of this.open_.splice(0)) { try { t.close(); } catch { /* closed by the test */ } }
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}
