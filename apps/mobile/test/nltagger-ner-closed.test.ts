import { describe, expect, it, vi } from 'vitest';

// The package index also loads the Apple FM bridge, a native module Node
// cannot load; the client only needs the pure prompt helper.
vi.mock('@northkeep/platform-mobile/dist/local-model/index.js', async () => {
  const { extractNerText } = await import('@northkeep/platform-mobile/dist/local-model/per-kind-ner.js');
  return { extractNerText };
});

const { createNLTaggerNerClient } = await import('../src/lib/nltagger-ner');

describe('NLTagger client fails closed', () => {
  it('an unrecognised prompt shape throws instead of reporting no names', async () => {
    await expect(createNLTaggerNerClient().generateJson('Bob Henderson called about the lease.')).rejects.toThrow(
      'unexpected name-model prompt',
    );
  });

  it('an empty text still returns no entities', async () => {
    await expect(createNLTaggerNerClient().generateJson('Extract named entities.\nText:\n   ')).resolves.toBe('{"entities":[]}');
  });
});
