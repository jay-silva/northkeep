
export const SECRET_CLIPBOARD_CLEAR_MS = 60_000;

export function shouldClearClipboard(
  current: string | null | undefined,
  secret: string | null | undefined,
): boolean {
  if (typeof secret !== 'string' || secret.length === 0) return false;
  if (typeof current !== 'string' || current.length === 0) return false;
  return current === secret;
}

export function secretClearDue(copiedAtMs: number, nowMs: number): boolean {
  return nowMs - copiedAtMs >= SECRET_CLIPBOARD_CLEAR_MS;
}
