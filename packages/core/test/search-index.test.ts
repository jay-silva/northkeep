import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  KDF_INTERACTIVE,
  VaultAuthError,
  deriveMasterKey,
  deriveSearchKey,
  generateDeviceSecret,
  memzero,
} from '../src/crypto.js';
import { getPlatform } from '../src/platform-context.js';
import {
  backfillSearchIndexVectors,
  decryptSearchIndexBytes,
  sanitizeFts5Query,
  searchIndexPathForVault,
} from '../src/search-index.js';
import { Vault } from '../src/vault.js';

const PASSPHRASE = 'test search sidecar passphrase';
let dir = '';
let vaultPath = '';
let secret: Buffer;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-search-index-'));
  vaultPath = path.join(dir, 'vault.nkv');
  secret = generateDeviceSecret();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function keyFor(pass = PASSPHRASE): Buffer {
  const h = Vault.readHeader(vaultPath);
  return deriveMasterKey(pass, secret, h.salt, h.kdf);
}

describe('encrypted local search sidecar (index.nkx, ADR 0102)', () => {
  it('NKX1 auth fails on wrong vault_id or tampered header, and keeps no .bak file', async () => {
    const v = Vault.create({ path: vaultPath, passphrase: PASSPHRASE, deviceSecret: secret, kdf: KDF_INTERACTIVE });
    v.remember({ type: 'semantic', scope: 'personal', content: 'The dachshund enjoys sunny walks in the park.' });
    v.save();
    await v.syncSearchIndex();
    v.close();

    const indexPath = searchIndexPathForVault(vaultPath);
    expect(fs.existsSync(indexPath)).toBe(true);
    expect(fs.existsSync(`${indexPath}.bak`)).toBe(false);

    const raw = fs.readFileSync(indexPath);
    expect(raw.subarray(0, 4).toString('ascii')).toBe('NKX1');

    const master = keyFor();
    const sk = deriveSearchKey(master);
    memzero(master);
    try {
      const vOpen = Vault.open({ path: vaultPath, passphrase: PASSPHRASE, deviceSecret: secret });
      const realId = vOpen.getVaultId();
      vOpen.close();

      expect(() => decryptSearchIndexBytes(raw, '00000000-0000-4000-8000-000000000000', sk)).toThrow(VaultAuthError);
      const tampered = Buffer.from(raw);
      tampered[12] = tampered[12]! ^ 0xff;
      expect(() => decryptSearchIndexBytes(tampered, realId, sk)).toThrow(VaultAuthError);
    } finally {
      memzero(sk);
    }
  });

  it('supports FTS5 Porter stemming, diacritics, and query injection fuzzing', async () => {
    const v = Vault.create({ path: vaultPath, passphrase: PASSPHRASE, deviceSecret: secret, kdf: KDF_INTERACTIVE });
    v.remember({ type: 'episodic', scope: 'personal', content: 'She runs three miles every morning.' });
    v.remember({ type: 'semantic', scope: 'personal', content: 'Favorite espresso café downtown opens at dawn.' });
    v.save();

    const stemHit = await v.searchWithSidecar('running mornings');
    expect(stemHit.results.length).toBe(1);
    expect(stemHit.results[0]!.entry.content).toContain('runs three miles');

    const diacriticHit = await v.searchWithSidecar('cafe');
    expect(diacriticHit.results.length).toBe(1);
    expect(diacriticHit.results[0]!.entry.content).toContain('espresso');

    for (const hostile of [
      'foo:bar -baz OR NOT *NEAR* ((( "unbalanced',
      '"quotes""inside" + ^field:inject',
      '--- *** AND OR NOT NEAR/5',
      '',
    ]) {
      expect(() => sanitizeFts5Query(hostile)).not.toThrow();
      const res = await v.searchWithSidecar(hostile);
      expect(Array.isArray(res.results)).toBe(true);
    }
    v.close();
  });

  it('KS-1 leak gate: forget, deleteProject, and compactProjectHistory erase tokens from db.serialize() and raw index.nkx', async () => {
    const SENTINEL = 'xqz91_FORGOTTEN_CANARY_TOKEN_773';
    const BATCH_SENTINEL = 'pqr82_BATCH_PROJECT_CANARY_991';
    const COMPACT_SENTINEL = 'cpt44_COMPACT_REV_CANARY_512';

    const v = Vault.create({ path: vaultPath, passphrase: PASSPHRASE, deviceSecret: secret, kdf: KDF_INTERACTIVE });
    const target = v.remember({ type: 'semantic', scope: 'personal', content: `Secret note containing ${SENTINEL} inside.` });
    v.remember({ type: 'semantic', scope: 'personal', content: 'Retained harmless entry about gardening.' });

    // Create a project with history to test deleteProject and compactProjectHistory.
    v.updateProject(
      {
        project: 'canary-proj',
        expected_revision: null,
        status: 'Active work',
        next_actions: `Do ${BATCH_SENTINEL}`,
        log_entry: 'Started',
      },
      { actor: 'owner' },
    );
    let compactView = v.updateProject(
      {
        project: 'compact-proj',
        expected_revision: null,
        status: `Initial ${COMPACT_SENTINEL}`,
        next_actions: 'Next',
        log_entry: 'Initial step',
      },
      { actor: 'owner' },
    );
    // Build enough revisions to test compactProjectHistory + reconcile/purge.
    for (let i = 2; i <= 7; i += 1) {
      compactView = v.updateProject(
        {
          project: 'compact-proj',
          expected_revision: compactView.revision,
          status: `Step ${i}`,
          next_actions: 'Continue',
          log_entry: `Step ${i} done`,
        },
        { actor: 'owner' },
      );
    }
    v.save();

    await v.syncSearchIndex();
    const indexPath = searchIndexPathForVault(vaultPath);
    const vaultId = v.getVaultId();

    const masterBefore = keyFor();
    const skBefore = deriveSearchKey(masterBefore);
    memzero(masterBefore);
    try {
      const imgBefore = decryptSearchIndexBytes(fs.readFileSync(indexPath), vaultId, skBefore);
      expect(imgBefore.includes(Buffer.from(SENTINEL, 'utf8'))).toBe(true);
    } finally {
      memzero(skBefore);
    }

    v.forget(target.id, { actor: 'owner' });
    v.deleteProject('canary-proj');
    v.compactProjectHistory({ project: 'compact-proj', keep: 2 });
    v.save();

    const masterAfter = keyFor();
    const skAfter = deriveSearchKey(masterAfter);
    memzero(masterAfter);
    try {
      const rawNkx = fs.readFileSync(indexPath);
      const decryptedImg = decryptSearchIndexBytes(rawNkx, vaultId, skAfter);
      expect(rawNkx.includes(Buffer.from(SENTINEL, 'utf8'))).toBe(false);
      expect(decryptedImg.includes(Buffer.from(SENTINEL, 'utf8'))).toBe(false);
      expect(decryptedImg.includes(Buffer.from(BATCH_SENTINEL, 'utf8'))).toBe(false);
      expect(decryptedImg.includes(Buffer.from(COMPACT_SENTINEL, 'utf8'))).toBe(false);
      expect(decryptedImg.includes(Buffer.from('gardening', 'utf8'))).toBe(true);
      expect(fs.existsSync(`${indexPath}.bak`)).toBe(false);
    } finally {
      memzero(skAfter);
    }

    // Fail-safe unlink if index.nkx is corrupted when forget() runs.
    const victim = v.remember({ type: 'semantic', scope: 'personal', content: 'Temporary entry before corrupt sidecar.' });
    v.save();
    fs.writeFileSync(indexPath, Buffer.from('corrupted-nkx-bytes'));
    v.forget(victim.id, { actor: 'owner' });
    expect(fs.existsSync(indexPath)).toBe(false);
    v.close();
  });

  it('KS-2 staleness detection and snapshot-verify-commit backfill abort on concurrent forget/save or lockEpoch bump', async () => {
    const FORGOTTEN_TOKEN = 'ks2_concurrent_forget_token';
    const v = Vault.create({ path: vaultPath, passphrase: PASSPHRASE, deviceSecret: secret, kdf: KDF_INTERACTIVE });
    const entry1 = v.remember({ type: 'semantic', scope: 'personal', content: 'Alpha entry stays.' });
    const entry2 = v.remember({ type: 'semantic', scope: 'personal', content: `Beta entry ${FORGOTTEN_TOKEN}.` });
    v.save();
    await v.syncSearchIndex();
    const snapNonce = v.getDiskNonceHex()!;
    const snapCounter = v.getMutationCounter();
    const vaultId = v.getVaultId();

    const master = keyFor();
    const sk = deriveSearchKey(master);
    memzero(master);
    try {
      // Simulate concurrent forget + save while embedder computes outside vault.nkv.lock.
      let stepped = false;
      const backfill = await backfillSearchIndexVectors({
        vaultPath,
        vaultId,
        searchKey: sk,
        model: 'test-model',
        snapshotNonceHex: snapNonce,
        snapshotMutationCounter: snapCounter,
        schemaVersion: '0.6',
        docs: [],
        candidates: [
          { id: entry1.id, content: entry1.content, contentHash: 'h1' },
          { id: entry2.id, content: entry2.content, contentHash: 'h2' },
        ],
        embed: async () => {
          if (!stepped) {
            stepped = true;
            const concurrent = Vault.open({ path: vaultPath, passphrase: PASSPHRASE, deviceSecret: secret });
            concurrent.forget(entry2.id, { actor: 'owner' });
            concurrent.save();
            concurrent.close();
          }
          return [1, 0, 0];
        },
      });
      expect(backfill.committed).toBe(false);
      expect(backfill.aborted).toBe(true);
      expect(backfill.reason).toContain('vault nonce changed');

      // Also verify lockEpoch / checkAbort aborts immediately before writing.
      let epoch = 0;
      const abortedByLock = await v.backfillSearchIndex(
        {
          model: 'test-model',
          embed: async () => {
            epoch += 1;
            return [0, 1, 0];
          },
        },
        { checkAbort: () => epoch > 0 },
      );
      expect(abortedByLock.committed).toBe(false);
      expect(abortedByLock.aborted).toBe(true);
    } finally {
      memzero(sk);
      v.close();
    }
  });

  it('Invariant #6 enforces strict complete vector coverage before claiming semantic mode, and degrades cleanly when FTS5 is absent', async () => {
    const v = Vault.create({ path: vaultPath, passphrase: PASSPHRASE, deviceSecret: secret, kdf: KDF_INTERACTIVE });
    const e1 = v.remember({ type: 'semantic', scope: 'personal', content: 'My car needs synthetic oil.' });
    const e2 = v.remember({ type: 'semantic', scope: 'personal', content: 'Annual dental checkup in June.' });
    v.save();

    const embedder = {
      model: 'test-vec-v1',
      embed: async (text: string) => {
        if (text.includes('car') || text.includes('vehicle')) return [1, 0, 0];
        return [0, 1, 0];
      },
    };

    // Partial coverage (only 1 of 2 candidates embedded) must NOT claim semantic mode.
    await v.syncSearchIndex({ model: embedder.model });
    const master = keyFor();
    const sk = deriveSearchKey(master);
    memzero(master);
    try {
      const partialDocs = [
        {
          id: e1.id,
          scope: e1.scope,
          type: e1.type,
          entryHash: e1.entry_hash,
          content: e1.content,
          contentHash: '', // will fill from vault
        },
      ];
      void partialDocs;
      // Compute partial backfill using the public Vault.backfillSearchIndex only on 1 entry:
      const single = await backfillSearchIndexVectors({
        vaultPath,
        vaultId: v.getVaultId(),
        searchKey: sk,
        model: embedder.model,
        embed: embedder.embed,
        snapshotNonceHex: v.getDiskNonceHex()!,
        snapshotMutationCounter: v.getMutationCounter(),
        schemaVersion: '0.6',
        docs: [],
        candidates: [
          {
            id: e1.id,
            content: e1.content,
            contentHash: (await import('../src/crypto.js')).blake2bHex(
              (await import('../src/search-rules.js')).saveNormalForm(e1.content),
            ),
          },
        ],
      });
      expect(single.committed).toBe(true);
      expect(single.vectorCoverage).toBe('partial');

      const partialSearch = await v.searchWithSidecar('vehicle maintenance', { embedder });
      expect(partialSearch.mode).toBe('keyword');
      expect(partialSearch.semanticAvailable).toBe(false);
      expect(partialSearch.reason).toContain('semantic index building (1/2 ready)');
    } finally {
      memzero(sk);
    }

    // Complete coverage upgrades to semantic mode and finds synonym "vehicle" -> "car".
    const full = await v.backfillSearchIndex(embedder);
    expect(full.committed).toBe(true);
    expect(full.vectorCoverage).toBe('complete');

    const semSearch = await v.searchWithSidecar('vehicle maintenance', { embedder });
    expect(semSearch.mode).toBe('semantic');
    expect(semSearch.semanticAvailable).toBe(true);
    expect(semSearch.results.map((r) => r.entry.id)).toContain(e1.id);
    expect(semSearch.results.map((r) => r.entry.id)).not.toContain(e2.id);
    v.close();

    // Driver lacking ENABLE_FTS5 (e.g., sql.js) degrades cleanly to keyword fallback.
    const realSqlite = getPlatform().sqlite;
    const rawByWrapper = new WeakMap<object, any>();
    const wrapNoFts = (inner: ReturnType<typeof realSqlite.createEmpty>) => {
      const wrapper = {
        get inTransaction() {
          return inner.inTransaction;
        },
        exec: (sql: string) => inner.exec(sql),
        pragma: (source: string) => inner.pragma(source),
        transaction: <T>(fn: () => T) => inner.transaction(fn),
        close: () => inner.close(),
        prepare(sql: string) {
          if (sql.includes("sqlite_compileoption_used('ENABLE_FTS5')")) {
            return { run: () => ({ changes: 0, lastInsertRowid: 0 }), get: () => ({ ok: 0 }), all: () => [{ ok: 0 }] };
          }
          return inner.prepare(sql);
        },
      };
      rawByWrapper.set(wrapper, inner);
      return wrapper;
    };
    const noFtsPlatform = {
      ...getPlatform(),
      sqlite: {
        ...realSqlite,
        openFromImage: (bytes: Uint8Array) => wrapNoFts(realSqlite.openFromImage(bytes)),
        createEmpty: () => wrapNoFts(realSqlite.createEmpty()),
        serialize: (db: any) => realSqlite.serialize(rawByWrapper.get(db) ?? db),
      },
    };
    const noFtsVaultPath = path.join(dir, 'no-fts.nkv');
    const nv = Vault.create({
      path: noFtsVaultPath,
      passphrase: PASSPHRASE,
      deviceSecret: secret,
      kdf: KDF_INTERACTIVE,
      platform: noFtsPlatform,
    });
    nv.remember({ type: 'semantic', scope: 'personal', content: 'Keyword fallback works without FTS5.' });
    nv.save();
    const res = await nv.searchWithSidecar('keyword fallback');
    expect(res.mode).toBe('keyword');
    expect(res.sidecarStatus?.ftsAvailable).toBe(false);
    expect(res.results.length).toBe(1);
    nv.close();
  });
});
