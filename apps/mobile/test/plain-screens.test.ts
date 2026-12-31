import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LAPSED_UNSHARE_HINT, UNSHARE_FAILED_MESSAGE, UNSHARE_LOCAL_SAVE_FAILED_MESSAGE } from '@northkeep/sync';
import { folderLabels } from '../src/lib/memory-view.js';
import { plainWords } from '../src/lib/plain-words.js';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'app');
const words = (file: string) => {
  const source = fs.readFileSync(path.join(app, file), 'utf8');
  return [source, source.replace(/<[^>]+>/g, ' ')].map((t) => t.replace(/\s+/g, ' ')).join('\n');
};

describe('the lines that protect people stay on the iPhone screens (ADR 0114 D2 and D4)', () => {
  it.each([
    ['create-vault.tsx', ['Don’t lose it. We can’t reset it.']],
    [
      'backup-secret.tsx',
      [
        'We don’t have a copy.',
        'Anyone who finds this key can read and change the folders you share, and delete your online copy. With your password, they can read everything.',
        'Someone who finds this key can delete your online copy. They still need your password to read it.',
        'onlineKey.needsPassword().then((yes) => active && setNeedsPassword(yes), () => active && setNeedsPassword(false))',
        'It opens your memories but doesn’t hold them.',
        'the file vault.nkv',
        'We clear it from this phone’s clipboard after about a minute.',
      ],
    ],
    [
      'sharing/scopes.tsx',
      [
        'They see only what you turn on, and any project they start.',
        'Your web apps can read everything in it, now and later.',
        'It’s copied to our server, which unlocks it briefly to answer them.',
        'This applies on all your devices. Anything an app was waiting to add here comes in too.',
        'Your web apps can read everything in the ones you tick, now and later.',
        'They’re copied to our server, which unlocks them briefly to answer your apps.',
        'We delete the copy on our server. Your memories stay on your devices.',
        'Apps may keep what they already read.',
      ],
    ],
    ['sharing/pair.tsx', ['It can’t see anything until you turn on a folder.', 'Use it only on the NorthKeep page that ${app} opens.', 'We’ll never ask for it by email, text or phone.']],
    ['safer-key.tsx', ['Your AI apps will be signed out.', 'someone may have your recovery key.', 'Have a second, separate set of memories in NorthKeep? Leave it.']],
    ['advanced.tsx', ['If they aren’t on another device too, they’re gone for good.']],
    ['delete-hosted.tsx', ['Your devices stop matching, and web apps lose access. This can’t be undone.']],
  ])('%s', (file, lines) => {
    const text = words(file);
    expect(lines.filter((line) => !text.includes(line))).toEqual([]);
  });
});

describe('the way in and out of connecting an app', () => {
  it('goes from the connect steps to the folders and straight back once one is shared', () => {
    // The page under the connect steps must not keep showing the folder as off.
    expect(words('sharing/scopes.tsx')).toMatch(/useFocusEffect\( useCallback\(\(\) => \{ void scopeStore\.load\(\)\.then\(setSharedScopes\)/);
    expect(words('sharing/pair.tsx')).toContain('onPress={() => setFinished(true)}');
    expect(words('sharing/pair.tsx')).toContain('You’re sharing ${');
    expect(words('sharing/pair.tsx')).toContain("router.push('/sharing/scopes?then=connect')");
    expect(words('sharing/scopes.tsx')).toMatch(/if \(connecting\) \{ showToast\('Shared\.'\);.*?router\.back\(\); return; \}/);
  });

  it('closes only its own page, keeps Send again after a failed retry, and never claims too much', () => {
    expect(words('sharing/scopes.tsx')).toContain('if (navigation.isFocused()) router.back();');
    expect(words('sharing/scopes.tsx')).toContain("setUnsure((was) => outcome.kind === 'kept' || (was && outcome.kind === 'failed'))");
    expect(words('advanced.tsx')).toContain("if (notice && session.status === 'locked') router.replace('/unlock');");
    expect(words('delete-hosted.tsx')).not.toContain('is gone');
  });

  it('offers sharing with people only to someone already doing it', () => {
    expect(words('apps.tsx')).toContain('const withPeople = session.listSharedBrains().length > 0;');
    expect(words('apps.tsx')).toContain('{withPeople ? <LineRow title="Shared with people"');
    expect(words('brains.tsx')).toContain('To take someone out');
    expect(words('brains.tsx')).not.toMatch(/[Ee]poch|brain_id\}<|title="(Create|Invite)/);
  });
});

describe('plain words', () => {
  it('turns engine messages into the words on screen', () => {
    for (const text of [UNSHARE_FAILED_MESSAGE, UNSHARE_LOCAL_SAVE_FAILED_MESSAGE, LAPSED_UNSHARE_HINT]) {
      expect(plainWords(text)).not.toMatch(/\bscope|unshare|connector/i);
    }
  });

  it('leaves real names alone', () => {
    expect(plainWords('project:scope-work and scope:x stay')).toBe('project:scope-work and scope:x stay');
  });

  it('shows full names when two folders would look the same', () => {
    const labels = folderLabels(['lake-house', 'lake.house', 'work', '--']);
    expect([...labels.values()]).toEqual(['Lake House (lake-house)', 'Lake House (lake.house)', 'Work', '--']);
  });
});
