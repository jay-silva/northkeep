import {
  extractLivingPageMeta,
  extractLivingPageProposalMeta,
  isLivingPageDoc,
  isProjectPaperwork,
  parseProjectSlug,
  tameOneLine,
  type LivingPageView,
  type MemoryEntry,
  type MemoryType,
} from '@northkeep/core';
import { filterMemories } from './search';

/** Write-ups AI apps save about their own work. They get their own tab. */
export const AI_NOTES_SCOPE = 'conversations';
export const DEFAULT_SCOPE = 'personal';
export const SHARING_UNKNOWN = "Can't check what is shared right now.";

export type MemoryTab = 'memories' | 'summaries' | 'notes';

export const KIND_LABELS: Record<MemoryType, string> = {
  semantic: 'Fact',
  episodic: 'Event',
  procedural: 'Procedure',
  working: 'Working note',
  identity: 'About me',
};

/** `null` means NorthKeep could not find out, which must never look private. */
export type SharedScopes = ReadonlySet<string> | null;

export function folderName(scope: string, projectNames?: ReadonlyMap<string, string>): string {
  if (scope === AI_NOTES_SCOPE) return 'AI notes';
  const slug = parseProjectSlug(scope);
  const named = slug === null ? undefined : projectNames?.get(slug);
  if (named) return named;
  return (slug ?? scope)
    .split(/[-_.:\s]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(' ') || scope;
}

/** Friendly names for a list of folders. Two that would look the same also show their full names. */
export function folderLabels(scopes: readonly string[]): Map<string, string> {
  const all = [...new Set(scopes)];
  const seen = new Map<string, number>();
  for (const s of all) seen.set(folderName(s), (seen.get(folderName(s)) ?? 0) + 1);
  return new Map(all.map((s) => [s, seen.get(folderName(s))! > 1 ? `${folderName(s)} (${s})` : folderName(s)]));
}

export function folderScope(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9:_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
}

const LEADING_DATE =
  /^(?:\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z?)?|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)[a-z]*,? \d{4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)[a-z]* \d{1,2},? \d{4})(?=[\s,.:;)(\p{Pd}]|$)[\s,.:;)(\p{Pd}]*/u;

function plainLine(line: string): string {
  return line
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .trim();
}

/** One line for a list: the first sentence, without a leading date or markdown marks. `markCut` ends a shortened one in "…". */
const ABBREVIATION = /(?:^|\s)(?:Dr|Mr|Mrs|Ms|St|Jr|Sr|Prof|vs|Co|Inc|Ltd|Ave|Rd|Apt|[A-Z])$/;

export function memoryTitle(text: string, markCut = false): string {
  const lines = text.split('\n').map(plainLine).filter(Boolean);
  for (const line of lines) {
    const body = line.replace(LEADING_DATE, '').trim();
    if (!/[\p{L}\p{N}]/u.test(body)) continue;
    // Short first pieces such as "Done." say too little alone, and "Dr." ends nothing.
    const end = [...body.matchAll(/[.!?](?=\s|$)/g)].map((m) => m.index).find((at) => at >= 12 && !(body[at] === '.' && ABBREVIATION.test(body.slice(0, at))));
    const sentence = (end === undefined ? body : body.slice(0, body[end] === '.' ? end : end + 1)).slice(0, 200);
    const cut = markCut && (body !== line || /\]\([^)]/.test(text) || /[\p{L}\p{N}]/u.test(body.slice(sentence.length)));
    return sentence[0]!.toUpperCase() + sentence.slice(1) + (cut ? '…' : '');
  }
  return lines[0] ?? 'Untitled';
}

export function summaryKeyOf(entry: MemoryEntry): string | null {
  return extractLivingPageMeta(entry)?.key ?? null;
}

/** The project whose own paperwork this is. Those open as the project, never as raw text. */
export function projectOf(entry: MemoryEntry): string | null {
  return isProjectPaperwork(entry) ? parseProjectSlug(entry.scope) : null;
}

function isPlainMemory(entry: MemoryEntry): boolean {
  return !isLivingPageDoc(entry) && extractLivingPageProposalMeta(entry) === null && !isProjectPaperwork(entry);
}

/** A project version the person set aside. It is listed under that project's Saved versions. */
function isSetAsideVersion(entry: MemoryEntry): boolean {
  const mark = entry.metadata?.connector as { discarded?: unknown } | undefined;
  return entry.scope.startsWith('project:') && typeof mark?.discarded === 'string';
}

export function tabEntries(entries: readonly MemoryEntry[], tab: 'memories' | 'notes', folder: string | null): MemoryEntry[] {
  return entries.filter(
    (e) => isPlainMemory(e) && !isSetAsideVersion(e) && (tab === 'notes') === (e.scope === AI_NOTES_SCOPE) && (tab === 'notes' || folder === null || e.scope === folder),
  );
}

/** Search looks in all three tabs at once. */
export function searchEverything(entries: readonly MemoryEntry[], query: string): MemoryEntry[] {
  if (query.trim() === '') return [];
  return filterMemories(entries.filter((e) => isPlainMemory(e) || isLivingPageDoc(e)), query);
}

/** Every folder that holds a memory, by name. Projects have their own place. */
export function folders(entries: readonly MemoryEntry[]): string[] {
  const scopes = new Set([DEFAULT_SCOPE]);
  for (const e of entries) {
    if (isPlainMemory(e) && e.scope !== AI_NOTES_SCOPE && !e.scope.startsWith('project:')) scopes.add(e.scope);
  }
  return [...scopes].sort((a, b) => folderName(a).localeCompare(folderName(b)));
}

export function shareNote(shared: SharedScopes, scope: string): string | null {
  if (shared === null) return SHARING_UNKNOWN;
  return shared.has(scope) ? 'Your web apps can read this folder.' : null;
}

/** Says where a new memory goes when others can read it, before Save is pressed. */
export function addBoxNote(shared: SharedScopes, scope: string): string | null {
  const note = shareNote(shared, scope);
  return note === null || shared === null ? note : `Saves to ${folderName(scope)}. ${note}`;
}

/** An app wrote this as an instruction to other apps, so the person should notice it. */
export function isInstruction(entry: Pick<MemoryEntry, 'type' | 'source'>): boolean {
  return entry.type === 'procedural' && entry.source.startsWith('connector');
}

export function savedBy(entry: MemoryEntry): string {
  const app = (entry.metadata?.connector as { app?: unknown } | undefined)?.app;
  if (entry.source.startsWith('connector')) {
    return typeof app === 'string' && app ? `Saved by ${tameOneLine(app, 80)}, as the app reported` : 'Saved by a web app';
  }
  if (entry.source.startsWith('mcp:')) return `Saved by ${tameOneLine(entry.source.slice(4).split('@')[0]!, 80)}, as the app reported`;
  return entry.source === 'manual' || entry.source.startsWith('mobile') ? 'Saved by you' : `From ${entry.source}`;
}

export interface SummaryPoint {
  kind: 'heading' | 'point' | 'text';
  text: string;
  /** Places in the page's list of source memories, counted from 1. */
  sources: number[];
}

export function summaryPoints(view: Pick<LivingPageView, 'content' | 'cited_ids'>): SummaryPoint[] {
  const out: SummaryPoint[] = [];
  for (const raw of view.content.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    if (line === '' || line === '---') continue;
    const sources: number[] = [];
    const text = line
      .replace(/\s*\[m:([A-Za-z0-9_-]{2,80})\]/g, (_all, id: string) => {
        const at = view.cited_ids.indexOf(id) + 1;
        if (at > 0 && !sources.includes(at)) sources.push(at);
        return '';
      })
      .trim();
    if (/^#{1,6}\s/.test(text)) out.push({ kind: 'heading', text: plainLine(text), sources });
    else if (plainLine(text) !== '') out.push({ kind: /^[-*+]\s/.test(text) ? 'point' : 'text', text: plainLine(text), sources });
  }
  return out;
}

/** What a summary shows before Read more: the first points, without headings. */
export function firstPoints(points: readonly SummaryPoint[], count = 3): SummaryPoint[] {
  return points.filter((p) => p.kind !== 'heading').slice(0, count);
}

export function newSummaryKey(name: string): string | null {
  if (/^(me|about me|myself)$/i.test(name.trim())) return 'me';
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return slug === '' ? null : `topic:${slug}`;
}

export function newSummaryRequest(name: string, key: string): string {
  return `Make a NorthKeep summary ${key === 'me' ? 'about me' : `about “${name.trim()}”`} from my memories. Save it with page_update, key "${key}", and link each point to its memory.`;
}

export function refreshSummaryRequest(page: Pick<LivingPageView, 'title' | 'key' | 'scope'>): string {
  return `Refresh my NorthKeep summary “${page.title || page.key}” (${page.key}, in ${page.scope}) from my latest memories, and link each point to its memory.`;
}
