function normalize(s: string | null | undefined): string {
  return (s ?? '').trim();
}

export function announcementFor(
  prev: string | null | undefined,
  next: string | null | undefined,
): string | null {
  const n = normalize(next);
  if (n === '') return null;
  if (n === normalize(prev)) return null;
  return n;
}
