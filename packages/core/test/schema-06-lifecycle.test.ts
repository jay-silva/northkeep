import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { computeDropReport, pullWouldDrop } from '../../sync/src/client.js';
import { KDF_INTERACTIVE, generateDeviceSecret } from '../src/crypto.js';
import { getPlatform } from '../src/platform-context.js';
import { Vault } from '../src/vault.js';

const PASSPHRASE = 'test schema 0.6 passphrase';
let dir = '';
let vaultPath = '';
let secret: Buffer;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-schema-06-'));
  vaultPath = path.join(dir, 'vault.nkv');
  secret = generateDeviceSecret();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('Schema 0.6 lifecycle, entity links, temporal fields, inbox, and mobile guards (ADR 0102)', () => {
  it('enforces project_states lifecycle, deleteProject cleanup, and explicit board state override', () => {
    const v = Vault.create({ path: vaultPath, passphrase: PASSPHRASE, deviceSecret: secret, kdf: KDF_INTERACTIVE });
    v.updateProject({ project: 'alpha', expected_revision: null, status: 'Active work', next_actions: 'Ship feature' }, { actor: 'owner' });
    const state = v.setProjectState('alpha', 'paused', 'owner');
    expect(state.status).toBe('paused');
    expect(v.getProjectState('alpha')?.status).toBe('paused');

    const count = v.deleteProject('alpha');
    expect(count).toBeGreaterThan(0);
    expect(v.getProjectState('alpha')).toBeNull();
    expect(v.listProjectStates()).toEqual([]);
    v.close();
  });

  it('enforces entity_links scope invariant, 1-hop expansion, editMemory/rescope propagation, and forget cleanup', () => {
    const v = Vault.create({ path: vaultPath, passphrase: PASSPHRASE, deviceSecret: secret, kdf: KDF_INTERACTIVE });
    const m1 = v.remember({
      type: 'semantic',
      scope: 'work',
      content: 'Acme Insurance covers Oak Street property.',
      dueAt: '2026-12-20T12:00:00Z',
    });
    const link = v.addEntityLink({
      memory_id: m1.id,
      subject: 'Oak Street',
      predicate: 'insured_by',
      object: 'Acme Insurance',
    });
    expect(link.scope).toBe('work');

    // Allowed scope sees the 1-hop graph expansion; another scope does not.
    const workExpand = v.expandEntityLinks('Acme Insurance', { allowedScopes: ['work'] });
    expect(workExpand.length).toBe(1);
    expect(workExpand.map((r) => r.memory.id)).toEqual([m1.id]);

    const personalExpand = v.expandEntityLinks('Acme Insurance', { allowedScopes: ['personal'] });
    expect(personalExpand).toEqual([]);

    // editMemory propagates temporal fields and re-points entity_links to the new revision.
    const edited = v.editMemory(m1.id, { content: 'Acme Insurance renews Oak Street policy.' }, { actor: 'owner' });
    expect(edited.due_at).toBe('2026-12-20T12:00:00Z');
    const afterEdit = v.listEntityLinks({ memory_id: edited.id });
    expect(afterEdit.length).toBe(1);
    expect(v.listEntityLinks({ memory_id: m1.id })).toEqual([]);

    // rescope moves both temporal fields and entity_links to the new scope.
    const moved = v.rescope(edited.id, 'personal');
    expect(moved.scope).toBe('personal');
    expect(moved.due_at).toBe('2026-12-20T12:00:00Z');
    const afterMove = v.listEntityLinks({ memory_id: moved.id });
    expect(afterMove.length).toBe(1);
    expect(afterMove[0]!.scope).toBe('personal');

    // forget() removes entity_links and clears temporal columns.
    v.forget(moved.id, { actor: 'owner' });
    expect(v.listEntityLinks({ memory_id: moved.id })).toEqual([]);
    expect(v.listTemporalDue()).toEqual([]);
    v.close();
  });

  it('refuses setScopeShared("inbox", true) and preserves v0.6 fields in VaultExport', () => {
    const v = Vault.create({ path: vaultPath, passphrase: PASSPHRASE, deviceSecret: secret, kdf: KDF_INTERACTIVE });
    expect(() => v.setScopeShared('inbox', true)).toThrow(/inbox.*cannot be shared/i);

    v.updateProject({ project: 'beta', expected_revision: null, status: 'In flight' }, { actor: 'owner' });
    v.setProjectState('beta', 'waiting');
    const m = v.remember({
      type: 'semantic',
      scope: 'personal',
      content: 'Renew passport soon',
      expiresAt: '2027-03-01T00:00:00Z',
    });
    v.addEntityLink({ memory_id: m.id, subject: 'Passport', predicate: 'about', object: 'Travel' });

    const exp = v.export();
    expect(exp.northkeep_export.schema_version).toBe('0.6');
    expect(exp.project_states).toHaveLength(1);
    expect(exp.entity_links).toHaveLength(1);
    const exportedMem = exp.memories.find((x) => x.id === m.id)!;
    expect(exportedMem.validity.expires_at).toBe('2027-03-01T00:00:00Z');
    v.close();
  });

  it('handles makeSchemaSteps === false gracefully on 0.4/0.5 vaults and upgrades cleanly on Mac', () => {
    const phone = { ...getPlatform(), makeSchemaSteps: false };
    const phonePath = path.join(dir, 'phone-04.nkv');
    const pv = Vault.create({ path: phonePath, passphrase: PASSPHRASE, deviceSecret: secret, kdf: KDF_INTERACTIVE, platform: phone });
    expect(pv.hasSchema06Support()).toBe(false);
    expect(pv.listProjectStates()).toEqual([]);
    expect(pv.listEntityLinks()).toEqual([]);
    expect(pv.listTemporalDue()).toEqual([]);
    expect(() => pv.setProjectState('missing', 'active')).toThrow(/0\.6/i);
    pv.close();

    // Opening on Mac migrates sequentially to 0.6.
    const mac = Vault.open({ path: phonePath, passphrase: PASSPHRASE, deviceSecret: secret });
    expect(mac.hasSchema06Support()).toBe(true);
    expect(mac.export().northkeep_export.schema_version).toBe('0.6');
    mac.save();
    mac.close();

    // Phone re-opening migrated 0.6 vault supports 0.6 features cleanly.
    const phone2 = Vault.open({ path: phonePath, passphrase: PASSPHRASE, deviceSecret: secret, platform: phone });
    expect(phone2.hasSchema06Support()).toBe(true);
    phone2.remember({ type: 'semantic', scope: 'personal', content: 'Mobile reminder', dueAt: '2026-12-31T00:00:00Z' });
    expect(phone2.listTemporalDue().length).toBe(1);
    phone2.close();
  });

  it('computeDropReport diffs project_states, entity_links, and temporal fields on pull', () => {
    const aPath = path.join(dir, 'local.nkv');
    const bPath = path.join(dir, 'pulled.nkv');
    const localV = Vault.create({ path: aPath, passphrase: PASSPHRASE, deviceSecret: secret, kdf: KDF_INTERACTIVE });
    const pulledV = Vault.create({ path: bPath, passphrase: PASSPHRASE, deviceSecret: secret, kdf: KDF_INTERACTIVE });

    localV.updateProject({ project: 'p1', expected_revision: null, status: 'Active' }, { actor: 'owner' });
    localV.setProjectState('p1', 'waiting');
    const lm = localV.remember({
      type: 'semantic',
      scope: 'personal',
      content: 'Tax filing',
      dueAt: '2026-04-15T00:00:00Z',
    });
    localV.addEntityLink({ memory_id: lm.id, subject: 'Tax filing', predicate: 'about', object: 'IRS' });

    const report = computeDropReport(localV, pulledV);
    expect(report.project_states).toHaveLength(1);
    expect(report.entity_links).toHaveLength(1);
    expect(report.only_here.length).toBeGreaterThanOrEqual(1);
    expect(pullWouldDrop(report)).toBe(true);
    localV.close();
    pulledV.close();
  });
});
