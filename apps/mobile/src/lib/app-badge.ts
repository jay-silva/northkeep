interface AppBadgeNative {
  requestPermission(): Promise<boolean>;
  setBadge(count: number): Promise<void>;
}

async function native(): Promise<AppBadgeNative | null> {
  try {
    const { requireOptionalNativeModule } = await import('expo');
    return requireOptionalNativeModule<AppBadgeNative>('AppBadge');
  } catch {
    return null;
  }
}

export function badgeNumber(count: number): number {
  return Number.isFinite(count) ? Math.max(0, Math.min(999, Math.floor(count))) : 0;
}

export async function setAppBadge(count: number): Promise<void> {
  const n = badgeNumber(count);
  try {
    const badge = await native();
    if (badge === null) return;
    if (n > 0 && !(await badge.requestPermission())) return;
    await badge.setBadge(n);
  } catch {
    // The tab count is the reliable signal; the icon is a convenience.
  }
}
