import { describe, expect, it } from 'vitest';
import type { OllamaClient } from '@northkeep/librarian';
import {
  NER_EVAL_CORPUS,
  evaluateNer,
  evaluateRedaction,
  evaluateTier3Monotonicity,
  findBelowFloorLeaks,
  type NerEvalCase,
} from '../src/eval.js';

function makeFake(
  pick: (e: { text: string; kind: 'person' | 'org' | 'location' }) =>
    | { text: string; kind: 'person' | 'org' | 'location' }
    | null,
): OllamaClient {
  return {
    available: async () => true,
    generateJson: async (prompt: string) => {
      const entities: Array<{ text: string; kind: string }> = [];
      for (const c of NER_EVAL_CORPUS) {
        for (const e of c.entities) {
          if (!prompt.includes(e.text)) continue;
          const t = pick(e);
          if (t && prompt.includes(t.text)) entities.push(t);
        }
      }
      return JSON.stringify({ entities });
    },
    embed: async () => {
      throw new Error('unused');
    },
    pull: async () => {
      throw new Error('unused');
    },
  };
}

const SECRETS_IN_CORPUS = NER_EVAL_CORPUS.reduce((n, c) => n + (c.secrets?.length ?? 0), 0);

describe('evaluateNer (harness)', () => {
  it('scores a perfect backend at recall 1.0 with zero Tier-1 leaks', async () => {
    const report = await evaluateNer(NER_EVAL_CORPUS, makeFake((e) => e));
    expect(report.entities.recall).toBe(1);
    expect(report.spanRecall).toBe(1);
    expect(report.misses).toHaveLength(0);
    expect(report.tier1Leaks).toEqual([]);
    expect(report.tier1SecretsChecked).toBe(SECRETS_IN_CORPUS);
    expect(SECRETS_IN_CORPUS).toBeGreaterThan(0);
  });

  it('penalizes PARTIAL catches (first word only) as misses, not catches', async () => {
    const report = await evaluateNer(
      NER_EVAL_CORPUS,
      makeFake((e) => {
        const first = e.text.split(' ')[0]!;
        return first === e.text ? e : { text: first, kind: e.kind };
      }),
    );
    expect(report.entities.recall).toBeLessThan(1);
    const partialMiss = report.misses.find((m) => m.text === 'John Whitfield');
    expect(partialMiss).toBeDefined();
    expect(partialMiss?.detectedAnyKind).toBe(false);
    expect(report.byKind.location.recall).toBeGreaterThan(0);
  });

  it('penalizes WRONG-KIND detections under strict recall but not span recall', async () => {
    const report = await evaluateNer(
      NER_EVAL_CORPUS,
      makeFake((e) => ({ text: e.text, kind: e.kind === 'person' ? 'org' : 'person' })),
    );
    expect(report.spanRecall).toBe(1);
    expect(report.entities.recall).toBeLessThan(1);
    expect(report.misses.every((m) => m.detectedAnyKind)).toBe(true);
  });

  it('degrades safely with no model: recall 0, Tier-1 floor still holds', async () => {
    const report = await evaluateNer(NER_EVAL_CORPUS, null);
    expect(report.entities.caught).toBe(0);
    expect(report.entities.recall).toBe(0);
    expect(report.tier1Leaks).toEqual([]);
    expect(report.tier1SecretsChecked).toBe(SECRETS_IN_CORPUS);
  });
});

function fakeReturning(targets: Array<{ text: string; kind: 'person' | 'org' | 'location' }>): OllamaClient {
  return {
    available: async () => true,
    generateJson: async (prompt: string) => {
      const entities = targets.filter((t) => prompt.includes(t.text));
      return JSON.stringify({ entities });
    },
    embed: async () => {
      throw new Error('unused');
    },
    pull: async () => {
      throw new Error('unused');
    },
  };
}

describe('findBelowFloorLeaks (pure monotonicity detector)', () => {
  it('FLAGS a token the floor masked but the full pipeline left in plaintext', () => {
    const leaks = findBelowFloorLeaks(
      ['Ravindranathan Kumar'],
      'Please call [Person-1] about the shipment.',
      'Please call Ravindranathan [Person-1] about the shipment.',
    );
    expect(leaks).toEqual([{ expectedName: 'Ravindranathan Kumar', leakedToken: 'Ravindranathan' }]);
  });

  it('does NOT flag a token both outputs mask (full stayed at or above floor)', () => {
    expect(
      findBelowFloorLeaks(['Ravindranathan Kumar'], 'Call [Person-1].', 'Call [Person-1].'),
    ).toEqual([]);
  });

  it('does NOT flag a token the floor itself leaves in plaintext (not a below-floor regression)', () => {
    expect(
      findBelowFloorLeaks(['Zyler Quandril'], 'Meet Zyler Quandril.', 'Meet Zyler Quandril.'),
    ).toEqual([]);
  });

  it('is case-insensitive and whole-word (a substring is not a leak)', () => {
    expect(findBelowFloorLeaks(['Marcus Trent'], 'Call [Person-1].', 'Call [Person-1] in Trenton.')).toEqual([]);
    expect(
      findBelowFloorLeaks(['Marcus Trent'], 'Call [Person-1].', 'Call TRENT back.'),
    ).toEqual([{ expectedName: 'Marcus Trent', leakedToken: 'Trent' }]);
  });
});

describe('evaluateTier3Monotonicity (shipped pipeline)', () => {
  it('null client: full == floor, zero violations, equal no-leak rates', async () => {
    const report = await evaluateTier3Monotonicity(NER_EVAL_CORPUS, null);
    expect(report.violations).toEqual([]);
    expect(report.fullNoLeakRate).toBe(report.floorNoLeakRate);
    expect(report.personNames).toBeGreaterThan(0);
  });

  it('well-behaved NER ADDS masks over the floor with zero violations', async () => {
    const corpus: NerEvalCase[] = [
      { text: 'Please call Zyler Quandril about the Vermeer account.', entities: [{ text: 'Zyler Quandril', kind: 'person' }] },
    ];
    const report = await evaluateTier3Monotonicity(corpus, fakeReturning([{ text: 'Zyler Quandril', kind: 'person' }]));
    expect(report.violations).toEqual([]);
    expect(report.floorNoLeakRate).toBe(0);
    expect(report.fullNoLeakRate).toBe(1);
    expect(report.fullNoLeakRate).toBeGreaterThan(report.floorNoLeakRate);
  });

  it('MALICIOUS surname-only NER cannot regress below the floor (dict-first holds)', async () => {
    const report = await evaluateTier3Monotonicity(
      NER_EVAL_CORPUS,
      fakeReturning(
        NER_EVAL_CORPUS.flatMap((c) =>
          c.entities
            .filter((e) => e.kind === 'person')
            .map((e) => ({ text: e.text.split(' ').slice(-1)[0]!, kind: 'person' as const })),
        ),
      ),
    );
    expect(report.violations).toEqual([]);
  });
});

describe('evaluateRedaction (both measurements)', () => {
  it('carries the tier-2 diagnostic AND the tier-3 production-truth numbers', async () => {
    const report = await evaluateRedaction(NER_EVAL_CORPUS, fakeReturning(
      NER_EVAL_CORPUS.flatMap((c) => c.entities),
    ));
    expect(report.tier2Diagnostic.entities.total).toBeGreaterThan(0);
    expect(report.tier3.violations).toEqual([]);
    expect(report.tier3.fullNoLeakRate).toBeGreaterThanOrEqual(report.tier3.floorNoLeakRate);
  });

  it('reports continuous progress across both halves', async () => {
    const seen: Array<{ done: number; total: number }> = [];
    await evaluateRedaction(NER_EVAL_CORPUS, null, (done, total) => seen.push({ done, total }));
    expect(seen[seen.length - 1]).toEqual({ done: NER_EVAL_CORPUS.length * 2, total: NER_EVAL_CORPUS.length * 2 });
  });
});
