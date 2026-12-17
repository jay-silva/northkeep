import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Build 45 used EAS's default image (iOS 26 SDK), so iOS 27 ran it in phone
// mode on the open iPhone Duo. Store builds must name an Xcode 27+ image.
const eas = JSON.parse(readFileSync(join(__dirname, '..', 'eas.json'), 'utf8'));

describe('production iOS build image', () => {
  it('names an Xcode 27 or newer image', () => {
    const image: unknown = eas.build?.production?.ios?.image;
    expect(typeof image).toBe('string');
    const major = Number(/xcode-(\d+)/.exec(String(image))?.[1]);
    expect(major).toBeGreaterThanOrEqual(27);
  });
});
