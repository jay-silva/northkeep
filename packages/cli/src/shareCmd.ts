import { devicePhrase, extractLivingPageMeta, isProjectScope, loadDeviceSecret, parseLivingPageKey, projectScope, type Vault } from '@northkeep/core';
import {
  ackHeldAfterPush,
  ackTidiesAfterPush,
  applyDownSync,
  isAutoSyncVault,
  assertDeviceCanPush,
  cloudReplaceLine,
  connectorAutoPushEnabled,
  connectorBearer,
  connectorPaired,
  deriveConnectorToken,
  deriveSyncCreds,
  fetchEntitlement,
  fetchPending,
  foldSidecarScopesIntoVault,
  holdMessage,
  loadConnectorConfig,
  loadSyncConfig,
  manualConnectorPush,
  markConnectorPaired,
  marksToUndo,
  planDownSync,
  planNeedsConfirmation,
  resolveConflict,
  setConnectorAutoPush,
  setConnectorServer,
  startPairing,
  tokenHash,
  unshareScope,
  UNSHARE_FAILED_MESSAGE,
  UNSHARE_LOCAL_SAVE_FAILED_MESSAGE,
  type ConflictReason,
  type ConnectorConfig,
  type DownSyncConflict,
  type DownSyncPlan,
  type MilestonePassChange,
  type PushSharedResult,
} from '@northkeep/sync';
import { promptLine } from './prompt.js';

export type WithVault = <T>(fn: (vault: Vault) => Promise<T> | T) => Promise<T>;

export interface ShareDeps {
  withVault: WithVault;
  vaultPath: string;
  masterKey: () => Promise<Buffer>;
  ask: (question: string) => Promise<string | null>;
}

function deviceSecretOrFail(fail: (m: string) => never): Buffer {
  try {
    return loadDeviceSecret();
  } catch {
    fail('No device secret found. Run "northkeep init" first.');
  }
}

function requireConfig(fail: (m: string) => never): ConnectorConfig {
  const cfg = loadConnectorConfig();
  if (!cfg) fail('No connector server configured. Run: northkeep share server <url>');
  return cfg;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function maybeEntitlement(deviceSecret: Buffer): Promise<string | undefined> {
  const sync = loadSyncConfig();
  if (!sync) return undefined;
  try {
    const { token } = deriveSyncCreds(deviceSecret);
    return (await fetchEntitlement({ syncServer: sync.serverUrl, syncToken: token })) ?? undefined;
  } catch {
    return undefined;
  }
}

/** The credential this device should use now (ADR 0116). Asks for the password only when the account needs it. */
async function bearerOrFail(
  cfg: ConnectorConfig,
  deviceSecret: Buffer,
  entitlement: string | undefined,
  masterKey: () => Promise<Buffer>,
  fail: (m: string) => never,
  opts: { open?: boolean; lead?: string } = {},
): Promise<string | null> {
  try {
    return await connectorBearer({ server: cfg.server, deviceSecret, masterKey, ...(entitlement ? { entitlement } : {}), ...(opts.open ? { open: true } : {}) });
  } catch (err) {
    fail(`${opts.lead ?? ''}${message(err)}`);
  }
}

async function pushNow(
  cfg: ConnectorConfig,
  deviceSecret: Buffer,
  bearer: string | null,
  entitlement: string | undefined,
  deps: ShareDeps,
  reset = false,
  onVaultLanded?: () => Promise<void>,
): Promise<PushSharedResult | null> {
  const masterKey = loadSyncConfig() === null ? Buffer.alloc(0) : await deps.masterKey();
  try {
    return await manualConnectorPush({
      server: cfg.server,
      deviceSecret,
      bearer,
      vaultPath: deps.vaultPath,
      masterKey,
      withVault: deps.withVault,
      ...(entitlement ? { entitlement } : {}),
      ...(reset ? { reset: true } : {}),
      ...(onVaultLanded ? { onVaultLanded } : {}),
    });
  } finally {
    masterKey.fill(0);
  }
}

export function shareServerCmd(url: string, fail: (m: string) => never): void {
  let cfg;
  try {
    cfg = setConnectorServer(url);
  } catch (err) {
    fail(message(err));
  }
  console.log(`✓ Connector server set: ${cfg.server}`);
  console.log('  Next: "northkeep share add <scope>" to share a scope, then "northkeep share code" to connect an AI app.');
}

export async function shareAddCmd(
  scope: string,
  options: { yes?: boolean },
  deps: ShareDeps,
  fail: (m: string) => never,
): Promise<void> {
  const cfg = requireConfig(fail);
  const deviceSecret = deviceSecretOrFail(fail);

  const assumeYes = options.yes === true || process.env.NORTHKEEP_ASSUME_YES === '1';
  if (!assumeYes) {
    console.log(
      `Memories in '${scope}' will be copied to NorthKeep's connector server, where the AI apps you connect read them IN FULL. ` +
        'They are stored encrypted at rest; the connector database holds no key that can read them, but the server rebuilds ' +
        "the key each request from your app's credential plus a secret it holds and briefly decrypts them to answer. It can " +
        "always see this scope's name, how many memories it holds, and when they change. Private scopes are never shared. " +
        'Sharing applies to this scope on EVERY device that syncs this vault, and so does unsharing.',
    );
    const answer = await promptLine('Continue? [y/N] ');
    if (!/^y(es)?$/i.test(answer.trim())) fail('Cancelled. Nothing was shared.');
  }

  try {
    await assertDeviceCanPush({ vaultPath: deps.vaultPath, deviceSecret });
  } catch (err) {
    fail(`Nothing was shared. ${message(err)}`);
  }
  const entitlement = await maybeEntitlement(deviceSecret);
  const bearer = await bearerOrFail(cfg, deviceSecret, entitlement, deps.masterKey, fail, { open: true, lead: 'Nothing was shared. ' });
  const marks = await deps.withVault((vault) => {
    foldSidecarScopesIntoVault(vault);
    const added = vault.markScopesShared([scope]);
    vault.save();
    return added;
  });
  let result: PushSharedResult | null;
  try {
    result = await pushNow(cfg, deviceSecret, bearer, entitlement, deps);
  } catch (err) {
    const undo = await marksToUndo({
      server: cfg.server,
      deviceSecret,
      bearer,
      ...(entitlement ? { entitlement } : {}),
      error: err,
      added: marks.map((m) => m.scope),
    });
    if (undo.length > 0) {
      await deps.withVault((vault) => {
        vault.undoShareMarks(marks);
        vault.save();
      });
      fail(`Sharing failed. The mark was rolled back, nothing is shared: ${message(err)}`);
    }
    fail(`Push failed: '${scope}' stays Shared, because Cloud Connect holds or may hold it: ${message(err)}`);
  }
  console.log(
    `✓ Scope '${scope}' is now Shared. Pushed ${result?.pushed ?? 0} memories across ${result?.scopes.length ?? 0} shared scope(s).`,
  );
  console.log('  Connect an AI app: northkeep share code');
}

export async function sharePushCmd(options: { resetOrder?: boolean }, deps: ShareDeps, fail: (m: string) => never): Promise<void> {
  const cfg = requireConfig(fail);
  const deviceSecret = deviceSecretOrFail(fail);
  const entitlement = await maybeEntitlement(deviceSecret);
  const shared = await deps.withVault((vault) => {
    foldSidecarScopesIntoVault(vault);
    return vault.sharedScopes();
  });
  // Nothing shared still syncs the vault below, and sends Cloud Connect nothing.
  const bearer = shared.length === 0 ? null : await bearerOrFail(cfg, deviceSecret, entitlement, deps.masterKey, fail, { open: true });
  let result: PushSharedResult | null;
  try {
    result = await pushNow(cfg, deviceSecret, bearer, entitlement, deps, options.resetOrder === true);
  } catch (err) {
    fail(message(err));
  }
  if (result === null) {
    console.log(NOTHING_SHARED);
    return;
  }
  console.log(`✓ Pushed ${result.pushed} memories across ${result.scopes.length} shared scope(s) to ${cfg.server}.`);
  if (options.resetOrder) console.log("  Cloud Connect now treats this device's copy as the newest.");
}

const NOTHING_SHARED = 'No scopes are shared yet. Run: northkeep share add <scope>';

function heldSlug(scope: string): string {
  return scope.startsWith('project:') ? scope.slice('project:'.length) : scope;
}

const here = devicePhrase(process.platform);
const Here = here.charAt(0).toUpperCase() + here.slice(1);
const REASONS: Record<ConflictReason, string> = {
  moved: `${here} changed it after the cloud version was written`,
  stale: 'Cloud Connect already has a newer copy than the one this cloud version started from',
  legacy: 'the cloud version does not say which copy it started from',
  several_heads: `this project has more than one current document on ${here}`,
  deleted_here: `this project was deleted on ${here}, and the cloud version would bring it back`,
  milestones_changed: 'the cloud version changes which milestones have passed, and only you can decide that',
};

function conflictLine(c: DownSyncConflict): string {
  return c.kind === 'page'
    ? `[page ${c.scope}] ${c.page_key ?? c.project}: ${REASONS[c.reason]} (id ${c.server_id})`
    : `${c.project}: ${REASONS[c.reason]} (id ${c.server_id})`;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function byScope(items: Array<{ scope: string }>): string {
  const counts = new Map<string, number>();
  for (const i of items) counts.set(i.scope, (counts.get(i.scope) ?? 0) + 1);
  return [...counts].map(([scope, n]) => `${scope}: ${n}`).join(', ');
}

export function describePlan(plan: DownSyncPlan): string[] {
  const lines: string[] = [];
  const memories = plan.additions.filter((a) => a.kind === 'memory');
  const projects = plan.additions.filter((a) => a.kind === 'project');
  const pages = plan.additions.filter((a) => a.kind === 'page');
  if (memories.length > 0) lines.push(`  ${plural(memories.length, 'new memory', 'new memories')} from your apps (${byScope(memories)})`);
  for (const p of projects) lines.push(`  New project from an app: ${heldSlug(p.scope)}`);
  for (const p of pages) lines.push(`  New Living Page from an app (${p.scope}): ${p.page?.key ?? p.scope}`);
  if (plan.replacements.length > 0) {
    lines.push(
      `  ${plural(plan.replacements.length, 'project', 'projects')} would be replaced by the cloud version (the current one stays in history): ${plan.replacements.map((r) => (r.kind === 'page' ? `${r.scope}/${r.page?.key ?? r.project}` : r.project)).join(', ')}`,
    );
  }
  if (plan.forgets.length > 0) {
    lines.push(`  ${plural(plan.forgets.length, 'memory', 'memories')} would be forgotten:`);
    for (const f of plan.forgets) {
      lines.push(`    ${f.scope}: "${f.first_line}"`);
      if (f.combined !== undefined) lines.push(`      Also removes the combined memory that holds it ("${f.combined}"). The other memories in it come back.`);
      if (f.passed && f.passed.length > 0) lines.push(`      Passed milestones it removes: ${f.passed.join(', ')}`);
    }
  }
  const cloudReplaces = plan.cloud_replaces ?? [];
  if (cloudReplaces.length > 0) {
    lines.push(`  ${plural(cloudReplaces.length, 'memory', 'memories')} would be replaced by a newer one from your apps (the old one stays in history):`);
    for (const r of cloudReplaces) lines.push(`    ${r.scope}: ${cloudReplaceLine(r)}`);
  }
  if (plan.conflicts.length > 0) {
    lines.push(`  ${plural(plan.conflicts.length, 'conflict', 'conflicts')}, not applied (see "northkeep share conflicts"):`);
    for (const c of plan.conflicts) lines.push(`    ${conflictLine(c)}`);
  }
  return lines;
}

export async function shareSyncCmd(options: { yes?: boolean }, deps: ShareDeps, fail: (m: string) => never): Promise<void> {
  const cfg = requireConfig(fail);
  const deviceSecret = deviceSecretOrFail(fail);
  const assumeYes = options.yes === true || process.env.NORTHKEEP_ASSUME_YES === '1';
  const before = await deps.withVault((vault) => {
    foldSidecarScopesIntoVault(vault);
    return vault.sharedScopes();
  });
  if (before.length === 0 && !connectorPaired()) {
    console.log(NOTHING_SHARED);
    return;
  }
  try {
    await assertDeviceCanPush({ vaultPath: deps.vaultPath, deviceSecret });
  } catch (err) {
    fail(`Nothing was changed. ${message(err)}`);
  }
  const entitlement = await maybeEntitlement(deviceSecret);
  const bearer = await bearerOrFail(cfg, deviceSecret, entitlement, deps.masterKey, fail, { open: before.length > 0 });
  const conn = { server: cfg.server, deviceSecret, bearer, ...(entitlement ? { entitlement } : {}) };
  const pending = await fetchPending({ ...conn, replaces: true, answers: true, tidies: true, pages: true });
  const plan = await deps.withVault((vault) => planDownSync({ vault, pending }));
  const described = describePlan(plan);
  if (described.length > 0) {
    console.log('Changes from your connected apps:');
    for (const line of described) console.log(line);
  }
  if (planNeedsConfirmation(plan) && !assumeYes) {
    const answer = await deps.ask('Apply the replacements, forgets and memory updates listed above? [y/N] ');
    if (answer === null) fail('These changes need your confirmation and there is no terminal to ask on. Nothing was changed. Run again with --yes to apply them.');
    if (!/^y(es)?$/i.test(answer.trim())) fail('Cancelled. Nothing was changed.');
  }
  const approve = {
    server_ids: plan.replacements.map((r) => r.server_id),
    forget_ids: plan.forgets.map((f) => f.entry_id),
    replace_ids: plan.cloud_replaces.map((r) => r.replace_id),
  };
  const holdReplaceAcks = loadSyncConfig() !== null && isAutoSyncVault(deps.vaultPath);
  const down = await deps.withVault((vault) => applyDownSync({ ...conn, vault, approve, holdReplaceAcks }));
  console.log(
    `✓ Down-synced: ${down.added} added, ${down.replaced} replaced, ${down.forgotten} forgotten, ${plural(down.cloud_replaced, 'memory', 'memories')} marked replaced, ${down.deduped} already present, ${down.held} held, ${down.skipped} skipped.`,
  );
  if (down.skipped > 0) {
    console.log('  Skipped memories had a type NorthKeep does not store; the app that wrote them can forget them.');
  }
  if (down.cloud_answers > 0) {
    console.log(`  ${plural(down.cloud_answers, 'answer', 'answers')} from your AI apps came in. Any that need your yes are on your phone's Review tab.`);
  }
  const tidy = down.cloud_tidies;
  if (tidy.applied + tidy.undone > 0) {
    console.log(`  ${plural(tidy.applied, 'cleanup', 'cleanups')} you agreed to in a cloud app applied, ${tidy.undone} undone. They are listed in Review in the Mac app.`);
  }
  if (tidy.undo_refused > 0) console.log(`  ${plural(tidy.undo_refused, 'Undo', 'Undos')} from a cloud app could not be done; the reason is in Review in the Mac app.`);
  if (tidy.refused > 0) console.log(`  ${plural(tidy.refused, 'cleanup', 'cleanups')} from a cloud app not applied; the reason is in Review in the Mac app.`);
  if (tidy.deferred > 0) console.log(`  ${plural(tidy.deferred, 'cleanup waits', 'cleanups wait')} for tomorrow: the daily limit is reached. Sync again then.`);
  const unshown = down.needs_review.replacements.length + down.needs_review.forgets.length + down.needs_review.cloud_replaces.length;
  if (unshown > 0) console.log(`  ${plural(unshown, 'change', 'changes')} arrived after the preview and wait for the next sync.`);
  for (const c of down.conflicts) {
    const targetCmd = c.kind === 'page' ? `${c.page_key ?? c.project} --scope ${c.scope}` : c.project;
    console.log(`  Conflict, not applied: ${conflictLine(c)}. Resolve it with: northkeep share resolve ${targetCmd} --take-theirs | --keep-mine`);
    for (const line of takeTheirsWarnings(c)) console.log(`    ${line}`);
  }
  const after = await deps.withVault((vault) => vault.sharedScopes());
  for (const scope of after.filter((s) => !before.includes(s))) {
    console.log(
      `  "${scope}" came from a connected app and is now marked Shared. Later edits to it are pushed; run "northkeep share remove ${scope}" to stop.`,
    );
  }
  for (const scope of down.held_scopes) console.log(`  ${holdMessage(heldSlug(scope))}`);
  let push: PushSharedResult | null;
  try {
    push = await pushNow(cfg, deviceSecret, bearer, entitlement, deps, false, async () => {
      await ackHeldAfterPush({ ...conn, held: down });
    });
    await ackTidiesAfterPush({ ...conn, held: down }).catch(() => 0);
  } catch (err) {
    fail(`The changes above were saved on this device, but Cloud Connect was not updated: ${message(err)}`);
  }
  if (push === null) {
    console.log(NOTHING_SHARED);
    return;
  }
  console.log(`✓ Re-pushed ${push.pushed} memories across ${push.scopes.length} shared scope(s) to ${cfg.server}.`);
}

export function takeTheirsWarnings(c: DownSyncConflict): string[] {
  const lines = c.pass_changes.length > 0 ? ['Milestone changes if you take the cloud version:', ...c.pass_changes.map((p) => `  ${p.text}`)] : [];
  if (c.shares_scope) lines.push(`Taking the cloud version also marks project:${c.project} Shared, so your connected AI apps can read everything in it.`);
  return lines;
}

export function takenPassChanges(changes: MilestonePassChange[]): string[] {
  if (changes.length === 0) return [];
  const said = changes.map((p) => {
    switch (p.change) {
      case 'added': return `  ${p.id} is now marked passed.`;
      case 'changed': return `  The passed line of ${p.id} changed.`;
      case 'removed': return `  ${p.id} is no longer marked passed.`;
      case 'unreadable': return '  The Milestones section was replaced, and NorthKeep could not read which milestones it marks passed.';
      default: { const unreachable: never = p.change; return unreachable; }
    }
  });
  return ['Milestone changes that came with the cloud version:', ...said];
}

export async function shareConflictsCmd(options: { show?: string; scope?: string }, deps: ShareDeps, fail: (m: string) => never): Promise<void> {
  const cfg = requireConfig(fail);
  const deviceSecret = deviceSecretOrFail(fail);
  const entitlement = await maybeEntitlement(deviceSecret);
  const bearer = await bearerOrFail(cfg, deviceSecret, entitlement, deps.masterKey, fail);
  const pending = await fetchPending({ server: cfg.server, deviceSecret, bearer, ...(entitlement ? { entitlement } : {}), replaces: true, answers: true, tidies: true, pages: true });
  const isPageQuery = options.show !== undefined && (options.scope !== undefined || (parseLivingPageKey(options.show) !== null && options.show.includes(':')));
  const report = await deps.withVault((vault) => {
    const plan = planDownSync({ vault, pending });
    if (options.show === undefined) return { conflicts: plan.conflicts, local: null, history: [] as string[], isPage: false };
    if (isPageQuery) {
      const parsed = parseLivingPageKey(options.show);
      if (!parsed) return { conflicts: [], local: null, history: [], invalidPage: true, isPage: true };
      const targetScope = options.scope?.trim();
      if (targetScope !== undefined && (targetScope.length === 0 || isProjectScope(targetScope))) {
        return { conflicts: [], local: null, history: [], invalidScope: true, isPage: true };
      }
      const matching = plan.conflicts.filter((c) => c.kind === 'page' && c.page_key === parsed.key && (targetScope === undefined || c.scope === targetScope));
      const scope = targetScope ?? matching[0]?.scope;
      if (!scope) return { conflicts: matching, local: null, history: [] as string[], isPage: true };
      const rows = vault.list({ scope, type: 'working', includeSuperseded: true }).filter((r) => extractLivingPageMeta(r)?.key === parsed.key);
      const head = rows.filter((r) => r.superseded_at === null);
      return {
        conflicts: matching.filter((c) => c.scope === scope),
        local: head.length === 1 ? { id: head[0]!.id, content: head[0]!.content } : null,
        history: rows.filter((r) => r.superseded_at !== null).map((r) => r.content),
        isPage: true,
        scope,
      };
    }
    let scope: string;
    try {
      scope = projectScope(options.show);
    } catch {
      return { conflicts: [], local: null, history: [], invalid: true, isPage: false };
    }
    const rows = vault.list({ scope, type: 'working', includeSuperseded: true });
    const head = rows.filter((r) => r.superseded_at === null);
    return {
      conflicts: plan.conflicts.filter((c) => c.scope === scope),
      local: head.length === 1 ? { id: head[0]!.id, content: head[0]!.content } : null,
      history: rows.filter((r) => r.superseded_at !== null).map((r) => r.content),
      isPage: false,
    };
  });
  if ('invalid' in report) fail('Project slug is invalid: use lowercase letters, digits and hyphens.');
  if ('invalidPage' in report) fail('Living Page key is invalid.');
  if ('invalidScope' in report) fail('Scope must be a collection scope name.');
  if (report.conflicts.length === 0) {
    console.log(options.show === undefined ? 'No conflicts are waiting.' : `No conflict is waiting for ${report.isPage ? `Living Page ${options.show}` : `project ${options.show}`}.`);
    return;
  }
  if (options.show === undefined) {
    console.log(`${plural(report.conflicts.length, 'conflict is', 'conflicts are')} waiting:`);
    for (const c of report.conflicts) console.log(`  ${conflictLine(c)}`);
    console.log('  See both versions: northkeep share conflicts --show <project|page>');
    return;
  }
  console.log(report.local ? `${Here}'s version (revision ${report.local.id}):` : `${Here} has no current version of this ${report.isPage ? 'Living Page' : 'project'}.`);
  if (report.local) console.log(report.local.content);
  for (const c of report.conflicts) {
    console.log(`Cloud version (id ${c.server_id}; ${REASONS[c.reason]}):`);
    console.log(c.content);
    if (report.history.includes(c.content)) console.log('This cloud version is already in your history.');
    for (const line of takeTheirsWarnings(c)) console.log(line);
  }
  const scopeFlag = report.isPage && 'scope' in report && report.scope ? ` --scope ${report.scope}` : '';
  console.log(
    `Keep one: northkeep share resolve ${options.show}${scopeFlag} --keep-mine, or --take-theirs${report.local ? ` --expected-revision ${report.local.id}` : ''} (refused if ${here}'s version changes first)`,
  );
}

export async function shareResolveCmd(
  slug: string,
  options: { takeTheirs?: boolean; keepMine?: boolean; id?: string; expectedRevision?: string; scope?: string },
  deps: ShareDeps,
  fail: (m: string) => never,
): Promise<void> {
  if (options.takeTheirs === options.keepMine) fail('Choose one: --take-theirs or --keep-mine.');
  const cfg = requireConfig(fail);
  const deviceSecret = deviceSecretOrFail(fail);
  const targetScope = options.scope?.trim();
  if (targetScope !== undefined && (targetScope.length === 0 || isProjectScope(targetScope))) {
    fail('Scope must be a collection scope name.');
  }
  const isPage = targetScope !== undefined || (parseLivingPageKey(slug) !== null && slug.includes(':'));
  if (isPage) {
    if (!parseLivingPageKey(slug)) fail('Living Page key is invalid.');
  } else {
    try {
      projectScope(slug);
    } catch {
      fail('Project slug is invalid: use lowercase letters, digits and hyphens.');
    }
  }
  try {
    await assertDeviceCanPush({ vaultPath: deps.vaultPath, deviceSecret });
  } catch (err) {
    fail(`Nothing was changed. ${message(err)}`);
  }
  const entitlement = await maybeEntitlement(deviceSecret);
  const bearer = await bearerOrFail(cfg, deviceSecret, entitlement, deps.masterKey, fail, { lead: 'Nothing was changed. ' });
  const choice = options.takeTheirs ? 'take-theirs' : 'keep-mine';
  let resolved: Awaited<ReturnType<typeof resolveConflict>>;
  const now = new Date();
  try {
    resolved = await deps.withVault((vault) =>
      resolveConflict({
        server: cfg.server,
        deviceSecret,
        bearer,
        vault,
        ...(isPage ? { kind: 'page' as const, page: slug, ...(targetScope ? { scope: targetScope } : {}) } : { project: slug }),
        choice,
        now,
        ...(options.id ? { server_id: options.id } : {}),
        ...(options.expectedRevision ? { expected_revision: options.expectedRevision } : {}),
        ...(entitlement ? { entitlement } : {}),
      }),
    );
  } catch (err) {
    fail(message(err));
  }
  if (resolved.choice === 'take-theirs') {
    console.log(
      isPage
        ? `✓ Living Page ${slug} now has the cloud version.`
        : `✓ Project ${slug} now has the cloud version. Your previous version is in its history (northkeep projects history ${slug}).`,
    );
    for (const line of takenPassChanges(resolved.pass_changes)) console.log(line);
  } else {
    console.log(
      `✓ Kept ${here}'s version of ${slug}. The cloud version was saved as a memory${isPage ? '' : ` in project:${slug}`} titled "Cloud version not kept, ${now.toISOString().slice(0, 10)}".`,
    );
  }
  try {
    await pushNow(cfg, deviceSecret, bearer, entitlement, deps);
    console.log('✓ Cloud Connect updated.');
  } catch (err) {
    fail(`Resolved on this device, but Cloud Connect was not updated: ${message(err)}`);
  }
}

export function shareAutoCmd(setting: string | undefined, fail: (m: string) => never): void {
  if (setting === 'on' || setting === 'off') {
    try {
      setConnectorAutoPush(setting === 'on');
    } catch (err) {
      fail(message(err));
    }
  } else if (setting !== undefined) {
    fail('Use "on" or "off".');
  }
  console.log(
    connectorAutoPushEnabled()
      ? 'Automatic updates to Cloud Connect are on: after this device syncs, changes in shared scopes are pushed.'
      : 'Automatic updates to Cloud Connect are off: Cloud Connect updates only when you push.',
  );
}

export async function shareRemoveCmd(
  scope: string,
  { withVault, masterKey }: Pick<ShareDeps, 'withVault' | 'masterKey'>,
  fail: (m: string) => never,
): Promise<void> {
  const cfg = requireConfig(fail);
  const deviceSecret = deviceSecretOrFail(fail);
  let outcome: { deleted: number; wasShared: boolean } | { error: string; stage: 'server' | 'local' };
  outcome = await withVault(async (vault) => {
    foldSidecarScopesIntoVault(vault);
    const wasShared = vault.sharedScopes().includes(scope);
    let deleted: number;
    try {
      const bearer = await connectorBearer({ server: cfg.server, deviceSecret, masterKey });
      ({ deleted } = await unshareScope({ server: cfg.server, deviceSecret, bearer, scope }));
    } catch (err) {
      return { error: message(err), stage: 'server' as const };
    }
    try {
      vault.setScopeShared(scope, false);
      vault.save();
    } catch (err) {
      return { error: message(err), stage: 'local' as const };
    }
    return { deleted, wasShared };
  });
  if ('error' in outcome) {
    const lead = outcome.stage === 'local' ? UNSHARE_LOCAL_SAVE_FAILED_MESSAGE : UNSHARE_FAILED_MESSAGE;
    fail(`${lead} (${outcome.error})`);
  }
  if (!outcome.wasShared) {
    console.log(`Scope '${scope}' was not marked shared. Unshared on the server anyway to be safe.`);
  }
  console.log(`✓ Scope '${scope}' unshared. Deleted ${outcome.deleted} memories from the connector server.`);
  console.log('  The unshare reaches your other devices with the next vault sync.');
}

export async function shareStatusCmd(withVault: WithVault): Promise<void> {
  const cfg = loadConnectorConfig();
  if (!cfg) {
    console.log('Sharing is not configured. Run: northkeep share server <url>');
    return;
  }
  console.log(`Connector server: ${cfg.server}`);
  const counts = await withVault((vault) => {
    foldSidecarScopesIntoVault(vault);
    return vault.sharedScopes().map((scope) => ({ scope, count: vault.list({ scope }).length }));
  });
  if (counts.length === 0) {
    console.log('Shared scopes: (none). Everything is private by default.');
    return;
  }
  console.log(
    'Shared scopes (stored encrypted on the connector, no key in its database to read them; the key is rebuilt per request ' +
      "from your app's credential plus a server-side secret, and the AI apps you connect read them in full). " +
      'Marks live in the vault, so they apply on every device that syncs it:',
  );
  for (const c of counts) console.log(`  ${c.scope}: ${c.count} ${c.count === 1 ? 'memory' : 'memories'}`);
  console.log(`Automatic updates: ${connectorAutoPushEnabled() ? 'on' : 'off'} (northkeep share auto on|off)`);
}

export function shareIdCmd(fail: (m: string) => never): void {
  const deviceSecret = deviceSecretOrFail(fail);
  const accountHash = tokenHash(deriveConnectorToken(deviceSecret));
  console.log(`Your connector account id: ${accountHash}`);
  console.log('  Give this to the connector operator to be added to the free/comp allowlist.');
  console.log('  It identifies your account but reveals nothing about your memories.');
}

export async function shareCodeCmd(deps: Pick<ShareDeps, 'masterKey'>, fail: (m: string) => never): Promise<void> {
  const cfg = requireConfig(fail);
  const deviceSecret = deviceSecretOrFail(fail);
  const entitlement = await maybeEntitlement(deviceSecret);
  const bearer = await bearerOrFail(cfg, deviceSecret, entitlement, deps.masterKey, fail, { open: true });
  let code: string;
  try {
    code = await startPairing({ server: cfg.server, deviceSecret, bearer, entitlement });
  } catch (err) {
    fail(message(err));
  }
  markConnectorPaired();
  console.log(`Pairing code: ${code}`);
  console.log('');
  console.log('Enter this code when connecting NorthKeep in Claude or ChatGPT.');
  console.log('It expires in 10 minutes and can be used once.');
}
