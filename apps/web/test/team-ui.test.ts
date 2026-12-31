import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const html = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'static', 'index.html'), 'utf8');
const block = html.slice(html.indexOf('  // --- ADR 0113: the team of chats.'), html.indexOf('  function confirmMilestone('));

const member = (name: string, unread = 0) => ({ id: name, name, app: 'codex', chat: '0001', state: 'waking', unread });
const team = (more: Record<string, unknown> = {}) => ({ handoffs: false, paused: false, members: [member('Astra', 2), member('Vega', 1)], ...more });
const data = (more: Record<string, unknown> = {}) => ({ team: null, requests: [], messages: [], set_up_again: false, ...more });
const note = (value: unknown): string => {
  const context = vm.createContext({});
  vm.runInContext(block, context);
  return (context as unknown as { teamNote: (d: unknown) => string }).teamNote(value);
};

describe('the Messages row (ADR 0113)', () => {
  it('says first what needs the user, then what is unread', () => {
    expect(note(data())).toBe('');
    expect(note(data({ team: team() }))).toBe('3 unread');
    expect(note(data({ team: team({ members: [{ unread: 0 }, { unread: 0 }] }) }))).toBe('2 chats');
    expect(note(data({ team: team({ members: [] }) }))).toBe('');
    expect(note(data({ team: team({ paused: true }) }))).toBe('Paused');
    expect(note(data({ team: team({ paused: true }), requests: [{ name: 'Neon' }] }))).toBe('Neon wants to join');
    expect(note(data({ requests: [{ name: 'Neon' }, { name: 'Opus' }] }))).toBe('2 chats want to join');
  });

  it('puts names and messages from other programs only into text', () => {
    expect(block).toContain('renderTeamMessage');
    expect(block).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
  });
});
