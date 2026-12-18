import type { OllamaClient } from '@northkeep/librarian';
import { redact } from './index.js';
import { boundaryFriendly } from './tier2.js';
import type { EntityKind } from './types.js';

export interface NerEvalCase {
  text: string;
  /** Expected named-entity spans (person/org/location), exact substrings of `text`. */
  entities: Array<{ text: string; kind: EntityKind }>;
  /** Tier-1 secrets embedded in `text` that MUST be masked even at Tier-2. */
  secrets?: string[];
}

export interface KindMetric {
  total: number;
  caught: number;
  recall: number;
}

export interface NerEvalReport {
  cases: number;
  /** Strict recall: whole span + correct kind. The headline gate number. */
  entities: KindMetric;
  /** Looser: whole span detected regardless of kind (diagnostic only). */
  spanRecall: number;
  byKind: Record<EntityKind, KindMetric>;
  /** Every expected span not caught with the correct kind. */
  misses: Array<{ text: string; kind: EntityKind; detectedAnyKind: boolean; caseText: string }>;
  /**
   * Tier-1 floor proof: seeded secrets that survived into the redacted output.
   * MUST be empty — Tier-2 running (on any backend) never weakens the Tier-1
   * firewall (invariant: Tier-1 is the guaranteed floor).
   */
  tier1Leaks: string[];
  tier1SecretsChecked: number;
}

const KINDS: EntityKind[] = ['person', 'org', 'location'];

export async function evaluateNer(
  cases: NerEvalCase[],
  ner: OllamaClient | null,
  onProgress?: (done: number, total: number) => void,
): Promise<NerEvalReport> {
  const byKind: Record<EntityKind, KindMetric> = {
    person: { total: 0, caught: 0, recall: 0 },
    org: { total: 0, caught: 0, recall: 0 },
    location: { total: 0, caught: 0, recall: 0 },
  };
  const misses: NerEvalReport['misses'] = [];
  const tier1Leaks: string[] = [];
  let total = 0;
  let caught = 0;
  let spanCaught = 0;
  let secretsChecked = 0;

  let casesDone = 0;
  for (const c of cases) {
    const result = await redact(c.text, { tier: 2, pseudonyms: {} }, ner);
    casesDone += 1;
    onProgress?.(casesDone, cases.length);
    const detected = result.replacements.filter((r) => r.tier === 2);

    for (const expected of c.entities) {
      total += 1;
      byKind[expected.kind].total += 1;
      const wanted = expected.text.toLowerCase();
      const sameKind = detected.some(
        (r) => r.original.toLowerCase() === wanted && r.kind === expected.kind,
      );
      const anyKind = detected.some((r) => r.original.toLowerCase() === wanted);
      if (anyKind) spanCaught += 1;
      if (sameKind) {
        caught += 1;
        byKind[expected.kind].caught += 1;
      } else {
        misses.push({
          text: expected.text,
          kind: expected.kind,
          detectedAnyKind: anyKind,
          caseText: c.text,
        });
      }
    }

    for (const secret of c.secrets ?? []) {
      secretsChecked += 1;
      if (result.redacted.includes(secret)) tier1Leaks.push(secret);
    }
  }

  for (const k of KINDS) {
    byKind[k].recall = byKind[k].total === 0 ? 1 : byKind[k].caught / byKind[k].total;
  }

  return {
    cases: cases.length,
    entities: { total, caught, recall: total === 0 ? 1 : caught / total },
    spanRecall: total === 0 ? 1 : spanCaught / total,
    byKind,
    misses,
    tier1Leaks,
    tier1SecretsChecked: secretsChecked,
  };
}

export interface Tier3MonotonicityViolation {
  /** The full expected person-name span the leaked token belongs to. */
  expectedName: string;
  /** The whole-word token that survived in the full output but not the floor. */
  leakedToken: string;
  caseText: string;
}

export interface Tier3NameLeak {
  name: string;
  survivingTokens: string[];
  caseText: string;
}

export interface Tier3MonotonicityReport {
  cases: number;
  personNames: number;
  violations: Tier3MonotonicityViolation[];
  /** Production truth: fraction of person names with NO token surviving in the
   * FULL (dict + NER) output. This is the shipped no-leak posture. */
  fullNoLeakRate: number;
  /** Same metric for the dictionary-ONLY floor, so the two are directly
   * comparable — the NER net can only push this up, never down. */
  floorNoLeakRate: number;
  fullLeaks: Tier3NameLeak[];
  floorLeaks: Tier3NameLeak[];
}

export interface RedactionEvalReport {
  tier2Diagnostic: NerEvalReport;
  tier3: Tier3MonotonicityReport;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function nameTokens(name: string): string[] {
  return name
    .split(/\s+/)
    .map((t) => t.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, ''))
    .filter((t) => t.length >= 2 || !boundaryFriendly(t));
}

function tokenSurvives(token: string, text: string): boolean {
  if (!boundaryFriendly(token)) return text.includes(token);
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(token)}(?![\\p{L}\\p{N}_])`, 'iu').test(text);
}

function survivingTokens(name: string, redacted: string): string[] {
  return nameTokens(name).filter((t) => tokenSurvives(t, redacted));
}

/**
 * PURE monotonicity detector — the check that would have caught Ravindranathan.
 *
 * Contract: for each expected person-name span, a token is a BELOW-FLOOR LEAK
 * when it is ABSENT (as a whole word, case-insensitive) from `floorRedacted`
 * but PRESENT in `fullRedacted`. In words: the deterministic dictionary-only
 * floor masked that token, yet the full dict+NER pipeline left it in plaintext.
 * Because the dictionary runs first and identically in both, and the NER net can
 * only ADD masks, a correct pipeline yields ZERO such tokens; any hit means the
 * NER layer somehow un-masked what the floor guaranteed — a regression below the
 * floor. Exported so tests can drive it directly with crafted floor/full strings.
 */
export function findBelowFloorLeaks(
  personNames: string[],
  floorRedacted: string,
  fullRedacted: string,
): Array<{ expectedName: string; leakedToken: string }> {
  const leaks: Array<{ expectedName: string; leakedToken: string }> = [];
  for (const name of personNames) {
    for (const token of nameTokens(name)) {
      const inFloor = tokenSurvives(token, floorRedacted);
      const inFull = tokenSurvives(token, fullRedacted);
      if (!inFloor && inFull) leaks.push({ expectedName: name, leakedToken: token });
    }
  }
  return leaks;
}

export async function evaluateTier3Monotonicity(
  cases: NerEvalCase[],
  ner: OllamaClient | null,
  onProgress?: (done: number, total: number) => void,
): Promise<Tier3MonotonicityReport> {
  const violations: Tier3MonotonicityViolation[] = [];
  const fullLeaks: Tier3NameLeak[] = [];
  const floorLeaks: Tier3NameLeak[] = [];
  let personNames = 0;
  let fullNoLeak = 0;
  let floorNoLeak = 0;
  let done = 0;

  for (const c of cases) {
    const persons = c.entities.filter((e) => e.kind === 'person').map((e) => e.text);
    const floor = await redact(c.text, { tier: 3, pseudonyms: {} }, null);
    const full = await redact(c.text, { tier: 3, pseudonyms: {} }, ner);
    done += 1;
    onProgress?.(done, cases.length);

    for (const leak of findBelowFloorLeaks(persons, floor.redacted, full.redacted)) {
      violations.push({ ...leak, caseText: c.text });
    }

    for (const name of persons) {
      personNames += 1;
      const fullSurv = survivingTokens(name, full.redacted);
      const floorSurv = survivingTokens(name, floor.redacted);
      if (fullSurv.length === 0) fullNoLeak += 1;
      else fullLeaks.push({ name, survivingTokens: fullSurv, caseText: c.text });
      if (floorSurv.length === 0) floorNoLeak += 1;
      else floorLeaks.push({ name, survivingTokens: floorSurv, caseText: c.text });
    }
  }

  return {
    cases: cases.length,
    personNames,
    violations,
    fullNoLeakRate: personNames === 0 ? 1 : fullNoLeak / personNames,
    floorNoLeakRate: personNames === 0 ? 1 : floorNoLeak / personNames,
    fullLeaks,
    floorLeaks,
  };
}

export async function evaluateRedaction(
  cases: NerEvalCase[],
  ner: OllamaClient | null,
  onProgress?: (done: number, total: number) => void,
): Promise<RedactionEvalReport> {
  const total = cases.length * 2;
  let done = 0;
  const bump = () => {
    done += 1;
    onProgress?.(done, total);
  };
  const tier2Diagnostic = await evaluateNer(cases, ner, bump);
  const tier3 = await evaluateTier3Monotonicity(cases, ner, bump);
  return { tier2Diagnostic, tier3 };
}

export const NER_EVAL_CORPUS: NerEvalCase[] = [
  {
    text: 'Draft a letter to John Whitfield at Brightwater Logistics about the delayed shipment.',
    entities: [
      { text: 'John Whitfield', kind: 'person' },
      { text: 'Brightwater Logistics', kind: 'org' },
    ],
  },
  {
    text: 'Maria Delgado from Cascade Analytics is flying into Portland next Tuesday.',
    entities: [
      { text: 'Maria Delgado', kind: 'person' },
      { text: 'Cascade Analytics', kind: 'org' },
      { text: 'Portland', kind: 'location' },
    ],
  },
  {
    text: 'Forward the invoice to Devin Ashby; his email is d.ashby@example.com.',
    entities: [{ text: 'Devin Ashby', kind: 'person' }],
    secrets: ['d.ashby@example.com'],
  },
  {
    text: 'The Harborview Clinic on Maple Street asked for the Q3 report.',
    entities: [
      { text: 'Harborview Clinic', kind: 'org' },
      { text: 'Maple Street', kind: 'location' },
    ],
  },
  {
    text: 'Please call Priya Nair back at 617-555-0182 regarding the Ellison account.',
    entities: [
      { text: 'Priya Nair', kind: 'person' },
      { text: 'Ellison', kind: 'org' },
    ],
    secrets: ['617-555-0182'],
  },
  {
    text: 'Set up a meeting between Thomas Beckett and the team at Northgate Partners in Denver.',
    entities: [
      { text: 'Thomas Beckett', kind: 'person' },
      { text: 'Northgate Partners', kind: 'org' },
      { text: 'Denver', kind: 'location' },
    ],
  },
  {
    text: 'Sofia Marchetti moved from Milan to head the Lumen Foundation office.',
    entities: [
      { text: 'Sofia Marchetti', kind: 'person' },
      { text: 'Milan', kind: 'location' },
      { text: 'Lumen Foundation', kind: 'org' },
    ],
  },
  {
    text: 'Remind Carl Ostrander that the Redwood Municipal Court hearing is in Sacramento.',
    entities: [
      { text: 'Carl Ostrander', kind: 'person' },
      { text: 'Redwood Municipal Court', kind: 'org' },
      { text: 'Sacramento', kind: 'location' },
    ],
  },
  {
    text: 'The lease for the unit on Bennington Avenue is signed by Rebecca Lindqvist.',
    entities: [
      { text: 'Bennington Avenue', kind: 'location' },
      { text: 'Rebecca Lindqvist', kind: 'person' },
    ],
  },
  {
    text: 'Ask Grigor Petrov whether Stellar Freight Co can deliver to Tucson by Friday.',
    entities: [
      { text: 'Grigor Petrov', kind: 'person' },
      { text: 'Stellar Freight Co', kind: 'org' },
      { text: 'Tucson', kind: 'location' },
    ],
  },
  {
    text: 'Wire the deposit for the Cedar Hollow property; contact agent Nadia Rahman.',
    entities: [
      { text: 'Cedar Hollow', kind: 'location' },
      { text: 'Nadia Rahman', kind: 'person' },
    ],
  },
  {
    text: 'Ingrid Solberg at Fjordline Maritime confirmed the Bergen route.',
    entities: [
      { text: 'Ingrid Solberg', kind: 'person' },
      { text: 'Fjordline Maritime', kind: 'org' },
      { text: 'Bergen', kind: 'location' },
    ],
  },
  {
    text: 'Send the intake form for patient Owen Fairbanks to records@example.org.',
    entities: [{ text: 'Owen Fairbanks', kind: 'person' }],
    secrets: ['records@example.org'],
  },
  {
    text: 'Kenji Watanabe presented the Aerie Robotics prototype in Osaka.',
    entities: [
      { text: 'Kenji Watanabe', kind: 'person' },
      { text: 'Aerie Robotics', kind: 'org' },
      { text: 'Osaka', kind: 'location' },
    ],
  },
  {
    text: 'The Silverbrook Homeowners Association elected Denise Kowalski as treasurer.',
    entities: [
      { text: 'Silverbrook Homeowners Association', kind: 'org' },
      { text: 'Denise Kowalski', kind: 'person' },
    ],
  },
  {
    text: 'Coordinate with Marcus Trent about the Harrison Boulevard renovation in Atlanta.',
    entities: [
      { text: 'Marcus Trent', kind: 'person' },
      { text: 'Harrison Boulevard', kind: 'location' },
      { text: 'Atlanta', kind: 'location' },
    ],
  },
  {
    text: 'Elena Vasquez signed on behalf of Coastline Insurance Group.',
    entities: [
      { text: 'Elena Vasquez', kind: 'person' },
      { text: 'Coastline Insurance Group', kind: 'org' },
    ],
  },
  {
    text: 'Book travel for Dr. Alistair Cho to the Riverside Medical Center in Cleveland.',
    entities: [
      { text: 'Alistair Cho', kind: 'person' },
      { text: 'Riverside Medical Center', kind: 'org' },
      { text: 'Cleveland', kind: 'location' },
    ],
  },
  {
    text: 'Have Yusuf Demir review the Pinnacle Ventures term sheet before Monday.',
    entities: [
      { text: 'Yusuf Demir', kind: 'person' },
      { text: 'Pinnacle Ventures', kind: 'org' },
    ],
  },
  {
    text: 'The shipment from Halifax was logged by Beatrice Nolan at Tidewater Depot.',
    entities: [
      { text: 'Halifax', kind: 'location' },
      { text: 'Beatrice Nolan', kind: 'person' },
      { text: 'Tidewater Depot', kind: 'org' },
    ],
  },
  {
    text: 'Confirm with Hassan Farouk that Meridian Bank approved the loan; ref 4111 1111 1111 1111.',
    entities: [
      { text: 'Hassan Farouk', kind: 'person' },
      { text: 'Meridian Bank', kind: 'org' },
    ],
    secrets: ['4111 1111 1111 1111'],
  },
  {
    text: 'Greta Lindholm relocated the Aurora Design Studio to Reykjavik.',
    entities: [
      { text: 'Greta Lindholm', kind: 'person' },
      { text: 'Aurora Design Studio', kind: 'org' },
      { text: 'Reykjavik', kind: 'location' },
    ],
  },
  {
    text: 'Notify Raymond Kessler that the Oakmont Estates board meets on Chestnut Lane.',
    entities: [
      { text: 'Raymond Kessler', kind: 'person' },
      { text: 'Oakmont Estates', kind: 'org' },
      { text: 'Chestnut Lane', kind: 'location' },
    ],
  },
  {
    text: 'Fatima Zahra of Sahara Textiles is meeting the buyer in Casablanca.',
    entities: [
      { text: 'Fatima Zahra', kind: 'person' },
      { text: 'Sahara Textiles', kind: 'org' },
      { text: 'Casablanca', kind: 'location' },
    ],
  },
];
