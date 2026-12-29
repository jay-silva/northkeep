import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { KDF_INTERACTIVE, PROJECT_LOG_ARCHIVE_HEADING, Vault, callLogPath, deriveMasterKey, generateDeviceSecret, type MemoryType } from '@northkeep/core';
import { readCallLog } from '../src/log.js';
import { createServer } from '../src/server.js';

const ENV = ['NORTHKEEP_HOME', 'NORTHKEEP_MASTER_KEY', 'NORTHKEEP_SCOPES', 'NORTHKEEP_NO_KEYCHAIN', 'NORTHKEEP_REDACT_TIER', 'NORTHKEEP_OLLAMA_URL', 'NORTHKEEP_ALLOW_INBOX'] as const;
const PASSPHRASE = 'adr 0112 passphrase';
const pad = (n: number, word: string): string => Array.from({ length: n }, (_, i) => `${word}${i}`).join(' ');

let home: string;
let vaultPath: string;
let previous: Record<string, string | undefined>;
let client: Client | undefined;

beforeEach(() => {
  previous = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
  for (const name of ENV) delete process.env[name];
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'northkeep-adr0112-'));
  vaultPath = path.join(home, 'vault.nkv');
  process.env.NORTHKEEP_HOME = home;
  process.env.NORTHKEEP_NO_KEYCHAIN = '1';
  process.env.NORTHKEEP_OLLAMA_URL = 'http://127.0.0.1:9';
  const secret = generateDeviceSecret();
  Vault.create({ path: vaultPath, passphrase: PASSPHRASE, deviceSecret: secret, kdf: KDF_INTERACTIVE }).close();
  const header = Vault.readHeader(vaultPath);
  process.env.NORTHKEEP_MASTER_KEY = deriveMasterKey(PASSPHRASE, secret, header.salt, header.kdf).toString('hex');
});

afterEach(async () => {
  await client?.close().catch(() => undefined);
  client = undefined;
  for (const name of ENV) {
    if (previous[name] === undefined) delete process.env[name];
    else process.env[name] = previous[name];
  }
  fs.rmSync(home, { recursive: true, force: true });
});

interface Reply {
  results: { id: string; content: string; part_of_longer?: string }[];
  other_memories?: { about: string; lines: string };
  search_mode: string;
  note: string;
}

function seed(rows: { content: string; scope?: string; type?: MemoryType; source?: string }[]): string[] {
  const vault = Vault.openWithKey(vaultPath, Buffer.from(process.env.NORTHKEEP_MASTER_KEY!, 'hex'));
  const ids = rows.map((row) => vault.remember({ content: row.content, type: row.type ?? 'semantic', scope: row.scope ?? 'personal', ...(row.source ? { source: row.source } : {}) }).id);
  vault.save();
  vault.close();
  return ids;
}

/** Enough text that the whole list is never sent. */
const big = (): { content: string }[] => [0, 1, 2].map((i) => ({ content: pad(800, `filler${i}x`) }));

async function search(args: Record<string, unknown>): Promise<Reply> {
  if (!client) {
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'adr0112', version: '1.0' });
    await Promise.all([client.connect(a), createServer(vaultPath).connect(b)]);
  }
  const result = await client.callTool({ name: 'memory_retrieve', arguments: args });
  const text = (result.content as { text?: string }[]).map((part) => part.text ?? '').join('\n');
  expect(result.isError, text).toBeFalsy();
  return JSON.parse(text) as Reply;
}

const lastLog = () => readCallLog(callLogPath()).filter((row) => row.tool === 'memory_retrieve' && row.ok).at(-1)!;

describe('ADR 0112: guesses and words', () => {
  it('finds a reworded memory without Ollama', async () => {
    const [id] = seed([{ content: 'Morgan gets seasick on every ferry' }, ...big()]);
    expect((await search({ query: 'Would a cruise suit me?' })).results).toEqual([]);
    const found = await search({ query: 'Would a cruise suit me?', guesses: ['The user gets seasick'], words: ['boat', 'ferry', 'nausea'] });
    expect(found.results.map((row) => row.id)).toEqual([id]);
    expect(found.note).toMatch(/^Memories searched: 4\. Shown: 1/);
  });

  it('keeps every memory today\'s order returns at the default and at an explicit limit of 8', async () => {
    const own = seed(Array.from({ length: 8 }, (_, i) => ({ content: `kayak trip number ${pad(i + 1, 'river')}` })));
    seed([...Array.from({ length: 40 }, (_, i) => ({ content: `sail mast rope anchor deck ${i}` })), ...big()]);
    const help = { guesses: ['sail mast rope anchor deck'], words: ['sail', 'mast', 'rope', 'anchor', 'deck'] };
    for (const limit of [undefined, 8]) {
      const reply = await search({ query: 'kayak', ...help, ...(limit === undefined ? {} : { limit }) });
      const ids = reply.results.map((row) => row.id);
      expect(own.every((id) => ids.includes(id))).toBe(true);
      expect(ids).toHaveLength(limit === undefined ? 25 : 16);
    }
    expect((await search({ query: 'kayak', limit: 3 })).results).toHaveLength(3);
  });

  it('shows the part of a long memory the guess points at, and all of it when asked by id', async () => {
    const [id] = seed([{ content: `${pad(120, 'opening')} The ferry makes Morgan seasick. ${pad(120, 'closing')}` }, ...big()]);
    const part = (await search({ query: 'Would a cruise suit me?', words: ['seasick'] })).results[0]!;
    expect(part.id).toBe(id);
    expect(part.content).toContain('makes Morgan seasick');
    expect(part.content.length).toBeLessThan(450);
    expect(part.part_of_longer).toContain('search with this id');
    const whole = (await search({ query: id! })).results;
    expect(whole).toHaveLength(1);
    expect(whole[0]!.content).toContain('closing119');
  });

  it('still shows whole what today\'s first results show whole', async () => {
    seed([{ content: `kayak ${pad(120, 'opening')} lastword` }, ...big()]);
    expect((await search({ query: 'kayak', words: ['paddle'] })).results[0]!.content).toContain('lastword');
  });

  it('does not call the reply complete when long memories were cut', async () => {
    seed(Array.from({ length: 10 }, (_, i) => ({ content: `kayak ${pad(400, `river${i}x`)}` })));
    const reply = await search({ query: 'kayak' });
    expect(reply.results).toHaveLength(10);
    expect(reply.results.filter((row) => row.part_of_longer)).toHaveLength(2);
    expect(reply.note).toMatch(/^Memories searched: 10, all of them in this reply, but long ones only in part\./);
  });

  it('never refuses a search over a badly formed field', async () => {
    const [id] = seed([{ content: 'Morgan gets seasick on every ferry' }, ...big()]);
    for (const bad of [null, '', 7, { a: 1 }, [null, 3, { b: 2 }], ['x'.repeat(5000)], Array.from({ length: 200 }, () => 'zebra')]) {
      expect((await search({ query: 'cruise', guesses: bad, words: bad })).results).toEqual([]);
    }
    for (const words of ['ferry, boat', '["ferry"]', [null, 'ferry']]) {
      expect((await search({ query: 'cruise', words })).results.map((row) => row.id)).toEqual([id]);
    }
  });

  it('lists an old AI note last but can still return it for a guess', async () => {
    const [old] = seed([{ content: 'Morgan was seasick on the ferry', type: 'episodic', source: 'mcp' }, { content: 'ferry timetable on the fridge' }, ...big()]);
    const later = Date.now() + 90 * 86_400_000;
    const now = Date.now;
    Date.now = () => later;
    try {
      const ids = (await search({ query: 'cruise', words: ['seasick', 'ferry'] })).results.map((row) => row.id);
      expect(ids).toHaveLength(2);
      expect(ids.at(-1)).toBe(old);
    } finally {
      Date.now = now;
    }
  });
});

describe('ADR 0112 D5: a small vault is sent whole', () => {
  it('lists the rest, only from granted scopes, without the inbox or paperwork, and logs every memory shown', async () => {
    const [match, rest] = seed([{ content: 'Morgan paddles a kayak' }, { content: 'Morgan likes\nplum jam' }]);
    seed([{ content: 'secret merger', scope: 'work' }, { content: 'unread capture', scope: 'inbox' }, { content: `${PROJECT_LOG_ARCHIVE_HEADING}: Harbor move`, scope: 'project:harbor', type: 'episodic' }]);
    process.env.NORTHKEEP_SCOPES = 'personal,project:harbor';
    const reply = await search({ query: 'kayak' });
    expect(reply.results.map((row) => row.id)).toEqual([match]);
    expect(reply.other_memories!.lines).toBe('- Morgan likes plum jam');
    expect(JSON.stringify(reply)).not.toMatch(/merger|capture|Harbor/);
    expect(reply.note).toBe('Memories searched: 2, all of them in this reply. Searching again with the same filters finds nothing more.');
    expect(lastLog()).toMatchObject({ result_count: 2, result_ids: [match, rest], disclosed_scopes: ['personal'] });
  });

  it('is not sent past the size limit, with an explicit limit, or for a filter on a large vault', async () => {
    seed([{ content: 'Morgan paddles a kayak' }, { content: 'plum jam' }]);
    expect((await search({ query: 'kayak', limit: 5 })).other_memories).toBeUndefined();
    seed(big().map((row) => ({ ...row, scope: 'work' })));
    expect((await search({ query: 'kayak' })).other_memories).toBeUndefined();
    expect((await search({ query: 'kayak', scope: 'personal' })).other_memories).toBeUndefined();
  });

  it('is not sent while names are masked', async () => {
    seed([{ content: 'kayak on the lake' }, { content: 'plum jam in the pantry' }]);
    process.env.NORTHKEEP_REDACT_TIER = '2';
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'adr0112', version: '1.0' });
    await Promise.all([client.connect(a), createServer(vaultPath).connect(b)]);
    const text = JSON.stringify(await client.callTool({ name: 'memory_retrieve', arguments: { query: 'kayak' } }));
    expect(text).not.toContain('plum jam');
  });

  it('finds a memory again from its line, in any script', async () => {
    const [jam, chinese] = seed([{ content: 'Morgan likes\nplum jam' }, { content: '用户住在港口附近' }, ...big()]);
    expect((await search({ query: 'Morgan likes plum jam' })).results[0]!.id).toBe(jam);
    expect((await search({ query: '用户住在港口附近' })).results[0]!.id).toBe(chinese);
    expect((await search({ query: '- 用户住在港口附近' })).results[0]!.id).toBe(chinese);
  });
});

describe('ADR 0112: secrets are masked before anything is cut or listed', () => {
  // The label sits outside the excerpt, so a cut made first would hide it from the detector.
  const long = `Social security ${pad(3, 'note')} number 219-09-9999 ${pad(60, 'word')} ferry seasick ${pad(80, 'tail')}`;

  it('in an excerpt and in the whole list', async () => {
    process.env.NORTHKEEP_REDACT_TIER = '1';
    seed([{ content: 'kayak' }, { content: long }]);
    const listed = await search({ query: 'kayak' });
    expect(listed.other_memories!.lines).toContain('seasick');
    expect(JSON.stringify(listed)).not.toContain('219-09-9999');
    seed(big());
    const cut = await search({ query: 'cruise', words: ['seasick', 'word0'] });
    expect(cut.results[0]!.part_of_longer).toBeDefined();
    expect(JSON.stringify(cut)).not.toContain('219-09-9999');
  });
});

describe('ADR 0112 D3: search by meaning lists weak matches after the rest', () => {
  it('returns them for an app, and not from the shared search other callers use', async () => {
    const vectors: Record<string, number[]> = { near: [1, 0, 0], middle: [0.4, 0.9, 0], far: [0.1, 1, 0] };
    const fake = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/tags') { res.end(JSON.stringify({ models: [{ name: 'nomic-embed-text:latest' }] })); return; }
        const { input } = JSON.parse(body) as { input: string | string[] };
        const texts = Array.isArray(input) ? input : [input];
        res.end(JSON.stringify({ embeddings: texts.map((text) => Object.entries(vectors).find(([key]) => text.includes(key))?.[1] ?? [1, 0, 0]) }));
      });
    });
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
    process.env.NORTHKEEP_OLLAMA_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    try {
      const [far, middle, near] = seed([{ content: 'far plum' }, { content: 'middle pear' }, { content: 'near apple' }]);
      const reply = await search({ query: 'zzquestion' });
      expect(reply.search_mode).toBe('semantic');
      expect(reply.results.map((row) => row.id)).toEqual([near, middle, far]);
      const vault = Vault.openWithKey(vaultPath, Buffer.from(process.env.NORTHKEEP_MASTER_KEY!, 'hex'));
      const embed = async (text: string): Promise<number[]> => Object.entries(vectors).find(([key]) => text.includes(key))?.[1] ?? [1, 0, 0];
      const shared = await vault.retrieveSemantic('zzquestion', { model: 'fake', embed });
      vault.close();
      expect(shared.results.map((row) => row.entry.id)).toEqual([near]);
    } finally {
      await new Promise<void>((resolve) => fake.close(() => resolve()));
    }
  });
});
