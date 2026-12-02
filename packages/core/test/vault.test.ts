import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  KDF_INTERACTIVE,
  VaultAuthError,
  deriveMasterKey,
  generateDeviceSecret,
} from '../src/crypto.js';
import { GENESIS_HASH, MEMORY_TYPES } from '../src/types.js';
import { Vault } from '../src/vault.js';

const PASSPHRASE = 'a strong test passphrase';
const kdf = KDF_INTERACTIVE;

let dir: string;
let vaultPath: string;
let deviceSecret: Buffer;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'northkeep-test-'));
  vaultPath = path.join(dir, 'vault.nkv');
  deviceSecret = generateDeviceSecret();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function createVault(): Vault {
  return Vault.create({ path: vaultPath, passphrase: PASSPHRASE, deviceSecret, kdf });
}

function openVault(passphrase = PASSPHRASE, secret = deviceSecret): Vault {
  return Vault.open({ path: vaultPath, passphrase, deviceSecret: secret, kdf });
}

describe('vault lifecycle', () => {
  it('keeps its identity across saves and reopen without exporting memory content', () => {
    const vault = createVault();
    const id = vault.getVaultId();
    expect(id).toBe(vault.export().northkeep_export.vault_id);
    vault.remember({ type: 'semantic', content: 'Synthetic identity test.' });
    vault.save();
    vault.close();
    const reopened = openVault();
    expect(reopened.getVaultId()).toBe(id);
    reopened.close();
    expect(() => reopened.getVaultId()).toThrow();
  });

  it('creates an encrypted file that is not a SQLite database', () => {
    const vault = createVault();
    vault.close();
    const bytes = fs.readFileSync(vaultPath);
    expect(bytes.subarray(0, 4).toString('ascii')).toBe('NKV1');
    expect(bytes.includes(Buffer.from('SQLite format 3'))).toBe(false);
  });

  it('refuses to overwrite an existing vault', () => {
    createVault().close();
    expect(() => createVault()).toThrow(/already exists/);
  });

  it('fails cleanly with the wrong passphrase', () => {
    createVault().close();
    expect(() => openVault('the wrong passphrase')).toThrow(VaultAuthError);
  });

  it('fails cleanly with the wrong device secret', () => {
    createVault().close();
    expect(() => openVault(PASSPHRASE, generateDeviceSecret())).toThrow(VaultAuthError);
  });

  it('fails cleanly on a tampered file', () => {
    createVault().close();
    const bytes = fs.readFileSync(vaultPath);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
    fs.writeFileSync(vaultPath, bytes);
    expect(() => openVault()).toThrow(VaultAuthError);
  });

  it('rejects absurd KDF params in a tampered header without doing the work', () => {
    createVault().close();
    const bytes = fs.readFileSync(vaultPath);
    // Header layout: magic 4B | salt 16B | opslimit u32LE | memlimit u32LE | ...
    bytes.writeUInt32LE(0xffffffff, 24); // ~4 TB memlimit — must be refused pre-KDF
    fs.writeFileSync(vaultPath, bytes);
    const start = Date.now();
    expect(() => openVault()).toThrow(VaultAuthError);
    expect(Date.now() - start).toBeLessThan(1000); // rejected up front, not after Argon2id
  });

  it('fails cleanly on a truncated file', () => {
    createVault().close();
    const bytes = fs.readFileSync(vaultPath);
    for (const length of [0, 3, 20, 51]) {
      fs.writeFileSync(vaultPath, bytes.subarray(0, length));
      expect(() => openVault()).toThrow(VaultAuthError);
    }
    fs.writeFileSync(vaultPath, bytes.subarray(0, 52)); // header only, no ciphertext
    expect(() => openVault()).toThrow(VaultAuthError);
  });

  it('keeps a .bak of the previous version on save', () => {
    const vault = createVault();
    vault.remember({ content: 'first', type: 'semantic' });
    vault.save();
    vault.close();
    expect(fs.existsSync(`${vaultPath}.bak`)).toBe(true);
  });
});

describe('remember / list round-trip', () => {
  it('round-trips all five memory types across close and reopen', () => {
    const vault = createVault();
    for (const type of MEMORY_TYPES) {
      vault.remember({ content: `a ${type} memory`, type, scope: 'work' });
    }
    vault.save();
    vault.close();

    const reopened = openVault();
    const entries = reopened.list();
    expect(entries).toHaveLength(MEMORY_TYPES.length);
    expect(entries.map((e) => e.type)).toEqual([...MEMORY_TYPES]);
    for (const entry of entries) {
      expect(entry.content).toBe(`a ${entry.type} memory`);
      expect(entry.scope).toBe('work');
      expect(entry.source).toBe('cli');
      expect(entry.confidence).toBe(1.0);
      expect(entry.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(entry.valid_from).toBe(entry.created_at);
      expect(entry.superseded_at).toBeNull();
      expect(entry.superseded_by).toBeNull();
    }
    reopened.close();
  });

  it('filters by type and scope', () => {
    const vault = createVault();
    vault.remember({ content: 'personal fact', type: 'semantic' });
    vault.remember({ content: 'work fact', type: 'semantic', scope: 'work' });
    vault.remember({ content: 'work event', type: 'episodic', scope: 'work' });
    expect(vault.list({ type: 'semantic' })).toHaveLength(2);
    expect(vault.list({ scope: 'work' })).toHaveLength(2);
    expect(vault.list({ type: 'semantic', scope: 'work' })).toHaveLength(1);
    vault.close();
  });

  it('rejects an invalid type, empty content, and out-of-range confidence', () => {
    const vault = createVault();
    expect(() =>
      vault.remember({ content: 'x', type: 'opinions' as never }),
    ).toThrow(/Invalid memory type/);
    expect(() => vault.remember({ content: '  ', type: 'semantic' })).toThrow(/must not be empty/);
    expect(() =>
      vault.remember({ content: 'x', type: 'semantic', confidence: 1.5 }),
    ).toThrow(/between 0.0 and 1.0/);
    vault.close();
  });
});

describe('hash chain', () => {
  it('links entries from the genesis hash and verifies', () => {
    const vault = createVault();
    const first = vault.remember({ content: 'one', type: 'semantic' });
    const second = vault.remember({ content: 'two', type: 'episodic' });
    expect(first.prev_hash).toBe(GENESIS_HASH);
    expect(second.prev_hash).toBe(first.entry_hash);
    expect(vault.verifyChain().ok).toBe(true);
    vault.close();
  });

  it('detects a deleted entry (head no longer matches)', () => {
    const vault = createVault();
    vault.remember({ content: 'keep', type: 'semantic' });
    const second = vault.remember({ content: 'delete me', type: 'semantic' });
    (vault as unknown as { db: { prepare(sql: string): { run(v: string): unknown } } }).db
      .prepare('DELETE FROM memories WHERE id = ?')
      .run(second.id);
    const result = vault.verifyChain();
    expect(result.ok).toBe(false);
    vault.close();
  });

  it('detects a silently edited entry', () => {
    const vault = createVault();
    vault.remember({ content: 'original', type: 'semantic' });
    // Simulate tooling/malware editing content without re-hashing.
    (vault as unknown as { db: { prepare(sql: string): { run(): unknown } } }).db
      .prepare("UPDATE memories SET content = 'tampered'")
      .run();
    const result = vault.verifyChain();
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/hash does not match/);
    vault.close();
  });
});

describe('openWithKey (background access)', () => {
  it('opens with a pre-derived master key, no passphrase', () => {
    const vault = createVault();
    vault.remember({ content: 'background fact', type: 'semantic' });
    vault.save();
    vault.close();

    const header = Vault.readHeader(vaultPath);
    const key = deriveMasterKey(PASSPHRASE, deviceSecret, header.salt, header.kdf);
    const reopened = Vault.openWithKey(vaultPath, key);
    expect(reopened.list()).toHaveLength(1);
    reopened.close();
  });

  it('rejects a wrong key cleanly', () => {
    createVault().close();
    expect(() => Vault.openWithKey(vaultPath, generateDeviceSecret())).toThrow(VaultAuthError);
  });
});

describe('forget (tombstones)', () => {
  it('blanks content, hides from list, keeps the chain intact', () => {
    const vault = createVault();
    vault.remember({ content: 'keep this', type: 'semantic' });
    const target = vault.remember({ content: 'sensitive thing', type: 'episodic' });
    vault.remember({ content: 'also keep', type: 'working' });

    const tombstone = vault.forget(target.id.slice(0, 8), { actor: 'owner' }); // unique prefix works
    expect(tombstone.id).toBe(target.id);
    expect(tombstone.content).toBe('');
    expect(tombstone.forgotten_at).not.toBeNull();

    expect(vault.list().map((e) => e.content)).toEqual(['keep this', 'also keep']);
    expect(vault.list({ includeForgotten: true })).toHaveLength(3);
    expect(vault.verifyChain().ok).toBe(true);

    const exported = vault.export();
    const exportedTombstone = exported.memories.find((m) => m.id === target.id)!;
    expect(exportedTombstone.content).toBe('');
    expect(exportedTombstone.validity.forgotten_at).toBe(tombstone.forgotten_at);
    expect(JSON.stringify(exported)).not.toContain('sensitive thing');
    vault.close();
  });

  it('errors on unknown id and ambiguous prefix', () => {
    const vault = createVault();
    vault.remember({ content: 'a', type: 'semantic' });
    expect(() => vault.forget('ffffffff', { actor: 'owner' })).toThrow(/No memory found/);
    expect(() => vault.forget('', { actor: 'owner' })).toThrow(/at least 4 characters/);
    expect(() => vault.forget('ab', { actor: 'owner' })).toThrow(/at least 4 characters/);
    // LIKE metacharacters must not act as wildcards (%%%%%%%% would match
    // any entry and irreversibly forget it).
    expect(() => vault.forget('%%%%%%%%', { actor: 'owner' })).toThrow(/hex characters/);
    expect(() => vault.forget('a__a1111', { actor: 'owner' })).toThrow(/hex characters/);
    expect(vault.list()).toHaveLength(1); // nothing was forgotten by the attempts
    vault.close();
  });
});

describe('rescope (edit scope by supersession)', () => {
  it('moves a memory to a new scope, hides the old version, keeps the chain intact', () => {
    const vault = createVault();
    vault.remember({ content: 'keep this', type: 'semantic' });
    const target = vault.remember({ content: 'this is really a work fact', type: 'semantic' });

    const moved = vault.rescope(target.id.slice(0, 8), 'work');
    expect(moved.id).not.toBe(target.id); // append-only: a NEW entry, not a mutation
    expect(moved.scope).toBe('work');
    expect(moved.content).toBe('this is really a work fact');
    expect(moved.prev_hash).toBe(target.entry_hash); // chained onto the head

    // list shows the memory once, in its new scope only.
    expect(vault.list({ scope: 'personal' }).map((e) => e.content)).toEqual(['keep this']);
    expect(vault.list({ scope: 'work' }).map((e) => e.content)).toEqual([
      'this is really a work fact',
    ]);
    expect(vault.list()).toHaveLength(2); // not 3 — the superseded original is hidden

    // The original lingers as history: superseded, linked forward, chain valid.
    const withHistory = vault.list({ includeSuperseded: true });
    expect(withHistory).toHaveLength(3);
    const originalNow = withHistory.find((e) => e.id === target.id)!;
    expect(originalNow.superseded_at).not.toBeNull();
    expect(originalNow.superseded_by).toBe(moved.id);
    expect(originalNow.scope).toBe('personal'); // its own hash is untouched
    expect(vault.verifyChain().ok).toBe(true);
    vault.close();
  });

  it('survives a reopen and stays out of retrieve in the old scope', () => {
    const target = (() => {
      const vault = createVault();
      const t = vault.remember({ content: 'dartmouth rental note', type: 'semantic' });
      vault.rescope(t.id, 'work');
      vault.save();
      vault.close();
      return t;
    })();
    const reopened = openVault();
    expect(reopened.retrieve('rental', { scope: 'personal' })).toHaveLength(0);
    expect(reopened.retrieve('rental', { scope: 'work' })).toHaveLength(1);
    expect(reopened.list()).toHaveLength(1);
    expect(reopened.verifyChain().ok).toBe(true);
    expect(target.scope).toBe('personal');
    reopened.close();
  });

  it('does not leave a ghost scope after moving the last memory out of one', () => {
    const vault = createVault();
    const t = vault.remember({ content: 'lone client note', type: 'semantic', scope: 'client:x' });
    expect(vault.scopes()).toContain('client:x');
    vault.rescope(t.id, 'work');
    expect(vault.scopes()).not.toContain('client:x'); // no live memory left there
    expect(vault.scopes()).toContain('work');
    vault.close();
  });

  it('is a no-op when already in the target scope', () => {
    const vault = createVault();
    const t = vault.remember({ content: 'x', type: 'semantic', scope: 'work' });
    const same = vault.rescope(t.id, 'work');
    expect(same.id).toBe(t.id);
    expect(vault.list({ includeSuperseded: true })).toHaveLength(1);
    vault.close();
  });

  it('validates the id and the new scope', () => {
    const vault = createVault();
    const t = vault.remember({ content: 'a', type: 'semantic' });
    expect(() => vault.rescope('ffffffff', 'work')).toThrow(/No memory found/);
    expect(() => vault.rescope('ab', 'work')).toThrow(/at least 4 characters/);
    expect(() => vault.rescope('%%%%%%%%', 'work')).toThrow(/hex characters/);
    expect(() => vault.rescope(t.id, '   ')).toThrow(/must not be empty/);
    expect(vault.list({ includeSuperseded: true })).toHaveLength(1); // nothing changed
    vault.close();
  });

  it('a scoped connection cannot move a memory outside its grant', () => {
    const vault = createVault();
    const t = vault.remember({ content: 'work thing', type: 'semantic', scope: 'work' });
    // Grant covers work but not personal → cannot move it to personal.
    expect(() => vault.rescope(t.id, 'personal', ['work'])).toThrow(/outside this connection's grant/);
    // Cannot touch an entry the grant can't even see.
    const p = vault.remember({ content: 'private', type: 'semantic', scope: 'personal' });
    expect(() => vault.rescope(p.id, 'work', ['work'])).toThrow(/No memory found/);
    vault.close();
  });
});

describe('editMemory (edit content/type/scope by supersession)', () => {
  it('edits content, hides the old version, keeps the chain intact', () => {
    const vault = createVault();
    vault.remember({ content: 'keep this', type: 'semantic' });
    const target = vault.remember({ content: 'takes coffee with milk', type: 'semantic' });

    const edited = vault.editMemory(target.id.slice(0, 8), { content: 'takes coffee black' }, { actor: 'owner' });
    expect(edited.id).not.toBe(target.id); // append-only: a NEW entry
    expect(edited.content).toBe('takes coffee black');
    expect(edited.type).toBe('semantic'); // unchanged fields carry over
    expect(edited.prev_hash).toBe(target.entry_hash);

    expect(vault.list().map((e) => e.content)).toEqual(['keep this', 'takes coffee black']);
    expect(vault.list()).toHaveLength(2); // superseded original hidden
    const withHistory = vault.list({ includeSuperseded: true });
    expect(withHistory).toHaveLength(3);
    const originalNow = withHistory.find((e) => e.id === target.id)!;
    expect(originalNow.superseded_by).toBe(edited.id);
    expect(originalNow.content).toBe('takes coffee with milk'); // its own hash untouched
    expect(vault.verifyChain().ok).toBe(true);
    vault.close();
  });

  it('can change content, type, and scope together', () => {
    const vault = createVault();
    const t = vault.remember({ content: 'draft note', type: 'working', scope: 'personal' });
    const e = vault.editMemory(t.id, { content: 'final note', type: 'semantic', scope: 'work' }, { actor: 'owner' });
    expect(e.content).toBe('final note');
    expect(e.type).toBe('semantic');
    expect(e.scope).toBe('work');
    expect(vault.list({ scope: 'work' })).toHaveLength(1);
    expect(vault.list({ scope: 'personal' })).toHaveLength(0);
    expect(vault.verifyChain().ok).toBe(true);
    vault.close();
  });

  it('survives a reopen', () => {
    const t = (() => {
      const vault = createVault();
      const m = vault.remember({ content: 'original text', type: 'semantic' });
      vault.editMemory(m.id, { content: 'revised text' }, { actor: 'owner' });
      vault.save();
      vault.close();
      return m;
    })();
    const reopened = openVault();
    expect(reopened.list().map((e) => e.content)).toEqual(['revised text']);
    expect(reopened.list()).toHaveLength(1);
    expect(reopened.verifyChain().ok).toBe(true);
    expect(t.content).toBe('original text');
    reopened.close();
  });

  it('is a no-op when nothing actually differs', () => {
    const vault = createVault();
    const t = vault.remember({ content: 'same', type: 'semantic', scope: 'work' });
    const same = vault.editMemory(t.id, { content: 'same', scope: 'work' }, { actor: 'owner' });
    expect(same.id).toBe(t.id);
    expect(vault.list({ includeSuperseded: true })).toHaveLength(1);
    vault.close();
  });

  it('validates the patch, content, type, and id', () => {
    const vault = createVault();
    const t = vault.remember({ content: 'a', type: 'semantic' });
    expect(() => vault.editMemory(t.id, {}, { actor: 'owner' })).toThrow(/at least one of/);
    expect(() => vault.editMemory(t.id, { content: '   ' }, { actor: 'owner' })).toThrow(/must not be empty/);
    expect(() => vault.editMemory(t.id, { type: 'bogus' as never }, { actor: 'owner' })).toThrow(/Invalid memory type/);
    expect(() => vault.editMemory('ffffffff', { content: 'x' }, { actor: 'owner' })).toThrow(/No memory found/);
    expect(() => vault.editMemory('ab', { content: 'x' }, { actor: 'owner' })).toThrow(/at least 4 characters/);
    expect(() => vault.editMemory('%%%%%%%%', { content: 'x' }, { actor: 'owner' })).toThrow(/hex characters/);
    expect(vault.list({ includeSuperseded: true })).toHaveLength(1); // nothing changed
    vault.close();
  });

  it('a scoped connection cannot edit into an ungranted scope or touch unseen entries', () => {
    const vault = createVault();
    const w = vault.remember({ content: 'work thing', type: 'semantic', scope: 'work' });
    expect(() => vault.editMemory(w.id, { scope: 'personal' }, { actor: 'owner' }, ['work'])).toThrow(/outside this connection's grant/);
    const p = vault.remember({ content: 'private', type: 'semantic', scope: 'personal' });
    expect(() => vault.editMemory(p.id, { content: 'x' }, { actor: 'owner' }, ['work'])).toThrow(/No memory found/);
    // In-grant content edit is fine.
    const e = vault.editMemory(w.id, { content: 'work thing v2' }, { actor: 'owner' }, ['work']);
    expect(e.content).toBe('work thing v2');
    vault.close();
  });
});

describe('retrieve (keyword ranking)', () => {
  it('ranks by term overlap and respects filters', () => {
    const vault = createVault();
    vault.remember({ content: 'Jay owns a short-term rental in Dartmouth', type: 'semantic' });
    vault.remember({ content: 'Jay prefers concise answers', type: 'procedural' });
    vault.remember({ content: 'Discussed rental financing with the lender', type: 'episodic', scope: 'work' });

    const results = vault.retrieve('rental property in Dartmouth');
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.entry.content).toContain('Dartmouth');

    expect(vault.retrieve('rental', { scope: 'work' })).toHaveLength(1);
    expect(vault.retrieve('zebra quantum')).toHaveLength(0);
    expect(vault.retrieve('')).toHaveLength(0);
    vault.close();
  });

  it('excludes forgotten entries', () => {
    const vault = createVault();
    const entry = vault.remember({ content: 'secret rental details', type: 'semantic' });
    expect(vault.retrieve('rental')).toHaveLength(1);
    vault.forget(entry.id, { actor: 'owner' });
    expect(vault.retrieve('rental')).toHaveLength(0);
    vault.close();
  });
});

describe('scope enforcement (capability allowlist)', () => {
  function seeded(): Vault {
    const vault = createVault();
    vault.remember({ content: 'personal fact one', type: 'semantic', scope: 'personal' });
    vault.remember({ content: 'work fact one', type: 'semantic', scope: 'work' });
    vault.remember({ content: 'henderson matter detail', type: 'episodic', scope: 'client:henderson' });
    vault.remember({ content: 'acme matter detail', type: 'episodic', scope: 'client:acme' });
    return vault;
  }

  it('list caps visibility to the allowlist regardless of scope filter', () => {
    const vault = seeded();
    expect(vault.list({ allowedScopes: ['personal', 'work'] })).toHaveLength(2);
    // Asking for a scope OUTSIDE the grant returns nothing (not a leak).
    expect(vault.list({ scope: 'client:henderson', allowedScopes: ['personal'] })).toHaveLength(0);
    // Empty allowlist = no access.
    expect(vault.list({ allowedScopes: [] })).toHaveLength(0);
    // Undefined allowlist = full owner access.
    expect(vault.list()).toHaveLength(4);
    vault.close();
  });

  it('retrieve cannot cross a scope grant', () => {
    const vault = seeded();
    // A connection granted only 'personal' cannot retrieve client matter.
    expect(vault.retrieve('matter detail', { allowedScopes: ['personal'] })).toHaveLength(0);
    expect(vault.retrieve('henderson', { allowedScopes: ['client:henderson'] })).toHaveLength(1);
    expect(vault.retrieve('matter detail', { allowedScopes: ['client:acme'] })[0]!.entry.scope).toBe('client:acme');
    vault.close();
  });

  it('forget refuses (as not-found) an entry outside the grant', () => {
    const vault = seeded();
    const henderson = vault.list({ scope: 'client:henderson' })[0]!;
    expect(() => vault.forget(henderson.id, { actor: 'owner' }, ['personal'])).toThrow(/No memory found/);
    // Still there — the denial did not delete it.
    expect(vault.list({ scope: 'client:henderson' })).toHaveLength(1);
    // An empty grant can forget nothing.
    expect(() => vault.forget(henderson.id, { actor: 'owner' }, [])).toThrow(/No memory found/);
    // With the right grant it works.
    expect(vault.forget(henderson.id, { actor: 'owner' }, ['client:henderson']).forgotten_at).not.toBeNull();
    vault.close();
  });

  it('scopes() enumerates distinct live scopes', () => {
    const vault = seeded();
    expect(vault.scopes()).toEqual(['client:acme', 'client:henderson', 'personal', 'work']);
    vault.close();
  });
});

describe('schema migration', () => {
  it('walks a 0.1 vault all the way to current: tombstone column, rehashed chain, scopes table', () => {
    const vault = createVault();
    vault.remember({ content: 'pre-migration entry', type: 'semantic' });
    // Downgrade the vault to look like a 0.1 file (no forgotten_at column, no scopes table).
    const db = (vault as unknown as { db: import('better-sqlite3').Database }).db;
    db.exec('DROP INDEX IF EXISTS idx_memories_temporal');
    db.exec('ALTER TABLE memories DROP COLUMN forgotten_at');
    db.exec('DROP TABLE scopes');
    db.prepare("UPDATE vault_meta SET value = '0.1' WHERE key = 'schema_version'").run();
    vault.save();
    vault.close();

    const reopened = openVault(); // migration runs inside open
    const exported = reopened.export();
    expect(exported.northkeep_export.schema_version).toBe('1.0');
    expect(reopened.verifyChain().ok).toBe(true);
    expect(reopened.list()[0]!.forgotten_at).toBeNull();
    // ADR 0038 review item 1: migration must never invent a share.
    expect(reopened.sharedScopes()).toEqual([]);
    reopened.close();
  });

  it('0.2 → 0.3 adds an EMPTY scopes table and nothing else changes', () => {
    const vault = createVault();
    vault.remember({ content: 'kept across migration', type: 'semantic' });
    const db = (vault as unknown as { db: import('better-sqlite3').Database }).db;
    const headBefore = vault.export().northkeep_export.chain_head;
    db.exec('DROP TABLE scopes');
    db.prepare("UPDATE vault_meta SET value = '0.2' WHERE key = 'schema_version'").run();
    vault.save();
    vault.close();

    const reopened = openVault();
    expect(reopened.export().northkeep_export.schema_version).toBe('1.0');
    // 0.2 → 0.3 must not touch entries or the chain (unlike 0.1 → 0.2).
    expect(reopened.export().northkeep_export.chain_head).toBe(headBefore);
    expect(reopened.verifyChain().ok).toBe(true);
    expect(reopened.sharedScopes()).toEqual([]);
    expect(reopened.list().map((e) => e.content)).toEqual(['kept across migration']);
    reopened.close();
  });
});

describe('export', () => {
  it('matches the schema spec shape and passes chain verification', () => {
    const vault = createVault();
    vault.remember({ content: 'exported fact', type: 'identity', metadata: { origin: 'test' } });
    const doc = vault.export();
    expect(doc.northkeep_export.schema_version).toBe('1.0');
    expect(doc.northkeep_export.vault_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(doc.northkeep_export.chain_head).toMatch(/^[0-9a-f]{64}$/);
    expect(doc.memories).toHaveLength(1);
    const memory = doc.memories[0]!;
    expect(memory).toMatchObject({
      type: 'identity',
      content: 'exported fact',
      scope: 'personal',
      metadata: { origin: 'test' },
    });
    expect(memory.provenance.entry_hash).toBe(doc.northkeep_export.chain_head);
    expect(memory.validity.superseded_at).toBeNull();
    // The export must be fully JSON-serializable and human-readable.
    expect(() => JSON.stringify(doc, null, 2)).not.toThrow();
    vault.close();
  });
});

describe('scope sharing (ADR 0038)', () => {
  it('defaults every scope to private and persists marks across reopen', () => {
    const vault = createVault();
    vault.remember({ content: 'a', type: 'semantic', scope: 'work' });
    expect(vault.sharedScopes()).toEqual([]);

    vault.setScopeShared('work', true);
    vault.setScopeShared('personal', true);
    expect(vault.sharedScopes()).toEqual(['personal', 'work']);
    vault.save();
    vault.close();

    const reopened = openVault();
    expect(reopened.sharedScopes()).toEqual(['personal', 'work']);
    reopened.close();
  });

  it('unshare records an unshared_at tombstone with shared = 0 and hides it from sharedScopes', () => {
    const vault = createVault();
    vault.setScopeShared('work', true);
    vault.setScopeShared('work', false);
    expect(vault.sharedScopes()).toEqual([]);
    const db = (vault as unknown as { db: import('better-sqlite3').Database }).db;
    expect(db.prepare('SELECT COUNT(*) AS n FROM scopes WHERE shared = 1').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT shared, unshared_at FROM scopes WHERE scope = ?').get('work')).toEqual({
      shared: 0,
      unshared_at: expect.stringMatching(/^\d{4}-/),
    });
    vault.close();
  });

  it('exports shares and a rebuild from the export restores them (invariant #4)', () => {
    const vault = createVault();
    vault.remember({ content: 'shared fact', type: 'semantic', scope: 'work' });
    vault.setScopeShared('work', true);
    const doc = vault.export();
    expect(doc.shared_scopes).toEqual([
      { scope: 'work', shared_at: expect.stringMatching(/^\d{4}-/) },
    ]);
    vault.close();

    // Rebuild: a fresh vault, entries re-added, shares restored from the export.
    fs.rmSync(vaultPath, { force: true });
    const rebuilt = createVault();
    for (const s of doc.shared_scopes) rebuilt.setScopeShared(s.scope, true, s.shared_at ?? undefined);
    expect(rebuilt.sharedScopes()).toEqual(['work']);
    expect(rebuilt.sharedScopeRows()[0]!.shared_at).toBe(doc.shared_scopes[0]!.shared_at);
    rebuilt.close();
  });

  it('rejects an empty scope and tolerates re-sharing an already-shared scope', () => {
    const vault = createVault();
    expect(() => vault.setScopeShared('  ', true)).toThrow(/empty/i);
    vault.setScopeShared('work', true);
    vault.setScopeShared('work', true); // already shared, no explicit stamp: keep timestamp
    expect(vault.sharedScopes()).toEqual(['work']);
    vault.close();
  });
});

describe('sync_generation (ADR 0038 addendum, schema 0.4)', () => {
  it('create seeds generation 0 and save does not increment it', () => {
    const vault = createVault();
    expect(vault.getSyncGeneration()).toBe(0);
    vault.remember({ content: 'a note', type: 'semantic' });
    vault.save();
    expect(vault.getSyncGeneration()).toBe(0);
    vault.close();

    const reopened = openVault();
    expect(reopened.getSyncGeneration()).toBe(0);
    expect(reopened.export().northkeep_export.sync_generation).toBe(0);
    reopened.close();
  });

  it('bumpSyncGeneration increments by 1 and persists via the caller save', () => {
    const vault = createVault();
    vault.bumpSyncGeneration();
    expect(vault.getSyncGeneration()).toBe(1);
    vault.bumpSyncGeneration();
    expect(vault.getSyncGeneration()).toBe(2);
    vault.save();
    vault.close();

    const reopened = openVault();
    expect(reopened.getSyncGeneration()).toBe(2);
    reopened.close();
  });

  it('private→shared stamps shared_at; already-shared share add keeps the timestamp', () => {
    const vault = createVault();
    vault.setScopeShared('work', true);
    const first = vault.sharedScopeRows()[0]!.shared_at;
    expect(first).toMatch(/^\d{4}-/);

    vault.setScopeShared('work', true);
    expect(vault.sharedScopeRows()[0]!.shared_at).toBe(first);

    vault.setScopeShared('work', true, '2020-01-01T00:00:00.000Z');
    expect(vault.sharedScopeRows()[0]!.shared_at).toBe('2020-01-01T00:00:00.000Z');
    vault.close();
  });

  it('0.3 → 0.4 migration seeds sync_generation 0 without incrementing', () => {
    const vault = createVault();
    vault.remember({ content: 'kept', type: 'semantic' });
    const db = (vault as unknown as { db: import('better-sqlite3').Database }).db;
    db.prepare("DELETE FROM vault_meta WHERE key = 'sync_generation'").run();
    db.prepare("UPDATE vault_meta SET value = '0.3' WHERE key = 'schema_version'").run();
    vault.save();
    vault.close();

    const reopened = openVault();
    expect(reopened.export().northkeep_export.schema_version).toBe('1.0');
    expect(reopened.getSyncGeneration()).toBe(0);
    expect(reopened.list().map((e) => e.content)).toEqual(['kept']);
    reopened.close();
  });

  it('export round-trips sync_generation on rebuild', () => {
    const vault = createVault();
    vault.bumpSyncGeneration();
    vault.bumpSyncGeneration();
    vault.setScopeShared('work', true);
    const doc = vault.export();
    expect(doc.northkeep_export.sync_generation).toBe(2);
    vault.close();

    fs.rmSync(vaultPath, { force: true });
    const rebuilt = createVault();
    rebuilt.setSyncGeneration(doc.northkeep_export.sync_generation ?? 0);
    for (const s of doc.shared_scopes) rebuilt.setScopeShared(s.scope, true, s.shared_at ?? undefined);
    expect(rebuilt.getSyncGeneration()).toBe(2);
    expect(rebuilt.export().northkeep_export.sync_generation).toBe(2);
    rebuilt.close();
  });

  it('invalid sync_generation throws so pull can fail closed', () => {
    const vault = createVault();
    const db = (vault as unknown as { db: import('better-sqlite3').Database }).db;
    db.prepare("UPDATE vault_meta SET value = 'nope' WHERE key = 'sync_generation'").run();
    expect(() => vault.getSyncGeneration()).toThrow(/invalid/);
    db.prepare("UPDATE vault_meta SET value = '-1' WHERE key = 'sync_generation'").run();
    expect(() => vault.getSyncGeneration()).toThrow(/invalid/);
    db.prepare("UPDATE vault_meta SET value = '1.5' WHERE key = 'sync_generation'").run();
    expect(() => vault.getSyncGeneration()).toThrow(/invalid/);
    vault.close();
  });
});
