import { readNerReply } from '@northkeep/core';

export type NerEntityKind = 'person' | 'org' | 'location';

export interface NerEntity {
  text: string;
  kind: NerEntityKind;
}

export interface NerPass {
  id: string;
  kind: NerEntityKind;
  buildPrompt(text: string): string;
}

export interface NerPassEvent {
  pass: string;
  ok: boolean;
  ms: number;
  raw?: string;
  error?: string;
}

export interface RunPerKindOptions {
  onPass?: (event: NerPassEvent) => void;
  perPassTimeoutMs?: number;
  totalBudgetMs?: number;
  now?: () => number;
}

export const PER_PASS_TIMEOUT_MS = 12_000;
export const TOTAL_BUDGET_MS = 30_000;

export const MIN_PASS_BUDGET_MS = 2_000;

export class NerPassTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NerPassTimeoutError';
  }
}

export const MAX_ENTITIES_PER_PASS = 40;

export const NER_PROMPT_TEXT_MARKER = '\nText:\n';

export function extractNerText(prompt: string): string | null {
  const i = prompt.indexOf(NER_PROMPT_TEXT_MARKER);
  return i >= 0 ? prompt.slice(i + NER_PROMPT_TEXT_MARKER.length) : null;
}

export const NER_PASSES: NerPass[] = [
  {
    id: 'person',
    kind: 'person',
    buildPrompt: (text) => `Find every person's name in the text. Respond with JSON only.
Example text: Email Dana Whitfield about the meeting with Dr. Alan Voss.
Example reply: {"entities":[{"text":"Dana Whitfield","kind":"person"},{"text":"Alan Voss","kind":"person"}]}
Copy each name EXACTLY as it appears. Skip titles alone, job roles, and generic words. Reply {"entities":[]} if none.
Text:
${text}`,
  },
  {
    id: 'org',
    kind: 'org',
    buildPrompt: (text) => `Find every organization name in the text: companies, employers, agencies, clinics, schools, courts, and associations. Respond with JSON only.
Example text: She joined Ridgeline Capital after leaving Bayview Health Cooperative.
Example reply: {"entities":[{"text":"Ridgeline Capital","kind":"org"},{"text":"Bayview Health Cooperative","kind":"org"}]}
Copy each name EXACTLY as it appears. Skip generic phrases like "the company". Reply {"entities":[]} if none.
Text:
${text}`,
  },
  {
    id: 'street',
    kind: 'location',
    buildPrompt: (text) => `Find every street address or street name in the text. Respond with JSON only.
Example text: The unit on Calder Avenue is nicer than the one at 44 Birchwood Lane.
Example reply: {"entities":[{"text":"Calder Avenue","kind":"location"},{"text":"44 Birchwood Lane","kind":"location"}]}
Copy each EXACTLY as it appears. Skip cities and countries in this list. Reply {"entities":[]} if none.
Text:
${text}`,
  },
  {
    id: 'place',
    kind: 'location',
    buildPrompt: (text) => `Find every city, town, region, or named place or building in the text. Respond with JSON only.
Example text: She drove from Marlow Falls to the Kestrel Harbor ferry terminal.
Example reply: {"entities":[{"text":"Marlow Falls","kind":"location"},{"text":"Kestrel Harbor","kind":"location"}]}
Copy each EXACTLY as it appears. Skip street addresses in this list. Reply {"entities":[]} if none.
Text:
${text}`,
  },
];

export function salvageEntityJson(raw: string): string {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  const sliced = start >= 0 && end > start ? raw.slice(start, end + 1) : raw;
  return sliced.replace(/"(text|kind)":\s*"(?:text|kind)":/g, '"$1":');
}

export function parseEntityReply(raw: string, kind: NerEntityKind): NerEntity[] {
  let list: Array<{ text: string }>;
  try {
    list = readNerReply(salvageEntityJson(raw));
  } catch {
    throw new Error('unreadable reply');
  }
  if (list.length > MAX_ENTITIES_PER_PASS) throw new Error('too many entities in one reply');
  const out: NerEntity[] = [];
  for (const record of list) {
    const span = record.text.trim();
    if (span.length < 2 || span.length > 100) continue;
    out.push({ text: span, kind });
  }
  return out;
}

export function mergeEntities(perPass: NerEntity[][]): NerEntity[] {
  const seen = new Set<string>();
  const kept: NerEntity[] = [];
  for (const list of perPass) {
    for (const entity of list) {
      const key = entity.text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      kept.push(entity);
    }
  }
  return kept;
}

export async function runPerKindNer(
  text: string,
  callModel: (prompt: string, timeoutMs: number) => Promise<string>,
  options: RunPerKindOptions = {},
): Promise<string> {
  const perPassTimeout = options.perPassTimeoutMs ?? PER_PASS_TIMEOUT_MS;
  const budget = options.totalBudgetMs ?? TOTAL_BUDGET_MS;
  const now = options.now ?? Date.now;
  const started = now();

  const lists: NerEntity[][] = [];
  const failures: string[] = [];
  let timedOut = false;
  for (const pass of NER_PASSES) {
    if (timedOut) {
      failures.push(`${pass.id}: skipped, earlier pass timed out`);
      options.onPass?.({ pass: pass.id, ok: false, ms: 0, error: 'skipped: earlier pass timed out' });
      continue;
    }
    const remaining = budget - (now() - started);
    if (remaining < MIN_PASS_BUDGET_MS) {
      failures.push(`${pass.id}: skipped, time budget exhausted`);
      options.onPass?.({ pass: pass.id, ok: false, ms: 0, error: 'skipped: time budget exhausted' });
      continue;
    }
    const passStart = now();
    try {
      const raw = salvageEntityJson(
        await callModel(pass.buildPrompt(text), Math.min(perPassTimeout, remaining)),
      );
      lists.push(parseEntityReply(raw, pass.kind));
      options.onPass?.({ pass: pass.id, ok: true, ms: now() - passStart, raw });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failures.push(`${pass.id}: ${message}`);
      options.onPass?.({ pass: pass.id, ok: false, ms: now() - passStart, error: message });
      if (err instanceof NerPassTimeoutError) timedOut = true;
    }
  }

  if (lists.length === 0) {
    throw new Error(`All ${NER_PASSES.length} NER passes failed: ${failures.join('; ')}`);
  }
  if (failures.length > 0) {
    throw new Error(`${failures.length} of ${NER_PASSES.length} NER passes failed: ${failures.join('; ')}`);
  }
  return JSON.stringify({ entities: mergeEntities(lists) });
}
