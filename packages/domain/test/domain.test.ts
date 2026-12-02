import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  FOUND_FIRST_INSTRUCTION,
  HOSTED_SECTION_TEXT_RULES,
  LOCAL_SECTION_TEXT_RULES,
  LOCAL_STATUS_TEXT_RULES,
  MILESTONE_INSTRUCTION,
  NO_MILESTONES_NOTE,
  SERVER_INSTRUCTIONS,
  SHARED_ENTRY_CAP_BYTES,
  SHARED_PROJECT_ENTRY_CAP_BYTES,
  STATUS_TEXT_RULES,
  firstProjectTextError,
  isProjectDone,
  isProjectStatusDone,
  pairKeyPayload,
  projectStatusTooLongMessage,
  sharedEntryCapBytes,
  sharedEntryTooLargeMessage,
  tidyUndoPayload,
} from '../src/index.js';

const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');

describe('@northkeep/domain purity', () => {
  it('has zero node:* or Buffer references in its zero-Node barrel modules', () => {
    const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.ts') && f !== 'ip-key.ts');
    for (const file of files) {
      const text = fs.readFileSync(path.join(srcDir, file), 'utf8');
      expect(text, file).not.toMatch(/from\s+['"]node:/);
      expect(text, file).not.toMatch(/\bBuffer\b/);
    }
  });
});

describe('domain shared rules', () => {
  it('computes UTF-8 byte caps without Node Buffer', () => {
    expect(sharedEntryCapBytes('personal')).toBe(SHARED_ENTRY_CAP_BYTES);
    expect(sharedEntryCapBytes('project:alpha')).toBe(SHARED_PROJECT_ENTRY_CAP_BYTES);
    // 3000 emoji = 12000 UTF-8 bytes > 8192 cap, even though string.length is 6000.
    expect(sharedEntryTooLargeMessage('personal', '😀'.repeat(3000))).toContain('Nothing was saved');
    expect(sharedEntryTooLargeMessage('project:alpha', '😀'.repeat(3000))).toBeNull();
  });

  it('formats local and hosted status-too-long messages', () => {
    const over = 'a'.repeat(1001);
    expect(projectStatusTooLongMessage(over)).toContain('agent_detail');
    expect(projectStatusTooLongMessage(over, { hosted: true })).toContain('decisions');
    expect(projectStatusTooLongMessage(undefined, { hosted: true })).toBeNull();
  });

  it('validates project text and done status consistently', () => {
    expect(firstProjectTextError([['status', '## heading', false]])).toContain('Markdown heading');
    expect(isProjectStatusDone('Done. Shipped.')).toBe(true);
    expect(isProjectDone('Completed!')).toBe(true);
    expect(isProjectStatusDone('In progress.')).toBe(false);
    expect(SERVER_INSTRUCTIONS).toBe(`${FOUND_FIRST_INSTRUCTION} ${MILESTONE_INSTRUCTION}`);
    expect(NO_MILESTONES_NOTE).toContain('no milestones');
    expect(LOCAL_STATUS_TEXT_RULES).toContain(STATUS_TEXT_RULES);
    expect(HOSTED_SECTION_TEXT_RULES).toContain('CRLF');
    expect(LOCAL_SECTION_TEXT_RULES).toContain('CRLF');
  });

  it('builds deterministic payloads for pair keys and tidy undo', () => {
    expect(pairKeyPayload('harbor', 'B.', 'A.')).toBe(pairKeyPayload('harbor', 'A', 'B'));
    expect(tidyUndoPayload('tidy_abc')).toBe('northkeep-tidy-undo\ntidy_abc');
  });
});
