import { describe, expect, it } from 'vitest';
import type { MemoryEntry } from '@northkeep/core';
import type { WaitingVersion, WaitingVersions } from '@northkeep/sync';
import { extraLine, linesOnlyIn, linesToList, markedRuns, savedVersions, savedWhen, statusSentence, versionBase, versionDone, versionWriter, versionsLead, versionsNote, versionsTitle } from '../src/lib/version-view';
import { memoryTitle } from '../src/lib/memory-view';

const doc = (status: string, more = '') => `## What & Why\nA dock.\n\n## Current Status\n${status}\n${more}`;
const row = (over: Partial<WaitingVersion> = {}): WaitingVersion => ({
  scope: 'project:lake-dock', project: 'lake-dock', server_id: 'c1', base_revision: 'r1', local_revision: 'r9', reason: 'moved',
  content: doc('The ramp is closed. Ask the town.'), pass_changes: [], shares_scope: false, app: 'Claude', base_updated_at: '2026-10-16T16:00:00.000Z', ...over,
});
const w = (...rows: WaitingVersion[]): WaitingVersions => ({ project: 'lake-dock', local: { revision: 'r9', content: doc('Boards arrive Friday.'), updated_at: '2026-12-31T20:17:00.000Z' }, rows, hash: 'h' });
const now = new Date('2026-12-31T22:00:00.000Z');

describe('choosing a version on the phone', () => {
  it('says what happened in one line', () => {
    expect([versionsTitle(w(row())), versionsLead(w(row(), row({ server_id: 'c2' })))]).toEqual(['Keep your version?', 'Your apps changed 2 older versions of this project.']);
    expect(versionsLead(w(row({ reason: 'legacy' })))).toBe('Your apps saved another version of this project.');
  });
  it('does not lead with Keep mine when an app wrote on the current version', () => {
    expect(versionsTitle(w(row({ base_revision: 'r9', reason: 'milestones_changed' })))).toBe('Which version do you want?');
  });
  it('gives the project row a count that matches the page', () => {
    expect([versionsNote(w(row())), versionsNote(w(row(), row({ server_id: 'c2' }))), versionsNote(w(row({ base_revision: 'r9' })))]).toEqual([
      'An app saved another version',
      'Your apps saved 2 other versions',
      'An app saved a newer version',
    ]);
  });
  it('lists what else is new without repeating the status sentence', () => {
    const only = ['The ramp is closed. It opens in May.', '- Ask the town', '- Paint'];
    expect(linesToList(only, 'The ramp is closed.', 3)).toEqual({ shown: ['- Ask the town', '- Paint'], rest: true });
    expect(linesToList(only.slice(1), 'The ramp is closed.', 1)).toEqual({ shown: ['- Ask the town'], rest: true });
    expect(linesToList(['The ramp is closed.'], 'The ramp is closed.', 3)).toEqual({ shown: [], rest: false });
  });
  it('counts text an app put in a heading, and says when a listed line is cut short', () => {
    expect(linesOnlyIn(doc('Same.', '### Wire the deposit today'), doc('Same.'))).toEqual(['### Wire the deposit today']);
    expect(linesOnlyIn('## Log', '')).toEqual([]);
    expect(memoryTitle('- Fixed a small typo here. Also wire the deposit.', true)).toBe('Fixed a small typo here…');
    expect([memoryTitle('See [the plan](https://example.test/a) first', true), memoryTitle('2026-12-30: Paid the deposit', true)]).toEqual(['See the plan first…', 'Paid the deposit…']);
    expect([memoryTitle('- Fixed a small typo here.', true), memoryTitle('Fixed a small typo here. Also more.')]).toEqual(['Fixed a small typo here', 'Fixed a small typo here']);
  });
  it('says the time for one from today', () => {
    expect(versionBase(row(), w(row()), new Date(row().base_updated_at!))).toMatch(/^based on \d{1,2}:\d\d (AM|PM) today$/);
  });
  it('adds the time when two versions share a day', () => {
    expect(versionBase(row(), w(row()), now)).toBe('based on October 16');
    const one = row();
    expect(versionBase(one, w(one, row({ server_id: 'c2', base_updated_at: '2026-10-16T18:30:00.000Z' })), now)).toMatch(/^based on October 16, \d{1,2}:00 (AM|PM)$/);
    expect(versionBase(row({ base_updated_at: null }), w(row()), now)).toBeNull();
  });
  it('names an app safely', () => {
    expect([versionWriter({ app: 'Claude' }), versionWriter({}), versionWriter({ app: '"\u202e' })]).toEqual(['From Claude', 'From a web app', 'From a web app']);
  });
  it('shows only what yours lacks', () => {
    const only = linesOnlyIn(row().content, w().local.content);
    expect(only).toEqual(['The ramp is closed. Ask the town.']);
    expect([extraLine(0), extraLine(1), extraLine(6)]).toEqual(['Has nothing yours doesn’t', 'Has 1 line yours doesn’t', 'Has 6 lines yours doesn’t']);
    expect(statusSentence(row().content)).toBe('The ramp is closed.');
  });
  it('the full record is word for word, with the new sentences marked', () => {
    const runs = markedRuns('Same line.\nSame line. New words.\n\nEnd', 'Same line.\nEnd');
    expect(runs.map((r) => r.text).join('')).toBe('Same line.\nSame line. New words.\n\nEnd');
    expect(runs.filter((r) => r.only).map((r) => r.text.trim())).toEqual(['New words.']);
  });
  it('lists only versions set aside in this project, newest first, without their title line', () => {
    const entry = (id: string, at: string, scope: string, connector: object | null) => ({ id, scope, created_at: at, content: '# Cloud version\n\nText', metadata: connector ? { connector } : null }) as unknown as MemoryEntry;
    const got = savedVersions(
      [entry('1', '2026-01-01', 'project:lake-dock', { discarded: 'c1', app: 'Claude' }), entry('2', '2026-01-02', 'project:lake-dock', { discarded: 'c2' }), entry('3', '2026-01-03', 'project:other', { discarded: 'c3' }), entry('4', '2026-01-04', 'project:lake-dock', null)],
      'lake-dock',
    );
    expect(got.map((v) => [v.id, v.app, v.content])).toEqual([['2', undefined, 'Text'], ['1', 'Claude', 'Text']]);
  });
  it('says where the other versions went', () => {
    expect(versionDone({ kind: 'keep' }, 4)).toBe('Your version is in place. The other 4 are first under Saved versions.');
    expect(versionDone({ kind: 'use', server_id: 'c1' }, 4)).toContain('bring it back on your Mac');
    expect(savedWhen('not a date', now)).toBe('earlier');
  });
});
