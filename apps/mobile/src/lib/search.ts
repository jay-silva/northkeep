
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
