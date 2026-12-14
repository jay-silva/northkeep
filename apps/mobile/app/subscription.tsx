import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { appStore } from '../src/lib/app-store';
import { hostedDone } from '@northkeep/sync';
import { loadHostedRecord, loadSyncServerUrl } from '../src/lib/secure-store';
import {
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

/**
 * Buy, restore and manage the subscription (ADR 0110). The only price shown is
 * the one the App Store reports. Nothing is offered until the server has said
 * that neither seller is billing this vault.
 *
 * NEEDS ON-DEVICE VALIDATION: the purchase sheet and Apple's manage page.
 */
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
  // State updates late; two quick taps must not start two purchases.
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
    // Last, because an answer given while this is still running would be dropped.
    if (result?.kind === 'ask-move') askToMove();
  }

  function askToMove() {
    Alert.alert(
      'Use this subscription for this vault?',
      'Your Apple Account has a NorthKeep subscription that pays for another vault. The other vault will stop syncing.',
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
      <Text style={styles.title}>NorthKeep subscription</Text>
      <Text style={styles.body}>
        Sync keeps an encrypted copy of your vault and keeps your phone and Mac up to date. Cloud Connect lets
        the AI apps you choose use the memories you share. One subscription covers one vault, on every device
        that has it.
      </Text>
      <Text style={styles.body}>Everything on this phone works without it.</Text>

      {!usable ? (
        <Text style={styles.status}>
          {isDemo ? 'The demo vault has no subscription.' : 'Unlock your vault to see its subscription.'}
        </Text>
      ) : offline ? (
        <>
          <Text style={styles.status}>NorthKeep could not be reached, so nothing can be bought right now.</Text>
          <Button title="Try again" kind="secondary" onPress={() => void refresh()} style={styles.button} />
        </>
      ) : view === null ? (
        <ActivityIndicator color={colors.text} style={styles.button} />
      ) : (
        <>
          <Text style={styles.status}>
            {deleted && view.kind === 'for-sale'
              ? 'You deleted the hosted data for this vault, so there is nothing to subscribe to.'
              : viewMessage(view)}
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
            <Button title="Turn on sync" onPress={() => router.push('/sync-setup')} style={styles.button} />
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
  title: { ...type.title, color: colors.text, marginBottom: 8 },
  body: { ...type.subhead, color: colors.muted, marginBottom: 8 },
  status: { ...type.body, color: colors.text, marginTop: 16 },
  message: { ...type.subhead, color: colors.text, marginTop: 16 },
  button: { marginTop: 16 },
  links: { flexDirection: 'row', gap: 24, marginTop: 24 },
  link: { minHeight: 44, justifyContent: 'center' },
  linkText: { ...type.subhead, color: colors.accent },
});
