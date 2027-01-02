import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startUiServer } from '../src/server.js';

const html = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'static', 'index.html'), 'utf8');

describe('light or dark', () => {
  const before = process.env.NORTHKEEP_HOME;
  let dir: string;
  let ui: Awaited<ReturnType<typeof startUiServer>>;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-look-'));
    process.env.NORTHKEEP_HOME = dir;
    ui = await startUiServer({ port: 0 });
  });
  afterEach(async () => {
    await ui.close();
    if (before === undefined) delete process.env.NORTHKEEP_HOME;
    else process.env.NORTHKEEP_HOME = before;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const url = () => new URL(ui.url);
  const shown = async () => /<html lang="en" data-look="(\w+)">/.exec(await (await fetch(ui.url)).text())?.[1];
  const choose = (look: unknown, token = url().searchParams.get('token')!) =>
    fetch(`${url().origin}/api/settings/look`, { method: 'POST', headers: { 'X-NorthKeep-Token': token }, body: JSON.stringify({ look }) });

  it('matches the computer until someone chooses, then opens that way next time', async () => {
    expect(await shown()).toBe('match');
    expect((await choose('light')).status).toBe(200);
    expect(await shown()).toBe('light');
    await ui.close();
    ui = await startUiServer({ port: 0 });
    expect(await shown()).toBe('light');
  });

  it('takes only the three choices, and only with this session’s token', async () => {
    expect((await choose('"><script>')).status).toBe(400);
    expect((await choose('dark', 'wrong')).status).toBe(401);
    expect(await shown()).toBe('match');
  });

  it('opens as usual when the saved choice cannot be read', async () => {
    fs.writeFileSync(path.join(dir, 'look.json'), '{');
    expect(await shown()).toBe('match');
  });

  it('settles every light and dark rule for a chosen look, and gives them back', () => {
    class CSSMediaRule { media: { mediaText: string }; constructor(mediaText: string) { this.media = { mediaText }; } }
    const rules = ['(prefers-color-scheme: dark)', 'not (prefers-color-scheme: dark)', '(max-width: 720px)'].map((m) => new CSSMediaRule(m));
    const context = vm.createContext({ CSSMediaRule, document: { styleSheets: [{ cssRules: rules }], documentElement: { dataset: {} } } });
    vm.runInContext(`${/<script id="lookScript">([\s\S]*?)<\/script>/.exec(html)![1]}; this.applyLook = applyLook;`, context);
    const now = (look: string) => { context.applyLook(look); return rules.map((r) => r.media.mediaText); };
    expect(now('dark')).toEqual(['all', 'not all', '(max-width: 720px)']);
    expect(now('light')).toEqual(['not all', 'all', '(max-width: 720px)']);
    expect(now('match')).toEqual(['(prefers-color-scheme: dark)', 'not (prefers-color-scheme: dark)', '(max-width: 720px)']);
  });

  it('pins something new at the top when light or dark changes, so the Mac title bar changes too, then clears it', () => {
    const pinned: string[] = [];
    let changed = () => {};
    let clear = () => {};
    vm.runInNewContext(/ {2}matchMedia\('\(prefers-color-scheme: dark\)'\)[\s\S]*?\n {2}\}\);/.exec(html)![0], {
      matchMedia: () => ({ addEventListener: (_: string, run: () => void) => { changed = run; } }),
      el: (_: string, name: string) => ({ name, setAttribute() {}, remove: () => pinned.splice(pinned.indexOf(name), 1) }),
      document: { body: { appendChild: (added: { name: string }) => pinned.push(added.name) } },
      setTimeout: (run: () => void) => { clear = run; },
    });
    expect(pinned).toEqual([]);
    changed();
    expect(pinned).toEqual(['bar-tint']);
    clear();
    expect(pinned).toEqual([]);
  });
});
