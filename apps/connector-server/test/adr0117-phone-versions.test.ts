import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, generateDeviceSecret, getProjectView } from '@northkeep/core';
import { ackPending, discardPending, fetchPending, listNeedsYes, planDownSync, pushSharedScopes, resolveConflict, settleVersionsInVault, waitingVersions, type VersionChoice } from '@northkeep/sync';
import { runSyncAfterSave } from '../../mobile/src/lib/sync-flow.js';
import { REVIEW_CHANGED, REVIEW_NOT_IN_SYNC, REVIEW_SAVED_NOT_SENT } from '../../mobile/src/lib/review-flow.js';
import { VERSION_NEWER, VERSION_NOT_SAVED, VERSION_SETTLED, VERSION_TOO_LONG, clearSettled, settleVersions, settledInBoth, type VersionPorts } from '../../mobile/src/lib/version-flow.js';
import { versionVaultPorts } from '../../mobile/src/lib/version-ports.js';
import { createConnectorServer } from '../src/create-server.js';
import { InMemoryConnectorStorage } from '../src/storage.js';
import { startServer } from './adr0061-support.js';
import { connectAiApp, mcpToolCall } from './helpers.js';

/** ADR 0117 on the real vault, connector, planner and phone flow; only the sync server is a stand-in. */

const PASS = 'synthetic passphrase';
const sha = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

class SyncServer {
  version = 0;
  blob: Buffer | null = null;
  put(base: number, bytes: Buffer): boolean {
    if (base !== this.version) return false;
    this.blob = bytes;
    this.version++;
    return true;
  }
}

let home = '';
let file = '';
let secret: Buffer;
let close = async () => {};
let conn: { server: string; deviceSecret: Buffer };
let app: (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;
let sync: SyncServer;
let phone: { vault: Vault; base: number; dirty: boolean; held: boolean; locked: boolean; merges: boolean; hasServer: boolean; openFails: boolean };
let ports: VersionPorts;
const priorHome = process.env.NORTHKEEP_HOME;

const open = (p: string) => Vault.open({ path: p, passphrase: PASS, deviceSecret: secret });
const pend = () => fetchPending(conn);
const allText = (v: Vault) => v.list({ includeSuperseded: true, includeForgotten: true }).map((e) => e.content).join('\n');
const statusOf = (content: string) => /(?:MINE|CLOUD|EDIT|MAC)-[\w-]+/.exec(content.split('Current Status')[1] ?? '')?.[0];
const head = () => statusOf(getProjectView(phone.vault, 'a').content);
const waiting = async () => (await pend()).entries.length;
const offered = async (project = 'a') => waitingVersions(phone.vault, await pend()).find((w) => w.project === project);

function inBlob(text: string): boolean {
  const p = path.join(home, `blob-${crypto.randomUUID()}.nkv`);
  fs.writeFileSync(p, sync.blob!);
  const v = open(p);
  const found = allText(v).includes(text);
  v.close();
  return found;
}
const onDisk = (text: string) => {
  const v = open(file);
  const found = allText(v).includes(text);
  v.close();
  return found;
};
function local(status: string, project = 'a', vault = phone.vault): void {
  vault.updateProject({ project, expected_revision: getProjectView(vault, project).revision, status }, { actor: 'owner' });
  vault.save();
}
async function served(project = 'a') {
  const { text } = await app('project_get', { project });
  return { status: statusOf(text), revision: /Revision: (\S+)/.exec(text)?.[1] ?? '' };
}
async function appWrites(status: string, project = 'a') {
  const r = await app('project_update', { project, expected_revision: (await served(project)).revision, status, log_entry: status });
  if (r.isError) throw new Error(r.text);
}
const sendToApps = () => ports.pushCloud(phone.hasServer ? sync.version : null);
/** An app wrote on a version the phone has since moved past, and the phone sent its own. */
async function twoVersions(project = 'a') {
  await appWrites(`CLOUD-1${project}`, project);
  local(`MINE-2${project}`, project);
  await ports.pushVault();
  await sendToApps();
  const w = await offered(project);
  expect(w?.rows).toHaveLength(1);
  return w!;
}
const use = (w: { rows: Array<{ server_id: string }> }): VersionChoice => ({ kind: 'use', server_id: w.rows[0]!.server_id });
const pick = (choice: 'keep' | 'use', w: { rows: Array<{ server_id: string }> }): VersionChoice => (choice === 'keep' ? { kind: 'keep' } : use(w));
const offline = async () => {
  throw new Error('offline');
};
/** A real failed write: the folder refuses new files, as a full disk would. */
async function whileUnwritable<T>(run: () => Promise<T>): Promise<T> {
  fs.chmodSync(home, 0o500);
  try {
    return await run();
  } finally {
    fs.chmodSync(home, 0o700);
  }
}

async function setUp(hasServer: boolean): Promise<void> {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-adr0117-'));
  process.env.NORTHKEEP_HOME = home;
  file = path.join(home, 'vault.nkv');
  secret = generateDeviceSecret();
  const server = await startServer(() => createConnectorServer(new InMemoryConnectorStorage()));
  close = server.close;
  conn = { server: server.base, deviceSecret: secret };
  sync = new SyncServer();
  const vault = Vault.create({ path: file, passphrase: PASS, deviceSecret: secret, kdf: KDF_INTERACTIVE });
  for (const project of ['a', 'b']) {
    vault.updateProject({ project, expected_revision: null, what_why: 'Demo.', status: `MINE-1${project}` }, { actor: 'owner' });
    vault.setScopeShared(`project:${project}`, true);
  }
  vault.save();
  phone = { vault, base: 0, dirty: false, held: false, locked: false, merges: false, hasServer, openFails: false };
  const fileSha = () => sha(fs.readFileSync(file));
  ports = {
    syncCheck: async () => (!phone.hasServer ? 'no-server' : sync.blob !== null && sha(sync.blob) === fileSha() ? 'in-sync' : 'behind'),
    fetchPending: pend,
    ack: async (body) => {
      await ackPending({ ...conn, ...body });
    },
    discard: (server_ids) => discardPending({ ...conn, server_ids }),
    pushHeld: async () => phone.held,
    pushCloud: async (version) => {
      await pushSharedScopes({ ...conn, vault: phone.vault, scopes: phone.vault.sharedScopes(), ...(version === null ? {} : { vaultStamp: { server: 'a'.repeat(16), version } }) });
    },
    pushVault: async () => {
      if (!phone.hasServer) return { kind: 'no-server' };
      let remote: Buffer | null = null;
      const event = await runSyncAfterSave({
        hasMasterKey: () => true,
        loadBaseVersion: async () => phone.base,
        push: async (base) => {
          const ok = sync.put(base, fs.readFileSync(file));
          return { ok, conflict: !ok, version: sync.version };
        },
        fetchRemote: async () => {
          remote = sync.blob;
          return { version: sync.version };
        },
        verifyRemoteOpens: () => true,
        remoteSyncGeneration: () => 1,
        localSyncGeneration: () => 1,
        applyConflictRepushGeneration: () => {},
        stashRemote: () => fs.writeFileSync(`${file}.conflict.bak`, remote!),
        saveBaseVersion: async (version) => {
          phone.base = version;
        },
      });
      if (event.type === 'synced') {
        phone.held = false;
        return { kind: 'clean', version: event.version };
      }
      if (event.type === 'conflict-recovered') {
        phone.held = true;
        return { kind: 'recovered' };
      }
      return { kind: 'failed' };
    },
    ...versionVaultPorts({
      run: async (section) => section(),
      vault: () => phone.vault,
      replaceVault: (next) => {
        phone.vault = next;
      },
      openFile: () => {
        if (phone.openFails) throw new Error('unreadable');
        return open(file);
      },
      onUnreadable: () => {
        phone.locked = true;
      },
      loadDirty: async () => phone.dirty,
      saveDirty: async (dirty) => {
        phone.dirty = dirty;
      },
      clientLabel: async () => 'mcp.example.test',
      hasSyncServer: async () => phone.hasServer,
      merges: () => phone.merges,
      syncMerging: async () => {
        sync.blob = fs.readFileSync(file);
        return ++sync.version;
      },
      remoteStatus: async () => (sync.blob === null ? null : { version: sync.version, sha256: sha(sync.blob) }),
      hashFile: async () => fileSha(),
    }),
  };
  await ports.pushVault();
  await sendToApps();
  const token = await connectAiApp(server.base, secret);
  app = (name, args) => mcpToolCall(server.base, token, name, args);
}
async function tearDown(): Promise<void> {
  phone.vault.close();
  await close();
  if (priorHome === undefined) delete process.env.NORTHKEEP_HOME;
  else process.env.NORTHKEEP_HOME = priorHome;
  fs.rmSync(home, { recursive: true, force: true });
}
beforeEach(() => setUp(true));
afterEach(tearDown);

describe('choosing', () => {
  it('Keep mine: the other text is a synced memory, nothing waits anywhere, and apps read mine', async () => {
    const w = await twoVersions();
    expect(await settleVersions(ports, w, { kind: 'keep' })).toEqual({ kind: 'done' });
    expect([await waiting(), head(), (await served()).status, inBlob('CLOUD-1a')]).toEqual([0, 'MINE-2a', 'MINE-2a', true]);

    const macPath = path.join(home, 'mac.nkv');
    fs.writeFileSync(macPath, sync.blob!);
    const mac = open(macPath);
    expect(planDownSync({ vault: mac, pending: await pend() }).conflicts).toEqual([]);
    expect(allText(mac)).toContain('CLOUD-1a');
    mac.close();
  });

  it('Use this one: it is current here and in the apps, and mine stays in the vault', async () => {
    const w = await twoVersions();
    expect(await settleVersions(ports, w, use(w))).toEqual({ kind: 'done' });
    expect([await waiting(), head(), (await served()).status, inBlob('MINE-2a')]).toEqual([0, 'CLOUD-1a', 'CLOUD-1a', true]);
  });

  it('writes nothing when the phone is behind, the text moved, or it was settled elsewhere', async () => {
    const w = await twoVersions();
    expect(await settleVersions({ ...ports, syncCheck: async () => 'behind' }, w, { kind: 'keep' })).toEqual({ kind: 'refused', message: REVIEW_NOT_IN_SYNC });
    local('MINE-3');
    await ports.pushVault();
    phone.dirty = false;
    expect(await settleVersions(ports, w, { kind: 'keep' })).toEqual({ kind: 'changed', message: REVIEW_CHANGED });
    expect([phone.dirty, await waiting(), onDisk('CLOUD-1a')]).toEqual([false, 1, false]);
    await discardPending({ ...conn, server_ids: [w.rows[0]!.server_id] });
    expect(await settleVersions(ports, w, { kind: 'keep' })).toEqual({ kind: 'refused', message: VERSION_SETTLED });
  });

  it('a newer ordinary update sends the project to the Mac', async () => {
    const w = await twoVersions();
    await appWrites('CLOUD-NEWEST');
    expect(await offered()).toBeUndefined();
    expect(await settleVersions(ports, w, { kind: 'keep' })).toEqual({ kind: 'refused', message: VERSION_NEWER });
    expect(await waiting()).toBe(2);
    expect(listNeedsYes({ vault: phone.vault, pending: await pend() })).toMatchObject({ versions: [], waiting_on_mac: 2 });
  });

  it('never offers a version that would share the project or meet a deleted one', async () => {
    await twoVersions();
    const pending = await pend();
    expect(listNeedsYes({ vault: phone.vault, pending })).toMatchObject({ versions: [{ project: 'a' }], waiting_on_mac: 0 });
    phone.vault.setScopeShared('project:a', false);
    expect(waitingVersions(phone.vault, pending)).toEqual([]);
    phone.vault.setScopeShared('project:a', true);
    for (const e of phone.vault.list({ scope: 'project:a' })) phone.vault.forget(e.id, { actor: 'owner' });
    expect(waitingVersions(phone.vault, pending)).toEqual([]);
  });

  it('the fingerprint does not depend on the order the server sends', async () => {
    await twoVersions();
    const pending = await pend();
    const row = pending.entries[0]!;
    const two = [row, { ...row, server_id: `${row.server_id}-2`, content: row.content.replace('CLOUD-1a', 'CLOUD-0a') }];
    const [one, other] = [two, [...two].reverse()].map((entries) => waitingVersions(phone.vault, { ...pending, entries })[0]!);
    expect(one!.rows).toHaveLength(2);
    expect(one!.hash).toBe(other!.hash);
  });
});

describe('when a step fails', () => {
  for (const choice of ['keep', 'use'] as const) {
    it(`${choice}: a save that fails leaves nothing behind, clears nothing, and the next press works`, async () => {
      const w = await twoVersions();
      expect(await whileUnwritable(() => settleVersions(ports, w, pick(choice, w)))).toEqual({ kind: 'refused', message: VERSION_NOT_SAVED });
      expect(await clearSettled(ports)).toEqual({ kind: 'nothing' });
      expect([await waiting(), allText(phone.vault).includes('CLOUD-1a')]).toEqual([1, false]);
      const again = (await offered())!;
      expect(await settleVersions(ports, again, pick(choice, again))).toEqual({ kind: 'done' });
      expect([await waiting(), inBlob('CLOUD-1a'), inBlob('MINE-2a')]).toEqual([0, true, true]);
    });

    it(`${choice}: apps that cannot be told yet are told by the next refresh`, async () => {
      const first = choice === 'keep' ? 'discard' : 'ack';
      for (const [step, project] of [[first, 'a'], ['pushCloud', 'b']] as const) {
        const w = await twoVersions(project);
        expect(await settleVersions({ ...ports, [step]: offline }, w, pick(choice, w))).toEqual({ kind: 'done', note: REVIEW_SAVED_NOT_SENT });
        expect(await offered(project)).toBeUndefined();
        await clearSettled(ports);
        expect([await waiting(), (await served(project)).status]).toEqual([0, choice === 'keep' ? `MINE-2${project}` : `CLOUD-1${project}`]);
      }
    });
  }

  it('an earlier unsaved change is never dropped', async () => {
    const w = await twoVersions();
    phone.vault.remember({ content: 'EARLIER', type: 'semantic', scope: 'personal', source: 'test' });
    await whileUnwritable(async () => {
      expect(() => phone.vault.save()).toThrow();
      expect(await settleVersions(ports, w, { kind: 'keep' })).toEqual({ kind: 'refused', message: VERSION_NOT_SAVED });
    });
    expect([allText(phone.vault).includes('EARLIER'), allText(phone.vault).includes('CLOUD-1a'), phone.dirty]).toEqual([true, false, true]);
  });

  it('a file that will not open again locks the app', async () => {
    const w = await twoVersions();
    phone.openFails = true;
    await expect(whileUnwritable(() => settleVersions(ports, w, { kind: 'keep' }))).rejects.toThrow('unreadable');
    expect(phone.locked).toBe(true);
    phone.openFails = false;
    expect(await waiting()).toBe(1);
  });

  it('a press landing inside a refresh is not cleared before it is synced', async () => {
    const a = await twoVersions('a');
    const b = await twoVersions('b');
    await settleVersions({ ...ports, discard: offline }, a, { kind: 'keep' });
    let pressed = false;
    const refresh = await clearSettled({
      ...ports,
      provenSettled: async (pending) => {
        const proof = await ports.provenSettled(pending);
        if (!pressed) {
          pressed = true;
          await settleVersions({ ...ports, pushVault: async () => ({ kind: 'failed' }) }, b, { kind: 'keep' });
        }
        return proof;
      },
    });
    expect(pressed).toBe(true);
    expect(refresh.kind).toBe('cleared');
    expect((await pend()).entries.map((e) => e.server_id)).toEqual([b.rows[0]!.server_id]);
    expect(await clearSettled(ports)).toEqual({ kind: 'waiting' });
    await ports.pushVault();
    expect(await clearSettled(ports)).toEqual({ kind: 'cleared' });
    expect(inBlob('CLOUD-1b')).toBe(true);
  });

  it('taken, then edited before it was cleared: apps never go back to the old text', async () => {
    const w = await twoVersions();
    await settleVersions({ ...ports, ack: offline }, w, use(w));
    local('EDIT-1');
    await ports.pushVault();
    await sendToApps();
    expect(await clearSettled({ ...ports, pushCloud: offline })).toEqual({ kind: 'waiting' });
    expect([(await served()).status, await waiting()]).toEqual(['EDIT-1', 1]);
    expect(await clearSettled(ports)).toEqual({ kind: 'cleared' });
    expect([(await served()).status, await waiting()]).toEqual(['EDIT-1', 0]);
  });

  it('a shared memory that is too long is named, and the turned-down version still leaves the apps', async () => {
    const w = await twoVersions();
    const long = phone.vault.remember({ content: 'x'.repeat(9000), type: 'semantic', scope: 'work', source: 'test' });
    phone.vault.setScopeShared('work', true);
    phone.vault.save();
    await ports.pushVault();
    expect(await settleVersions(ports, w, { kind: 'keep' })).toEqual({ kind: 'done', note: VERSION_TOO_LONG, tooLong: long.id });
    expect([await waiting(), (await served()).status]).toEqual([0, 'MINE-2a']);
  });

  it('a push that replaced another device’s copy sends no project, yet the turned-down version leaves the apps', async () => {
    const w = await twoVersions();
    const macPath = path.join(home, 'mac.nkv');
    fs.writeFileSync(macPath, sync.blob!);
    const mac = open(macPath);
    let sent = 0;
    const result = await settleVersions(
      {
        ...ports,
        pushCloud: async () => {
          sent++;
        },
        pushVault: async () => {
          local('MAC-NEWER', 'a', mac);
          sync.put(sync.version, fs.readFileSync(macPath));
          return ports.pushVault();
        },
      },
      w,
      { kind: 'keep' },
    );
    mac.close();
    expect(result).toEqual({ kind: 'done', note: REVIEW_SAVED_NOT_SENT });
    expect([sent, phone.held, await waiting(), (await served()).status, inBlob('CLOUD-1a')]).toEqual([0, true, 0, 'MINE-2a', true]);
  });

  it('a version taken after such a push is not confirmed to the apps until a clean one', async () => {
    const w = await twoVersions();
    await settleVersions({ ...ports, ack: offline }, w, use(w));
    phone.held = true;
    const calls: string[] = [];
    const watched = { ...ports, ack: async () => void calls.push('ack'), discard: async () => void calls.push('discard'), pushCloud: async () => void calls.push('push') };
    expect([await clearSettled(watched), calls, (await served()).status]).toEqual([{ kind: 'waiting' }, [], 'MINE-2a']);
    phone.held = false;
    expect([await clearSettled(ports), await waiting(), (await served()).status]).toEqual([{ kind: 'cleared' }, 0, 'CLOUD-1a']);
  });

  it('trusts the synced file, never a choice only the open vault holds', async () => {
    const w = await twoVersions();
    await whileUnwritable(async () => {
      const pending = await pend();
      expect(() => settleVersionsInVault({ vault: phone.vault, pending, project: 'a', shownHash: w.hash, choice: { kind: 'keep' }, clientLabel: 'x' })).toThrow();
    });
    expect(allText(phone.vault)).toContain('CLOUD-1a');
    expect([await clearSettled(ports), await waiting()]).toEqual([{ kind: 'waiting' }, 1]);
  });

  it('merging sync counts only what the file held before and after', () => {
    const taken = [{ server_id: 't', local_entry_id: 'e' }];
    expect(settledInBoth({ taken: [], edited: [], kept: ['k', 'gone'] }, { taken, edited: ['x'], kept: ['k', 'new'] })).toEqual({ taken: [], edited: [], kept: ['k'] });
  });

  it('works with merging sync', async () => {
    const w = await twoVersions();
    phone.merges = true;
    expect(await settleVersions(ports, w, { kind: 'keep' })).toEqual({ kind: 'done' });
    expect([await waiting(), inBlob('CLOUD-1a')]).toEqual([0, true]);
  });

  it('works with no sync server', async () => {
    await tearDown();
    await setUp(false);
    for (const [project, choice] of [['a', 'keep'], ['b', 'use']] as const) {
      const w = await twoVersions(project);
      expect(await settleVersions(ports, w, pick(choice, w))).toEqual({ kind: 'done' });
      expect([await waiting(), onDisk(`CLOUD-1${project}`), onDisk(`MINE-2${project}`)]).toEqual([0, true, true]);
    }
  });

  it('a Mac may still offer a version the phone settled but has not cleared; both texts survive', async () => {
    const w = await twoVersions();
    await settleVersions({ ...ports, discard: offline }, w, { kind: 'keep' });
    const macPath = path.join(home, 'mac.nkv');
    fs.writeFileSync(macPath, sync.blob!);
    const mac = open(macPath);
    await resolveConflict({ ...conn, vault: mac, project: 'a', choice: 'take-theirs' });
    expect([allText(mac).includes('MINE-2a'), allText(mac).includes('CLOUD-1a')]).toEqual([true, true]);
    mac.close();
  });
});
