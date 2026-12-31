import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const html = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'static', 'index.html'),
  'utf8',
);
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';

describe('Command Center UI (M2)', () => {
  it('compiles client script cleanly', () => {
    expect(() => new Function(script)).not.toThrow();
  });

  it('keeps the search box, quick capture and the capture window', () => {
    expect(html).toContain('id="omnibarOverlay"');
    expect(html).toContain('id="quickCaptureOverlay"');
    expect(html).toContain('body.hud-capture');
    expect(html).toContain('id="liveToast"');
  });

  it('counts exactly what Review shows, and leaves out dates it only noticed', async () => {
    const start = script.indexOf('let waiting = {');
    const source = script.slice(start, script.indexOf('function renderWaitingItem(', start));
    const due = [{ field: 'due_at', id: 'a' }, { field: 'board_dated', id: 'b' }, { field: 'expires_at', id: 'c' }];
    const nodes: Record<string, any> = {};
    const $ = (id: string) => (nodes[id] ??= { hidden: false, children: [], setAttribute() {}, replaceChildren(...n: unknown[]) { this.children = n; } });
    const api = async (route: string) => route === '/api/pulse'
      ? { proposals: [{ id: 'p1' }, { id: 'p2' }], gardener: { temporal_due: due } }
      : { projects: [{ project: 'one', conflict: true }, { project: 'two' }] };
    const run = new Function('$', 'api', 'el', `const status = { unlocked: true }, HUD_MODE = '', projectDecisions = new Map([['one', 1], ['three', 1]]), projectWaitingPlan = { new_projects: ['four'] };
      const renderWaitingItem = (item, at, count) => ({ item, count }), renderReminder = (item) => item;\n${source}\nreturn refreshWaiting();`);
    await run($, api, () => ({}));
    expect($('reviewNow').children[0].count).toBe(5);
    expect($('reviewRows').children).toEqual([due[0]]);
    expect($('reviewBadge').textContent).toBe('6');
    expect($('reviewBadge').hidden).toBe(false);
  });

  it('never swaps the suggestion being read for another one', async () => {
    const start = script.indexOf('let waiting = {');
    const source = script.slice(start, script.indexOf('function renderWaitingGone(', start));
    const nodes: Record<string, any> = {};
    const $ = (id: string) => (nodes[id] ??= { hidden: false, children: [], setAttribute() {}, replaceChildren(...n: unknown[]) { this.children = n; } });
    let ids = ['p1'];
    const asked: string[] = [];
    const api = async (route: string) => {
      asked.push(route);
      return route.startsWith('/api/pulse') ? { proposals: ids.map((id) => ({ id })) } : { projects: [] };
    };
    const refresh = new Function('$', 'api', 'el', `const status = { unlocked: true }, HUD_MODE = '', projectDecisions = new Map(), projectWaitingPlan = null;
      const renderWaitingItem = (item, at, count) => ({ id: item.proposal.id, count, setCount(now, of) { this.count = of; } }), renderWaitingGone = () => 'gone', renderReminder = (item) => item;\n${source}\nreturn refreshWaiting;`)($, api, () => ({}));
    const shown = async (now: string[]) => { ids = now; await refresh(); return $('reviewNow').children.map((one: any) => one.id ?? one); };
    expect(await shown(['p1'])).toEqual(['p1']);
    const reading = $('reviewNow').children[0];
    expect(await shown(['p2', 'p1'])).toEqual(['p1']);
    // The same card, so a memory open in it stays open; only its count moves.
    expect($('reviewNow').children[0]).toBe(reading);
    expect(reading.count).toBe(2);
    expect(asked).toContain('/api/pulse?show=p1');
    expect(await shown(['p2'])).toEqual(['gone']);
    expect(await shown(['p3', 'p2'])).toEqual(['gone']);
  });

  it('puts copy and server failures in plain words and leaves advice alone', () => {
    const start = script.indexOf('function plainError(');
    const plain = new Function(`${script.slice(start, script.indexOf('async function api(route', start))}; return plainError;`)() as (m: string) => string;
    expect(plain('Snapshot decryption failed.')).toMatch(/^This computer couldn’t read the newest copy/);
    expect(plain('Sync server returned HTTP 503 on push.')).toMatch(/^Our server had a problem/);
    expect(plain('Unlock the vault first.')).toBe('Unlock the vault first.');
  });

  it('says what to do when the app does not answer, and still lets a stopped request stop', async () => {
    const start = script.indexOf('function plainError(');
    const source = script.slice(start, script.indexOf('// Open an external link.', start));
    const api = (fail: Error) => new Function('fetch', `const TOKEN = '';\n${source}\nreturn api('/x');`)(async () => { throw fail; });
    await expect(api(new TypeError('Failed to fetch'))).rejects.toThrow('NorthKeep did not answer. Try again.');
    await expect(api(Object.assign(new Error('stopped'), { name: 'AbortError' }))).rejects.toThrow('stopped');
  });

  it('lists the memories behind a change when both full versions show', () => {
    const start = script.indexOf('function renderChange(change) {');
    const source = script.slice(start, script.indexOf('async function loadSharedBrains()', start));
    const el = (_tag: string, name?: string) => { const kids: unknown[] = []; return { name, kids, append: (...n: unknown[]) => kids.push(...n), appendChild: (n: unknown) => { kids.push(n); return n; } }; };
    const render = new Function('el', `const drawPieces = (parent) => parent, renderCited = (sources) => sources;\n${source}\nreturn renderChange;`)(el);
    const sources = [{ id: 'one', number: 1 }];
    expect(render({ fields: [], sources, text: { mode: 'full', reason: 'Most of it changed.', before: [], after: [] } }).kids).toContain(sources);
  });

  it('wires /api/events SSE stream, /api/pulse, /api/omnibar, and proposal accept/dismiss endpoints', () => {
    expect(script).toContain('/api/events');
    expect(script).toContain("api('/api/pulse')");
    expect(script).toContain("'/api/omnibar?q='");
    expect(script).toContain("'/api/pages/proposals/accept'");
    expect(script).toContain("'/api/pages/proposals/dismiss'");
    expect(script).toContain('function connectLiveEvents()');
  });

  it('does not credit an AI app for a changed file, and lets hidden win over any display rule', () => {
    const start = script.indexOf('function scheduleLiveRefresh(ev) {');
    const source = script.slice(start, script.indexOf('async function connectLiveEvents()', start));
    const shown = (ev: Record<string, string>): string[] => {
      const messages: string[] = [];
      const run = new Function(
        'showLiveToast', 'ev',
        `let liveRefreshTimer = null; const setTimeout = () => 0; const clearTimeout = () => {};\n${source}\nscheduleLiveRefresh(ev);`,
      );
      run((text: string) => messages.push(text), ev);
      return messages;
    };
    expect(shown({ kind: 'vault', detail: 'local-save' })).toEqual([]);
    expect(shown({ kind: 'vault', detail: 'external' })).toEqual(['Vault updated by another app or a sync']);
    expect(html).toMatch(/^\s*\[hidden\] \{ display:none !important; \}$/m);
  });
});
