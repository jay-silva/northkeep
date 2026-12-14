import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { subscriptionStatus } from '../src/client.js';
import { setSyncServer } from '../src/config.js';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-sub-status-'));
  vi.stubEnv('NORTHKEEP_HOME', home);
  setSyncServer('https://sync.example', 'a'.repeat(64));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

async function read(web: object, apple: object | undefined) {
  const body = { active: true, status: 'active', current_period_end: null, web, apple };
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), { status: 200 }));
  const s = await subscriptionStatus({ deviceSecret: Buffer.alloc(32, 7) });
  return { twoSellers: s.twoSellers, appleProblem: s.appleProblem };
}

const billing = { paid: true, may_bill: true };
const off = { paid: false, may_bill: false };

it('says two are billing only while Apple will charge again', async () => {
  expect(await read(billing, { ...billing, renews: true })).toEqual({ twoSellers: true, appleProblem: undefined });
  expect(await read(billing, { ...billing, renews: null })).toEqual({ twoSellers: true, appleProblem: undefined });
  expect(await read(billing, { ...billing, renews: false })).toEqual({ twoSellers: false, appleProblem: undefined });
  expect(await read(billing, off)).toEqual({ twoSellers: false, appleProblem: undefined });
});

it('says when the payment to fix is Apple\'s, never when the web subscription is the one billing', async () => {
  const failing = { paid: false, may_bill: true, renews: true };
  expect(await read(off, { ...failing, refunded: false })).toEqual({ twoSellers: false, appleProblem: 'payment' });
  expect(await read(off, { ...failing, refunded: true })).toEqual({ twoSellers: false, appleProblem: 'refunded' });
  expect(await read(billing, failing)).toEqual({ twoSellers: true, appleProblem: undefined });
  expect(await read(off, { ...billing, renews: true })).toEqual({ twoSellers: false, appleProblem: undefined });
});

it('reads a server that does not sell through Apple', async () => {
  expect(await read({ ...billing }, undefined)).toEqual({ twoSellers: false, appleProblem: undefined });
});
