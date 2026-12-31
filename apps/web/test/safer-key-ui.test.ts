import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const html = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'static', 'index.html'), 'utf8');
const start = html.indexOf('  // --- the recovery key and the online copy (ADR 0116)');
const code = html.slice(start, html.indexOf("  $('setupStartBtn')", start));
const markup = html.slice(html.indexOf('id="keyPageOverlay"'), html.indexOf('id="keyAskOverlay"'));

type Call = { url: string; json?: Record<string, unknown> };
type Node = ReturnType<typeof makeNode>;

function makeNode(id: string) {
  const listeners = new Map<string, () => unknown>();
  return {
    id,
    hidden: true,
    disabled: false,
    textContent: '',
    isConnected: true,
    dataset: {},
    focus() {},
    replaceChildren(text: string) {
      this.textContent = text;
    },
    appendChild() {},
    addEventListener: (event: string, fn: () => unknown) => void listeners.set(event, fn),
    press: () => listeners.get('click')?.(),
    getClientRects: () => [1],
    closest: undefined as unknown as () => Node,
    querySelector: undefined as unknown as (q: string) => unknown,
    querySelectorAll: undefined as unknown as (q: string) => unknown[],
  };
}

function page(answer: (call: Call) => unknown) {
  const calls: Call[] = [];
  const nodes = new Map<string, Node>();
  const pages = ['keySafer', 'keyDone', 'keyMoved', 'keyClose'];
  const errs = new Map(pages.map((p) => [p, { textContent: '' }]));
  const $ = (id: string): Node => {
    let node = nodes.get(id);
    if (!node) {
      node = makeNode(id);
      const owner = pages.find((p) => id.startsWith(p)) ?? '';
      node.closest = () => $(owner);
      node.querySelector = (q) => (q === '.err' ? errs.get(owner) : { focus() {} });
      node.querySelectorAll = (q) => (id === 'keyPageOverlay' && q === '.err' ? [...errs.values()] : [...nodes.values()].filter((n) => n.id.startsWith(id) && n.id !== id));
      nodes.set(id, node);
    }
    return node;
  };
  const toasts: string[] = [];
  const context = vm.createContext({
    $,
    status: { unlocked: true },
    document: { activeElement: null, querySelector: () => null },
    setInert: () => {},
    el: () => ({}),
    loadSharing: () => {},
    showTop: (v: string) => toasts.push(`top:${v}`),
    showLiveToast: (t: string) => toasts.push(t),
    subscribeToShare: () => {},
    closeGuardDialog: () => {},
    api: async (url: string, opts?: { json?: Record<string, unknown> }) => {
      const call = { url, ...(opts?.json ? { json: opts.json } : {}) };
      calls.push(call);
      const result = answer(call);
      if (result instanceof Error) throw result;
      return result;
    },
  });
  vm.runInContext(`${code}\nthis.offer = offerKeyPage; this.refused = keyRefused; this.row = showKeyRow; this.open = openKeyPage;`, context);
  const shown = () => ($('keyPageOverlay').hidden ? null : (pages.find((p) => !$(p).hidden) ?? null));
  const fns = context as unknown as { offer(): Promise<void>; refused(e: unknown): Promise<boolean>; row(): Promise<void>; open(id: string): void };
  return { $, calls, shown, toasts, err: (p: string) => errs.get(p)!.textContent, ...fns };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('the pages for a safer recovery key (ADR 0116)', () => {
  it('says what is lost and what is safe', () => {
    for (const line of [
      'Your AI apps will be signed out.',
      'Use NorthKeep on another device? Update it there first.',
      'someone may have your recovery key.',
      'Your memories are safe on',
      'Leave it only if you keep a second, separate set of memories in NorthKeep. That one may be using this copy.',
    ]) expect(markup).toContain(line);
  });

  it('shows nothing while the server has not turned the change on', async () => {
    const p = page(() => ({ page: null }));
    await p.offer();
    await p.row();
    expect([p.shown(), p.$('shareKeyRow').hidden]).toEqual([null, true]);
  });

  it('asks once, and not after Later, but leaves a row to come back by', async () => {
    const first = page(() => ({ page: 'safer', put_off: false }));
    await first.offer();
    expect(first.shown()).toBe('keySafer');
    first.$('keySaferLater').press();
    expect(first.shown()).toBeNull();
    expect(first.calls.at(-1)?.json).toEqual({ action: 'later' });
    await first.offer();
    expect(first.shown()).toBeNull();

    const later = page(() => ({ page: 'safer', put_off: true }));
    await later.offer();
    await later.row();
    expect([later.shown(), later.$('shareKeyRow').hidden, later.$('shareKeyBtn').textContent]).toEqual([null, false, 'Make your key safer']);
  });

  it('sends a double press once', async () => {
    const p = page((c) => (c.json ? { page: 'done' } : { page: 'safer' }));
    await p.offer();
    p.$('keySaferGo').press();
    p.$('keySaferGo').press();
    await settle();
    expect(p.calls.filter((c) => c.json?.action === 'safer')).toHaveLength(1);
    expect([p.shown(), p.$('keyDoneTitle').textContent]).toEqual(['keyDone', 'Your key is safer']);
  });

  it('keeps the page and says to try again when the answer is lost', async () => {
    const p = page((c) => (c.json ? new Error('fetch failed') : { page: 'safer' }));
    await p.offer();
    p.$('keySaferGo').press();
    await settle();
    expect([p.shown(), p.err('keySafer'), p.$('keySaferGo').disabled]).toEqual(['keySafer', 'That didn’t finish. Check your connection, then try again.', false]);
  });

  it('opens the moved page only for a refusal the server confirms', async () => {
    const p = page(() => ({ page: 'moved' }));
    expect(await p.refused(new Error('HTTP 500'))).toBe(false);
    expect(p.calls).toEqual([]);
    expect(await p.refused(Object.assign(new Error('no'), { code: 'moved' }))).toBe(true);
    expect([p.calls[0]!.url, p.shown()]).toEqual(['/api/share/key?refused=1', 'keyMoved']);
  });

  it('after a new copy: old one first, then a real send of the folders that did not arrive', async () => {
    let sends = 0;
    const p = page((c) => {
      if (c.json?.action === 'start_again') return { old_open: true, pushed: 0, push_error: 'fetch failed' };
      if (c.url === '/api/share/sync') return (sends += 1) === 1 ? { pushed: 0, push_error: 'fetch failed' } : { pushed: 2 };
      return {};
    });
    p.open('keyMoved');
    p.$('keyMovedGo').press();
    await settle();
    expect(p.shown()).toBe('keyClose');
    p.$('keyCloseNo').press();
    expect([p.shown(), p.$('keyDoneText').textContent, p.$('keyDoneSend').hidden, p.$('keyDoneConnect').hidden]).toEqual(['keyDone', 'Your folders aren’t in it yet.', false, true]);
    p.$('keyDoneSend').press();
    await settle();
    expect(p.calls.at(-1)).toEqual({ url: '/api/share/sync', json: { dry_run: false } });
    expect(p.err('keyDone')).toContain('try again');
    p.$('keyDoneSend').press();
    await settle();
    expect([p.$('keyDoneText').textContent, p.$('keyDoneConnect').hidden]).toEqual(['Now connect your AI apps again.', false]);
    expect(p.calls.some((c) => c.json?.action === 'close_old')).toBe(false);
  });

  it('offers to subscribe when a new copy needs the plan', async () => {
    const p = page(() => Object.assign(new Error('HTTP 402'), { status: 402 }));
    p.open('keyMoved');
    p.$('keyMovedGo').press();
    await settle();
    expect([p.shown(), p.$('keyMovedSubscribe').hidden]).toEqual(['keyMoved', false]);
    expect(p.err('keyMoved')).toContain('$10 a month');
  });
});
