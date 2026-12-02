import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanupConverse } from '../src/cleanupConverse.js';

let home = '';

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'northkeep-cleanup-converse-'));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('cleanupConverse (ADR 0104 D4)', () => {
  it('deletes orphaned Converse config files, brave-search, and northkeep-mcp-oauth items while keeping providers.json', () => {
    fs.writeFileSync(path.join(home, 'providers.json'), '{"endpoints":[{"id":"ep1"}]}\n');
    fs.writeFileSync(
      path.join(home, 'mcp.json'),
      JSON.stringify({ servers: [{ id: 'github', url: 'https://example.com/mcp' }, { id: 'linear', url: 'https://linear.app/mcp' }] }),
    );
    fs.writeFileSync(path.join(home, 'tools.json'), '{"web_search":true}\n');
    fs.writeFileSync(path.join(home, 'routing.json'), '{"rules":{}}\n');
    fs.writeFileSync(path.join(home, 'permissions.json'), '{"grants":[]}\n');
    fs.writeFileSync(path.join(home, 'budget.json'), '{"daily":10}\n');

    let braveCleared = false;
    const oauthCleared: string[] = [];

    const result = cleanupConverse({
      home,
      keychainAvailable: () => true,
      deleteBraveKey: () => {
        braveCleared = true;
      },
      deleteMcpOAuthItem: (id) => {
        oauthCleared.push(id);
        return true;
      },
    });

    expect(braveCleared).toBe(true);
    expect(result.braveKeyDeleted).toBe(true);
    expect(oauthCleared).toEqual(['github', 'linear']);
    expect(result.oauthItemsDeleted).toEqual(['github', 'linear']);
    expect(result.removedFiles.map((f) => path.basename(f))).toEqual([
      'mcp.json',
      'tools.json',
      'routing.json',
      'permissions.json',
      'budget.json',
    ]);
    expect(fs.existsSync(path.join(home, 'providers.json'))).toBe(true);
    for (const removed of ['mcp.json', 'tools.json', 'routing.json', 'permissions.json', 'budget.json']) {
      expect(fs.existsSync(path.join(home, removed))).toBe(false);
    }
  });

  it('skips Keychain calls when keychainAvailable returns false', () => {
    fs.writeFileSync(path.join(home, 'mcp.json'), JSON.stringify({ servers: [{ id: 'gmail' }] }));
    let keychainTouched = false;

    const result = cleanupConverse({
      home,
      keychainAvailable: () => false,
      deleteBraveKey: () => {
        keychainTouched = true;
      },
      deleteMcpOAuthItem: () => {
        keychainTouched = true;
        return true;
      },
    });

    expect(keychainTouched).toBe(false);
    expect(result.braveKeyDeleted).toBe(false);
    expect(result.oauthItemsDeleted).toEqual([]);
    expect(result.removedFiles.map((f) => path.basename(f))).toEqual(['mcp.json']);
  });
});
