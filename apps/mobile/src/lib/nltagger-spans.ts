
export interface NlTaggerSpan {
  text: string;
  kind: string;
}

const VALID_KINDS = new Set(['person', 'org', 'location']);

export function spansToEntitiesJson(spans: readonly NlTaggerSpan[]): string {
  const seen = new Set<string>();
  const entities: NlTaggerSpan[] = [];
  for (const span of spans) {
    if (span == null || typeof span.text !== 'string' || typeof span.kind !== 'string') continue;
    const text = span.text.trim();
    if (text.length === 0) continue;
    if (!VALID_KINDS.has(span.kind)) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    entities.push({ text, kind: span.kind });
  }
  return JSON.stringify({ entities });
}
