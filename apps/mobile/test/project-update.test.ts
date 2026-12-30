import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KDF_INTERACTIVE, Vault, generateDeviceSecret } from '@northkeep/core';
import { PROJECT_CHANGED, projectUpdateError, updateMobileProject } from '../src/lib/project-update.js';
import { projectDetail } from '../src/lib/projects.js';

const SESSION = '3f2b8c1e-5a6d-4e7f-8a9b-0c1d2e3f4a5b';
const deviceSecret = generateDeviceSecret();
let dir: string;
let vault: Vault;

const open = (): Vault => Vault.open({ path: join(dir, 'v.nkv'), passphrase: 'test-passphrase', deviceSecret });
function detail(v: Vault) {
  const found = projectDetail(v.list(), 'garden');
  if (!found.ok) throw new Error(found.message);
  return found.detail;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nk-phone-project-'));
  vault = Vault.create({ path: join(dir, 'v.nkv'), passphrase: 'test-passphrase', deviceSecret, kdf: KDF_INTERACTIVE });
  vault.updateProject(
    { project: 'garden', expected_revision: null, title: 'Garden', status: 'Beds are dug.', next_actions: '- Buy seeds', writer: { host: 'test', session_id: SESSION } },
    { actor: 'owner' },
  );
  vault.save();
});

afterEach(() => {
  vault.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('changing a project on the phone', () => {
  it('saves only what changed, to the file', () => {
    const { edit } = detail(vault);
    updateMobileProject(vault, { slug: 'garden', revision: edit.revision, status: 'Seeds are in.' }, SESSION);
    vault.close();
    vault = open();
    expect(detail(vault).edit).toMatchObject({ status: 'Seeds are in.', nextActions: '- Buy seeds' });
    expect(detail(vault).appName).toBe('northkeep-app');
  });

  it('refuses to write over a newer version, and says so plainly', () => {
    const { edit } = detail(vault);
    updateMobileProject(vault, { slug: 'garden', revision: edit.revision, status: 'Newer.' }, SESSION);
    let said = '';
    try {
      updateMobileProject(vault, { slug: 'garden', revision: edit.revision, status: 'Older.' }, SESSION);
    } catch (err) {
      said = projectUpdateError(err);
    }
    expect(said).toBe(PROJECT_CHANGED);
    expect(detail(vault).edit.status).toBe('Newer.');
  });
});
