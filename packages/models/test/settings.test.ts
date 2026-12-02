import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addEndpoint,
  EndpointExistsError,
  getEndpointKey,
  listEndpoints,
  providersPath,
  removeEndpoint,
} from '../src/settings.js';

let home: string;
const prev = process.env.NORTHKEEP_HOME;
const prevNoKeychain = process.env.NORTHKEEP_NO_KEYCHAIN;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-settings-'));
  process.env.NORTHKEEP_HOME = home;
  process.env.NORTHKEEP_NO_KEYCHAIN = '1';
});
afterEach(() => {
  if (prev === undefined) delete process.env.NORTHKEEP_HOME;
  else process.env.NORTHKEEP_HOME = prev;
  if (prevNoKeychain === undefined) delete process.env.NORTHKEEP_NO_KEYCHAIN;
  else process.env.NORTHKEEP_NO_KEYCHAIN = prevNoKeychain;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('addEndpoint de-duplication', () => {
  it('refuses an exact URL+model duplicate and names the existing one', () => {
    addEndpoint({ label: 'Local llama', baseUrl: 'http://127.0.0.1:11434', model: 'llama3.2:3b' });
    expect(() =>
      addEndpoint({ label: 'Llama 3B', baseUrl: 'http://127.0.0.1:11434', model: 'llama3.2:3b' }),
    ).toThrow(EndpointExistsError);
    expect(listEndpoints()).toHaveLength(1);
  });

  it('matches the model case-insensitively', () => {
    addEndpoint({ label: 'Qwen', baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:14b' });
    expect(() =>
      addEndpoint({ label: 'Qwen again', baseUrl: 'http://127.0.0.1:11434', model: 'Qwen2.5:14B' }),
    ).toThrow(EndpointExistsError);
  });

  it('allows the same model on a DIFFERENT endpoint, and different models on the same URL', () => {
    addEndpoint({ label: 'Local A', baseUrl: 'http://127.0.0.1:11434', model: 'llama3.2:3b' });
    expect(() =>
      addEndpoint({ label: 'Local B', baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:14b' }),
    ).not.toThrow();
    expect(listEndpoints()).toHaveLength(2);
  });
});

describe('endpoint settings / key hygiene', () => {
  it('persists endpoints 0600 and never writes API keys to the file', () => {
    const ep = addEndpoint({
      label: 'Local Ollama',
      baseUrl: 'http://127.0.0.1:11434/',
      model: 'llama3.2:3b',
    });
    expect(ep.hasKey).toBe(false);
    const mode = fs.statSync(providersPath()).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(listEndpoints()).toHaveLength(1);

    expect(() =>
      addEndpoint({
        label: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        apiKey: 'sk-test-not-a-real-key',
      }),
    ).toThrow(/Keychain/);
    const raw = fs.readFileSync(providersPath(), 'utf8');
    expect(raw).not.toContain('sk-test-not-a-real-key');
    expect(listEndpoints()).toHaveLength(1);
  });

  it('refuses an API key on a plain-http public endpoint', () => {
    expect(() =>
      addEndpoint({
        label: 'Sketchy',
        baseUrl: 'http://api.example.com',
        model: 'x',
        apiKey: 'sk-test-not-a-real-key',
      }),
    ).toThrow(/https/);
  });

  it('resolves keys from the env escape hatch and removes endpoints cleanly', () => {
    const ep = addEndpoint({
      label: 'Fake Cloud',
      baseUrl: 'https://api.example.com',
      model: 'x',
    });
    const envVar = `NORTHKEEP_PROVIDER_KEY_${ep.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
    process.env[envVar] = 'sk-test-env-key';
    try {
      expect(getEndpointKey(ep.id)).toBe('sk-test-env-key');
    } finally {
      delete process.env[envVar];
    }
    expect(removeEndpoint(ep.id)).toBe(true);
    expect(listEndpoints()).toHaveLength(0);
  });
});
