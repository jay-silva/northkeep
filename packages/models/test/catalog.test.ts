import { describe, expect, it } from 'vitest';
import { yourDevicePhrase } from '@northkeep/core';
import {
  BASELINE_CATALOG,
  compareTurnCost,
  costLabel,
  estimateTokensFromChars,
  estimateTurnCost,
  lookupModel,
  type CatalogEntry,
  type CostTier,
} from '../src/catalog.js';

const catalog = [...BASELINE_CATALOG];

const priced: CatalogEntry = {
  id: 'test-priced',
  costTier: 'medium',
  speedTier: 'medium',
  inputPer1M: 10,
  outputPer1M: 30,
};

describe('lookupModel', () => {
  it('matches family prefixes inside real tags', () => {
    expect(lookupModel('qwen2.5:14b', catalog)?.id).toBe('qwen2.5');
    expect(lookupModel('llama3.2:3b', catalog)?.id).toBe('llama3.2');
    expect(lookupModel('claude-opus-4-8', catalog)?.id).toBe('claude-opus');
  });

  it('longest match wins: the coder variant beats the family', () => {
    expect(lookupModel('qwen2.5-coder:7b', catalog)?.id).toBe('qwen2.5-coder');
  });

  it('unknown models are simply not catalogued', () => {
    expect(lookupModel('totally-novel-model', catalog)).toBeNull();
  });
});

describe('costLabel', () => {
  it('maps every tier to a symbol + range', () => {
    const tiers: CostTier[] = ['free-local', 'low', 'medium', 'high'];
    for (const t of tiers) {
      const l = costLabel(t);
      expect(l.symbol, t).not.toBe('');
      expect(l.range, t).not.toBe('');
    }
  });

  it('free-local reads as on-device; paid tiers escalate and are labelled approx', () => {
    expect(costLabel('free-local')).toEqual({ symbol: 'Free', range: 'runs on ' + yourDevicePhrase(process.platform) });
    expect(costLabel('low').symbol).toBe('$');
    expect(costLabel('medium').symbol).toBe('$$');
    expect(costLabel('high').symbol).toBe('$$$');
    for (const t of ['low', 'medium', 'high'] as CostTier[]) {
      expect(costLabel(t).range).toContain('approx');
    }
  });
});

describe('estimateTurnCost', () => {
  it('multiplies token counts by the per-1M prices', () => {
    const cost = estimateTurnCost({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, priced);
    expect(cost).toEqual({ usd: 40, approximate: true });
  });

  it('scales down for small turns', () => {
    const cost = estimateTurnCost({ inputTokens: 500, outputTokens: 2000 }, priced);
    expect(cost?.usd).toBeCloseTo(0.065, 10);
    expect(cost?.approximate).toBe(true);
  });

  it('prices free-local models to exactly $0', () => {
    const local = lookupModel('qwen2.5:14b', catalog);
    expect(local?.costTier).toBe('free-local');
    const cost = estimateTurnCost({ inputTokens: 5000, outputTokens: 8000 }, local);
    expect(cost).toEqual({ usd: 0, approximate: true });
  });

  it('returns null when the catalog entry is missing', () => {
    expect(estimateTurnCost({ inputTokens: 100, outputTokens: 100 }, null)).toBeNull();
  });

  it('returns null when the entry has no price (never guesses)', () => {
    const noPrice: CatalogEntry = {
      id: 'unpriced',
      costTier: 'medium',
      speedTier: 'medium',
    };
    expect(estimateTurnCost({ inputTokens: 100, outputTokens: 100 }, noPrice)).toBeNull();
  });

  it('uses the real baseline prices (claude-opus-4-8 = $5/$25)', () => {
    const opus = lookupModel('claude-opus-4-8', catalog);
    const cost = estimateTurnCost({ inputTokens: 10_000, outputTokens: 2000 }, opus);
    expect(cost?.usd).toBeCloseTo(0.1, 10);
  });
});

describe('compareTurnCost', () => {
  const endpoints = [
    { label: 'Opus', model: 'claude-opus-4-8' },
    { label: 'Grok', model: 'grok-4.5' },
    { label: 'Qwen (local)', model: 'qwen2.5:14b' },
    { label: 'Mystery', model: 'totally-unknown-model' },
  ];

  it('returns one priced row per known model, cheapest first', () => {
    const rows = compareTurnCost({ inputTokens: 10_000, outputTokens: 5000 }, endpoints, catalog);
    expect(rows.map((r) => r.label)).toEqual(['Qwen (local)', 'Grok', 'Opus']);
    expect(rows[0]?.usd).toBe(0);
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i]!.usd).toBeGreaterThanOrEqual(rows[i - 1]!.usd);
    }
  });

  it('drops models with unknown prices rather than inventing one', () => {
    const rows = compareTurnCost(
      { inputTokens: 100, outputTokens: 100 },
      [{ label: 'Mystery', model: 'totally-unknown-model' }],
      catalog,
    );
    expect(rows).toEqual([]);
  });

  it('returns an empty array for no endpoints', () => {
    expect(compareTurnCost({ inputTokens: 100, outputTokens: 100 }, [], catalog)).toEqual([]);
  });
});

describe('estimateTokensFromChars', () => {
  it('approximates ~4 chars per token, rounding up', () => {
    expect(estimateTokensFromChars('')).toBe(0);
    expect(estimateTokensFromChars('abcd')).toBe(1);
    expect(estimateTokensFromChars('abcde')).toBe(2);
    expect(estimateTokensFromChars('a'.repeat(400))).toBe(100);
  });
});
