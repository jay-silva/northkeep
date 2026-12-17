
function normalize(s: string | null | undefined): string {
  return (s ?? '').trim();
}

/**
 * Given the previously-announced text and the incoming text, return the text to
 * announce now, or null to stay silent. Announces when the value is non-empty
 * AND different from what was last announced. An empty/cleared value announces
 * nothing (and the caller should record '' as prev, so the SAME message can
 * announce again later if it returns).
 */
export function announcementFor(
  prev: string | null | undefined,
  next: string | null | undefined,
): string | null {
  const n = normalize(next);
  if (n === '') return null;
  if (n === normalize(prev)) return null;
  return n;
}
