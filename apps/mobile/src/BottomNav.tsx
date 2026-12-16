import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { router, usePathname } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors, type, useReadableSides } from './ui';
import { MAX_SCALE_TABBAR } from './lib/type-scale';
import { tabBadge, tabLabel } from './lib/review-view';
import { useVaultSession } from './lib/vault-session';

type Tab = {
  route: string;
  label: string;
  accessibilityLabel?: string;
  icon: keyof typeof Ionicons.glyphMap;
  activeIcon: keyof typeof Ionicons.glyphMap;
};

/**
 * The main sections, mirroring the desktop GUI's section nav. Kept in one place
 * so the "which routes show the bar" check and the tabs stay in lock-step.
 */
const TABS: Tab[] = [
  { route: '/projects', label: 'Projects', icon: 'folder-open-outline', activeIcon: 'folder-open' },
  { route: '/memories', label: 'Memories', icon: 'albums-outline', activeIcon: 'albums' },
  // ADR 0095: what needs a yes, with a red count.
  { route: '/review', label: 'Review', icon: 'checkmark-circle-outline', activeIcon: 'checkmark-circle' },
  { route: '/brain', label: 'Brain', accessibilityLabel: 'Second Brain', icon: 'bulb-outline', activeIcon: 'bulb' },
  { route: '/settings', label: 'Settings', icon: 'settings-outline', activeIcon: 'settings' },
];

function isActive(pathname: string, route: string): boolean {
  return pathname === route || pathname.startsWith(route + '/');
}

/**
 * Persistent bottom section nav — the mobile analog of the desktop app's
 * clickable, stays-highlighted section headers. Rendered once by the root
 * layout; it shows only on the main section routes and hides itself during
 * onboarding / unlock / link and on pushed detail/compose screens, so those
 * flows stay full-bleed. Tapping a section replaces (not pushes) so the back
 * stack never fills up with tab switches.
 */
export function BottomNav() {
  const pathname = usePathname();
  const insets = useSafeAreaInsets();
  const sides = useReadableSides();
  const { reviewCount } = useVaultSession();
  const onMain = TABS.some((t) => isActive(pathname, t.route));
  if (!onMain) return null;
  return (
    <View style={[styles.bar, sides, { paddingBottom: Math.max(insets.bottom, 10) }]}>
      {TABS.map((t) => {
        const active = isActive(pathname, t.route);
        const tint = active ? colors.accent : colors.muted;
        const badge = t.route === '/review' ? tabBadge(reviewCount) : null;
        return (
          <Pressable
            key={t.route}
            style={({ pressed }) => [styles.tab, pressed && styles.tabPressed]}
            onPress={() => {
              if (!active) router.replace(t.route as never);
            }}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            accessibilityLabel={
              t.route === '/review' ? tabLabel(reviewCount) : (t.accessibilityLabel ?? t.label)
            }
          >
            <View style={[styles.activeBar, active && styles.activeBarOn]} />
            <View>
              <Ionicons name={active ? t.activeIcon : t.icon} size={22} color={tint} />
              {badge !== null ? (
                <View style={styles.badge} accessibilityElementsHidden importantForAccessibility="no">
                  <Text style={styles.badgeText} maxFontSizeMultiplier={MAX_SCALE_TABBAR}>{badge}</Text>
                </View>
              ) : null}
            </View>
            <Text
              style={[styles.label, { color: tint }]}
              maxFontSizeMultiplier={MAX_SCALE_TABBAR}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.85}
            >
              {t.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    backgroundColor: colors.card,
    paddingTop: 6,
  },
  tab: { flex: 1, alignItems: 'center', gap: 3, minHeight: 46, paddingHorizontal: 2 },
  tabPressed: { opacity: 0.72 },
  activeBar: { width: 24, height: 2, borderRadius: 1, marginBottom: 2, backgroundColor: 'transparent' },
  activeBarOn: { backgroundColor: colors.accent },
  label: { ...type.caption, fontWeight: '600' },
  badge: {
    position: 'absolute',
    top: -5,
    left: 13,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 5,
    borderRadius: 9,
    backgroundColor: colors.danger,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // White on the danger red is 4.6:1; the 12pt floor is the type scale's minimum.
  badgeText: { fontSize: 12, lineHeight: 16, fontWeight: '700', color: '#ffffff' },
});
