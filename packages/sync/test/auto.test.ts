import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Vault, deriveMasterKey, onVaultSave, KDF_INTERACTIVE } from '@northkeep/core';
import { AutoSync, DIVERGED_MESSAGE, syncAge, type AutoSyncClock, type AutoSyncEvent } from '../src/auto.js';
import { deriveSyncCreds } from '../src/creds.js';
import { loadSyncConfig, setSyncServer } from '../src/config.js';
import { pullVault, pushVault } from '../src/client.js';
import { fakeServer, ManualClock } from './fake-sync-server.js';


describe('AutoSync (ADR 0044)', () => {
  const passphrase = 'auto sync passphrase';
  const deviceSecret = Buffer.alloc(32, 7);
  const savedEnv = { ...process.env };
  let homeA: string;
  let homeB: string;
  let fake: ReturnType<typeof fakeServer>;
  let engines: AutoSync[] = [];
  let unsubscribe: (() => void) | null = null;

  beforeEach(async () => {
    homeA = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-autoA-'));
    homeB = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-autoB-'));
    fake = fakeServer();
    await new Promise<void>((r) => fake.server.listen(0, '127.0.0.1', r));
    process.env.NORTHKEEP_HOME = homeA;
  });
  afterEach(async () => {
    for (const e of engines) e.stop();
    engines = [];
    unsubscribe?.();
    unsubscribe = null;
    process.env = { ...savedEnv };
    await new Promise((r) => fake.server.close(r));
    fs.rmSync(homeA, { recursive: true, force: true });
    fs.rmSync(homeB, { recursive: true, force: true });
  });

  const vaultPath = (home: string) => path.join(home, 'vault.nkv');
  const derived = new Map<string, Buffer>();
  const keyAt = (vp: string): Buffer => {
    const header = Vault.readHeader(vp);
    const id = `${Buffer.from(header.salt).toString('hex')} ${JSON.stringify(header.kdf)}`;
    let key = derived.get(id);
    if (!key) {
      key = deriveMasterKey(passphrase, deviceSecret, header.salt, header.kdf);
      derived.set(id, Buffer.from(key));
    }
    return Buffer.from(key);
  };
  const keyFor = (home: string): Buffer => keyAt(vaultPath(home));
  function createVault(home: string, seed: string): void {
    const v = Vault.create({ path: vaultPath(home), passphrase, deviceSecret, kdf: KDF_INTERACTIVE });
    v.remember({ content: seed, type: 'semantic' });
    v.save();
    v.close();
  }
  function write(home: string, content: string): void {
    const v = Vault.openWithKey(vaultPath(home), keyFor(home));
    v.remember({ content, type: 'semantic' });
    v.save();
    v.close();
  }
  function generationAt(vp: string): number {
    const v = Vault.openWithKey(vp, keyAt(vp));
    try {
      return v.getSyncGeneration();
    } finally {
      v.close();
    }
  }
  function contentsAt(vp: string): string[] {
    const v = Vault.openWithKey(vp, keyAt(vp));
    try {
      return v.list().map((e) => e.content);
    } finally {
      v.close();
    }
  }
  function contents(home: string): string[] {
    const v = Vault.openWithKey(vaultPath(home), keyFor(home));
    const out = v.list().map((e) => e.content);
    v.close();
    return out;
  }
  function configure(home: string): void {
    const { accountId } = deriveSyncCreds(deviceSecret);
    const prev = process.env.NORTHKEEP_HOME;
    process.env.NORTHKEEP_HOME = home;
    setSyncServer(fake.url(), accountId);
    process.env.NORTHKEEP_HOME = prev;
  }
  async function otherDevicePushes(content: string): Promise<void> {
    process.env.NORTHKEEP_HOME = homeB;
    try {
      if (!fs.existsSync(vaultPath(homeB))) {
        expect((await pullVault({ vaultPath: vaultPath(homeB), deviceSecret })).ok).toBe(true);
      }
      write(homeB, content);
      const r = await pushVault({ vaultPath: vaultPath(homeB), deviceSecret, masterKey: keyFor(homeB) });
      expect(r.ok).toBe(true);
    } finally {
      process.env.NORTHKEEP_HOME = homeA;
    }
  }
  function engine(
    opts: { locked?: () => boolean; debounceMs?: number; backoffMs?: number[]; pauseRetryMs?: number } = {},
  ): {
    auto: AutoSync;
    events: AutoSyncEvent[];
    clock: ManualClock;
    tick: (ms: number) => Promise<void>;
  } {
    const events: AutoSyncEvent[] = [];
    const clock = new ManualClock();
    const auto = new AutoSync({
      vaultPath: vaultPath(homeA),
      getMasterKey: () => (opts.locked?.() ? null : keyFor(homeA)),
      loadDeviceSecret: () => Buffer.from(deviceSecret),
      onEvent: (e) => events.push(e),
      debounceMs: opts.debounceMs ?? 30,
      backoffMs: opts.backoffMs ?? [40, 40],
      pauseRetryMs: opts.pauseRetryMs ?? 600_000,
      clock,
    });
    unsubscribe = onVaultSave((p) => auto.notifyWrite(p));
    engines.push(auto);
    return { auto, events, clock, tick: (ms) => clock.advance(ms, auto) };
  }

  it('a write becomes one debounced push, and the push does not re-trigger itself', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    const { auto, events, clock, tick } = engine();
    write(homeA, 'one');
    await tick(20);
    write(homeA, 'two');
    expect(auto.status().phase).toBe('pending');
    await tick(29);
    expect(fake.version()).toBe(0);
    await tick(1);
    expect(fake.version()).toBe(1);
    expect(events.filter((e) => e.type === 'pushed')).toHaveLength(1);
    expect(auto.status().phase).toBe('synced');
    expect(clock.pending()).toBe(0);
    await tick(1_000);
    expect(fake.version()).toBe(1);
    expect(auto.status().phase).toBe('synced');
    expect(loadSyncConfig()?.lastSyncedAt).toBeTruthy();
  });

  it('with the real clock (no clock option), a write still reaches the server through the debounce', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    let pushed!: () => void;
    const done = new Promise<void>((r) => (pushed = r));
    const auto = new AutoSync({
      vaultPath: vaultPath(homeA),
      getMasterKey: () => keyFor(homeA),
      loadDeviceSecret: () => Buffer.from(deviceSecret),
      onEvent: (e) => e.type === 'pushed' && pushed(),
      debounceMs: 10,
    });
    engines.push(auto);
    unsubscribe = onVaultSave((p) => auto.notifyWrite(p));
    write(homeA, 'one');
    await done;
    await auto.whenIdle();
    expect(fake.version()).toBe(1);
    expect(auto.status().phase).toBe('synced');
  });

  it('wake fast-forwards when the server is ahead and this vault is untouched', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    configure(homeB);
    const { auto, events } = engine({ debounceMs: 10_000 });
    const manual = await auto.runManual(() =>
      pushVault({ vaultPath: vaultPath(homeA), deviceSecret, masterKey: keyFor(homeA) }),
    );
    expect(manual.ok).toBe(true);
    expect(auto.status().phase).toBe('synced');
    await otherDevicePushes('written on the phone');
    expect(fake.version()).toBe(2);

    await auto.wake();
    expect(events.some((e) => e.type === 'pulled' && e.version === 2)).toBe(true);
    expect(contents(homeA)).toContain('written on the phone');
    expect(fs.existsSync(`${vaultPath(homeA)}.bak`)).toBe(true);
    expect(auto.status().phase).toBe('synced');
    expect(auto.status().state).toBe('in-sync');
  });

  it('wake refuses to pull over local edits: diverged is reported, the local vault is intact', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    configure(homeB);
    const { auto, events } = engine({ debounceMs: 60_000 });
    await auto.runManual(() => pushVault({ vaultPath: vaultPath(homeA), deviceSecret, masterKey: keyFor(homeA) }));
    write(homeA, 'local edit that must survive');
    await otherDevicePushes('remote edit');

    await auto.wake();
    expect(events.some((e) => e.type === 'pulled')).toBe(false);
    expect(events.some((e) => e.type === 'diverged')).toBe(true);
    expect(auto.status().message).toBe(DIVERGED_MESSAGE);
    expect(contents(homeA)).toContain('local edit that must survive');
    expect(contents(homeA)).not.toContain('remote edit');
    expect(fake.version()).toBe(2);
  });

  it('wake with no recorded baseline is treated as edited: no automatic pull', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    configure(homeB);
    const { auto, events } = engine({ debounceMs: 60_000 });
    await auto.runManual(() => pushVault({ vaultPath: vaultPath(homeA), deviceSecret, masterKey: keyFor(homeA) }));
    const cfgPath = path.join(homeA, 'sync.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    delete cfg.lastSha;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
    await otherDevicePushes('remote edit');

    await auto.wake();
    expect(events.some((e) => e.type === 'pulled')).toBe(false);
    expect(contents(homeA)).not.toContain('remote edit');
  });

  it('wake pushes when this vault is ahead (edits made while the engine was not running)', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    expect((await pushVault({ vaultPath: vaultPath(homeA), deviceSecret, masterKey: keyFor(homeA) })).ok).toBe(true);
    write(homeA, 'offline edit');
    const { auto, events } = engine({ debounceMs: 60_000 });
    await auto.wake();
    expect(events.some((e) => e.type === 'pushed' && e.version === 2)).toBe(true);
    expect(fake.version()).toBe(2);
  });

  it('a first wake on an empty server pushes the vault', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    const { auto } = engine({ debounceMs: 60_000 });
    await auto.wake();
    expect(fake.version()).toBe(1);
  });

  it('nothing runs while locked; the write stays pending and the next unlock drains it', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    let locked = true;
    const { auto, tick } = engine({ locked: () => locked });
    write(homeA, 'written while locked');
    await tick(30);
    await auto.flush();
    expect(fake.version()).toBe(0);
    expect(auto.status().phase).toBe('pending');
    locked = false;
    await auto.wake();
    expect(fake.version()).toBe(1);
    expect(auto.status().phase).toBe('synced');
  });

  it('402 pauses the engine (no retry timer) and resume() lifts it', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    fake.mode('subscription');
    const { auto, events, clock, tick } = engine();
    write(homeA, 'edit');
    await tick(30);
    expect(auto.status().phase).toBe('paused');
    expect(auto.status().pausedReason).toBe('subscription');
    expect(auto.status().nextRetryAt).toBeNull();
    expect(clock.pending()).toBe(0);
    expect(events.some((e) => e.type === 'paused')).toBe(true);
    await tick(120);
    expect(fake.version()).toBe(0);

    fake.mode('ok');
    auto.resume();
    await tick(30);
    expect(fake.version()).toBe(1);
    expect(auto.status().phase).toBe('synced');
  });

  it('a pause expires: a write more than pauseRetryMs later lifts it and pushes', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    fake.mode('subscription');
    const { auto, tick } = engine({ debounceMs: 20, pauseRetryMs: 300 });
    write(homeA, 'edit');
    await tick(20);
    expect(auto.status().phase).toBe('paused');
    expect(auto.status().pausedReason).toBe('subscription');

    fake.mode('ok');
    write(homeA, 'second, still inside the pause window');
    expect(auto.status().phase).toBe('paused');
    await tick(200);
    expect(fake.version()).toBe(0);
    await tick(99);
    write(homeA, 'at 299 ms, one short of the window');
    expect(auto.status().pausedReason).toBe('subscription');
    await tick(100);
    expect(fake.version()).toBe(0);

    write(homeA, 'third, after the pause expired');
    expect(auto.status().pausedReason).toBeNull();
    await tick(20);
    expect(fake.version()).toBe(1);
    expect(auto.status().phase).toBe('synced');
  });

  it('an expired pause lets wake try once, and a fresh 402 pauses again with its own event', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    fake.mode('subscription');
    const { auto, events, tick } = engine({ debounceMs: 20, pauseRetryMs: 200 });
    write(homeA, 'edit');
    await tick(20);
    expect(auto.status().pausedReason).toBe('subscription');
    expect(events.filter((e) => e.type === 'paused')).toHaveLength(1);

    await tick(250);
    await auto.wake();
    expect(auto.status().phase).toBe('paused');
    expect(auto.status().pausedReason).toBe('subscription');
    expect(events.filter((e) => e.type === 'paused')).toHaveLength(2);
    expect(auto.status().pushPending).toBe(true);
    expect(fake.version()).toBe(0);

    fake.mode('ok');
    await auto.wake();
    expect(fake.version()).toBe(0);
    expect(auto.status().phase).toBe('paused');
  });

  it('a write during a FAILING manual push is re-armed, not dropped', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    configure(homeB);
    const { auto, tick } = engine({ debounceMs: 20 });
    await auto.runManual(() => pushVault({ vaultPath: vaultPath(homeA), deviceSecret, masterKey: keyFor(homeA) }));
    expect(fake.version()).toBe(1);

    fake.mode('slow-fail-put');
    const failing = auto.runManual(() =>
      pushVault({ vaultPath: vaultPath(homeA), deviceSecret, masterKey: keyFor(homeA) }),
    );
    await fake.parked();
    write(homeA, 'landed during the failing push');
    fake.mode('ok');
    fake.release();
    await expect(failing).rejects.toThrow();
    expect(auto.status().pushPending).toBe(true);
    expect(auto.status().phase).toBe('pending');

    await tick(20);
    expect(fake.version()).toBe(2);
    expect(auto.status().phase).toBe('synced');

    process.env.NORTHKEEP_HOME = homeB;
    try {
      expect((await pullVault({ vaultPath: vaultPath(homeB), deviceSecret })).ok).toBe(true);
    } finally {
      process.env.NORTHKEEP_HOME = homeA;
    }
    expect(contents(homeB)).toContain('landed during the failing push');
  });

  it('a server failure backs off and retries; a write during backoff waits; stop() clears the retry', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    fake.mode('crash');
    const { auto, clock, tick } = engine({ debounceMs: 20, backoffMs: [600, 600] });
    write(homeA, 'edit');
    await tick(20);
    expect(auto.status().phase).toBe('error');
    expect(auto.status().failures).toBe(1);
    expect(auto.status().nextRetryAt).toBe(clock.now() + 600);
    write(homeA, 'another edit inside the backoff window');
    fake.mode('ok');
    await tick(100);
    expect(auto.status().failures).toBe(1);
    await tick(499);
    expect(fake.version()).toBe(0);
    await tick(1);
    expect(fake.version()).toBe(1);
    expect(auto.status().failures).toBe(0);
    expect(auto.status().phase).toBe('synced');

    fake.mode('crash');
    write(homeA, 'third');
    await tick(20);
    expect(auto.status().nextRetryAt).not.toBeNull();
    auto.stop();
    expect(auto.status().nextRetryAt).toBeNull();
    expect(clock.pending()).toBe(0);
    fake.mode('ok');
    await tick(5_000);
    expect(fake.version()).toBe(1);
  });

  it('a fast-forward pull keeps its own copy that a later save does not overwrite', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    configure(homeB);
    const { auto, events } = engine({ debounceMs: 60_000 });
    await auto.runManual(() => pushVault({ vaultPath: vaultPath(homeA), deviceSecret, masterKey: keyFor(homeA) }));
    const before = fs.readFileSync(vaultPath(homeA));
    await otherDevicePushes('remote edit');
    await auto.wake();
    const pulled = events.find((e) => e.type === 'pulled');
    expect(pulled && pulled.type === 'pulled' ? pulled.backupPath : null).toBe(`${vaultPath(homeA)}.auto-pull.bak`);
    expect(fs.readFileSync(`${vaultPath(homeA)}.auto-pull.bak`).equals(before)).toBe(true);
    expect(auto.status().lastPull?.version).toBe(2);
    write(homeA, 'a later local save');
    expect(fs.readFileSync(`${vaultPath(homeA)}.auto-pull.bak`).equals(before)).toBe(true);
  });

  it('a write stream faster than the debounce still pushes within the maximum wait', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    const clock = new ManualClock();
    const auto = new AutoSync({
      vaultPath: vaultPath(homeA),
      getMasterKey: () => keyFor(homeA),
      loadDeviceSecret: () => Buffer.from(deviceSecret),
      debounceMs: 80,
      maxWaitMs: 250,
      clock,
    });
    engines.push(auto);
    unsubscribe = onVaultSave((p) => auto.notifyWrite(p));
    const versionAt: Record<number, number> = {};
    for (let t = 0; t < 600; t += 30) {
      write(homeA, `burst ${t}`);
      await clock.advance(30, auto);
      versionAt[t + 30] = fake.version();
    }
    expect(versionAt[240]).toBe(0);
    expect(versionAt[270]).toBe(1);
    expect(versionAt[600]).toBe(2);
  });

  it('with no remote hash, an edited vault is never fast-forwarded (no-sha server)', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    configure(homeB);
    const { auto, events } = engine({ debounceMs: 60_000 });
    await auto.runManual(() => pushVault({ vaultPath: vaultPath(homeA), deviceSecret, masterKey: keyFor(homeA) }));
    write(homeA, 'local edit that must survive');
    await otherDevicePushes('remote edit');
    fake.omitSha(true);
    await auto.wake();
    expect(events.some((e) => e.type === 'pulled')).toBe(false);
    expect(events.some((e) => e.type === 'diverged')).toBe(true);
    expect(contents(homeA)).toContain('local edit that must survive');
  });

  it('a write that lands during the download is never buried: the pull is refused and the edit is pushed', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    configure(homeB);
    const { auto, events } = engine({ debounceMs: 60_000 });
    await auto.runManual(() => pushVault({ vaultPath: vaultPath(homeA), deviceSecret, masterKey: keyFor(homeA) }));
    await otherDevicePushes('remote edit');
    fake.mode('slow-blob');
    const wake = auto.wake();
    await fake.parked();
    write(homeA, 'written during the download');
    fake.mode('ok');
    fake.release();
    await wake;
    expect(events.some((e) => e.type === 'pulled')).toBe(false);
    expect(contents(homeA)).toContain('written during the download');
    expect(fs.existsSync(`${vaultPath(homeA)}.auto-pull.bak`)).toBe(false);
    expect(auto.status().state).toBe('diverged');
  });

  it('a rejected download never clobbers the auto-pull copy of an earlier pull', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    configure(homeB);
    const { auto } = engine({ debounceMs: 60_000, backoffMs: [60_000] });
    await auto.runManual(() => pushVault({ vaultPath: vaultPath(homeA), deviceSecret, masterKey: keyFor(homeA) }));
    const before = fs.readFileSync(vaultPath(homeA));
    await otherDevicePushes('remote edit');
    await auto.wake();
    const backup = `${vaultPath(homeA)}.auto-pull.bak`;
    expect(fs.readFileSync(backup).equals(before)).toBe(true);
    fake.mode('garbage-blob');
    await auto.wake();
    expect(auto.status().phase).toBe('error');
    expect(fs.readFileSync(backup).equals(before)).toBe(true);
    expect(contents(homeA)).toContain('remote edit');
  });

  it('a write that lands during the upload is pushed next, not dropped', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    fake.mode('slow-put');
    const { auto, events, clock, tick } = engine({ debounceMs: 20 });
    write(homeA, 'first');
    clock.fire(20);
    await fake.parked();
    write(homeA, 'second, during the upload');
    fake.mode('ok');
    fake.release();
    await auto.whenIdle();
    expect(fake.version()).toBe(1);
    expect(auto.status().pushPending).toBe(true);
    await tick(20);
    expect(fake.version()).toBe(2);
    expect(events.filter((e) => e.type === 'pushed')).toHaveLength(2);
    expect(auto.status().phase).toBe('synced');
    expect(auto.status().state).toBe('in-sync');
  });

  it('an offline retry loop costs exactly one generation, and the manual pull that follows still works', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    configure(homeB);
    const { auto, clock, tick } = engine({ debounceMs: 20, backoffMs: [40, 40] });
    await auto.runManual(() => pushVault({ vaultPath: vaultPath(homeA), deviceSecret, masterKey: keyFor(homeA) }));
    const genBefore = generationAt(vaultPath(homeA));
    expect(loadSyncConfig()?.lastGeneration).toBe(genBefore);

    fake.mode('crash');
    write(homeA, 'the pending local edit');
    await tick(20 + 40 + 40 + 40);
    expect(auto.status().failures).toBe(4);
    auto.stop();
    expect(clock.pending()).toBe(0);
    fake.mode('ok');

    expect(generationAt(vaultPath(homeA))).toBe(genBefore + 1);

    await otherDevicePushes('remote edit');

    const localBytes = fs.readFileSync(vaultPath(homeA));
    const pull = await pullVault({ vaultPath: vaultPath(homeA), deviceSecret, masterKey: keyFor(homeA) });
    expect(pull.ok).toBe(true);
    expect(contents(homeA)).toContain('remote edit');
    const bak = `${vaultPath(homeA)}.bak`;
    expect(fs.readFileSync(bak).equals(localBytes)).toBe(true);
    expect(contentsAt(bak)).toContain('the pending local edit');
  });

  it('the 409 retry pushes once more without a second generation bump', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    const { auto, events, tick } = engine({ debounceMs: 20 });
    await auto.runManual(() => pushVault({ vaultPath: vaultPath(homeA), deviceSecret, masterKey: keyFor(homeA) }));
    const genBefore = generationAt(vaultPath(homeA));

    fake.conflictOnce();
    write(homeA, 'an edit whose first PUT is refused');
    await tick(20);

    expect(fake.version()).toBe(2);
    expect(events.filter((e) => e.type === 'pushed')).toHaveLength(1);
    expect(generationAt(vaultPath(homeA))).toBe(genBefore + 1);
    expect(loadSyncConfig()?.lastGeneration).toBe(genBefore + 1);
    expect(auto.status().phase).toBe('synced');
  });

  it('a fast-forward pull writes through a symlinked vault instead of replacing it', async () => {
    const store = path.join(homeA, 'store');
    fs.mkdirSync(store);
    const real = path.join(store, 'real.nkv');
    const v = Vault.create({ path: real, passphrase, deviceSecret, kdf: KDF_INTERACTIVE });
    v.remember({ content: 'seed', type: 'semantic' });
    v.save();
    v.close();
    fs.symlinkSync(real, vaultPath(homeA));
    configure(homeA);
    configure(homeB);

    const { auto, events } = engine({ debounceMs: 10_000 });
    await auto.runManual(() => pushVault({ vaultPath: vaultPath(homeA), deviceSecret, masterKey: keyFor(homeA) }));
    expect(fs.lstatSync(vaultPath(homeA)).isSymbolicLink()).toBe(true);

    await otherDevicePushes('written on the phone');
    await auto.wake();

    expect(events.some((e) => e.type === 'pulled')).toBe(true);
    expect(fs.lstatSync(vaultPath(homeA)).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(vaultPath(homeA))).toBe(fs.realpathSync(real));
    expect(contents(homeA)).toContain('written on the phone');
    expect(fs.existsSync(`${real}.auto-pull.bak`)).toBe(true);
    expect(fs.existsSync(`${real}.bak`)).toBe(true);
    expect(fs.existsSync(`${vaultPath(homeA)}.pulled.tmp`)).toBe(false);
  });

  it('does nothing for a vault other than the account default', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    const other = path.join(homeA, 'other.nkv');
    const v = Vault.create({ path: other, passphrase, deviceSecret, kdf: KDF_INTERACTIVE });
    v.save();
    v.close();
    const clock = new ManualClock();
    const auto = new AutoSync({
      vaultPath: other,
      getMasterKey: () => keyFor(homeA),
      loadDeviceSecret: () => Buffer.from(deviceSecret),
      debounceMs: 10,
      clock,
    });
    engines.push(auto);
    auto.notifyWrite(other);
    expect(clock.pending()).toBe(0);
    await clock.advance(60, auto);
    await auto.flush();
    await auto.wake();
    expect(auto.status().phase).toBe('off');
    expect(fake.version()).toBe(0);
  });

  it('repairs a record whose push landed but was never recorded (exit mid-upload), on wake and on the 409 path', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    const { auto, tick } = engine({ debounceMs: 20 });
    write(homeA, 'first');
    await tick(20);
    expect(fake.version()).toBe(1);
    const cfgPath = path.join(homeA, 'sync.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, lastVersion: 0, lastSha: 'f'.repeat(64), lastGeneration: null }));
    await auto.wake();
    const repaired = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    expect(repaired.lastVersion).toBe(1);
    expect(repaired.lastSha).toBe(cfg.lastSha);
    expect(repaired.lastGeneration).toBe(cfg.lastGeneration);
    write(homeA, 'second');
    await tick(20);
    expect(fake.version()).toBe(2);
    expect(auto.status().state).toBe('in-sync');

    fs.writeFileSync(cfgPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgPath, 'utf8')), lastVersion: 1 }));
    write(homeA, 'third');
    await tick(20);
    expect(fake.version()).toBe(2);
    expect(auto.status().state).toBe('diverged');
    expect(contents(homeA)).toContain('third');
  });

  it('ignores saves of other vault files', async () => {
    createVault(homeA, 'seed');
    configure(homeA);
    const { auto } = engine();
    const other = path.join(homeA, 'other.nkv');
    const v = Vault.create({ path: other, passphrase, deviceSecret, kdf: KDF_INTERACTIVE });
    v.save();
    v.close();
    expect(auto.status().phase).toBe('idle');
  });

  it('reports off when sync is not configured and never touches the network', async () => {
    createVault(homeA, 'seed');
    const { auto, tick } = engine();
    write(homeA, 'edit');
    await tick(30);
    await auto.flush();
    await auto.wake();
    expect(auto.status().phase).toBe('off');
    expect(fake.version()).toBe(0);
  });
});

describe('syncAge', () => {
  const now = Date.parse('2026-09-03T12:00:00Z');
  it('words the age the way the GUI, CLI and phone show it', () => {
    expect(syncAge(null, now)).toBeNull();
    expect(syncAge('not a date', now)).toBeNull();
    expect(syncAge('2026-09-03T11:59:50Z', now)).toBe('just now');
    expect(syncAge('2026-09-03T11:58:00Z', now)).toBe('2 min ago');
    expect(syncAge('2026-09-03T09:00:00Z', now)).toBe('3 hours ago');
    expect(syncAge('2026-09-02T11:00:00Z', now)).toBe('1 day ago');
    expect(syncAge('2026-08-28T12:00:00Z', now)).toBe('6 days ago');
  });
});
