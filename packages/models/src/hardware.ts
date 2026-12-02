import os from 'node:os';
import { lookupModel } from './catalog.js';

/**
 * Hardware detection + a memory-matched local-model recommendation (M9c, ADR
 * 0014). Pure and deterministic given a HardwareProfile, so the GUI/CLI can
 * say "your Mac (chip, RAM) can run <model>" before a 1-click Ollama pull.
 */

export interface HardwareProfile {
  totalRamGB: number;
  chip: string;
  arch: string;
}

/** Read this machine's memory, chip name, and CPU arch. */
export function detectHardware(): HardwareProfile {
  return {
    totalRamGB: Math.round(os.totalmem() / 1024 ** 3),
    chip: os.cpus()[0]?.model ?? 'unknown',
    arch: os.arch(),
  };
}

interface Tier {
  minRamGB: number;
  tag: string;
  sizeGB: number;
  size: string;
}

const TIERS: readonly Tier[] = [
  { minRamGB: 0, tag: 'llama3.2:3b', sizeGB: 2, size: '3B' },
  { minRamGB: 16, tag: 'qwen2.5:7b', sizeGB: 5, size: '7B' },
  { minRamGB: 32, tag: 'qwen2.5:14b', sizeGB: 9, size: '14B' },
  { minRamGB: 64, tag: 'qwen2.5:32b', sizeGB: 20, size: '32B' },
];

export function recommendLocalModel(hw: HardwareProfile = detectHardware()): {
  tag: string;
  label: string;
  sizeGB: number;
  reason: string;
} {
  const ram = hw.totalRamGB;
  let tier = TIERS[0]!;
  for (const t of TIERS) if (ram >= t.minRamGB) tier = t;

  const family = lookupModel(tier.tag)?.id ?? tier.tag.split(':')[0]!;
  const label = `${family} ${tier.size}`;

  let reason: string;
  if (ram < 8) {
    reason = `${ram} GB: runs a small ${tier.size} model (memory is tight).`;
  } else if (ram < 16) {
    reason = `${ram} GB: comfortably runs a ${tier.size} model (a safe default).`;
  } else {
    reason = `${ram} GB: comfortably runs a ${tier.size} model.`;
  }

  return { tag: tier.tag, label, sizeGB: tier.sizeGB, reason };
}
