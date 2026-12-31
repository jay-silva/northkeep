import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const html = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'static', 'index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';

function functionSource(name: string) {
  const functionStart = script.indexOf(`function ${name}(`);
  if (functionStart < 0) throw new Error(`Missing function ${name}`);
  const start = script.slice(Math.max(0, functionStart - 6), functionStart) === 'async '
    ? functionStart - 6
    : functionStart;
  const brace = script.indexOf('{', functionStart);
  let depth = 0;
  for (let i = brace; i < script.length; i += 1) {
    if (script[i] === '{') depth += 1;
    if (script[i] === '}' && --depth === 0) return script.slice(start, i + 1);
  }
  throw new Error(`Unclosed function ${name}`);
}

const SHARING_HELPERS = ['devicePlace', 'autoPushRunning', 'autoPushStuck', 'plainWords', 'autoPushSentence'].map(functionSource).join('\n');

const LABEL_HELPERS = "const AI_NOTES_SCOPE = 'conversations';\n" + ['projectName', 'folderName', 'folderLabels'].map(functionSource).join('\n');

type Node = { value: string; textContent: string; hidden: boolean; disabled: boolean };

async function syncButtonAfterLoad(status: Record<string, unknown>): Promise<boolean> {
  const nodes = new Map<string, Node>();
  const $ = (id: string): Node => {
    if (!nodes.has(id)) nodes.set(id, { value: '', textContent: '', hidden: false, disabled: false });
    return nodes.get(id)!;
  };
  const context = vm.createContext({ $, status });
  vm.runInContext(`
    const DEFAULT_CONNECTOR_SERVER = 'https://connector.example';
    const api = async () => status;
    const el = () => ({});
    const renderShareScopes = () => {};
    ${SHARING_HELPERS}
    ${functionSource('loadSharing')}
    this.load = loadSharing;
  `, context);
  await context.load();
  return $('shareSyncBtn').disabled;
}

describe('Sharing: Sync now button (ADR 0050 Decision 5)', () => {
  const base = { configured: true, server: 'https://connector.example', unlocked: true, vault_scopes: [], counts: {} };

  it('stays disabled with nothing shared on a device that never paired', async () => {
    expect(await syncButtonAfterLoad({ ...base, shared_scopes: [], paired: false })).toBe(true);
  });

  it('is enabled with nothing shared once the device has paired, so a hosted project can arrive', async () => {
    expect(await syncButtonAfterLoad({ ...base, shared_scopes: [], paired: true })).toBe(false);
  });

  it('is enabled when a scope is shared', async () => {
    expect(await syncButtonAfterLoad({ ...base, shared_scopes: ['work'], paired: false })).toBe(false);
  });

  it('is disabled with no connector server even when paired', async () => {
    expect(await syncButtonAfterLoad({ ...base, configured: false, server: null, shared_scopes: [], paired: true })).toBe(true);
  });

  it('refreshes sharing state after pairing so the button enables without a reload', async () => {
    const binding = script.match(/\$\('sharePairBtn'\)\.addEventListener\('click',[\s\S]*?\n {2}\}\);/)?.[0] ?? '';
    expect(binding).not.toBe('');
    const nodes = new Map<string, Record<string, unknown>>();
    const listeners = new Map<string, () => Promise<void>>();
    const $ = (id: string) => {
      if (!nodes.has(id)) {
        nodes.set(id, {
          value: '', textContent: '', hidden: false, disabled: false, style: {}, dataset: {},
          addEventListener: (_: string, fn: () => Promise<void>) => { listeners.set(id, fn); },
        });
      }
      return nodes.get(id)!;
    };
    let paired = false;
    const api = async (route: string) => {
      if (route === '/api/share/pair') { paired = true; return { code: 'ABCD-1234', mcp_url: 'https://c.example/mcp', expires_in_seconds: 600 }; }
      return { ...base, shared_scopes: [], paired };
    };
    const context = vm.createContext({ $, api });
    vm.runInContext(`
      const DEFAULT_CONNECTOR_SERVER = 'https://connector.example';
      const el = () => ({});
      const renderShareScopes = () => {};
      const startPairCountdown = () => {};
      const joinStep = () => {}; const joinAsk = 0; const subscribeToShare = () => {};
      let status = {};
      ${SHARING_HELPERS}
      ${functionSource('loadSharing')}
      ${binding}
      this.load = loadSharing;
    `, context);
    await context.load();
    expect($('shareSyncBtn').disabled).toBe(true);
    await listeners.get('sharePairBtn')!();
    expect($('shareSyncBtn').disabled).toBe(false);
  });

  it('goes back to the app being connected once a folder is shared, and only then', () => {
    const shown: string[] = [];
    const nodes: Record<string, { hidden: boolean }> = { 'view-sharing': { hidden: false } };
    const back = script.match(/function backToJoin\(\) \{[\s\S]*?\n  \}/)![0];
    const context = vm.createContext({ $: (id: string) => nodes[id], showTop: (v: string) => shown.push(v), joinStep: (v: string) => shown.push(v), showLiveToast: () => {} });
    vm.runInContext(`let joinWaiting = false; ${back}; this.back = backToJoin; this.wait = () => { joinWaiting = true; };`, context);
    context.back();
    expect(shown).toEqual([]);
    context.wait();
    context.back();
    expect(shown).toEqual(['join', 'joinAdd']);
    expect(script).toContain("joinStep(joinNeedsFolder ? 'joinFolder' : 'joinAdd')");
    expect(script).toContain("joinNeedsFolder = (s.shared_scopes || []).length === 0;");
    expect(script.match(/backToJoin\(\);/g)).toHaveLength(2);
  });

  it('tells the user when a sync marked a newly arrived project Shared', () => {
    const context = vm.createContext({});
    vm.runInContext(`let shareAllStatus = null;\n${LABEL_HELPERS}\n${functionSource('scopeLabel')}\n${functionSource('plural')}\n${functionSource('plainWords')}\n${functionSource('shareSyncMessages')}`, context);
    const lines = vm.runInContext(`shareSyncMessages({ added: 1, forgotten: 0, deduped: 0, pushed: 1, held_messages: [], newly_shared: ['project:hosted-thing'] })`, context) as string[];
    expect(lines).toEqual([
      'Done. Added 1 new item. Sent 1 memory to your web apps.',
      'Hosted Thing came from a connected app, so it is shared. You can turn that off above.',
    ]);
  });
});

describe('Sync now preview (ADR 0063 D3)', () => {
  function syncRun(preview: Record<string, unknown>) {
    const calls: Array<{ route: string; json: unknown }> = [];
    const opened: unknown[] = [];
    const nodes = new Map<string, Record<string, unknown>>();
    const $ = (id: string) => {
      if (!nodes.has(id)) nodes.set(id, { textContent: '', hidden: true, disabled: false, style: {}, replaceChildren() {}, appendChild() {} });
      return nodes.get(id)!;
    };
    const api = async (route: string, opts: { json?: Record<string, unknown> } = {}) => {
      calls.push({ route, json: opts.json });
      if (opts.json && opts.json.dry_run === false) return { added: 0, replaced: 0, forgotten: 0, pushed: 0, conflicts: [] };
      return preview;
    };
    const context = vm.createContext({ $, api, calls, opened, document: { createTextNode: (t: string) => t } });
    vm.runInContext(`
      const loadSharing = async () => {};
      const status = { unlocked: true };
      const noteProjectDecisions = () => {};
      const openSyncPreview = (plan) => opened.push(plan);
      const el = () => ({ style: {}, appendChild() {}, addEventListener() {} });
      ${functionSource('plural')}
      ${functionSource('shareSyncMessages')}
      ${functionSource('showShareSyncResult')}
      ${functionSource('applyShareSync')}
      ${functionSource('runShareSync')}
      this.run = runShareSync;
    `, context);
    return { run: (context as { run: () => Promise<void> }).run, calls, opened };
  }

  it('applies a purely additive sync straight away with an empty approval', async () => {
    const { run, calls, opened } = syncRun({ preview: true, needs_confirmation: false, additions: { count: 2, by_scope: { notes: 2 } }, conflicts: [] });
    await run();
    expect(opened).toEqual([]);
    expect(calls).toEqual([
      { route: '/api/share/sync', json: {} },
      { route: '/api/share/sync', json: { dry_run: false, approve: { server_ids: [], forget_ids: [] } } },
    ]);
  });

  it('opens the preview and changes nothing when a sync would update a project or remove a memory', async () => {
    const plan = { preview: true, needs_confirmation: true, additions: { count: 0, by_scope: {} }, replacements: [{ project: 'demo', server_id: 's1' }], conflicts: [] };
    const { run, calls, opened } = syncRun(plan);
    await run();
    expect(calls).toEqual([{ route: '/api/share/sync', json: {} }]);
    expect(opened).toEqual([plan]);
  });

  it('counts every addition plus only the checked updates and removals', () => {
    const context = vm.createContext({});
    vm.runInContext(functionSource('syncApplyCount'), context);
    const count = vm.runInContext(`syncApplyCount({ additions: { count: 3 }, new_projects: ['trail-maps'] }, { server_ids: ['s1'], forget_ids: ['e1', 'e2'] })`, context);
    expect(count).toBe(7);
  });

  it('sends the approval the dialog built, and never the CLI review text', () => {
    expect(functionSource('openSyncPreview')).toContain("server_ids: updates.filter((u) => u.box.checked).map((u) => u.id), forget_ids: removes.filter((r) => r.box.checked).map((r) => r.id)");
    expect(script).not.toContain('r.review_messages');
    expect(functionSource('openSyncPreview')).toContain("cancel.dataset.autofocus = ''");
  });
});

describe('Automatic pull refusal line (ADR 0063 D6)', () => {
  it('points at the button on the page instead of the CLI', () => {
    const context = vm.createContext({});
    vm.runInContext(`let status = { device_phrase: 'this Mac' };\n${functionSource('devicePlace')}\n${functionSource('pullRefusalSentence')}`, context);
    const line = vm.runInContext(`pullRefusalSentence('The copy on your sync server would remove or undo 2 items on this device, so it was not pulled automatically. Review what would change with: northkeep sync pull')`, context);
    expect(line).toBe('The copy on your sync server would remove or undo 2 items on this device, so it was not pulled automatically. Choose Get changes to see what would change on this Mac.');
  });
});

describe('Share all (ADR 0111)', () => {
  it('shows the button only when something private can be shared', () => {
    const nodes = new Map<string, Record<string, unknown>>();
    const node = (): Record<string, unknown> => ({ dataset: {}, setAttribute: () => {}, appendChild: () => {}, append: () => {}, addEventListener: () => {} });
    const $ = (id: string) => nodes.get(id) ?? nodes.set(id, node()).get(id)!;
    const context = vm.createContext({ $, el: node, document: { createElement: node, createTextNode: node }, Set, Boolean });
    vm.runInContext(`let shareAllStatus = null; let shareProjectsOpen = false; ${LABEL_HELPERS}\n${functionSource('renderShareScopes')}; this.render = renderShareScopes;`, context);
    const hiddenFor = (s: Record<string, unknown>) => { context.render(s); return ($('shareAllRow') as { hidden: boolean }).hidden; };
    const base = { configured: true, unlocked: true, shared_scopes: [], vault_scopes: ['a'], counts: { a: 1 } };
    expect(hiddenFor({ ...base, shareable: { scopes: [{ scope: 'a', blocked: null }] } })).toBe(false);
    expect(hiddenFor({ ...base, shareable: { scopes: [{ scope: 'a', blocked: 'name' }] } })).toBe(true);
    expect(hiddenFor({ ...base, shareable: { scopes: [] } })).toBe(true);
    expect(hiddenFor({ ...base, unlocked: false, shareable: null })).toBe(true);
  });

  it('counts what is already shared toward the limits, and starts with nothing ticked', () => {
    const context = vm.createContext({});
    vm.runInContext(`${functionSource('shareAllTotals')}; this.totals = shareAllTotals;`, context);
    const s = { share_limits: { count: 5000, bytes: 100 }, shareable: { shared: { count: 4999, bytes: 90 }, scopes: [{ scope: 'a', count: 1, bytes: 10 }, { scope: 'b', count: 1, bytes: 1 }] } };
    expect({ ...context.totals(s, new Set()) }).toEqual({ scopes: 0, count: 0, over: false });
    expect(context.totals(s, new Set(['a'])).over).toBe(false);
    expect(context.totals(s, new Set(['a', 'b'])).over).toBe(true);
    expect(functionSource('openShareAll')).toContain('const ticked = new Set();');
  });
});

describe('folder names on the sharing screens (ADR 0114 D1)', () => {
  const run = (code: string) => {
    const context = vm.createContext({ Set, Map });
    return vm.runInContext(`let shareAllStatus = { vault_scopes: ['project:boat-refit', 'work'], shared_scopes: [] };\n${LABEL_HELPERS}\n${functionSource('scopeLabel')}\n${functionSource('plainWords')}\n${code}`, context);
  };

  it('uses the friendly name when it is the only one', () => {
    expect(run("folderLabels(['work-notes', 'garden']).get('work-notes')")).toBe('Work Notes');
  });

  it('shows full names when two folders would read the same', () => {
    expect(run("folderLabels(['work-notes', 'work_notes']).get('work-notes')")).toBe('Work Notes (work-notes)');
    expect(run("folderLabels(['work-notes', 'work_notes']).get('work_notes')")).toBe('Work Notes (work_notes)');
  });

  it('leaves real names alone when it swaps in plain words', () => {
    expect(run("plainWords('Scope project:scope-notes is not shared. Unshare the scope first.')")).toBe('Folder project:scope-notes is not shared. Stop sharing the folder first.');
  });

  it('shows something for a folder named only with dashes', () => {
    expect(run("folderLabels(['---']).get('---')")).toBe('---');
  });

  it('does not let an arriving folder pass for one already here', () => {
    expect(run("scopeLabel('boat_refit')")).toBe('Boat Refit (boat_refit)');
    expect(run("scopeLabel('project:boat-refit')")).toBe('Boat Refit');
  });
});

describe('Share and stop sharing (ADR 0114 D2, D4, D8)', () => {
  type El = { tag: string; textContent: string; children: El[]; disabled: boolean; hidden: boolean; dataset: Record<string, string>; click?: () => Promise<void> | void; [k: string]: unknown };
  function dialog(api: (route: string, opts: unknown) => Promise<unknown>, open: string) {
    const el = (tag: string, _c?: string, text = ''): El => {
      const node: El = { tag, textContent: text, children: [], disabled: false, hidden: false, dataset: {} };
      node.appendChild = (c: El) => node.children.push(c);
      node.append = (...c: El[]) => node.children.push(...c);
      node.setAttribute = () => {};
      node.addEventListener = (_: string, fn: () => Promise<void>) => { node.click = fn; };
      return node;
    };
    const body = el('div');
    const events: string[] = [];
    const page = el('div');
    const context = vm.createContext({
      el, api, $: () => page,
      openGuardDialog: (title: string, _c: string, build: (b: El) => void) => { events.push('open ' + title); build(body); },
      closeGuardDialog: () => { events.push('close'); },
      holdGuardDialog: (on: boolean) => { events.push(on ? 'hold' : 'release'); },
      reloadSharingAt: async () => { events.push('reload'); },
      backToJoin: () => { events.push('back to connecting'); },
      keyRefused: async () => false,
      subscribeToShare: () => {}, shareFailureText: (e: Error) => 'maybe: ' + e.message,
    });
    vm.runInContext(`const SHARE_NEEDS_PLAN = 'plan';\n${functionSource('plainWords')}\n${functionSource('askShareConfirm')}\n${functionSource('askUnshareConfirm')}\n${open}`, context);
    const flat = (n: El): El[] => [n, ...n.children.flatMap(flat)];
    return {
      events, page,
      text: () => flat(body).filter((n) => n.tag === 'p').map((n) => n.textContent),
      err: () => flat(body).find((n) => n.tag === 'div' && n.textContent)?.textContent ?? '',
      button: (label: string) => flat(body).find((n) => n.tag === 'button' && n.textContent === label)!,
    };
  }

  it('says what sharing does before anything is sent, and sends one folder on Share', async () => {
    const calls: unknown[] = [];
    const d = dialog(async (route, opts) => { calls.push([route, opts]); return {}; }, "askShareConfirm('garden', 'Garden')");
    expect(d.text()).toEqual([
      'Your web apps can read everything in it, now and later.',
      'It’s copied to our server, which unlocks it briefly to answer them.',
      'This applies on all your devices. Anything an app was waiting to add here comes in too.',
    ]);
    expect(calls).toEqual([]);
    expect(d.button('Keep private').dataset.autofocus).toBe('');
    await d.button('Share').click!();
    expect(calls).toEqual([['/api/share/add', { method: 'POST', json: { scope: 'garden' } }]]);
    expect(d.events).toEqual(['open Share Garden?', 'hold', 'close', 'reload', 'back to connecting']);
  });

  it('offers the plan when sharing needs it, and keeps the dialog open', async () => {
    const d = dialog(async () => { throw Object.assign(new Error('pay'), { status: 402 }); }, "askShareConfirm('garden', 'Garden')");
    await d.button('Share').click!();
    expect(d.button('Subscribe').hidden).toBe(false);
    expect(d.err()).toBe('plan');
    expect(d.events).toEqual(['open Share Garden?', 'hold', 'release']);
  });

  it('says so on the page when a share may have been sent', async () => {
    const d = dialog(async () => { throw Object.assign(new Error('lost'), { status: 502, code: 'push_unknown' }); }, "askShareConfirm('garden', 'Garden')");
    await d.button('Share').click!();
    expect(d.events).toEqual(['open Share Garden?', 'hold', 'release', 'close', 'reload']);
    expect(d.page.textContent).toBe('maybe: lost');
  });

  it('asks before stopping, says what apps may keep, and stays open when the delete fails', async () => {
    const d = dialog(async () => { throw Object.assign(new Error('Could not reach the connector server.'), { status: 502 }); }, "askUnshareConfirm('garden', 'Garden')");
    expect(d.text()).toContain('Apps may keep what they already read.');
    expect(d.button('Keep sharing').dataset.autofocus).toBe('');
    await d.button('Stop sharing').click!();
    expect(d.err()).toBe('Could not reach our server.');
    expect(d.events).toEqual(['open Stop sharing Garden?', 'hold', 'release']);
  });
});

describe('This computer’s apps', () => {
  it('starts a new connection on Everything only as a choice the person can see, and sends the picked folder', () => {
    const code = functionSource('askAppAccess');
    expect(code).toContain("choice('all', 'Everything')");
    expect(code).toContain('one.checked ? [pick.value] : several && several.checked ? held : []');
    expect(html).toContain('These apps still send your chats to the companies that make them.');
  });
});

describe('while sharing is under way', () => {
  it('turns off every button and Escape, and gives back only what was on', () => {
    const buttons = [{ disabled: false }, { disabled: false }, { disabled: true }];
    const overlay = { hidden: false, contains: () => true };
    const closed: string[] = [];
    const context = vm.createContext({
      buttons, closed,
      $: (id: string) => (id === 'guardDialogBody' ? { querySelectorAll: () => buttons, replaceChildren: () => {} } : overlay),
      document: { activeElement: null, body: null },
    });
    vm.runInContext(`let guardHeld = null, guardInertBefore = null, guardLastFocus = null;
      ${functionSource('holdGuardDialog')}\n${functionSource('closeGuardDialog')}\n${functionSource('guardDialogKeydown')}
      globalThis.escape = () => guardDialogKeydown({ key: 'Escape', preventDefault() {} });`, context);
    vm.runInContext('holdGuardDialog(true); escape();', context);
    expect(buttons.map((b) => b.disabled)).toEqual([true, true, true]);
    expect(overlay.hidden).toBe(false);
    vm.runInContext('holdGuardDialog(false); escape();', context);
    expect(buttons.map((b) => b.disabled)).toEqual([false, false, true]);
    expect(overlay.hidden).toBe(true);
  });
});

describe('Subscribe from sharing', () => {
  it('leads to Your devices when sync was never set up, instead of a dead end', async () => {
    const events: string[] = [];
    const btn = { disabled: false, textContent: 'Subscribe', dataset: {} as Record<string, string> };
    const err = { textContent: '' };
    const context = vm.createContext({
      btn, err,
      api: async () => { throw new Error('Sync is not configured.'); },
      closeGuardDialog: () => { events.push('close'); },
      showTop: (page: string) => { events.push(page); },
    });
    vm.runInContext(functionSource('subscribeToShare'), context);
    await vm.runInContext('subscribeToShare(btn, err)', context);
    expect([btn.textContent, btn.disabled, err.textContent]).toEqual(['Open Your devices', false, 'First turn on sync in Your devices. You can subscribe there.']);
    await vm.runInContext('subscribeToShare(btn, err)', context);
    expect(events).toEqual(['close', 'sync']);
  });
});
