import { beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { excerptFor, takeTurns } from '../src/generated/search-rules.js';
import { createMcpServer } from '../src/mcp.js';
import { InMemoryConnectorStorage } from '../src/storage.js';
import { seedEncryptedEntry, testAccountDek } from './helpers.js';

const account = 'acct-adr0112';
const connToken = 'conn-token-adr0112';
const pad = (n: number, word: string): string => Array.from({ length: n }, (_, i) => `${word}${i}`).join(' ');
let storage: InMemoryConnectorStorage;

beforeEach(() => { storage = new InMemoryConnectorStorage(); });

async function seed(rows: Record<string, string>, extra: { scope?: string; type?: string; archive?: boolean } = {}): Promise<void> {
  for (const [entryId, content] of Object.entries(rows)) {
    await seedEncryptedEntry(storage, account, connToken, { entryId, scope: 'personal', type: 'semantic', content, createdAt: '2026-11-21T00:00:00.000Z', ...extra });
  }
}
const big = (): Record<string, string> => Object.fromEntries([0, 1, 2].map((i) => [`fill-${i}`, pad(800, `filler${i}x`)]));

async function call(name: string, args: Record<string, unknown>): Promise<string> {
  const server = createMcpServer(storage, account, await testAccountDek(storage, account, connToken));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'adr0112', version: '0.0.0' });
  await client.connect(b);
  const res = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  await client.close();
  const text = res.content.map((part) => part.text).join('\n');
  expect(res.isError, text).toBeFalsy();
  return text;
}
const audit = (): { resultIds?: string[] } => storage.auditRows().at(-1)!;

describe('ADR 0112 on the connector', () => {
  it('finds a reworded memory from the app\'s guesses and words', async () => {
    await seed({ sea: 'Morgan gets seasick on every ferry', ...big() });
    expect(await call('memory_retrieve', { query: 'Would a cruise suit me?' })).toMatch(/^No shared memories matched/);
    for (const help of [{ guesses: ['The user gets seasick'] }, { words: ['ferry'] }, { words: 'ferry, boat', guesses: null }]) {
      const found = await call('memory_retrieve', { query: 'Would a cruise suit me?', ...help });
      expect(found).toContain('- [personal] Morgan gets seasick on every ferry (id sea)');
      expect(found).toContain('Memories searched: 4. Shown: 1');
    }
  });

  it('shows the part of a long memory the guess points at', async () => {
    await seed({ long: `${pad(120, 'opening')} The ferry makes Morgan seasick. ${pad(120, 'closing')}`, ...big() });
    const found = await call('memory_retrieve', { query: 'cruise', words: ['seasick'] });
    expect(found).toContain('makes Morgan seasick');
    expect(found).toContain('read all of it with fetch, id long');
  });

  it('a guess never replaces the stretch the question alone shows', async () => {
    const far = `boiler shutoff ${pad(30, 'pipe')} answer-code ${pad(120, 'gap')} heating budget radiator winter ${pad(120, 'tail')}`;
    await seed({ long: far, ...big() });
    expect(await call('memory_retrieve', { query: 'boiler shutoff' })).toContain('answer-code');
    const helped = await call('memory_retrieve', { query: 'boiler shutoff', words: ['heating', 'budget', 'radiator', 'winter'] });
    expect(helped).toContain('answer-code');
    expect(helped).toContain('heating budget radiator winter');
  });

  it('finds a listed memory from its line as printed, in any script', async () => {
    await seed({ jam: 'Morgan likes plum jam', home: '用户住在港口附近', ...big() });
    for (const [line, id] of [['- [personal] Morgan likes plum jam', 'jam'], ['- [personal] 用户住在港口附近', 'home'], ['[personal] 用户住在港口附近', 'home']] as const) {
      expect((await call('memory_retrieve', { query: line })).split('\n').find((l) => l.startsWith('- '))).toContain(`id ${id})`);
    }
  });

  it('does not call the reply complete when long memories were cut', async () => {
    await seed(Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`long-${i}`, `kayak ${pad(700, `river${i}x`)}`])));
    const found = await call('memory_retrieve', { query: 'kayak' });
    expect(found).toContain('Memories searched: 5, all of them in this reply, but long ones only in part.');
    expect(found).not.toContain('finds nothing more');
  });

  it('sends a small shared vault whole, without paperwork, and records every id', async () => {
    await seed({ kayak: 'Morgan paddles a kayak', jam: 'Morgan likes plum jam' });
    await seed({ doc: '## What & Why\n\nHarbor move' }, { scope: 'project:harbor', type: 'working' });
    await seed({ arch: 'Old harbor decisions' }, { scope: 'project:harbor', type: 'episodic', archive: true });
    const found = await call('memory_retrieve', { query: 'kayak' });
    expect(found).toContain('\n- [personal] Morgan likes plum jam\n');
    expect(found).not.toMatch(/harbor/i);
    expect(audit().resultIds).toEqual(['kayak', 'jam']);
    const searched = JSON.parse((await call('search', { query: 'kayak' })).split('\n')[0]!) as { results: { id: string }[] };
    expect(searched.results.map((row) => row.id)).toEqual(['kayak', 'jam']);
    expect(audit().resultIds).toEqual(['kayak', 'jam']);
  });

  it('records no guess or word', async () => {
    await seed({ kayak: 'Morgan paddles a kayak' });
    await call('memory_retrieve', { query: 'boats', guesses: ['quokka sighting'], words: ['quokka'] });
    expect(JSON.stringify(storage.auditRows())).not.toContain('quokka');
  });

  it('returns 25, and the first 13 of today\'s order are always among them', async () => {
    const own = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`own-${String(i).padStart(2, '0')}`, `kayak ${pad(i * 8 + 1, `river${i}x`)}`]));
    await seed({ ...own, ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`sail-${i}`, `sail mast rope ${i}`])), ...big() });
    const alone = await call('memory_retrieve', { query: 'kayak' });
    const today = [...alone.matchAll(/\bid (own-\d+)\)/g)].map((m) => m[1]!);
    expect(today).toHaveLength(20);
    const found = await call('memory_retrieve', { query: 'kayak', words: ['sail', 'mast', 'rope'] });
    expect([...found.matchAll(/\bid \S+\)/g)]).toHaveLength(25);
    for (const id of today.slice(0, 13)) expect(found).toContain(`id ${id})`);
  });

  it('a query with no Latin word still lists memories when the app adds guesses', async () => {
    await seed({ one: '用户住在港口附近', two: '用户喜欢李子酱', ...big() });
    const found = await call('memory_retrieve', { query: '用户住在哪里', guesses: ['filler0x1'] });
    expect(found).toContain('id one)');
    expect(found).toContain('id two)');
  });
});

describe('ADR 0112 shared rules', () => {
  it('takes turns without repeats and fills from the longer list', () => {
    expect(takeTurns([1, 2, 3], [2, 9, 8, 7], 6)).toEqual([1, 2, 9, 3, 8, 7]);
    expect(takeTurns([1, 2, 3], [], 2)).toEqual([1, 2]);
  });

  it('keeps a link whole in both stretches', () => {
    const link = `https://example.test/${'equipment/'.repeat(9)}boiler-manual.pdf`;
    const content = `${pad(80, 'opening')} The manual is at ${link} ${pad(80, 'closing')}`;
    expect(excerptFor(content, 'boiler manual').text).toContain(link);
    expect(excerptFor(content, null, 'boiler manual').text).toContain(link);
    expect(excerptFor(content, 'opening3', 'boiler manual').text).toContain(link);
  });

  it('cuts long text that has no spaces', () => {
    const { text, cut } = excerptFor('港'.repeat(3000), null, 'harbor');
    expect(cut).toBe(true);
    expect(text.length).toBeGreaterThan(200);
    expect(text.length).toBeLessThan(450);
  });
});
