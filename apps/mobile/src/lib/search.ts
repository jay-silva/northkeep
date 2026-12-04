/**
 * Keyword filter for the memories screen: browse + search reuse Vault.list()
 * (M6-1 scope). Pure TypeScript, no React Native imports, unit-tested under
 * Node (apps/mobile/test/search.test.ts).
 *
 * Tokenization mirrors packages/core/src/vault.ts tokenize(): lowercase, NFC,
 * alphanumeric runs of 2+ characters. The filter is an AND over query terms
 * matched as prefixes against content/scope/type tokens, so typing narrows
 * results the way the web GUI's search box feels. Scored retrieval
 * (Vault.retrieve) stays reserved for Converse context in M6-3.
 */

/** The minimal shape the filter needs; MemoryEntry satisfies it. */
export interface SearchableEntry {
  content: string;
  scope: string;
  type: string;
}

function tokenize(text: string): string[] {
  const terms: string[] = [];
  for (const match of text.toLowerCase().normalize('NFC').matchAll(/[a-z0-9]{2,}/g)) {
    terms.push(match[0]);
  }
  return terms;
}

/**
 * Returns the entries matching `scopeFilter` (if given) and every query term
 * (prefix match against any token of content, scope, or type), preserving input
 * order. An empty or token-less query returns all scope-filtered entries.
 */
export function filterMemories<T extends SearchableEntry>(
  entries: readonly T[],
  query: string,
  scopeFilter?: string | null,
): T[] {
  const scope = scopeFilter?.trim();
  const base = scope ? entries.filter((entry) => entry.scope === scope) : [...entries];
  const queryTerms = tokenize(query);
  if (queryTerms.length === 0) return base;
  return base.filter((entry) => {
    const tokens = tokenize(`${entry.content} ${entry.scope} ${entry.type}`);
    return queryTerms.every((term) => tokens.some((token) => token.startsWith(term)));
  });
}

const PRIORITY_SCOPES = ['inbox', 'personal', 'work'] as const;

/**
 * Returns up to `limit` scopes ordered by frequency, keeping `inbox`, `personal`,
 * and `work` near the front whenever present so quick filtering stays predictable.
 */
export function topScopes(entries: readonly SearchableEntry[], limit = 6): string[] {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const scope = entry.scope.trim();
    if (!scope) continue;
    counts.set(scope, (counts.get(scope) ?? 0) + 1);
  }
  const result: string[] = [];
  for (const priority of PRIORITY_SCOPES) {
    if (counts.has(priority) && result.length < limit) {
      result.push(priority);
    }
  }
  const remaining = [...counts.entries()]
    .filter(([scope]) => !result.includes(scope))
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])));
  for (const [scope] of remaining) {
    if (result.length >= limit) break;
    result.push(scope);
  }
  return result;
}
