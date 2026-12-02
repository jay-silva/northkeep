import fs from 'node:fs';
import path from 'node:path';
import { northkeepHome, yourDevicePhrase } from '@northkeep/core';

/**
 * The model catalog (ADR 0011 decision 3): curated baseline metadata shipped
 * in-repo, overridable/extendable by the user at ~/.northkeep/catalog.json.
 * No network: a remote catalog feed is deferred to its own ADR (invariant #7).
 */

export type CostTier = 'free-local' | 'low' | 'medium' | 'high';

export interface CatalogEntry {
  /** Canonical id prefix, matched against configured model ids. */
  id: string;
  /** Extra substrings that identify this model family. */
  aliases?: string[];
  /** Tokens, approximate. */
  contextWindow?: number;
  costTier: CostTier;
  /** APPROXIMATE list price in USD per 1,000,000 INPUT tokens. */
  inputPer1M?: number;
  /** APPROXIMATE list price in USD per 1,000,000 OUTPUT tokens. */
  outputPer1M?: number;
  speedTier: 'fast' | 'medium' | 'slow';
  toolCapable?: boolean;
  /** Approx download/RAM footprint in GB for LOCAL (free-local) models. */
  sizeGB?: number;
  notes?: string;
}

export const BASELINE_CATALOG: readonly CatalogEntry[] = [
  // --- Local (Ollama) families: free, run on-device.
  { id: 'llama3.2', contextWindow: 128_000, costTier: 'free-local', inputPer1M: 0, outputPer1M: 0, speedTier: 'fast', sizeGB: 2, notes: 'Small, snappy local generalist (3B).' },
  { id: 'llama3.1', contextWindow: 128_000, costTier: 'free-local', inputPer1M: 0, outputPer1M: 0, speedTier: 'medium', toolCapable: true, sizeGB: 5 },
  { id: 'llama3.3', contextWindow: 128_000, costTier: 'free-local', inputPer1M: 0, outputPer1M: 0, speedTier: 'slow', toolCapable: true, sizeGB: 40 },
  { id: 'qwen2.5-coder', contextWindow: 128_000, costTier: 'free-local', inputPer1M: 0, outputPer1M: 0, speedTier: 'medium', toolCapable: true, sizeGB: 5, notes: 'Code-specialized Qwen.' },
  { id: 'qwen2.5', contextWindow: 128_000, costTier: 'free-local', inputPer1M: 0, outputPer1M: 0, speedTier: 'medium', toolCapable: true, sizeGB: 9 },
  { id: 'qwen3', contextWindow: 128_000, costTier: 'free-local', inputPer1M: 0, outputPer1M: 0, speedTier: 'medium', toolCapable: true, sizeGB: 9 },
  { id: 'deepseek-r1', contextWindow: 128_000, costTier: 'free-local', inputPer1M: 0, outputPer1M: 0, speedTier: 'slow', sizeGB: 5, notes: 'Deliberate chain-of-thought reasoner (distill).' },
  { id: 'mistral', contextWindow: 32_000, costTier: 'free-local', inputPer1M: 0, outputPer1M: 0, speedTier: 'fast', toolCapable: true, sizeGB: 4 },
  { id: 'gemma3', aliases: ['gemma2'], contextWindow: 128_000, costTier: 'free-local', inputPer1M: 0, outputPer1M: 0, speedTier: 'fast', sizeGB: 5 },
  { id: 'phi4', contextWindow: 16_000, costTier: 'free-local', inputPer1M: 0, outputPer1M: 0, speedTier: 'fast', sizeGB: 9 },
  // --- Anthropic (native provider).
  { id: 'claude-opus-5-5', contextWindow: 1_000_000, costTier: 'high', inputPer1M: 4, outputPer1M: 20, speedTier: 'medium', toolCapable: true, notes: 'Frontier-class; strongest all-rounder.' },
  { id: 'claude-opus', contextWindow: 1_000_000, costTier: 'high', inputPer1M: 5, outputPer1M: 25, speedTier: 'medium', toolCapable: true, notes: 'Frontier-class; strongest all-rounder.' },
  { id: 'claude-fable', contextWindow: 1_000_000, costTier: 'high', inputPer1M: 10, outputPer1M: 50, speedTier: 'slow', toolCapable: true, notes: 'Premium; demanding reasoning.' },
  { id: 'claude-sonnet-5', contextWindow: 1_000_000, costTier: 'medium', inputPer1M: 2, outputPer1M: 10, speedTier: 'medium', toolCapable: true },
  { id: 'claude-sonnet', contextWindow: 1_000_000, costTier: 'medium', inputPer1M: 3, outputPer1M: 15, speedTier: 'medium', toolCapable: true },
  { id: 'claude-haiku', contextWindow: 200_000, costTier: 'low', inputPer1M: 1, outputPer1M: 5, speedTier: 'fast', toolCapable: true },
  // --- OpenAI.
  { id: 'gpt-5', aliases: ['gpt-5.6', 'gpt-5.5'], contextWindow: 400_000, costTier: 'high', inputPer1M: 10, outputPer1M: 30, speedTier: 'medium', toolCapable: true, notes: 'Frontier OpenAI generalist.' },
  { id: 'o3', aliases: ['o4-mini', 'o1'], contextWindow: 200_000, costTier: 'high', inputPer1M: 10, outputPer1M: 40, speedTier: 'slow', toolCapable: true, notes: 'OpenAI o-series deliberate reasoner.' },
  { id: 'gpt-4o-mini', contextWindow: 128_000, costTier: 'low', inputPer1M: 0.15, outputPer1M: 0.6, speedTier: 'fast', toolCapable: true },
  { id: 'gpt-4o', contextWindow: 128_000, costTier: 'medium', inputPer1M: 2.5, outputPer1M: 10, speedTier: 'medium', toolCapable: true },
  // --- Google Gemini.
  { id: 'gemini-3-pro', contextWindow: 1_000_000, costTier: 'high', inputPer1M: 5, outputPer1M: 15, speedTier: 'medium', toolCapable: true, notes: 'Frontier Gemini.' },
  { id: 'gemini', contextWindow: 1_000_000, costTier: 'low', inputPer1M: 0.1, outputPer1M: 0.4, speedTier: 'fast', toolCapable: true, notes: 'Gemini Flash: cheap, fast, huge context.' },
  // --- xAI Grok.
  { id: 'grok-4', contextWindow: 256_000, costTier: 'high', inputPer1M: 3, outputPer1M: 15, speedTier: 'medium', toolCapable: true, notes: 'Frontier Grok.' },
  { id: 'grok', contextWindow: 131_000, costTier: 'medium', inputPer1M: 2, outputPer1M: 10, speedTier: 'medium', toolCapable: true },
  // --- DeepSeek.
  { id: 'deepseek-chat', contextWindow: 128_000, costTier: 'low', inputPer1M: 0.27, outputPer1M: 1.1, speedTier: 'medium', toolCapable: true, notes: 'Cheap, capable hosted generalist.' },
  // --- Meta Llama, HOSTED (via OpenRouter).
  { id: 'llama-4', contextWindow: 10_000_000, costTier: 'low', inputPer1M: 0.2, outputPer1M: 0.6, speedTier: 'fast', toolCapable: true, notes: 'Hosted Llama 4 (huge context).' },
  { id: 'llama-3.3', contextWindow: 128_000, costTier: 'low', inputPer1M: 0.13, outputPer1M: 0.4, speedTier: 'medium', toolCapable: true, notes: 'Hosted Llama 3.3 70B.' },
];

export const MODEL_CATALOG = BASELINE_CATALOG;

export function catalogPath(): string {
  return path.join(northkeepHome(), 'catalog.json');
}

/** Baseline + the user's override file (user entries win on equal match length). */
export function loadCatalog(): CatalogEntry[] {
  let user: CatalogEntry[] = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(catalogPath(), 'utf8')) as { models?: unknown };
    if (Array.isArray(parsed.models)) {
      user = parsed.models.filter(
        (m): m is CatalogEntry =>
          !!m &&
          typeof m === 'object' &&
          typeof (m as CatalogEntry).id === 'string',
      );
    }
  } catch {
    // No override file (the normal case) or unparseable — baseline only.
  }
  return [...user, ...BASELINE_CATALOG];
}

/**
 * Human-facing cost badge for a tier: a compact symbol plus an APPROXIMATE
 * per-1M-token price range.
 */
export function costLabel(tier: CostTier): { symbol: string; range: string } {
  switch (tier) {
    case 'free-local':
      return { symbol: 'Free', range: 'runs on ' + yourDevicePhrase(process.platform) };
    case 'low':
      return { symbol: '$', range: '~$0.15–0.60 / 1M tokens (approx)' };
    case 'medium':
      return { symbol: '$$', range: '~$1–5 / 1M tokens (approx)' };
    case 'high':
      return { symbol: '$$$', range: '~$5–15+ / 1M tokens (approx)' };
  }
}

export function lookupModel(modelId: string, catalog: CatalogEntry[] = loadCatalog()): CatalogEntry | null {
  const norm = modelId.toLowerCase();
  let best: { entry: CatalogEntry; len: number } | null = null;
  for (const entry of catalog) {
    for (const key of [entry.id, ...(entry.aliases ?? [])]) {
      const k = key.toLowerCase();
      if (norm.includes(k) && (best === null || k.length > best.len)) {
        best = { entry, len: k.length };
      }
    }
  }
  return best?.entry ?? null;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  estimated: boolean;
}

export function estimateTurnCost(
  usage: { inputTokens: number; outputTokens: number },
  entry: CatalogEntry | null,
): { usd: number; approximate: boolean } | null {
  if (!entry || entry.inputPer1M === undefined || entry.outputPer1M === undefined) return null;
  const usd =
    (usage.inputTokens / 1_000_000) * entry.inputPer1M +
    (usage.outputTokens / 1_000_000) * entry.outputPer1M;
  return { usd, approximate: true };
}

export function compareTurnCost(
  usage: { inputTokens: number; outputTokens: number },
  configuredEndpoints: ReadonlyArray<{ label: string; model: string }>,
  catalog: CatalogEntry[] = loadCatalog(),
): Array<{ label: string; model: string; usd: number }> {
  const rows: Array<{ label: string; model: string; usd: number }> = [];
  for (const ep of configuredEndpoints) {
    const cost = estimateTurnCost(usage, lookupModel(ep.model, catalog));
    if (cost === null) continue;
    rows.push({ label: ep.label, model: ep.model, usd: cost.usd });
  }
  rows.sort((a, b) => a.usd - b.usd);
  return rows;
}

export function estimateTokensFromChars(text: string): number {
  return Math.ceil(text.length / 4);
}
