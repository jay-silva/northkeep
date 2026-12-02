import {
  isLivingPageDoc,
  isProjectPaperwork,
  isProjectScope,
  LIVING_PAGE_KINDS,
  LivingPageError,
  parseLivingPageKey,
  type LivingPageKind,
  type LivingPageSectionUpdate,
  type LivingPageView,
  type MemoryEntry,
} from '@northkeep/core';
import { createOllamaClient, EXTRACT_MODEL, type OllamaClient } from '@northkeep/librarian';
import type { WithVault } from './shareCmd.js';

function isLivingPageKind(value: string): value is LivingPageKind {
  return (LIVING_PAGE_KINDS as readonly string[]).includes(value);
}

/**
 * `northkeep pages list [--scope <scope>] [--kind <kind>] [--stale] [--json]`
 */
export async function pagesListCmd(
  options: { scope?: string; kind?: string; stale?: boolean; json?: boolean },
  withVault: WithVault,
  fail: (m: string) => never,
): Promise<void> {
  let kind: LivingPageKind | undefined;
  if (options.kind !== undefined) {
    const trimmed = options.kind.trim();
    if (!isLivingPageKind(trimmed)) {
      fail(`Invalid page kind "${options.kind}". Use one of: ${LIVING_PAGE_KINDS.join(', ')}.`);
    }
    kind = trimmed;
  }
  const scope = options.scope?.trim();
  if (scope !== undefined) {
    if (scope.length === 0 || isProjectScope(scope)) {
      fail('Scope must be a collection scope name (not a project:* scope).');
    }
  }
  const res = await withVault((vault) =>
    vault.listLivingPages({
      ...(kind ? { kind } : {}),
      ...(scope ? { scope } : {}),
      ...(options.stale ? { staleOnly: true } : {}),
      limit: 200,
    }),
  );
  if (options.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (res.pages.length === 0) {
    console.log(options.stale ? 'No dirty Living Pages need recompilation.' : 'No Living Pages yet.');
    return;
  }
  for (const p of res.pages) {
    const tags = [p.dirty ? 'dirty' : null, p.user_edited_at ? 'owner-edited' : null].filter(Boolean);
    const suffix = tags.length > 0 ? ` (${tags.join(', ')})` : '';
    const summary = p.summary_line ? `: ${p.summary_line}` : '';
    console.log(`${p.key} [${p.scope}] ${p.title}${suffix}${summary}`);
  }
}

interface CompileSnapshotTarget {
  key: string;
  scope: string;
  title: string;
  entityKind: string | null;
  expectedRevision: string | null;
  userEditedAt: string | null;
  existingContent: string | null;
  memories: Array<{ id: string; type: string; content: string; created_at: string; confirmed: boolean }>;
}

function buildCompilePrompt(target: CompileSnapshotTarget): string {
  const memoryLines = target.memories.map(
    (m) => `[m:${m.id}] (${m.type}${m.confirmed ? ', user-confirmed' : ''}, ${m.created_at.slice(0, 10)}): ${m.content}`,
  );
  const existingNote = target.existingContent
    ? `\nExisting Living Page markdown:\n${target.existingContent}\n`
    : '';
  const authorityNote = target.userEditedAt
    ? '\nIMPORTANT: The owner has edited this page. Only populate "recentUpdates" and preserve existing Summary, Key Facts, and Disputed sections unless adding new updates.\n'
    : '';
  return [
    `Compile a structured Living Page for "${target.key}" (collection "${target.scope}") from the verified Layer-1 memories below.`,
    'Rules:',
    '1. Every non-empty line in Summary, Key Facts, Disputed / Unresolved, and Recent Updates MUST include valid [m:<id>] citations from the memory list.',
    '2. Never drop user-confirmed facts when compiling. Never invent facts not present in the memories.',
    '3. Keep Summary under 1000 chars.',
    '4. Respond with JSON only: {"title":"...","entity_kind":null,"summary":"...","key_facts":"...","disputed":"...","recent_updates":"..."}.',
    authorityNote,
    existingNote,
    'Layer-1 memories:',
    ...memoryLines,
  ].join('\n');
}

interface CompiledJson {
  title?: unknown;
  entity_kind?: unknown;
  summary?: unknown;
  key_facts?: unknown;
  disputed?: unknown;
  recent_updates?: unknown;
}

function parseCompiledSections(raw: string, userEdited: boolean): { title?: string; entityKind?: string | null; sections: LivingPageSectionUpdate } {
  const parsed = JSON.parse(raw) as CompiledJson;
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined);
  const sections: LivingPageSectionUpdate = userEdited
    ? { ...(str(parsed.recent_updates) !== undefined ? { recentUpdates: str(parsed.recent_updates)! } : {}) }
    : {
        ...(str(parsed.summary) !== undefined ? { summary: str(parsed.summary)! } : {}),
        ...(str(parsed.key_facts) !== undefined ? { keyFacts: str(parsed.key_facts)! } : {}),
        ...(str(parsed.disputed) !== undefined ? { disputed: str(parsed.disputed)! } : {}),
        ...(str(parsed.recent_updates) !== undefined ? { recentUpdates: str(parsed.recent_updates)! } : {}),
      };
  const title = typeof parsed.title === 'string' && parsed.title.trim().length > 0 ? parsed.title.trim() : undefined;
  const entityKind = parsed.entity_kind === null || typeof parsed.entity_kind === 'string' ? parsed.entity_kind : undefined;
  return { ...(title ? { title } : {}), ...(entityKind !== undefined ? { entityKind } : {}), sections };
}

/**
 * `northkeep pages compile [page] [--scope <scope>] [--all] [--model <model>] [--json]`
 *
 * Snapshot read & final CAS write happen inside `withVault`; Ollama inference
 * runs strictly outside the vault file lock (ADR 0101 §6.3).
 */
export async function pagesCompileCmd(
  pageArg: string | undefined,
  options: { scope?: string; all?: boolean; model?: string; json?: boolean },
  withVault: WithVault,
  fail: (m: string) => never,
  ollamaClient?: OllamaClient,
): Promise<void> {
  if (!pageArg && !options.all) {
    fail('Provide a Living Page key (e.g., me, person:riley) or pass --all to compile dirty pages.');
  }
  if (pageArg && options.all) {
    fail('Use either a specific page key or --all, not both.');
  }
  const scopeFilter = options.scope?.trim();
  if (scopeFilter !== undefined && (scopeFilter.length === 0 || isProjectScope(scopeFilter))) {
    fail('Scope must be a collection scope name (not a project:* scope).');
  }
  const parsedKey = pageArg ? parseLivingPageKey(pageArg) : null;
  if (pageArg && !parsedKey) {
    fail(`Invalid Living Page key "${pageArg}". Expected me, person:<slug>, org:<slug>, property:<slug>, or topic:<slug>.`);
  }

  // Step 1: Gather snapshot under lock (and mark nothing written).
  const targets = await withVault((vault): CompileSnapshotTarget[] => {
    const collectMemories = (scope: string) =>
      vault
        .list({ scope })
        .filter((e: MemoryEntry) => !isProjectPaperwork(e) && !isLivingPageDoc(e))
        .map((e: MemoryEntry) => {
          const conf = (e.metadata?.confirmed as { by?: unknown } | undefined)?.by === 'user';
          return { id: e.id, type: e.type, content: e.content, created_at: e.created_at, confirmed: conf };
        });

    if (options.all) {
      const list = vault.listLivingPages({
        ...(scopeFilter ? { scope: scopeFilter } : {}),
        staleOnly: true,
        limit: 200,
      });
      return list.pages.map((p) => {
        const view = vault.getLivingPage({ key: p.key, scope: p.scope });
        return {
          key: view.key,
          scope: view.scope,
          title: view.title,
          entityKind: view.entity_kind,
          expectedRevision: view.revision,
          userEditedAt: view.user_edited_at,
          existingContent: view.content,
          memories: collectMemories(view.scope),
        };
      });
    }

    const key = parsedKey!.key;
    try {
      const view = vault.getLivingPage({ key, ...(scopeFilter ? { scope: scopeFilter } : {}) });
      return [
        {
          key: view.key,
          scope: view.scope,
          title: view.title,
          entityKind: view.entity_kind,
          expectedRevision: view.revision,
          userEditedAt: view.user_edited_at,
          existingContent: view.content,
          memories: collectMemories(view.scope),
        },
      ];
    } catch (err) {
      if (!(err instanceof LivingPageError) || err.code !== 'not_found') {
        throw err;
      }
      const targetScope = scopeFilter ?? 'personal';
      return [
        {
          key,
          scope: targetScope,
          title: parsedKey!.kind === 'me' ? 'Me' : parsedKey!.slug.replace(/-/g, ' '),
          entityKind: null,
          expectedRevision: null,
          userEditedAt: null,
          existingContent: null,
          memories: collectMemories(targetScope),
        },
      ];
    }
  });

  if (targets.length === 0) {
    console.log(options.json ? JSON.stringify({ compiled: [], dirty_remaining: 0 }, null, 2) : 'No dirty Living Pages need recompilation.');
    return;
  }

  // Step 2: Run Ollama inference strictly OUTSIDE the vault file lock (ADR 0101 §6.3).
  const ollama = ollamaClient ?? createOllamaClient();
  const available = await ollama.available();
  if (!available) {
    fail(
      `Ollama is unavailable or model "${options.model ?? EXTRACT_MODEL}" is not pulled. ` +
        `${targets.length} Living Page(s) remain flagged dirty (dirty_since preserved); start Ollama and run "northkeep pages compile" again.`,
    );
  }

  const compiledOutputs: Array<{
    target: CompileSnapshotTarget;
    title: string;
    entityKind: string | null;
    sections: LivingPageSectionUpdate;
  }> = [];

  for (const target of targets) {
    if (target.memories.length === 0 && target.existingContent === null) {
      fail(`No Layer-1 memories in "${target.scope}" to compile into "${target.key}".`);
    }
    const raw = await ollama.generateJson(buildCompilePrompt(target), {
      ...(options.model ? { model: options.model } : {}),
    });
    const parsed = parseCompiledSections(raw, target.userEditedAt !== null);
    compiledOutputs.push({
      target,
      title: parsed.title ?? target.title,
      entityKind: parsed.entityKind !== undefined ? parsed.entityKind : target.entityKind,
      sections: parsed.sections,
    });
  }

  // Step 3: Commit under lock with optimistic CAS (`expectedRevision`).
  const results: LivingPageView[] = await withVault((vault) => {
    const updated: LivingPageView[] = [];
    for (const item of compiledOutputs) {
      const view = vault.updateLivingPage({
        key: item.target.key,
        scope: item.target.scope,
        title: item.title,
        entityKind: item.entityKind,
        sections: item.sections,
        expectedRevision: item.target.expectedRevision,
        actor: 'agent',
        source: 'cli:pages-compile',
        compiler: options.model ? `ollama:${options.model}` : 'ollama',
      });
      updated.push(view);
    }
    if (updated.length > 0) vault.save();
    return updated;
  });

  if (options.json) {
    console.log(JSON.stringify({ compiled: results }, null, 2));
    return;
  }
  for (const v of results) {
    console.log(`✓ Compiled ${v.key} [${v.scope}] (revision ${v.revision})`);
  }
}
