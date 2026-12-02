import fs from 'node:fs';
import path from 'node:path';
import { MEMORY_TYPES, type MemoryType } from '@northkeep/core';
import { extractText } from '@northkeep/extract';
import type { WithVault } from './shareCmd.js';

export interface CaptureCmdOptions {
  text?: string;
  due?: string;
  expires?: string;
  reviewAfter?: string;
  type?: string;
  json?: boolean;
}

function normalizeIsoFlag(raw: string | undefined, label: string, fail: (m: string) => never): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) fail(`Flag ${label} must not be empty.`);
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) fail(`Flag ${label} must be a valid ISO-8601 date or timestamp (got "${trimmed}").`);
  return trimmed;
}

/**
 * `northkeep capture [file] [--text <text>] [--due <iso>] [--expires <iso>] [--review-after <iso>]`
 * Captures raw notes or extracted local files into the unsharable `inbox` scope.
 */
export async function captureCmd(
  file: string | undefined,
  options: CaptureCmdOptions,
  withVault: WithVault,
  fail: (m: string) => never,
): Promise<void> {
  const memType = (options.type?.trim() || 'working') as MemoryType;
  if (!(MEMORY_TYPES as readonly string[]).includes(memType)) {
    fail(`Invalid memory type "${options.type}". Use one of: ${MEMORY_TYPES.join(', ')}.`);
  }
  const dueAt = normalizeIsoFlag(options.due, '--due', fail);
  const expiresAt = normalizeIsoFlag(options.expires, '--expires', fail);
  const reviewAfter = normalizeIsoFlag(options.reviewAfter, '--review-after', fail);

  let content = options.text?.trim() ?? '';
  let filename: string | undefined;

  if (file !== undefined) {
    if (!fs.existsSync(file)) fail(`Capture file not found: ${file}`);
    const bytes = fs.readFileSync(file);
    filename = path.basename(file);
    const extracted = await extractText(bytes, filename);
    const body = extracted.text.trim();
    if (!body) fail(`No extractable text found in "${filename}".`);
    content = content ? `${content}\n\n${body}` : body;
  }

  if (!content) {
    fail('Provide either a file path or --text "<capture>" to capture into inbox.');
  }

  const entry = await withVault((vault) => {
    const saved = vault.remember({
      type: memType,
      scope: 'inbox',
      content,
      source: 'cli:capture',
      ...(dueAt ? { dueAt } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      ...(reviewAfter ? { reviewAfter } : {}),
      metadata: {
        unreviewed: true,
        ...(filename ? { filename } : {}),
      },
    });
    vault.save();
    return saved;
  });

  if (options.json) {
    console.log(JSON.stringify(entry, null, 2));
    return;
  }
  console.log(`Captured to inbox (id ${entry.id.slice(0, 8)}, unreviewed).`);
}
