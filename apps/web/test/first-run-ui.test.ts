import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const html = fs.readFileSync(fileURLToPath(new URL('../static/index.html', import.meta.url)), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
const dialog = html.slice(html.indexOf('<div class="overlay" id="setupOverlay"'), html.indexOf('<!-- Connect-a-model wizard'));
const setupJs = script.slice(script.indexOf('// --- first-run setup:'), script.indexOf("$('unlockBtn').addEventListener"));

describe('first-run setup order', () => {
  it('runs welcome, password, connect, try, then the recovery key, in three numbered steps', () => {
    const order = ['setupStepWelcome', 'setupStepCreate', 'setupStepConnect', 'setupStepTry', 'setupStepBackup'];
    const at = order.map((id) => dialog.indexOf(`id="${id}"`));
    expect(at.every((i) => i > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(setupJs).toContain('const SETUP_PROGRESS = { setupStepCreate: 1, setupStepConnect: 2, setupStepTry: 2, setupStepBackup: 3 };');
  });

  it('choosing Later or Skip goes straight to the recovery key', () => {
    expect(setupJs).toContain("$('setupNoApp').addEventListener('click', () => showSetupBackup())");
    expect(setupJs).toContain("$('setupTrySkip').addEventListener('click', () => showSetupBackup())");
  });

  it('the sample is a static preview that calls no API', () => {
    const demo = dialog.slice(dialog.indexOf('id="setupStepDemo"'), dialog.indexOf('id="setupStepCreate"'));
    expect(demo).toContain('Sample');
    for (const line of setupJs.split('\n').filter((l) => /setupDemo(Btn|Start|Leave)/.test(l))) {
      expect(line).not.toContain('api(');
    }
  });

  it('keeps each step short enough to take in at a glance', () => {
    for (const id of ['setupStepWelcome', 'setupStepCreate', 'setupStepConnect', 'setupStepTry']) {
      const start = dialog.indexOf(`id="${id}"`);
      const next = dialog.indexOf('id="setupStep', start + 10);
      const words = dialog.slice(dialog.indexOf('>', start) + 1, next).replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, ' ').trim().split(/\s+/);
      expect(words.length, id).toBeLessThan(50);
    }
  });
});

describe('the recovery key step stays mandatory (ADR 0114 D2, D5)', () => {
  const backup = dialog.slice(dialog.indexOf('id="setupStepBackup"'), dialog.indexOf('id="keyPageOverlay"'));
  const panel = setupJs.slice(setupJs.indexOf('function renderKeyPanel('), setupJs.indexOf('let keyAsk = null'));

  it('says on the password step that nobody can reset it', () => {
    const create = dialog.slice(dialog.indexOf('id="setupStepCreate"'), dialog.indexOf('id="setupStepConnect"'));
    expect(create).toContain('Don’t lose it. We can’t reset it.');
  });

  it('always shows every warning, in setup and in Settings, with nothing behind a tap', () => {
    for (const line of [
      'We don’t have a copy.',
      'Anyone who finds this key can read and change the folders you share, and delete your online copy.',
      'With your password, they can read everything.',
      'It opens your memories but doesn’t hold them. Another computer also needs a copy of this file:',
    ]) expect(panel).toContain(line);
    // The softer words replace the harsher ones only on a plain "yes, it needs the password".
    expect(panel).toMatch(/if \(k\.needs_password === true\) risk\.textContent = ' Someone who finds this key can delete your online copy\. They still need your password to read it\.'; \}\)\.catch\(\(\) => \{\}\)/);
    expect(panel).not.toMatch(/details|summary/);
    expect(setupJs).toContain("renderKeyPanel($('setupKeyPanel'))");
    expect(script).toContain("else if (v === 'key') renderKeyPanel($('keyPanel'))");
  });

  it('needs the tick, not a save or a print, before Continue works', () => {
    expect(backup).toContain('I keep a copy somewhere else');
    expect(backup).toMatch(/id="setupBackupBtn" disabled/);
    expect(backup).not.toMatch(/<button[^>]*>[^<]*(skip|later)/i);
    expect(setupJs).toContain("$('setupBackupCheck').addEventListener('change', () => { $('setupBackupBtn').disabled = !$('setupBackupCheck').checked; })");
    const ask = setupJs.slice(setupJs.indexOf('async function submitKeyAsk('), setupJs.indexOf('function printKey('));
    expect(ask).not.toMatch(/setupBackup|backup-confirmed/);
    expect(setupJs).toContain("api('/api/setup/backup-confirmed', { method: 'POST', json: { confirmed: true } })");
  });

  it('reopens on the recovery key after unlock until the server records it', () => {
    expect(script).toContain("else if (status.backup_confirmed === false) { if ($('setupOverlay').hidden) { showSetup('setupStepBackup'); showSetupBackup(); } }");
  });

  it('never puts the key in an address, the clipboard or a log, and clears the printed page', () => {
    const code = setupJs.slice(setupJs.indexOf('let keyAsk = null'), setupJs.indexOf("$('keyAskOverlay').addEventListener"));
    expect(code).not.toMatch(/clipboard|copyToClipboard|console\.|localStorage|sessionStorage/);
    expect(code).toContain("location.href = 'northkeep-print:open'");
    expect(code).toContain("window.addEventListener('afterprint', clearPrintedKey)");
    expect(script).toContain("if (v !== 'key') clearPrintedKey();");
    expect(script).toContain('closeKeyAsk(); clearPrintedKey();');
  });
});

describe('first-run dialog rules', () => {
  it('renders dynamic text without innerHTML', () => {
    expect(setupJs).not.toContain('innerHTML');
  });

  it('has no em dashes in what the person reads', () => {
    expect(dialog.replace(/<!--[\s\S]*?-->/g, '')).not.toContain('—');
  });

  it('traps focus inside the dialog', () => {
    expect(dialog).toContain('aria-modal="true"');
    expect(setupJs).toContain("$('setupOverlay').addEventListener('keydown'");
    expect(setupJs).toContain("if (e.key !== 'Tab') return;");
  });
});
