export const SECRET_CLIPBOARD_CLEAR_MS = 60_000;

export function shouldClearClipboard(
  current: string | null | undefined,
  secret: string | null | undefined,
): boolean {
  if (typeof secret !== 'string' || secret.length === 0) return false;
  if (typeof current !== 'string' || current.length === 0) return false;
  return current === secret;
}

/**
 * Whether the clear deadline has passed for a copy made at `copiedAtMs`.
 * Used by the screen when the app is backgrounded or returns to the
 * foreground: the JS timer is suspended while backgrounded, so the screen
 * re-checks the deadline on those transitions instead of trusting the timer.
 * (An immediate clear on background would break the whole feature: switching
 * to the password manager to paste IS a background transition.)
 */
export function secretClearDue(copiedAtMs: number, nowMs: number): boolean {
  return nowMs - copiedAtMs >= SECRET_CLIPBOARD_CLEAR_MS;
}
