import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite, backupOnce } from './fs-safe.js';
import { FOUND_FIRST_INSTRUCTION, MILESTONE_INSTRUCTION, PROJECT_BOOTSTRAP_INSTRUCTION, PROJECT_STANDING_INSTRUCTION } from './project-recipe.js';

/**
 * M16 contract installer (ADR 0042). Writes the standing project instruction
 * into the host files Claude Code, Codex, and Cursor actually read. Tests MUST
 * pass path overrides; this module's defaults point at the real home paths
 * and must never be used against Jay's machine from a test.
 */

export type ContractTarget = 'claude' | 'codex' | 'cursor-project';

/** stale: an earlier NorthKeep release. edited: the user changed the contract, so nothing offers to replace it. */
export type ContractStatusKind = 'installed' | 'stale' | 'edited' | 'absent' | 'blocked';

export interface ContractOpts {
  /** File-path override for a single-target call. */
  path?: string;
  /** Claude file override when installing more than one target. */
  claudePath?: string;
  /** Claude: rules-directory override (`NORTHKEEP_CLAUDE_RULES_DIR`). */
  claudeRulesDir?: string;
  /** Codex file override when installing more than one target. */
  codexPath?: string;
  /** Codex home (existence gate + override sibling). */
  codexHome?: string;
  /** Cursor: project directory. Required for cursor-project. */
  projectDir?: string;
}

export interface ContractStatusResult {
  target: ContractTarget;
  status: ContractStatusKind;
  path: string;
  message?: string;
}

/** What an install overwrote. Absent when there was no earlier contract. */
export type ReplacedContract = 'current' | 'earlier-release' | 'edited';

export interface InstallResult {
  target: ContractTarget;
  path: string;
  replaced?: ReplacedContract;
  skipped?: boolean;
  skipReason?: string;
  warning?: string;
  backupPath?: string;
}

export interface UninstallResult {
  target: ContractTarget;
  path: string;
  action: 'deleted' | 'moved-aside' | 'absent' | 'block-removed' | 'refused';
  backupPath?: string;
  message?: string;
}

/** P6, pinned verbatim in ADR 0042. */
export const CONTRACT_GRACEFUL_DEGRADATION =
  'If the NorthKeep project tools are unavailable, disabled, or a call returns a scope or permission error, mention it once and continue without them; never retry in a loop and never block the session on it.';

/**
 * Canonical contract. Composed from PROJECT_STANDING_INSTRUCTION plus the
 * anti-spam, no-false-pass, no-secrets, when-to-create, milestone (ADR 0065) and P6 lines, then the
 * bootstrap recipe as a second paragraph (ADR 0052 Decision 5).
 * No em dashes.
 */
export const CONTRACT_TEXT =
  PROJECT_STANDING_INSTRUCTION +
  ' Only do this when the user names a project or the work clearly belongs to one. ' +
  'If you are unsure whether the work is a tracked project, call project_list once and match; if nothing matches, do nothing. ' +
  'Do not claim a project was updated unless the project_wrap, project_checkpoint, or project_update call succeeded. ' +
  'Never write secrets, credentials, PHI, or personal identifying information into a project document. ' +
  'Create a project with project_create only when the user asks for one; never create one to hold notes that belong in an existing project or in a memory. ' +
  FOUND_FIRST_INSTRUCTION + ' ' +
  MILESTONE_INSTRUCTION + ' ' +
  CONTRACT_GRACEFUL_DEGRADATION +
  '\n\n' +
  PROJECT_BOOTSTRAP_INSTRUCTION;

export const CLAUDE_CONTRACT_FILENAME = 'northkeep-projects.md';
export const CURSOR_CONTRACT_FILENAME = 'northkeep.mdc';
export const OWNERSHIP_MARKER = '<!-- northkeep-contract -->';
export const OWNERSHIP_MARKER_END = '<!-- /northkeep-contract -->';

const BEGIN_LINE = /^<!-- northkeep-contract -->\r?$/;
const END_LINE = /^<!-- \/northkeep-contract -->\r?$/;

const CODEX_SKIP_MESSAGE =
  'Codex not detected, skipped; run northkeep contract install codex to force.';

const CODEX_OVERRIDE_WARNING =
  'AGENTS.override.md is present, so Codex uses that file instead of AGENTS.md. ' +
  'The contract was written to AGENTS.md but will not take effect until the override is removed.';

const CURSOR_GIT_NOTE =
  'This Cursor rule file may be committed with the repo. Collaborators will see it and do not have NorthKeep. ' +
  'To keep it personal, add .cursor/rules/northkeep.mdc to .git/info/exclude. NorthKeep never edits .gitignore.';

export function cursorGitVisibilityNote(): string {
  return CURSOR_GIT_NOTE;
}

function withOneTrailingNewline(text: string): string {
  return text.replace(/\n+$/, '') + '\n';
}

function stripBom(text: string): { bom: string; rest: string } {
  if (text.startsWith('\uFEFF')) return { bom: '\uFEFF', rest: text.slice(1) };
  return { bom: '', rest: text };
}

function hasOwnershipMarker(text: string): boolean {
  return text.split('\n').some((line) => BEGIN_LINE.test(line));
}

// SHA-256 of the Claude file, Cursor rule, and Codex block interior renders from v0.19.0 to v0.21.0, v0.22.0, v0.22.1, the text before ADR 0065, the text before the bootstrap size fix, and the current text; append on every text change.
export const RELEASED_CONTRACT_RENDER_SHA256: ReadonlySet<string> = new Set([
  '38621a9338f127cd5a45ae3746f6d476eabdb85f906ecce7dfed826c85140788',
  '2f876e48527210118f7b004f21241dccc426b5464b9e415b07921b84028381f5',
  '66e5610e2dc30aec9adec15ac6ac2f952cd6b6398eae4093db95b34ad098c303',
  'd669d01bea0f3963b7c1f991089fdfab78b9e90716bb9e7dbcf3a966472df092',
  '8600f641fdbf381baec55107b95828d0942b174996d325d6f47c9c4ec5812c86',
  'df1fab5c6c2f95fd983ceb4618cc21461dfac60c2084f468a0ba10757686218b',
  '1588b4c4e1c2b6d4978c4a7053b4b81cd2f8a1056f88161e6f14ea63cca8c0c1',
  '650f5383b5f133da0029aaf655afef120ce81e7a0e53074b9d7453233f3f450a',
  '175cfa3017060b35ab52da8071f5fae00c785614834e1cdf369d09d48cef3279',
  '90bdfaebee36e732bfdd1c25846cf282e8ff3ef295ace463f897ef265ff19138',
  'd8a57f08ff3a2ff9d5534c0799c7b9bf586c5eaccb52ff2c24519db90122380e',
  'cd2739f54788421edf228a5657b5ae46bb2d5811c2bd89b4bb491103a51e1df2',
  '6313037fc39e7fbac0e63e0155ebf029a450945cf6cbf3b2c2f24168527f9ca0',
  '809767aa277f7d66d55ece9f331e354f12ad3f2362d5cb41f94b674a36db9bc2',
  '7f0aff57a090925604db53ed895af3cf384f9a9b0176ff398180c1cff7f1da01',
  '1b3454186fef3be82af0fc05b69cc62ad9eb98b1ea5c02cfe0c1760a40c8538e',
  '64268b0d148f475729233fc2ead4e71ef9f070266d877fc7f45835c2003bc1d1',
  'e0eaa0961cd1195184f4e1de03b11ff099a18e57c7367c8dd00062cbe71c4d0a',
  'e70a6c3f81023e5238a4895416f2bd3e0588947acdf2c5571d2c1c77bfe1ce1b',
  '0a0d6263954b3194a1150cfceb7be79dcc01adde5d338d4a537b9e449e41ab07',
  '0cff6d32b1201a214a38f4b315f49dcba1e259059c9e87c0bc3d24818516d660',
  // ADR 0084 D1: the lookup and save instruction joins the contract.
  'c47a2d2a0e58c13e3da8b24b4d6061a09ec51453700af526f7cb397fcaf322c5',
  '56b4187493d51cf5eb847ff432ae6cdaf2839f35c437a8fcbc61f7171c1e74e6',
  '3ca8b5982763d2e33f150fd2ae8b48fea14246e5ef1a406cb8be4a021b13c692',
  // ADR 0084 D1 reworded 2026-11-23: look in NorthKeep first, even when the app's own notes seem to answer.
  '1d2690702411562d92c8062f9876e131d5a4d2469263791f06f787884b3b2c58',
  '015824c70808891ab9729d987e6f2ce01c5c6b7223131dbe89b7633f543c08fb',
  '061f7639d9fb61d16fe8bb980849cc7b8794a1e9930ad5524abafc9f23eef747',
  // ADR 0089: an agent may report a pass after running the test itself, with evidence.
  '639c7a6f933cca0480882364c819d88ff07b0905bbad6d15700966bf9823a9d0',
  'e3fc82603cb21967d047831eba9ac7de20ef91bf51573acf3a61b16e966aac0f',
  '9226f0fa596affe0743a5da8deaa4ce77623db5c99ec1876da5d5cea57d0ccfe',
  // ADR 0101: FOUND_FIRST_INSTRUCTION calls brain_brief first, then page_get / project_get / memory_retrieve.
  '30be096dd1619c5955e0c912b9e5e849e07cf1fa4cfc066e24fcef822d784e89',
  '7a19b1c09e2265921aef7149ce851782cf641c7635e5111870c93fd5005a6481',
  '4924dcb9e39ffc3ed597eabc1a43cbc339f61bd5550dbd9bffa015192961f5f6',
]);

function classifyReplaced(existing: string, rendered: string): ReplacedContract {
  const normalized = withOneTrailingNewline(existing);
  if (normalized === withOneTrailingNewline(rendered)) return 'current';
  const digest = createHash('sha256').update(normalized, 'utf8').digest('hex');
  return RELEASED_CONTRACT_RENDER_SHA256.has(digest) ? 'earlier-release' : 'edited';
}

function statusFromReplaced(replaced: ReplacedContract): ContractStatusKind {
  switch (replaced) {
    case 'current':
      return 'installed';
    case 'earlier-release':
      return 'stale';
    case 'edited':
      return 'edited';
    default: {
      const _exhaustive: never = replaced;
      throw new Error(`Unhandled replaced kind: ${String(_exhaustive)}`);
    }
  }
}

/** Exact bytes install writes and status compares (P4). */
export function renderContract(target: ContractTarget): string {
  switch (target) {
    case 'claude':
      return withOneTrailingNewline(`${OWNERSHIP_MARKER}\n${CONTRACT_TEXT}`);
    case 'codex':
      return withOneTrailingNewline(
        `${OWNERSHIP_MARKER}\n${CONTRACT_TEXT}\n${OWNERSHIP_MARKER_END}`,
      );
    case 'cursor-project':
      return withOneTrailingNewline(
        `---\nalwaysApply: true\n---\n${OWNERSHIP_MARKER}\n${CONTRACT_TEXT}`,
      );
    default: {
      const _exhaustive: never = target;
      throw new Error(`Unhandled Contract target: ${String(_exhaustive)}`);
    }
  }
}

export function claudeRulesPath(override?: string, rulesDirOverride?: string): string {
  if (override) return override;
  const dir = rulesDirOverride ?? process.env.NORTHKEEP_CLAUDE_RULES_DIR;
  if (dir) return path.join(dir, CLAUDE_CONTRACT_FILENAME);
  return path.join(os.homedir(), '.claude', 'rules', CLAUDE_CONTRACT_FILENAME);
}

export function codexHomePath(override?: string): string {
  if (override) return override;
  if (process.env.CODEX_HOME) return process.env.CODEX_HOME;
  return path.join(os.homedir(), '.codex');
}

export function codexAgentsPath(override?: string, homeOverride?: string): string {
  if (override) return override;
  const fromEnv = process.env.NORTHKEEP_CODEX_AGENTS;
  if (fromEnv) return fromEnv;
  return path.join(codexHomePath(homeOverride), 'AGENTS.md');
}

export function isCodexDetected(homeOverride?: string): boolean {
  return fs.existsSync(codexHomePath(homeOverride));
}

export function codexOverridePath(agentsFile: string): string {
  return path.join(path.dirname(agentsFile), 'AGENTS.override.md');
}

function resolveCursorProjectDir(projectDir: string): string {
  if (!fs.existsSync(projectDir)) {
    throw new Error(`Refusing to install: ${projectDir} does not exist or is not a directory.`);
  }
  const resolved = fs.realpathSync(projectDir);
  const st = fs.statSync(resolved);
  if (!st.isDirectory()) {
    throw new Error(`Refusing to install: ${resolved} is not a directory.`);
  }
  const root = path.parse(resolved).root;
  if (resolved === root || resolved === path.sep) {
    throw new Error('Refusing to install a Cursor contract at the filesystem root.');
  }
  let home: string;
  try {
    home = fs.realpathSync(os.homedir());
  } catch {
    home = path.resolve(os.homedir());
  }
  if (resolved === home) {
    throw new Error('Refusing to install a Cursor contract in the home directory.');
  }
  if (home === resolved || home.startsWith(resolved + path.sep)) {
    throw new Error('Refusing to install a Cursor contract in an ancestor of the home directory.');
  }
  return resolved;
}

export function cursorRulePath(projectDir: string): string {
  return path.join(resolveCursorProjectDir(projectDir), '.cursor', 'rules', CURSOR_CONTRACT_FILENAME);
}

function targetFile(target: ContractTarget, opts: ContractOpts = {}): string {
  switch (target) {
    case 'claude':
      return claudeRulesPath(opts.path ?? opts.claudePath, opts.claudeRulesDir);
    case 'codex':
      return codexAgentsPath(opts.path ?? opts.codexPath, opts.codexHome);
    case 'cursor-project':
      if (!opts.projectDir) {
        throw new Error('Cursor contract install requires --project <dir>.');
      }
      return cursorRulePath(opts.projectDir);
    default: {
      const _exhaustive: never = target;
      throw new Error(`Unhandled Contract target: ${String(_exhaustive)}`);
    }
  }
}

function foreignFileRefusal(file: string): Error {
  return new Error(
    `Refusing to modify ${file}: it exists and is not a NorthKeep contract file. ` +
      `Move or rename it, then reinstall.`,
  );
}

function findOrWriteBackup(file: string, contents: string): string {
  for (let n = 1; ; n++) {
    const bak = n === 1 ? `${file}.northkeep-bak` : `${file}.northkeep-bak-${n}`;
    try {
      fs.writeFileSync(bak, contents, { mode: 0o600, flag: 'wx' });
      return bak;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (fs.readFileSync(bak, 'utf8') === contents) return bak;
    }
  }
}

function installOwnedFile(target: 'claude' | 'cursor-project', file: string): InstallResult {
  const rendered = renderContract(target);
  if (!fs.existsSync(file)) {
    atomicWrite(file, rendered);
    return { target, path: file };
  }
  const existing = fs.readFileSync(file, 'utf8');
  if (!hasOwnershipMarker(existing)) throw foreignFileRefusal(file);
  const replaced = classifyReplaced(existing, rendered);
  const backupPath = replaced === 'edited' ? findOrWriteBackup(file, existing) : undefined;
  atomicWrite(file, rendered);
  if (!backupPath) return { target, path: file, replaced };
  return {
    target,
    path: file,
    replaced,
    backupPath,
    warning: `The file differed from this contract, so the previous copy was kept at ${path.basename(backupPath)}.`,
  };
}

function uninstallOwnedFile(
  target: 'claude' | 'cursor-project',
  file: string,
): UninstallResult {
  if (!fs.existsSync(file)) return { target, path: file, action: 'absent' };
  const existing = fs.readFileSync(file, 'utf8');
  if (classifyReplaced(existing, renderContract(target)) !== 'edited') {
    fs.rmSync(file);
    return { target, path: file, action: 'deleted' };
  }
  if (hasOwnershipMarker(existing)) {
    const bak = findOrWriteBackup(file, existing);
    fs.rmSync(file);
    return {
      target,
      path: file,
      action: 'moved-aside',
      backupPath: bak,
      message: `The file was edited, so it was moved to ${path.basename(bak)} instead of deleted.`,
    };
  }
  return {
    target,
    path: file,
    action: 'refused',
    message: `Refusing to remove ${file}: it is not a NorthKeep contract file.`,
  };
}

function statusOwnedFile(
  target: 'claude' | 'cursor-project',
  file: string,
): ContractStatusResult {
  if (!fs.existsSync(file)) return { target, path: file, status: 'absent' };
  const existing = fs.readFileSync(file, 'utf8');
  if (!hasOwnershipMarker(existing)) {
    return {
      target,
      path: file,
      status: 'blocked',
      message: 'A file exists at this path without a NorthKeep ownership marker.',
    };
  }
  return { target, path: file, status: statusFromReplaced(classifyReplaced(existing, renderContract(target))) };
}

interface MarkerHit {
  start: number;
  end: number;
}

function scanMarkers(text: string): { begins: MarkerHit[]; ends: MarkerHit[] } {
  const begins: MarkerHit[] = [];
  const ends: MarkerHit[] = [];
  let pos = 0;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const hasNl = i < lines.length - 1;
    const spanEnd = pos + line.length + (hasNl ? 1 : 0);
    if (BEGIN_LINE.test(line)) begins.push({ start: pos, end: spanEnd });
    if (END_LINE.test(line)) ends.push({ start: pos, end: spanEnd });
    pos = spanEnd;
  }
  return { begins, ends };
}

function malformedMarkersRefusal(file: string): Error {
  return new Error(
    `Refusing to modify ${file}: NorthKeep's contract markers are duplicated or unpaired. ` +
      `Fix or remove them, then reinstall.`,
  );
}

function classifyCodexMarkers(
  file: string,
  rest: string,
): { kind: 'none' } | { kind: 'pair'; begin: MarkerHit; end: MarkerHit } {
  const { begins, ends } = scanMarkers(rest);
  if (begins.length === 0 && ends.length === 0) return { kind: 'none' };
  if (begins.length === 1 && ends.length === 1 && begins[0]!.start < ends[0]!.start) {
    return { kind: 'pair', begin: begins[0]!, end: ends[0]! };
  }
  throw malformedMarkersRefusal(file);
}

function installCodex(file: string): InstallResult {
  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const { bom, rest } = stripBom(raw);
  const markers = classifyCodexMarkers(file, rest);
  let next: string;
  let replaced: ReplacedContract | undefined;
  if (markers.kind === 'none') {
    if (rest.trim() === '') {
      next = renderContract('codex');
    } else {
      const base = rest.replace(/\s*$/, '');
      next = `${base}\n\n${renderContract('codex')}`;
    }
  } else {
    const interior = withOneTrailingNewline(CONTRACT_TEXT);
    replaced = classifyReplaced(rest.slice(markers.begin.end, markers.end.start), interior);
    next = rest.slice(0, markers.begin.end) + interior + rest.slice(markers.end.start);
  }
  const ours = replaced === 'current' || replaced === 'earlier-release';
  if (fs.existsSync(file) && !ours) backupOnce(file);
  atomicWrite(file, bom + next);
  const result: InstallResult = { target: 'codex', path: file };
  if (replaced) result.replaced = replaced;
  if (fs.existsSync(codexOverridePath(file))) {
    result.warning = CODEX_OVERRIDE_WARNING;
  }
  return result;
}

function uninstallCodex(file: string): UninstallResult {
  if (!fs.existsSync(file)) return { target: 'codex', path: file, action: 'absent' };
  const raw = fs.readFileSync(file, 'utf8');
  const { bom, rest } = stripBom(raw);
  const markers = classifyCodexMarkers(file, rest);
  if (markers.kind === 'none') return { target: 'codex', path: file, action: 'absent' };
  backupOnce(file);
  let before = rest.slice(0, markers.begin.start);
  let after = rest.slice(markers.end.end);
  before = before.replace(/[ \t]*\r?\n?[ \t]*$/, '');
  after = after.replace(/^\r?\n/, '');
  const rebuilt = before === '' && after === '' ? '' : withOneTrailingNewline(before + (before && after ? '\n' : '') + after);
  atomicWrite(file, bom + rebuilt);
  return { target: 'codex', path: file, action: 'block-removed' };
}

function statusCodex(file: string): ContractStatusResult {
  const override = fs.existsSync(codexOverridePath(file));
  if (!fs.existsSync(file)) {
    return {
      target: 'codex',
      path: file,
      status: override ? 'blocked' : 'absent',
      message: override ? CODEX_OVERRIDE_WARNING : undefined,
    };
  }
  const raw = fs.readFileSync(file, 'utf8');
  const { rest } = stripBom(raw);
  let markers: ReturnType<typeof classifyCodexMarkers>;
  try {
    markers = classifyCodexMarkers(file, rest);
  } catch {
    return {
      target: 'codex',
      path: file,
      status: 'blocked',
      message: 'NorthKeep contract markers are duplicated or unpaired.',
    };
  }
  if (markers.kind === 'none') {
    return {
      target: 'codex',
      path: file,
      status: override ? 'blocked' : 'absent',
      message: override ? CODEX_OVERRIDE_WARNING : undefined,
    };
  }
  if (override) {
    return { target: 'codex', path: file, status: 'blocked', message: CODEX_OVERRIDE_WARNING };
  }
  const interior = rest.slice(markers.begin.end, markers.end.start);
  return { target: 'codex', path: file, status: statusFromReplaced(classifyReplaced(interior, CONTRACT_TEXT)) };
}

export function installContract(target: ContractTarget, opts: ContractOpts = {}): InstallResult {
  switch (target) {
    case 'claude':
      return installOwnedFile('claude', targetFile('claude', opts));
    case 'codex':
      return installCodex(targetFile('codex', opts));
    case 'cursor-project': {
      if (!opts.projectDir) {
        throw new Error('Cursor contract install requires --project <dir>.');
      }
      const resolved = resolveCursorProjectDir(opts.projectDir);
      const file = path.join(resolved, '.cursor', 'rules', CURSOR_CONTRACT_FILENAME);
      const result = installOwnedFile('cursor-project', file);
      if (!fs.existsSync(path.join(resolved, '.git'))) {
        result.warning =
          (result.warning ? `${result.warning} ` : '') +
          'No .git directory here. Cursor still accepts the rule; it will not be version-controlled.';
      }
      return result;
    }
    default: {
      const _exhaustive: never = target;
      throw new Error(`Unhandled Contract target: ${String(_exhaustive)}`);
    }
  }
}

export function installAll(opts: ContractOpts = {}): InstallResult[] {
  const results: InstallResult[] = [installContract('claude', opts)];
  if (isCodexDetected(opts.codexHome)) {
    results.push(installContract('codex', opts));
  } else {
    results.push({
      target: 'codex',
      path: codexAgentsPath(opts.path ?? opts.codexPath, opts.codexHome),
      skipped: true,
      skipReason: CODEX_SKIP_MESSAGE,
    });
  }
  return results;
}

export function uninstallContract(target: ContractTarget, opts: ContractOpts = {}): UninstallResult {
  switch (target) {
    case 'claude':
      return uninstallOwnedFile('claude', targetFile('claude', opts));
    case 'codex':
      return uninstallCodex(targetFile('codex', opts));
    case 'cursor-project':
      return uninstallOwnedFile('cursor-project', targetFile('cursor-project', opts));
    default: {
      const _exhaustive: never = target;
      throw new Error(`Unhandled Contract target: ${String(_exhaustive)}`);
    }
  }
}

export function contractStatus(target: ContractTarget, opts: ContractOpts = {}): ContractStatusResult {
  switch (target) {
    case 'claude':
      return statusOwnedFile('claude', targetFile('claude', opts));
    case 'codex':
      return statusCodex(targetFile('codex', opts));
    case 'cursor-project':
      return statusOwnedFile('cursor-project', targetFile('cursor-project', opts));
    default: {
      const _exhaustive: never = target;
      throw new Error(`Unhandled Contract target: ${String(_exhaustive)}`);
    }
  }
}

export function contractStatusAll(opts: ContractOpts = {}): ContractStatusResult[] {
  const results: ContractStatusResult[] = [
    contractStatus('claude', opts),
    contractStatus('codex', opts),
  ];
  if (opts.projectDir) {
    results.push(contractStatus('cursor-project', opts));
  }
  return results;
}
