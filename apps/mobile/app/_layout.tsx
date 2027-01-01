import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, StyleSheet, ScrollView, Text, View, useWindowDimensions, type AppStateStatus } from 'react-native';
import { DarkTheme, Stack, ThemeProvider, router, usePathname } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { initMobilePlatform } from '../src/platform';
import { VaultSessionProvider, useVaultSession } from '../src/lib/vault-session';
import { ColumnTitle, READABLE_WIDTH, colors, useReadableSides } from '../src/ui';
import { BottomNav } from '../src/BottomNav';
import { Toast, UndoDelete } from '../src/simple';
import { REVIEW_TITLE } from '../src/lib/review-view';
import { wipeConverseSecrets } from '../src/lib/secure-store';
import { appStore } from '../src/lib/app-store';
import { deliver, sendOwned } from '../src/lib/subscription-flow';
import { subscriptionServer } from '../src/lib/subscription-server';

const theme = {
  ...DarkTheme,
  colors: { ...DarkTheme.colors, background: colors.bg, card: colors.bg, text: colors.text, border: colors.border, primary: colors.accent },
};

function LockOnBackground({ children }: { children: React.ReactNode }) {
  const session = useVaultSession();
  const lockRef = useRef(session.lock);
  lockRef.current = session.lock;

  useEffect(() => {
    // 'background' only, not 'inactive': iOS fires 'inactive' for transient
    // overlays (notification shade, system dialogs) where relocking would thrash.
    const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
      if (next === 'background') void lockRef.current();
    });
    return () => sub.remove();
  }, []);

  return <>{children}</>;
}

function UndoBar() {
  const { status, forgetMemories } = useVaultSession();
  return <UndoDelete unlocked={status === 'unlocked'} forget={forgetMemories} />;
}

function SendPurchases() {
  const { status, isDemo } = useVaultSession();
  const ready = status === 'unlocked' && !isDemo;
  useEffect(() => {
    if (!ready) return;
    let stop: (() => void) | null = null;
    let active = true;
    void appStore()
      .then((store) => {
        if (store === null || !active) return undefined;
        stop = store.onTransaction((tx) => void deliver(subscriptionServer, store, tx, false).catch(() => {}));
        return sendOwned(subscriptionServer, store);
      })
      .catch(() => {});
    return () => {
      active = false;
      stop?.();
    };
  }, [ready]);
  return null;
}

let movedPutOff = false; // for as long as the app is open, since the phone locks every time it is left

/** Asks once per unlock whether the recovery key or the online copy needs a page (ADR 0116). */
function OfferKeyPage() {
  const { status, isDemo, onlineKey } = useVaultSession();
  const pathname = usePathname();
  const ready = status === 'unlocked' && !isDemo;
  const [offer, setOffer] = useState<'safer' | 'moved' | null>(null);
  const ask = useRef(onlineKey);
  ask.current = onlineKey;
  useEffect(() => {
    if (!ready) return;
    let active = true;
    void (async () => {
      const page = await ask.current.page();
      if (page === 'safer' && (await ask.current.putOff())) return;
      if (active && (page === 'safer' || (page === 'moved' && !movedPutOff))) setOffer(page);
    })().catch(() => {});
    return () => {
      active = false;
      setOffer(null);
    };
  }, [ready]);
  useEffect(() => {
    // Only over the first screen, so it never covers something half done.
    if (offer === null || pathname !== '/memories') return;
    setOffer(null);
    if (offer === 'moved') movedPutOff = true;
    router.push(`/safer-key?page=${offer}`);
  }, [offer, pathname]);
  return null;
}

/**
 * Privacy cover for the iOS app-switcher snapshot (M6-5 security). iOS captures a
 * snapshot of the app when it leaves the foreground and shows it in the
 * multitasking switcher; without a cover, unlocked vault plaintext would be
 * visible there. We paint an opaque NorthKeep screen whenever AppState is not
 * 'active' — the snapshot is taken during 'inactive', so it captures the cover,
 * not the memories. Complements lock-on-background (which zeroizes the key on
 * 'background'); this closes the brief 'inactive' window before that fires.
 */
function PrivacyCover() {
  const [covered, setCovered] = useState(false);
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
      setCovered(next !== 'active');
    });
    return () => sub.remove();
  }, []);
  if (!covered) return null;
  return (
    <View style={styles.cover} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Text style={styles.coverMark}>NorthKeep</Text>
    </View>
  );
}

export default function RootLayout() {
  const sides = useReadableSides();
  const { width, height } = useWindowDimensions();
  // A phone held sideways is also wide, but there iOS centers the title.
  const openDuo = width > READABLE_WIDTH && height > 600;
  // Register the platform adapters once at startup (async: the RN libsodium
  // binding must reach sodium.ready first). Gate the screens until it resolves
  // so nothing touches the vault before getPlatform() is set; a failure shows a
  // persistent banner instead of crashing (invariant #6: degrade loudly).
  const [init, setInit] = useState<{ ready: boolean; error: string | null }>({
    ready: false,
    error: null,
  });
  useEffect(() => {
    let active = true;
    void initMobilePlatform().then((error) => {
      void wipeConverseSecrets().catch(() => {});
      if (active) setInit({ ready: true, error });
    });
    return () => {
      active = false;
    };
  }, []);

  if (!init.ready) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bg }}>
        <StatusBar style="light" />
        <ActivityIndicator color={colors.text} />
        <Text style={{ color: colors.text, marginTop: 12 }}>Starting NorthKeep</Text>
      </View>
    );
  }

  if (init.error !== null) {
    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: colors.bg }}
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: 'center',
          paddingHorizontal: 28,
          paddingTop: 72,
          paddingBottom: 48,
          gap: 14,
        }}
      >
        <StatusBar style="light" />
        <Text accessibilityRole="header" style={{ color: colors.text, fontSize: 24, fontWeight: '700' }}>
          NorthKeep can’t open your memories right now
        </Text>
        <Text style={{ color: colors.text, fontSize: 17, lineHeight: 25 }}>
          Anything saved on this phone is still here, unchanged. Don’t delete the app, because
          that deletes it too.
        </Text>
        <Text style={{ color: colors.text, fontSize: 17, lineHeight: 25 }}>
          Close NorthKeep and open it again. If this comes back, update the app, or write to
          support@northkeep.ai.
        </Text>
        <Text selectable style={{ color: colors.muted, fontSize: 13 }}>
          {init.error}
        </Text>
      </ScrollView>
    );
  }

  return (
    <ThemeProvider value={theme}>
      <VaultSessionProvider>
        <SendPurchases />
        <OfferKeyPage />
        <LockOnBackground>
          <StatusBar style="light" />
          <View style={{ flex: 1, backgroundColor: colors.bg }}>
            <View style={{ flex: 1 }}>
              <Stack
                screenOptions={{
                  headerStyle: { backgroundColor: colors.bg },
                  headerTintColor: colors.text,
                  ...(openDuo ? { headerTitle: ({ children }) => <ColumnTitle>{children}</ColumnTitle> } : {}),
                  // iPhone Duo open and sideways: a readable column, clear of side insets.
                  contentStyle: { backgroundColor: colors.bg, ...sides },
                }}
              >
                <Stack.Screen name="index" options={{ headerShown: false }} />
                <Stack.Screen name="onboarding" options={{ title: 'Back', headerShown: false }} />
                <Stack.Screen name="device-link" options={{ title: 'Connect to my Mac' }} />
                <Stack.Screen name="create-vault" options={{ title: 'Set up' }} />
                <Stack.Screen name="backup-secret" options={{ title: 'Recovery key' }} />
                <Stack.Screen name="sync-setup" options={{ title: 'Your devices' }} />
                <Stack.Screen name="subscription" options={{ title: 'Subscription' }} />
                <Stack.Screen name="delete-hosted" options={{ title: 'Delete my online copy' }} />
                <Stack.Screen name="demo" options={{ title: 'Sample', headerBackVisible: false }} />
                <Stack.Screen name="unlock" options={{ title: 'Unlock', headerBackVisible: false }} />
                <Stack.Screen name="memories" options={{ title: 'Memories', headerBackVisible: false }} />
                <Stack.Screen name="memory/[id]" options={{ title: 'Memory' }} />
                <Stack.Screen name="projects" options={{ title: 'Projects', headerBackVisible: false }} />
                <Stack.Screen name="project/[slug]" options={{ title: 'Project' }} />
                <Stack.Screen name="versions/index" options={{ title: 'Versions' }} />
                <Stack.Screen name="versions/one" options={{ title: 'Version' }} />
                <Stack.Screen name="versions/full" options={{ title: 'Full record' }} />
                <Stack.Screen name="versions/saved" options={{ title: 'Saved versions' }} />
                <Stack.Screen name="review" options={{ title: REVIEW_TITLE, headerBackVisible: false }} />
                <Stack.Screen name="project-update" options={{ title: 'Update' }} />
                <Stack.Screen name="summary/index" options={{ title: 'Summary' }} />
                <Stack.Screen name="summary/new" options={{ title: 'New summary' }} />
                <Stack.Screen name="summary/edit" options={{ title: 'Edit summary' }} />
                <Stack.Screen name="summary/change" options={{ title: 'Suggested change' }} />
                <Stack.Screen name="apps" options={{ title: 'Apps', headerBackVisible: false }} />
                <Stack.Screen name="devices" options={{ title: 'Your devices' }} />
                <Stack.Screen name="advanced" options={{ title: 'Advanced' }} />
                <Stack.Screen name="settings" options={{ title: 'Settings', headerBackVisible: false }} />
                <Stack.Screen name="model-eval" options={{ title: 'Model test' }} />
                <Stack.Screen name="sharing/scopes" options={{ title: 'Web and phone apps' }} />
                <Stack.Screen name="sharing/pair" options={{ title: 'Connect an app' }} />
                <Stack.Screen name="safer-key" options={{ headerShown: false }} />
                <Stack.Screen name="servers" options={{ title: 'Server addresses' }} />
                <Stack.Screen name="help-code" options={{ title: 'Help code' }} />
                <Stack.Screen name="journal-setup" options={{ title: 'Notes from my chats' }} />
                <Stack.Screen name="brains" options={{ title: 'Shared with people' }} />
              </Stack>
            </View>
            <Toast />
            <UndoBar />
            <BottomNav />
            <PrivacyCover />
          </View>
        </LockOnBackground>
      </VaultSessionProvider>
    </ThemeProvider>
  );
}

const styles = StyleSheet.create({
  cover: {
    ...StyleSheet.absoluteFill,
    backgroundColor: colors.bg,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 9999,
  },
  coverMark: { color: colors.accent, fontSize: 26, fontWeight: '700', letterSpacing: 0.5 },
});
