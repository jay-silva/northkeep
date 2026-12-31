import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { appStore } from '../src/lib/app-store';
import { hostedDone } from '@northkeep/sync';
import { loadHostedRecord, loadSyncServerUrl } from '../src/lib/secure-store';
import {
  deletedMessage,
  loadSubscription,
  restore,
  resultMessage,
  subscribe,
  viewMessage,
  type ActionResult,
  type StorePort,
  type SubscriptionView,
} from '../src/lib/subscription-flow';
import { subscriptionServer } from '../src/lib/subscription-server';
import { useVaultSession } from '../src/lib/vault-session';
import { Button, colors, type, useAnnounce } from '../src/ui';

const TERMS_URL = 'https://northkeep.ai/terms';
const PRIVACY_URL = 'https://northkeep.ai/privacy';

type Busy = 'buy' | 'restore' | 'manage' | null;

export default function Subscription() {
  const { status, isDemo } = useVaultSession();
  const usable = status === 'unlocked' && !isDemo;
  const [view, setView] = useState<SubscriptionView | null>(null);
  const [offline, setOffline] = useState(false);
  const [store, setStore] = useState<StorePort | null>(null);
  const [syncOn, setSyncOn] = useState(true);
  const [deleted, setDeleted] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const acting = useRef(false);
  useAnnounce(message);

  const refresh = useCallback(async () => {
    setOffline(false);
    try {
      const s = await appStore();
      setStore(s);
      setSyncOn((await loadSyncServerUrl()) !== null);
      setDeleted(hostedDone(await loadHostedRecord()));
      setView(await loadSubscription(subscriptionServer, s));
    } catch {
      setView(null);
      setOffline(true);
    }
  }, []);

  useEffect(() => {
    if (usable) void refresh();
  }, [usable, refresh]);

  async function act(kind: Exclude<Busy, null>, run: () => Promise<ActionResult | null>): Promise<void> {
    if (acting.current) return;
    acting.current = true;
    setBusy(kind);
    setMessage(null);
    let result: ActionResult | null;
    try {
      result = await run();
    } catch {
      result = kind === 'restore' ? { kind: 'not-confirmed' } : { kind: 'failed' };
    }
    if (result !== null) setMessage(resultMessage(result));
    await refresh();
    setBusy(null);
    acting.current = false;
    if (result?.kind === 'ask-move') askToMove();
  }

  function askToMove() {
    Alert.alert(
      'Use your subscription here?',
      'It pays for a different set of memories now. Those will stop matching across devices.',
      [
        { text: 'Not now', style: 'cancel' },
        {
          text: 'Use it here',
          onPress: () => void act('restore', async () => (store ? restore(subscriptionServer, store, true) : null)),
        },
      ],
    );
  }

  const apple = view?.kind === 'apple' || view?.kind === 'both';
  const paid = (view?.kind === 'apple' && view.apple.paid) || (view?.kind === 'web' && view.paid) || view?.kind === 'both';

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={styles.points}>
        <Text style={styles.point}>•  Same memories on every device</Text>
        <Text style={styles.point}>•  Web and phone apps can use the folders you share</Text>
      </View>
      <Text style={styles.body}>Everything on this phone is free.</Text>

      {!usable ? (
        <Text style={styles.status}>
          {isDemo ? 'The sample has no subscription.' : 'Unlock NorthKeep first.'}
        </Text>
      ) : offline ? (
        <>
          <Text style={styles.status}>We couldn’t reach our server, so nothing can be bought right now.</Text>
          <Button title="Try again" kind="secondary" onPress={() => void refresh()} style={styles.button} />
        </>
      ) : view === null ? (
        <ActivityIndicator color={colors.text} style={styles.button} />
      ) : (
        <>
          <Text style={styles.status}>
            {deleted ? deletedMessage(view) : viewMessage(view)}
          </Text>
          {view.kind === 'for-sale' && view.price !== null && store && !deleted ? (
            <Button
              title={view.before ? 'Subscribe again' : 'Subscribe'}
              busy={busy === 'buy'}
              disabled={busy !== null}
              onPress={() => void act('buy', () => subscribe(subscriptionServer, store))}
              style={styles.button}
            />
          ) : null}
          {view.kind === 'for-sale' && view.price === null && !deleted ? (
            <Button title="Try again" kind="secondary" onPress={() => void refresh()} style={styles.button} />
          ) : null}
          {apple && store ? (
            <Button
              title="Manage with Apple"
              busy={busy === 'manage'}
              disabled={busy !== null}
              onPress={() => void act('manage', async () => (await store.manage(), null))}
              style={styles.button}
            />
          ) : null}
          {paid && !syncOn && !deleted ? (
            <Button title="Turn on Your devices" onPress={() => router.push('/sync-setup')} style={styles.button} />
          ) : null}
        </>
      )}

      {message ? <Text style={styles.message}>{message}</Text> : null}

      {usable && !offline && store ? (
        <Button
          title="Restore Purchases"
          kind="secondary"
          busy={busy === 'restore'}
          disabled={busy !== null}
          onPress={() => void act('restore', () => restore(subscriptionServer, store, false))}
          style={styles.button}
        />
      ) : null}

      <View style={styles.links}>
        <LegalLink title="Terms" url={TERMS_URL} />
        <LegalLink title="Privacy policy" url={PRIVACY_URL} />
      </View>
    </ScrollView>
  );
}

function LegalLink({ title, url }: { title: string; url: string }) {
  return (
    <Pressable accessibilityRole="link" onPress={() => void Linking.openURL(url)} style={styles.link}>
      <Text style={styles.linkText}>{title}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 20, paddingBottom: 48 },
  points: { gap: 8, marginBottom: 12 },
  point: { ...type.callout, color: colors.text },
  body: { ...type.subhead, color: colors.muted, marginBottom: 8 },
  status: { ...type.body, color: colors.text, marginTop: 16 },
  message: { ...type.subhead, color: colors.text, marginTop: 16 },
  button: { marginTop: 16 },
  links: { flexDirection: 'row', gap: 24, marginTop: 24 },
  link: { minHeight: 44, justifyContent: 'center' },
  linkText: { ...type.subhead, color: colors.accent },
});
