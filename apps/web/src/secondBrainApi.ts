import { createHash } from 'node:crypto';
import fs from 'node:fs';
import {
  buildGardenerReport,
  deriveVaultSyncKey,
  formatGardenerBriefLines,
  isLivingPageDoc,
  isLivingPageProposal,
  isMemoryType,
  isProjectPaperwork,
  isProjectScope,
  listProjectViews,
  LivingPageError,
  loadDeviceSecret,
  memzero,
  MEMORY_TYPES,
  namedText,
  parseLivingPageKey,
  quoted,
  quotedAppName,
  SummaryTextError,
  summaryChange,
  summaryPlace,
  tameOneLine,
  writePlainSummary,
  type LivingPageKind,
  type LivingPageProposalView,
  type LivingPageSectionUpdate,
  type LivingPageView,
  type MemoryEntry,
  type MemoryType,
  type Vault,
} from '@northkeep/core';
import { readCallLog, type CallLogEntry } from '@northkeep/mcp-server';
import { createOllamaClient, EXTRACT_MODEL, ollamaState } from '@northkeep/librarian';
import {
  approveBrainMemberClient,
  createSharedBrainClient,
  deriveSyncCreds,
  isV2MigratedVault,
  joinApprovedBrainClient,
  loadSyncConfig,
  migrateVaultToV2,
  respondBrainPairingClient,
  revokeAndRotateBrainClient,
  saveSyncConfig,
  startBrainPairingClient,
  syncPersonalV2Cycle,
  syncSharedBrainClient,
  syncState,
  type V2ClientOptions,
} from '@northkeep/sync';
import { LockedError, type UiSession } from './session.js';
import {
  buildBrainConstellation,
  computePageBacklinks,
  suggestInboxDestinations,
} from './editorialBrain.js';

export interface SecondBrainApiResponse {
  status: number;
  body: unknown;
}

const ok = (body: unknown): SecondBrainApiResponse => ({ status: 200, body });
const bad = (status: number, message: string): SecondBrainApiResponse => ({
  status,
  body: { error: message },
});

const VALID_KINDS = new Set<LivingPageKind>(['me', 'person', 'org', 'property', 'topic']);
const SCOPE_RE = /^[a-z0-9:_.-]{1,64}$/i;

function parseJsonBody<T>(body: Buffer): T {
  if (body.length === 0) return {} as T;
  try {
    return JSON.parse(body.toString('utf8')) as T;
  } catch {
    throw new SecondBrainRequestError(400, 'Invalid JSON body.');
  }
}

export class SecondBrainRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'SecondBrainRequestError';
    this.status = status;
  }
}

function parseBoolParam(raw: string | null): boolean {
  return raw === '1' || raw === 'true';
}

function parseBoundedInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function requireSyncSetup(): { serverUrl: string; deviceSecret: Buffer; accountId: string; token: string; opts: V2ClientOptions } {
  const cfg = loadSyncConfig();
  if (!cfg) {
    throw new SecondBrainRequestError(400, 'Sync is not configured.');
  }
  let deviceSecret: Buffer;
  try {
    deviceSecret = loadDeviceSecret();
  } catch {
    throw new SecondBrainRequestError(400, 'No device secret found. Run "northkeep init" first.');
  }
  const { accountId, token } = deriveSyncCreds(deviceSecret);
  return {
    serverUrl: cfg.serverUrl,
    deviceSecret,
    accountId,
    token,
    opts: { serverUrl: cfg.serverUrl, token },
  };
}

function publicCapturedMemory(entry: MemoryEntry) {
  return {
    id: entry.id,
    content: entry.content,
    type: entry.type,
    scope: entry.scope,
    source: entry.source,
    created_at: entry.created_at,
    due_at: entry.due_at,
    expires_at: entry.expires_at,
    review_after: entry.review_after,
  };
}

function parseOptionalIsoDate(raw: unknown, field: string): string | null | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new SecondBrainRequestError(400, `${field} must be an ISO timestamp string.`);
  }
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) {
    throw new SecondBrainRequestError(400, `${field} must be a valid ISO timestamp.`);
  }
  return new Date(parsed).toISOString();
}

function describePulseTool(row: CallLogEntry): string {
  const scope = typeof row.params?.scope === 'string'
    ? row.params.scope
    : Array.isArray(row.disclosed_scopes) && row.disclosed_scopes[0]
      ? row.disclosed_scopes[0]
      : '';
  const target = scope ? ` (${scope})` : '';
  if (row.denied) return `Blocked ${row.tool}${target}`;
  if (!row.ok) return `Failed ${row.tool}${target}`;
  switch (row.tool) {
    case 'brain_context': return `Oriented session${target}`;
    case 'brain_brief': return 'Read brain brief';
    case 'brain_capture': return 'Captured note to Inbox';
    case 'gardener_queue': return 'Checked Gardener refresh queue';
    case 'page_propose_refresh': return `Proposed Living Page refresh${target}`;
    case 'page_update': return `Updated Living Page${target}`;
    case 'page_get': return `Read Living Page${target}`;
    case 'page_list': return `Listed Living Pages${target}`;
    case 'project_wrap': return `Wrapped up project${target}`;
    case 'project_milestone_confirm': return `Confirmed milestone${target}`;
    case 'project_checkpoint': return `Saved project checkpoint${target}`;
    case 'project_resume': return `Resumed project${target}`;
    case 'project_create': return `Created project${target}`;
    case 'project_update': return `Updated project${target}`;
    case 'memory_remember': return `Saved memory${target}`;
    case 'memory_retrieve': return `Searched memories${target}`;
    case 'memory_edit': return `Edited memory${target}`;
    case 'memory_forget': return `Forgot memory${target}`;
    case 'orient_hook': return `Hook oriented session${target}`;
    default: return `${row.tool.replace(/_/g, ' ')}${target}`;
  }
}

interface CompileTargetSnapshot {
  key: string;
  scope: string;
  title: string;
  entityKind: string | null;
  expectedRevision: string | null;
  userEditedAt: string | null;
  existingContent: string | null;
  memories: Array<{ id: string; type: string; content: string; created_at: string; confirmed: boolean }>;
}

const COMPILE_CITE_RE = /\[m:([A-Za-z0-9_-]{2,80})\]/g;

function filterCitedLines(raw: unknown, validIds: ReadonlySet<string>): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const kept = raw
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => {
      if (!line.trim()) return false;
      COMPILE_CITE_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = COMPILE_CITE_RE.exec(line)) !== null) {
        if (validIds.has(m[1]!.toLowerCase())) return true;
      }
      return false;
    });
  return kept.length > 0 ? kept.join('\n') : undefined;
}

function buildWebCompilePrompt(target: CompileTargetSnapshot): string {
  const memoryLines = target.memories.map(
    (m) => `[m:${m.id}] (${m.type}${m.confirmed ? ', user-confirmed' : ''}, ${m.created_at.slice(0, 10)}): ${m.content}`,
  );
  const existingNote = target.existingContent
    ? `\nExisting Living Page markdown:\n${target.existingContent}\n`
    : '';
  const authorityNote = target.userEditedAt
    ? '\nIMPORTANT: The owner has edited this page. Only populate "recent_updates" and preserve existing Summary, Key Facts, and Disputed sections unless adding new updates.\n'
    : '';
  return [
    `Compile a structured Living Page for "${target.key}" (collection "${target.scope}") from the verified Layer-1 memories below.`,
    'Rules:',
    '1. Every non-empty line in summary, key_facts, disputed, and recent_updates MUST include valid [m:<id>] citations from the memory list. If no verified [m:<id>] facts apply to a section, leave that section as "" (never write "None" or uncited notes).',
    '2. Never drop user-confirmed facts when compiling. Never invent facts not present in the memories.',
    '3. Keep summary under 1000 chars.',
    '4. Respond with JSON only: {"title":"...","entity_kind":null,"summary":"...","key_facts":"...","disputed":"...","recent_updates":"..."}.',
    `5. Only cite memories actually about "${target.key}"; omit unrelated memories from the scope even if no facts remain.`,
    authorityNote,
    existingNote,
    'Layer-1 memories:',
    ...memoryLines,
  ].join('\n');
}

function parseCompiledSections(
  raw: string,
  userEdited: boolean,
  validIds: ReadonlySet<string>,
): { title?: string; entityKind?: string | null; sections: LivingPageSectionUpdate } {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const summary = filterCitedLines(parsed.summary, validIds);
  const keyFacts = filterCitedLines(parsed.key_facts, validIds);
  const disputed = filterCitedLines(parsed.disputed, validIds);
  const recentUpdates = filterCitedLines(parsed.recent_updates, validIds);
  const sections: LivingPageSectionUpdate = userEdited
    ? { ...(recentUpdates !== undefined ? { recentUpdates } : {}) }
    : {
        ...(summary !== undefined ? { summary } : {}),
        ...(keyFacts !== undefined ? { keyFacts } : {}),
        ...(disputed !== undefined ? { disputed } : {}),
        ...(recentUpdates !== undefined ? { recentUpdates } : {}),
      };
  const title = typeof parsed.title === 'string' && parsed.title.trim().length > 0 ? parsed.title.trim() : undefined;
  const entityKind = parsed.entity_kind === null || typeof parsed.entity_kind === 'string' ? parsed.entity_kind : undefined;
  return { ...(title ? { title } : {}), ...(entityKind !== undefined ? { entityKind } : {}), sections };
}

/** What the person is asked to approve, worked out from both exact texts (ADR 0114 D7). */
function withChange(vault: Vault, prop: LivingPageProposalView) {
  let current = null;
  try {
    current = vault.getLivingPage({ key: prop.key, scope: prop.scope });
  } catch (err) {
    if (!(err instanceof LivingPageError) || err.code !== 'not_found') throw err;
  }
  const memories = new Map(vault.list({ includeSuperseded: true }).map((e) => [e.id, e]));
  const change = summaryChange(current, prop, (id) => memories.get(id)?.content ?? null);
  return { ...prop, ...heading(prop), change };
}

/** `said` is the app's own words, already in quotes they cannot close. */
function heading(prop: LivingPageProposalView) {
  return {
    place: summaryPlace(prop.key, prop.scope),
    said: { app: quotedAppName(prop.proposed_by), title: quoted(prop.title || prop.key, 200), reason: prop.summary ? quoted(prop.summary, 200) : null },
  };
}

/** Compares only the one on screen (`show`, else the first): a long queue must not stall every live update. */
function proposalsToShow(vault: Vault, list: LivingPageProposalView[], show: string | null) {
  const at = Math.max(0, list.findIndex((p) => p.id === show));
  return list.map((p, i) => (i === at ? withChange(vault, p) : { ...p, ...heading(p), change: null }));
}

export async function handleSecondBrainApi(
  session: UiSession,
  method: string,
  route: string,
  query: URLSearchParams,
  body: Buffer,
): Promise<SecondBrainApiResponse | null> {
  if (method === 'GET' && route === '/api/pages/compiler-status') {
    const state = await ollamaState().catch(() => 'not-installed' as const);
    const available = state === 'ready' ? await createOllamaClient().available().catch(() => false) : false;
    return ok({ available, state, model: EXTRACT_MODEL });
  }

  if (method === 'GET' && route === '/api/pages') {
    const kindRaw = query.get('kind')?.trim();
    const kind = kindRaw && VALID_KINDS.has(kindRaw as LivingPageKind) ? (kindRaw as LivingPageKind) : undefined;
    if (kindRaw && !kind) return bad(400, 'kind must be one of: me, person, org, property, topic.');
    const scope = query.get('scope')?.trim() || undefined;
    const staleOnly = parseBoolParam(query.get('stale_only'));
    const limit = parseBoundedInt(query.get('limit'), 100, 1, 200);
    return ok(
      await session.withVault((vault) =>
        vault.listLivingPages({ kind, scope, staleOnly, limit }),
      ),
    );
  }

  if (method === 'GET' && route === '/api/pages/get') {
    const key = query.get('key')?.trim().toLowerCase() ?? '';
    if (!key) return bad(400, 'key query parameter is required.');
    const scope = query.get('scope')?.trim() || undefined;
    const history = parseBoolParam(query.get('history'));
    return ok(
      await session.withVault((vault) => {
        const view = vault.getLivingPage({ key, scope }, { history });
        const byId = new Map(
          vault.list({ includeSuperseded: true, includeForgotten: true }).map((e) => [e.id, e]),
        );
        const cited_memories: Record<
          string,
          { id: string; content: string; type: string; scope: string; source: string; created_at: string; forgotten: boolean }
        > = {};
        for (const id of view.cited_ids) {
          const entry = byId.get(id);
          if (entry) {
            cited_memories[id] = {
              id: entry.id,
              content: entry.content,
              type: entry.type,
              scope: entry.scope,
              source: entry.source,
              created_at: entry.created_at,
              forgotten: entry.forgotten_at !== null,
            };
          }
        }
        const backlinks = computePageBacklinks(vault, view.key, view.scope);
        const rawProp = vault.listLivingPageProposals({ key: view.key, scope: view.scope })[0] ?? null;
        const pending_proposal = rawProp ? withChange(vault, rawProp) : null;
        return { ...view, cited_memories, backlinks, pending_proposal };
      }),
    );
  }

  if (method === 'POST' && route === '/api/pages/update') {
    const req = parseJsonBody<{
      key?: string;
      scope?: string;
      title?: string;
      entity_kind?: string | null;
      sections?: LivingPageSectionUpdate;
      content?: string;
      expected_revision?: string | null;
    }>(body);
    const key = typeof req.key === 'string' ? req.key.trim().toLowerCase() : '';
    const title = typeof req.title === 'string' ? req.title.trim() : '';
    if (!key) return bad(400, 'key is required.');
    if (!title) return bad(400, 'title is required.');
    if (req.content === undefined && req.sections === undefined) {
      return bad(400, 'content or sections is required.');
    }
    return ok(
      await session.withVault((vault) => {
        const view = vault.updateLivingPage({
          key,
          scope: typeof req.scope === 'string' ? req.scope.trim() || 'personal' : undefined,
          title,
          entityKind: req.entity_kind ?? undefined,
          sections: req.sections,
          content: req.content,
          expectedRevision: req.expected_revision ?? null,
          actor: 'owner',
          source: 'web:owner',
        });
        vault.save();
        return view;
      }),
    );
  }

  // The app's own editor. It sends plain text, so a line a person writes is saved
  // as a memory in the same folder and the summary points at it.
  if (method === 'POST' && route === '/api/pages/write') {
    const req = parseJsonBody<{ key?: string; scope?: string; title?: string; text?: string; expected_revision?: string | null }>(body);
    const key = typeof req.key === 'string' ? req.key.trim().toLowerCase() : '';
    const title = typeof req.title === 'string' ? req.title.trim() : '';
    const text = typeof req.text === 'string' ? req.text : '';
    const scope = (typeof req.scope === 'string' && req.scope.trim()) || 'personal';
    try {
      return ok(
        await session.withVault((vault) => {
          const view = writePlainSummary(vault, {
            key, scope, title, text, expectedRevision: req.expected_revision ?? null, source: 'web:owner', memorySource: 'manual',
          });
          vault.save(); // nothing above reaches the file if any step refused
          return view;
        }),
      );
    } catch (error) {
      if (error instanceof SummaryTextError) return bad(400, error.message);
      throw error;
    }
  }

  if (method === 'POST' && route === '/api/pages/compile') {
    const req = parseJsonBody<{
      key?: string;
      scope?: string;
      all?: boolean;
      model?: string;
    }>(body);
    const keyArg = typeof req.key === 'string' && req.key.trim() ? req.key.trim().toLowerCase() : undefined;
    const scopeFilter = typeof req.scope === 'string' && req.scope.trim() ? req.scope.trim() : undefined;
    if (scopeFilter !== undefined && isProjectScope(scopeFilter)) {
      return bad(400, 'Living Pages belong to collection scopes (e.g. personal, work), not project scopes.');
    }
    const parsedKey = keyArg ? parseLivingPageKey(keyArg) : null;
    if (keyArg && !parsedKey) {
      return bad(400, `Invalid Living Page key "${keyArg}". Use me, topic:<slug>, person:<slug>, org:<slug>, or property:<slug>.`);
    }

    const targets = await session.withVault((vault): CompileTargetSnapshot[] => {
      const collectMemories = (scope: string) =>
        vault
          .list({ scope })
          .filter((e: MemoryEntry) => !isProjectPaperwork(e) && !isLivingPageDoc(e) && !isLivingPageProposal(e))
          .map((e: MemoryEntry) => {
            const conf = (e.metadata?.confirmed as { by?: unknown } | undefined)?.by === 'user';
            return { id: e.id, type: e.type, content: e.content, created_at: e.created_at, confirmed: conf };
          });

      if (!parsedKey) {
        const dirtyList = vault.listLivingPages({
          ...(scopeFilter ? { scope: scopeFilter } : {}),
          staleOnly: true,
          limit: 200,
        });
        if (dirtyList.pages.length > 0) {
          return dirtyList.pages.map((p) => {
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
        const existingTotal = vault.listLivingPages({ limit: 1 }).pages.length;
        if (existingTotal === 0) {
          const defaultScope = scopeFilter ?? 'personal';
          const mems = collectMemories(defaultScope);
          if (mems.length > 0) {
            return [{
              key: 'me',
              scope: defaultScope,
              title: 'Me',
              entityKind: null,
              expectedRevision: null,
              userEditedAt: null,
              existingContent: null,
              memories: mems,
            }];
          }
        }
        return [];
      }

      try {
        const view = vault.getLivingPage({ key: parsedKey.key, ...(scopeFilter ? { scope: scopeFilter } : {}) });
        return [{
          key: view.key,
          scope: view.scope,
          title: view.title,
          entityKind: view.entity_kind,
          expectedRevision: view.revision,
          userEditedAt: view.user_edited_at,
          existingContent: view.content,
          memories: collectMemories(view.scope),
        }];
      } catch (err) {
        if (!(err instanceof LivingPageError) || err.code !== 'not_found') throw err;
        const targetScope = scopeFilter ?? 'personal';
        return [{
          key: parsedKey.key,
          scope: targetScope,
          title: parsedKey.kind === 'me' ? 'Me' : parsedKey.slug.replace(/-/g, ' '),
          entityKind: null,
          expectedRevision: null,
          userEditedAt: null,
          existingContent: null,
          memories: collectMemories(targetScope),
        }];
      }
    });

    if (targets.length === 0) {
      return ok({ ok: true, compiled: [], skipped: [], message: 'All Living Pages are already up to date.' });
    }

    const modelName = typeof req.model === 'string' && req.model.trim() ? req.model.trim() : EXTRACT_MODEL;
    const ollama = createOllamaClient();
    const available = await ollama.available();
    if (!available) {
      return {
        status: 503,
        body: {
          error:
            'Ollama is not running locally (or the extraction model is not pulled). Start Ollama to compile pages locally, or ask Claude / Cursor to create Living Pages with page_update.',
          code: 'ollama_unavailable',
        },
      };
    }

    const compiledOutputs: Array<{
      target: CompileTargetSnapshot;
      title: string;
      entityKind: string | null;
      sections: LivingPageSectionUpdate;
    }> = [];
    const skipped: Array<{ key: string; scope: string; reason: string }> = [];

    for (const target of targets) {
      if (target.memories.length === 0) {
        skipped.push({
          key: target.key,
          scope: target.scope,
          reason: 'Nothing is saved in this folder yet.',
        });
        continue;
      }
      const raw = await ollama.generateJson(buildWebCompilePrompt(target), { model: modelName });
      const validIds = new Set(target.memories.map((m) => m.id.toLowerCase()));
      const parsed = parseCompiledSections(raw, target.userEditedAt !== null, validIds);
      if (Object.keys(parsed.sections).length === 0) {
        skipped.push({
          key: target.key,
          scope: target.scope,
          reason: 'Nothing about this was found in your memories.',
        });
        continue;
      }
      compiledOutputs.push({
        target,
        title: parsed.title ?? target.title,
        entityKind: parsed.entityKind !== undefined ? parsed.entityKind : target.entityKind,
        sections: parsed.sections,
      });
    }

    const updated: LivingPageView[] =
      compiledOutputs.length === 0
        ? []
        : await session.withVault((vault) => {
            const views: LivingPageView[] = [];
            for (const item of compiledOutputs) {
              const view = vault.updateLivingPage({
                key: item.target.key,
                scope: item.target.scope,
                title: item.title,
                entityKind: item.entityKind,
                sections: item.sections,
                expectedRevision: item.target.expectedRevision,
                actor: 'agent',
                source: 'web:compile',
                compiler: `ollama:${modelName}`,
              });
              views.push(view);
            }
            if (views.length > 0) vault.save();
            return views;
          });

    return ok({ ok: true, compiled: updated, skipped });
  }

  if (method === 'GET' && route === '/api/brief') {
    return ok(
      await session.withVault((vault) => ({
        brief: vault.buildBrainBriefData(),
      })),
    );
  }

  // The exact words of one cited memory, opened from Review. Same unlocked session as every read here.
  if (method === 'GET' && route === '/api/pages/proposals' && query.has('memory')) {
    const id = query.get('memory');
    const found = await session.withVault((vault) => vault.list({ includeSuperseded: true }).find((e) => e.id === id));
    return found ? ok({ pieces: namedText(found.content) }) : bad(404, 'This memory is no longer here.');
  }

  if (method === 'GET' && route === '/api/pages/proposals') {
    const scope = query.get('scope')?.trim() || undefined;
    const key = query.get('key')?.trim() || undefined;
    return ok(
      await session.withVault((vault) => ({
        proposals: proposalsToShow(vault, vault.listLivingPageProposals({ scope, key }), query.get('show')),
      })),
    );
  }

  if (method === 'POST' && route === '/api/pages/proposals/accept') {
    const req = parseJsonBody<{ id?: string }>(body);
    const id = typeof req.id === 'string' ? req.id.trim() : '';
    if (!id) return bad(400, 'id is required.');
    return ok(
      await session.withVault((vault) => {
        const page = vault.acceptLivingPageProposal(id);
        vault.save();
        return { accepted: true, page };
      }),
    );
  }

  if (method === 'POST' && route === '/api/pages/proposals/dismiss') {
    const req = parseJsonBody<{ id?: string }>(body);
    const id = typeof req.id === 'string' ? req.id.trim() : '';
    if (!id) return bad(400, 'id is required.');
    return ok(
      await session.withVault((vault) => {
        const out = vault.dismissLivingPageProposal(id);
        vault.save();
        return out;
      }),
    );
  }

  if (method === 'GET' && route === '/api/gardener') {
    const withinDays = parseBoundedInt(query.get('within_days'), 14, 1, 365);
    const staleDays = parseBoundedInt(query.get('stale_days'), 14, 1, 365);
    const includeInbox = query.has('include_inbox') ? parseBoolParam(query.get('include_inbox')) : true;
    return ok(
      await session.withVault((vault) => {
        const report = buildGardenerReport(vault, {
          withinDays,
          staleDays,
          includeInbox,
          includeInboxPreviews: true,
        });
        const previews = report.inbox.previews ?? [];
        const suggestionsById = suggestInboxDestinations(vault, previews);
        return {
          ...report,
          inbox: {
            ...report.inbox,
            previews: previews.map((item) => ({
              ...item,
              suggestions: suggestionsById[item.id] ?? [],
            })),
          },
          lines: formatGardenerBriefLines(report),
        };
      }),
    );
  }

  if (method === 'POST' && route === '/api/capture') {
    const req = parseJsonBody<{
      content?: string;
      type?: string;
      due_at?: string | null;
      expires_at?: string | null;
      review_after?: string | null;
    }>(body);
    const trimmed = typeof req.content === 'string' ? req.content.trim() : '';
    if (!trimmed) return bad(400, 'Capture content must not be empty.');
    if (trimmed.length > 8000) return bad(400, 'Capture content is too long (8000 characters max).');
    const typeRaw = typeof req.type === 'string' && req.type.trim() ? req.type.trim() : 'semantic';
    if (!isMemoryType(typeRaw)) {
      return bad(400, `type must be one of: ${MEMORY_TYPES.join(', ')}.`);
    }
    const dueAt = parseOptionalIsoDate(req.due_at, 'due_at');
    const expiresAt = parseOptionalIsoDate(req.expires_at, 'expires_at');
    const reviewAfter = parseOptionalIsoDate(req.review_after, 'review_after');
    return ok({
      memory: await session.withVault((vault) => {
        const entry = vault.remember({
          content: trimmed,
          type: typeRaw as MemoryType,
          scope: 'inbox',
          source: 'web:capture',
          sourceModel: null,
          confidence: 1.0,
          dueAt: dueAt ?? null,
          expiresAt: expiresAt ?? null,
          reviewAfter: reviewAfter ?? null,
        });
        vault.save();
        return publicCapturedMemory(entry);
      }),
    });
  }

  if (method === 'POST' && route === '/api/inbox/promote') {
    const req = parseJsonBody<{ id?: string; target_scope?: string }>(body);
    const id = typeof req.id === 'string' ? req.id.trim() : '';
    const targetScope = typeof req.target_scope === 'string' ? req.target_scope.trim() : '';
    if (!id) return bad(400, 'id is required.');
    if (!targetScope || !SCOPE_RE.test(targetScope) || targetScope === 'inbox' || isProjectScope(targetScope)) {
      return bad(400, 'target_scope must be a collection scope such as personal, work, or client:name.');
    }
    return ok({
      ok: true,
      memory: await session.withVault((vault) => {
        const entry = vault.rescope(id, targetScope);
        vault.save();
        return publicCapturedMemory(entry);
      }),
    });
  }

  if (method === 'GET' && route === '/api/sync/v2/status') {
    const cfg = loadSyncConfig();
    const auto = session.autoSync.status();
    if (!session.isUnlocked()) {
      return ok({
        configured: Boolean(cfg),
        server_url: cfg?.serverUrl ?? null,
        locked: true,
        migrated: null,
        paused_reason: auto.pausedReason,
      });
    }
    return ok(
      await session.withVault((vault) => ({
        configured: Boolean(cfg),
        server_url: cfg?.serverUrl ?? null,
        locked: false,
        migrated: isV2MigratedVault(vault),
        target_id: vault.getSyncMeta('oplog_v2_target_id'),
        device_id: vault.getSyncMeta('oplog_v2_device_id'),
        cursor: Number.parseInt(vault.getSyncMeta('oplog_v2_cursor') ?? '0', 10) || 0,
        paused_reason: auto.pausedReason,
      })),
    );
  }

  if (method === 'POST' && route === '/api/sync/v2/migrate') {
    if (!session.isUnlocked()) throw new LockedError();
    const { serverUrl, deviceSecret, accountId, opts } = requireSyncSetup();
    const state = await syncState({ vaultPath: session.vaultPath, deviceSecret });
    const masterKey = Buffer.from(session.keyHex(), 'hex');
    const vaultSyncKey = deriveVaultSyncKey(masterKey);
    try {
      const result = await session.autoSync.runManual(() =>
        session.withVault((vault) => {
          const deviceId = vault.getSyncMeta('oplog_v2_device_id') ?? `nk-${accountId.slice(0, 12)}`;
          return migrateVaultToV2({
            vault,
            opts,
            accountId,
            masterKey,
            vaultSyncKey,
            expectedV1Version: state.remoteVersion ?? 0,
            deviceId,
          });
        }),
      );
      const cfg = loadSyncConfig();
      if (cfg) {
        let lastSha = cfg.lastSha;
        try {
          lastSha = createHash('sha256').update(fs.readFileSync(session.vaultPath)).digest('hex');
        } catch {
          // keep prior sha if file read fails
        }
        saveSyncConfig({
          ...cfg,
          protocol: 'v2',
          lastVersion: result.status.latest_seq,
          lastSha,
          lastSyncedAt: new Date().toISOString(),
        });
      }
      return ok({
        ok: true,
        server_url: serverUrl,
        backup_path: result.backupPath,
        genesis_snapshot_id: result.genesisSnapshotId,
        status: result.status,
      });
    } finally {
      memzero(vaultSyncKey);
      memzero(masterKey);
    }
  }

  if (method === 'POST' && route === '/api/sync/v2/sync') {
    if (!session.isUnlocked()) throw new LockedError();
    const { serverUrl, deviceSecret } = requireSyncSetup();
    const masterKey = Buffer.from(session.keyHex(), 'hex');
    try {
      const res = await session.autoSync.runManual(() =>
        syncPersonalV2Cycle({
          vaultPath: session.vaultPath,
          masterKey,
          deviceSecret,
          serverUrl,
        }),
      );
      return ok({ ok: true, ...res });
    } finally {
      memzero(masterKey);
    }
  }

  if (method === 'GET' && route === '/api/brains') {
    return ok(
      await session.withVault((vault) => ({
        brains: vault.listBrainIdentities().map((b) => ({
          brain_id: b.brain_id,
          scope_id: b.scope_id,
          local_scope: b.local_scope_name,
          role: b.role,
          member_id: b.member_id,
          epoch: b.current_epoch,
          revoked: b.revoked,
        })),
      })),
    );
  }

  if (method === 'POST' && route === '/api/brains/create') {
    const req = parseJsonBody<{ local_scope?: string }>(body);
    const localScopeName = typeof req.local_scope === 'string' ? req.local_scope.trim() : '';
    if (!localScopeName || !SCOPE_RE.test(localScopeName) || isProjectScope(localScopeName)) {
      return bad(400, 'local_scope must be a valid collection scope name.');
    }
    const { opts } = requireSyncSetup();
    const res = await session.withVault((vault) =>
      createSharedBrainClient({ vault, opts, localScopeName }),
    );
    return ok({
      ok: true,
      brain_id: res.brainId,
      scope_id: res.scopeId,
      local_scope: localScopeName,
      owner_member_id: res.ownerMemberId,
      owner_signing_pk: res.ownerSigningPk,
    });
  }

  if (method === 'POST' && route === '/api/brains/invite') {
    const req = parseJsonBody<{ brain_id?: string }>(body);
    const brainId = typeof req.brain_id === 'string' ? req.brain_id.trim() : '';
    if (!brainId) return bad(400, 'brain_id is required.');
    const { opts } = requireSyncSetup();
    const res = await session.withVault((vault) => {
      const identity = vault.getBrainIdentity(brainId);
      if (!identity) throw new SecondBrainRequestError(404, `Shared brain not found: ${brainId}`);
      return startBrainPairingClient({ opts, identity });
    });
    return ok({ ok: true, ...res });
  }

  if (method === 'POST' && route === '/api/brains/join') {
    const req = parseJsonBody<{
      brain_id?: string;
      pairing_id?: string;
      local_scope?: string;
      owner_pk?: string;
      scope_id?: string;
      complete?: boolean;
    }>(body);
    const brainId = typeof req.brain_id === 'string' ? req.brain_id.trim() : '';
    const pairingId = typeof req.pairing_id === 'string' ? req.pairing_id.trim() : '';
    if (!brainId || !pairingId) return bad(400, 'brain_id and pairing_id are required.');
    const { opts } = requireSyncSetup();
    const pairMetaKey = `brain_pair:${brainId}:${pairingId}`;

    if (req.complete === true) {
      const localScopeName = typeof req.local_scope === 'string' ? req.local_scope.trim() : '';
      if (!localScopeName || !SCOPE_RE.test(localScopeName) || isProjectScope(localScopeName)) {
        return bad(400, 'local_scope is required to complete joining.');
      }
      const res = await session.withVault((vault) => {
        const savedRaw = vault.getSyncMeta(pairMetaKey);
        if (!savedRaw) {
          throw new SecondBrainRequestError(400, 'No pending pairing keypair stored in vault. Respond to pairing first.');
        }
        const saved = JSON.parse(savedRaw) as {
          memberId: string;
          signingPk: string;
          signingSkB64: string;
          kxPk: string;
          kxSkB64: string;
          ownerSigningPk: string;
        };
        return joinApprovedBrainClient({
          vault,
          opts,
          brainId,
          scopeId: req.scope_id?.trim() || brainId,
          localScopeName,
          pinnedOwnerSigningPk: req.owner_pk?.trim() || saved.ownerSigningPk,
          memberId: saved.memberId,
          memberSigningPk: saved.signingPk,
          memberSigningSkB64: saved.signingSkB64,
          memberKxPk: saved.kxPk,
          memberKxSkB64: saved.kxSkB64,
        });
      });
      return ok({ ok: true, brain_id: res.identity.brain_id, epoch: res.epoch, local_scope: res.identity.local_scope_name });
    }

    const res = await respondBrainPairingClient({ opts, brainId, pairingId });
    if (req.owner_pk?.trim() && req.owner_pk.trim() !== res.ownerSigningPk) {
      return bad(409, 'Owner signing key returned by server does not match pinned owner_pk.');
    }
    await session.withVault((vault) => {
      vault.setSyncMeta(
        pairMetaKey,
        JSON.stringify({
          memberId: res.memberId,
          signingPk: res.signingPk,
          signingSkB64: res.signingSkB64,
          kxPk: res.kxPk,
          kxSkB64: res.kxSkB64,
          ownerSigningPk: res.ownerSigningPk,
        }),
      );
      vault.save();
    });
    return ok({ ok: true, member_id: res.memberId, sas: res.sas, owner_signing_pk: res.ownerSigningPk });
  }

  if (method === 'POST' && route === '/api/brains/approve') {
    const req = parseJsonBody<{ brain_id?: string; pairing_id?: string }>(body);
    const brainId = typeof req.brain_id === 'string' ? req.brain_id.trim() : '';
    const pairingId = typeof req.pairing_id === 'string' ? req.pairing_id.trim() : '';
    if (!brainId || !pairingId) return bad(400, 'brain_id and pairing_id are required.');
    const { opts } = requireSyncSetup();
    const res = await session.withVault((vault) => {
      const identity = vault.getBrainIdentity(brainId);
      if (!identity) throw new SecondBrainRequestError(404, `Shared brain not found: ${brainId}`);
      return approveBrainMemberClient({ vault, opts, identity, pairingId });
    });
    return ok({ ok: true, ...res });
  }

  if (method === 'POST' && route === '/api/brains/revoke') {
    const req = parseJsonBody<{ brain_id?: string; member_id?: string }>(body);
    const brainId = typeof req.brain_id === 'string' ? req.brain_id.trim() : '';
    const memberId = typeof req.member_id === 'string' ? req.member_id.trim() : '';
    if (!brainId || !memberId) return bad(400, 'brain_id and member_id are required.');
    const { opts } = requireSyncSetup();
    const res = await session.withVault((vault) => {
      const identity = vault.getBrainIdentity(brainId);
      if (!identity) throw new SecondBrainRequestError(404, `Shared brain not found: ${brainId}`);
      return revokeAndRotateBrainClient({ vault, opts, identity, revokeMemberIds: [memberId] });
    });
    return ok({ ok: true, ...res });
  }

  if (method === 'POST' && route === '/api/brains/sync') {
    const req = parseJsonBody<{ brain_id?: string }>(body);
    const brainId = typeof req.brain_id === 'string' ? req.brain_id.trim() : '';
    if (!brainId) return bad(400, 'brain_id is required.');
    const { opts } = requireSyncSetup();
    try {
      const res = await session.withVault((vault) => syncSharedBrainClient({ vault, opts, brainId }));
      return ok({ ok: true, ...res });
    } catch (err) {
      if ((err as { status?: number })?.status === 403) {
        return bad(403, 'Access denied: membership in this Shared Brain was revoked or is no longer active.');
      }
      throw err;
    }
  }

  if (method === 'GET' && route === '/api/pulse') {
    let rawCalls: CallLogEntry[] = [];
    try {
      rawCalls = readCallLog(250);
    } catch {
      rawCalls = [];
    }
    const cutoffMs = Date.now() - 86_400_000;
    const completed = rawCalls.filter((r) => r.phase !== 'pending');
    const recent24 = completed.filter((r) => {
      const ts = Date.parse(r.ts);
      return Number.isFinite(ts) && ts >= cutoffMs;
    });
    const WRITE_TOOLS = new Set([
      'brain_capture',
      'memory_remember',
      'memory_edit',
      'memory_forget',
      'memory_resolve',
      'memory_tidy_apply',
      'memory_tidy_undo',
      'project_create',
      'project_update',
      'project_checkpoint',
      'project_wrap',
      'project_milestone_confirm',
      'page_update',
      'page_propose_refresh',
    ]);
    const hostsSet = new Set<string>();
    let writes24 = 0;
    let masked24 = 0;
    let denied24 = 0;
    for (const r of recent24) {
      if (r.host && r.host !== 'unknown') hostsSet.add(r.host);
      if (r.ok && WRITE_TOOLS.has(r.tool)) writes24 += 1;
      if ((r.redaction_tier ?? 0) > 0) masked24 += 1;
      if (r.denied) denied24 += 1;
    }
    const feed = completed
      .slice(-20)
      .reverse()
      .map((r) => ({
        ts: r.ts,
        tool: r.tool,
        host: r.host || r.provider || 'mcp',
        scope:
          typeof r.params?.scope === 'string'
            ? r.params.scope
            : Array.isArray(r.disclosed_scopes) && r.disclosed_scopes[0]
              ? r.disclosed_scopes[0]
              : null,
        ok: r.ok,
        denied: Boolean(r.denied),
        redaction_tier: r.redaction_tier ?? 0,
        result_id: r.result_id ?? null,
        result_count: r.result_count ?? null,
        summary: describePulseTool(r),
      }));

    const privacyShield = {
      vault_encrypted: true,
      calls_24h: recent24.length,
      writes_24h: writes24,
      masked_calls_24h: masked24,
      denied_calls_24h: denied24,
      hosts_24h: [...hostsSet].sort(),
    };

    if (!session.isUnlocked()) {
      return ok({
        unlocked: false,
        privacy_shield: privacyShield,
        feed,
        gardener: null,
        proposals: [],
        dirty_pages_count: 0,
        active_projects: [],
        recent_memories: [],
      });
    }

    const vaultData = await session.withVault((vault) => {
      const gardener = buildGardenerReport(vault, {
        withinDays: 14,
        staleDays: 14,
        includeInbox: true,
        includeInboxPreviews: true,
      });
      const proposals = proposalsToShow(vault, vault.listLivingPageProposals(), query.get('show'));
      const dirtyPagesCount = vault.listLivingPages({ staleOnly: true, limit: 200 }).total;
      const activeProjects = listProjectViews(vault)
        .filter((p) => !p.conflict)
        .sort((a, b) => (b.updated_at ?? '').localeCompare(a.updated_at ?? ''))
        .slice(0, 5)
        .map((p) => ({
          project: p.project,
          title: p.title,
          status: p.status,
          updated_at: p.updated_at,
          last_writer_host: p.last_writer_host,
        }));
      const recentMemories = vault
        .list({ includeSuperseded: false, includeForgotten: false })
        .filter((m) => !isProjectPaperwork(m) && !isLivingPageDoc(m) && !isLivingPageProposal(m))
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(0, 6)
        .map((m) => ({
          id: m.id,
          type: m.type,
          scope: m.scope,
          content: tameOneLine(m.content, 220),
          source: m.source,
          created_at: m.created_at,
        }));
      return {
        gardener,
        proposals,
        dirty_pages_count: dirtyPagesCount,
        active_projects: activeProjects,
        recent_memories: recentMemories,
      };
    });

    return ok({
      unlocked: true,
      privacy_shield: privacyShield,
      feed,
      ...vaultData,
    });
  }

  if (method === 'GET' && route === '/api/omnibar') {
    const q = (query.get('q') ?? '').trim().slice(0, 200);
    const ql = q.toLowerCase();
    return ok(
      await session.withVault((vault) => {
        const allProjects = listProjectViews(vault).filter((p) => !p.conflict);
        const projects = (ql
          ? allProjects.filter(
              (p) =>
                p.project.toLowerCase().includes(ql) ||
                (p.title ?? '').toLowerCase().includes(ql) ||
                (p.status ?? '').toLowerCase().includes(ql),
            )
          : allProjects
        )
          .slice(0, 6)
          .map((p) => ({
            project: p.project,
            title: p.title,
            scope: p.scope,
            status: p.status,
            updated_at: p.updated_at,
          }));

        const allPages = vault.listLivingPages({ limit: 200 }).pages;
        const pages = (ql
          ? allPages.filter(
              (p) =>
                p.key.toLowerCase().includes(ql) ||
                p.title.toLowerCase().includes(ql) ||
                p.scope.toLowerCase().includes(ql) ||
                p.summary_line.toLowerCase().includes(ql),
            )
          : allPages
        ).slice(0, 6);

        const allProposals = vault.listLivingPageProposals();
        const proposals = (ql
          ? allProposals.filter(
              (p) =>
                p.key.toLowerCase().includes(ql) ||
                p.title.toLowerCase().includes(ql) ||
                p.summary.toLowerCase().includes(ql),
            )
          : allProposals
        ).slice(0, 4);

        const memories = ql
          ? vault.retrieve(q, { limit: 6, skipProjectPaperwork: true }).map((s) => ({
              id: s.entry.id,
              type: s.entry.type,
              scope: s.entry.scope,
              content: tameOneLine(s.entry.content, 200),
              created_at: s.entry.created_at,
              relevance: Number(s.score.toFixed(3)),
            }))
          : vault
              .list({ includeSuperseded: false, includeForgotten: false })
              .filter((m) => !isProjectPaperwork(m) && !isLivingPageDoc(m) && !isLivingPageProposal(m))
              .sort((a, b) => b.created_at.localeCompare(a.created_at))
              .slice(0, 5)
              .map((m) => ({
                id: m.id,
                type: m.type,
                scope: m.scope,
                content: tameOneLine(m.content, 200),
                created_at: m.created_at,
                relevance: 1,
              }));

        return { query: q, projects, pages, proposals, memories };
      }),
    );
  }

  if (method === 'GET' && route === '/api/brain/constellation') {
    return ok(await session.withVault((vault) => buildBrainConstellation(vault)));
  }

  return null;
}
