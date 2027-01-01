import { PROJECT_OWNED_SECTIONS, parseProjectDoc, type MemoryEntry } from '@northkeep/core';
import { APP_UNKNOWN, appValue, type VersionChoice, type WaitingVersion, type WaitingVersions } from '@northkeep/sync';
import { firstSentence } from './projects';

export const VERSIONS_ROW = 'Keep your version?';
export const USE_CONFIRM_TITLE = 'Use this one instead?';
export const USE_CONFIRM_BODY = 'It becomes the current version. Yours is kept, and you can bring it back on your Mac.';

const lines = (count: number): string => `${count} ${count === 1 ? 'line' : 'lines'}`;

/** Written on top of the version here, so it holds newer work and Keep mine is not the obvious answer. */
export function hasNewerWork(w: WaitingVersions): boolean {
  return w.rows.some((row) => row.base_revision === w.local.revision);
}

export function versionsTitle(w: WaitingVersions): string {
  return hasNewerWork(w) ? 'Which version do you want?' : VERSIONS_ROW;
}

export function versionsLead(w: WaitingVersions): string {
  if (hasNewerWork(w)) return 'An app saved a newer version that changes your finished steps.';
  const n = w.rows.length;
  const older = w.rows.every((row) => row.reason === 'moved' || row.reason === 'stale');
  if (older) return `Your apps changed ${n === 1 ? 'an older version' : `${n} older versions`} of this project.`;
  return `Your apps saved ${n === 1 ? 'another version' : `${n} other versions`} of this project.`;
}

/** The one short line under the project's row. */
export function versionsNote(w: WaitingVersions): string {
  if (hasNewerWork(w)) return 'An app saved a newer version';
  return w.rows.length === 1 ? 'An app saved another version' : `Your apps saved ${w.rows.length} other versions`;
}

export function othersSafe(count: number): string {
  return count === 1 ? 'The other one stays in this project, under Saved versions.' : `The other ${count} stay in this project, under Saved versions.`;
}

export function versionDone(choice: VersionChoice, count: number): string {
  if (choice.kind === 'use') return 'That version is in place. Yours is kept, and you can bring it back on your Mac.';
  return `Your version is in place. ${count === 1 ? 'The other one is' : `The other ${count} are`} first under Saved versions.`;
}

export function versionWriter(row: Pick<WaitingVersion, 'app'>): string {
  const app = row.app ? appValue(row.app) : APP_UNKNOWN;
  return app === APP_UNKNOWN ? 'From a web app' : `From ${app}`;
}

function day(at: Date, now: Date): string {
  return at.toLocaleDateString('en-US', { month: 'long', day: 'numeric', ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}

const time = (at: Date): string => at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(/\u202f/g, ' ');

export function savedWhen(iso: string, now: Date): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return 'earlier';
  return at.toDateString() === now.toDateString() ? `today at ${time(at)}` : day(at, now);
}

/** Null when the start is unknown. Today's, and two from the same day, say the time too. */
export function versionBase(row: WaitingVersion, w: WaitingVersions, now: Date): string | null {
  if (row.base_revision === 'new') return 'started new';
  if (row.base_updated_at === null) return null;
  const at = new Date(row.base_updated_at);
  if (at.toDateString() === now.toDateString()) return `based on ${time(at)} today`;
  const others = [w.local.updated_at, ...w.rows.filter((r) => r.server_id !== row.server_id).map((r) => r.base_updated_at)];
  const alike = others.some((iso) => iso !== null && new Date(iso).toDateString() === at.toDateString());
  return `based on ${day(at, now)}${alike ? `, ${time(at)}` : ''}`;
}

export function statusSentence(content: string): string | null {
  const status = parseProjectDoc(content).sections.find((s) => s.title === 'Current Status')?.body.trim();
  return status ? firstSentence(status) : null;
}

const OWN_HEADINGS: ReadonlySet<string> = new Set(PROJECT_OWNED_SECTIONS.map((name) => `## ${name}`));

/** Whole lines the other version lacks. Only our own section names are left out: an app can write in a heading too. */
export function linesOnlyIn(text: string, other: string): string[] {
  const split = (value: string) =>
    value
      .split('\n')
      .map((line) => line.trim().replace(/\s+/g, ' '))
      .filter((line) => line !== '' && !OWN_HEADINGS.has(line));
  const known = new Set(split(other));
  return [...new Set(split(text))].filter((line) => !known.has(line));
}

/** The first few of those lines, for under the status sentence. `rest`: some of what is new is not on the page. */
export function linesToList(only: readonly string[], status: string | null, limit: number): { shown: string[]; rest: boolean } {
  const said = (line: string) => status !== null && line.startsWith(status);
  const others = only.filter((line) => !said(line));
  return { shown: others.slice(0, limit), rest: others.length > limit || only.some((line) => said(line) && line !== status) };
}

export function extraLine(count: number): string {
  return count === 0 ? 'Has nothing yours doesn’t' : `Has ${lines(count)} yours doesn’t`;
}

/** The whole text in runs, `only` marking the sentences the other version lacks. */
export function markedRuns(text: string, other: string): Array<{ text: string; only: boolean }> {
  const split = (value: string) => value.split('\n').map((line) => line.split(/(?<=[^\d\s][.!?])\s+(?=\S)/));
  const key = (unit: string) => unit.trim().replace(/\s+/g, ' ');
  const theirs = new Set(split(other).flat().map(key).filter(Boolean));
  const runs: Array<{ text: string; only: boolean }> = [];
  split(text).forEach((line, i) => {
    line.forEach((unit, j) => {
      const only = key(unit) !== '' && !theirs.has(key(unit));
      const last = runs[runs.length - 1];
      const joined = `${j > 0 ? ' ' : i > 0 ? '\n' : ''}${unit}`;
      if (last && last.only === only) last.text += joined;
      else runs.push({ text: joined, only });
    });
  });
  return runs;
}

export interface SavedVersion {
  id: string;
  saved_at: string;
  app: string | undefined;
  content: string;
}

/** The versions set aside by a choice, newest first. Their text is everything under the title line. */
export function savedVersions(entries: readonly MemoryEntry[], slug: string): SavedVersion[] {
  return entries
    .flatMap((e): SavedVersion[] => {
      const mark = e.metadata?.connector as { discarded?: unknown; app?: unknown } | undefined;
      if (e.scope !== `project:${slug}` || typeof mark?.discarded !== 'string') return [];
      return [{ id: e.id, saved_at: e.created_at, app: typeof mark.app === 'string' ? mark.app : undefined, content: e.content.replace(/^# [^\n]*\n\n/, '') }];
    })
    .sort((a, b) => (a.saved_at < b.saved_at ? 1 : a.saved_at > b.saved_at ? -1 : 0));
}
