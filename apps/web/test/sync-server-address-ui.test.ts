import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const html = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'static', 'index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
const HOSTED = 'https://northkeep-sync-server.vercel.app';

function loadSyncStatusSource(): string {
  const start = script.indexOf('async function loadSyncStatus(');
  const brace = script.indexOf('{', start);
  let depth = 0;
  for (let i = brace; i < script.length; i += 1) {
    if (script[i] === '{') depth += 1;
    if (script[i] === '}' && --depth === 0) return script.slice(start, i + 1);
  }
  throw new Error('Missing function loadSyncStatus');
}

async function addressAfterLoad(typed: string, status: Record<string, unknown>): Promise<string> {
  const els: Record<string, Record<string, unknown>> = { syncUrl: { value: typed } };
  const ctx = vm.createContext({
    $: (id: string) => (els[id] ??= {}),
    api: async (route: string) => (route === '/api/sync/status' ? status : {}),
    DEFAULT_SYNC_SERVER: HOSTED,
    hostedDeleted: false,
    loadV2AndBrainsStatus: async () => {}, loadHosted: async () => {}, renderSyncSize: () => {}, syncSentence: () => '', syncButtonsFor: () => ({ get: false, send: false }), updateSyncPill: () => {},
    pullRefusalSentence: (m: string) => m, loadSyncBilling: async () => {},
  });
  await vm.runInContext(`${loadSyncStatusSource()}\nloadSyncStatus()`, ctx);
  return els.syncUrl!.value as string;
}

async function billingLoads(statusError: string): Promise<number> {
  let loads = 0;
  const els: Record<string, Record<string, unknown>> = {};
  const ctx = vm.createContext({
    $: (id: string) => (els[id] ??= {}),
    api: async () => { throw new Error(statusError); },
    loadV2AndBrainsStatus: async () => {}, loadHosted: async () => {},
    loadSyncBilling: async () => { loads += 1; },
  });
  await vm.runInContext(`${loadSyncStatusSource()}\nloadSyncStatus()`, ctx);
  return loads;
}

describe('Subscription card before access is on', () => {
  it('loads when the server refuses sync, because it holds the Subscribe button and the two ids', async () => {
    expect(await billingLoads('A $10/month subscription is required to sync on this server.')).toBe(1);
  });

  it('stays out of the way while the vault is locked', async () => {
    expect(await billingLoads('locked')).toBe(0);
  });
});

describe('Your devices in plain words', () => {
  const ctx = vm.createContext({ DevicePlace: () => 'This Mac' });
  const fn = (name: string) => script.slice(script.indexOf(`function ${name}(`), script.indexOf('\n  }\n', script.indexOf(`function ${name}(`)) + 4);
  vm.runInContext(`${fn('syncSentence')} ${fn('syncButtonsFor')} this.say=syncSentence; this.show=syncButtonsFor;`, ctx);

  it.each([
    ['in-sync', false, false], ['behind', true, false], ['ahead', false, true], ['no-remote', false, true],
    ['no-local', true, false], ['diverged', true, true], ['something-new', true, true],
  ])('%s offers only the buttons that help', (state, get, send) => {
    expect(ctx.show({ state }, false)).toEqual({ get, send });
    expect(ctx.say({ state })).not.toMatch(/version|server|cursor|vault|push|pull/i);
  });

  it('offers the review when automatic sync refused a copy, and nothing when the newer sync merges by itself', () => {
    expect(ctx.show({ state: 'in-sync' }, true).get).toBe(true);
    expect(ctx.show({ state: 'behind', protocol: 'v2' }, false)).toEqual({ get: false, send: false });
  });
});

describe('Sync server address on the Mac', () => {
  it('starts filled in with the hosted address, so a new person has something to save', () => {
    const input = html.match(/<input[^>]*id="syncUrl"[^>]*>/)?.[0] ?? '';
    expect(input).toContain(`value="${HOSTED}"`);
    expect(script).toContain(`const DEFAULT_SYNC_SERVER = '${HOSTED}';`);
  });

  it('keeps the filled-in address while sync is off', async () => {
    expect(await addressAfterLoad(HOSTED, { configured: false })).toBe(HOSTED);
  });

  it('shows the saved server instead of the filled-in one', async () => {
    expect(await addressAfterLoad(HOSTED, { configured: true, server_url: 'https://mine.example' })).toBe('https://mine.example');
  });

  it('leaves an address the person is typing', async () => {
    expect(await addressAfterLoad('https://typing.example', { configured: true, server_url: 'https://mine.example' })).toBe('https://typing.example');
  });
});
