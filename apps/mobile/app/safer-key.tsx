import React, { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Redirect, router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { afterStartAgain, classifyConnectorError, type KeyStep } from '../src/lib/connect-flow';
import { plainWords } from '../src/lib/plain-words';
import { showToast } from '../src/lib/toast';
import { useVaultSession } from '../src/lib/vault-session';
import { Say } from '../src/simple';
import { Button, ErrorNote, colors, editorialFont, type, weight } from '../src/ui';

/** The recovery key and the online copy (ADR 0116): make it safer, start again, close the old one. */
export default function SaferKey() {
  const session = useVaultSession();
  const insets = useSafeAreaInsets();
  // `server`: after "Delete my online copy", the one whose answer named another copy.
  const { page, server } = useLocalSearchParams<{ page?: string; server?: string }>();
  const [step, setStep] = useState<KeyStep>(page === 'moved' || page === 'close' ? page : 'safer');
  const [then, setThen] = useState<KeyStep | null>(null);
  const [closed, setClosed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ message: string; plan: boolean } | null>(null);
  const acting = useRef(false);
  const here = useRef(true);
  const heading = useRef<Text>(null);

  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  useEffect(() => {
    if (heading.current) AccessibilityInfo.sendAccessibilityEvent(heading.current, 'focus');
  }, [step]);

  if (session.status === 'locked') return <Redirect href="/unlock" />;
  if (session.status === 'unlinked') return <Redirect href="/onboarding" />;

  const key = session.onlineKey;

  function leave() {
    if (router.canGoBack()) router.back();
    else router.replace('/memories');
  }

  function go(next: KeyStep | null) {
    if (!here.current) return;
    setProblem(null);
    if (next === null) leave();
    else setStep(next);
  }

  function act(run: () => Promise<void>) {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    setProblem(null);
    void run()
      .catch((err: unknown) => {
        const failure = classifyConnectorError(err);
        const plan = failure.errorKind === 'subscription-required';
        setProblem({ message: plan ? 'Your online copy is part of the subscription.' : plainWords(failure.message), plan });
      })
      .finally(() => {
        acting.current = false;
        setBusy(false);
      });
  }

  const makeSafer = () =>
    act(async () => {
      const result = await key.safer();
      go(result === 'done' ? 'done' : result === 'not_needed' ? null : 'moved');
    });
  const startAgain = () =>
    act(async () => {
      const next = afterStartAgain(await key.startAgain());
      setThen(next.then);
      go(next.step);
    });
  const send = () =>
    act(async () => {
      const scopes = await session.connectorScopeStore.load();
      if (scopes.length > 0) await session.connectorPushScopes(scopes, await session.connectorShareStamp());
      go('new');
    });
  const closeOld = () =>
    act(async () => {
      await key.closeOld(server);
      if (then === null) showToast('The old online copy is closed.');
      else setClosed(true); // a toast would cover the next page's button
      go(then);
    });
  const later = () => {
    void key.later().catch(() => {});
    leave();
  };

  const view = {
    safer: {
      title: 'Make your key safer',
      body: (
        <>
          <Text style={styles.body}>
            Someone who finds your recovery key could read folders you share with AI apps. After this, they’d need your password too.
          </Text>
          <Say strong="Your AI apps will be signed out.">You connect each one again, once.</Say>
          <Text style={styles.body}>Use NorthKeep on another device? Update it there first.</Text>
        </>
      ),
      yes: { title: 'Do it now', onPress: makeSafer },
      no: { title: 'Later', onPress: later },
    },
    done: {
      title: 'Your key is safer',
      body: <Text style={styles.body}>It’s still the same key. Now connect your AI apps again.</Text>,
      yes: { title: 'Connect an app', onPress: () => router.replace('/sharing/pair') },
      no: { title: 'Later', onPress: leave },
    },
    moved: {
      title: 'Your online copy was moved or closed',
      body: (
        <>
          <Text style={styles.body}>
            Did you do this on another device? If not, someone may have your recovery key.
          </Text>
          <View style={styles.safe}>
            <Text style={[styles.body, styles.strong]}>Your memories are safe on this {DEVICE}.</Text>
          </View>
          <Text style={styles.body}>If you still want your AI apps connected, start a new copy. The key alone can’t open the new one.</Text>
        </>
      ),
      yes: { title: 'Start a new online copy', onPress: startAgain },
      no: { title: 'Not now', onPress: leave },
    },
    close: {
      title: server ? 'Another online copy is still open' : 'Close the old online copy?',
      body: (
        <>
          <Text style={styles.body}>
            {server
              ? 'It was made with your recovery key. Closing deletes that copy for good. Your memories here stay.'
              : 'You have a new copy now. The old one still has shared folders in it. Closing deletes it for good. Your memories here stay.'}
          </Text>
          <Say>Leave it only if you keep a second, separate set of memories in NorthKeep. That one may be using this copy.</Say>
        </>
      ),
      yes: { title: 'Close it', onPress: closeOld },
      no: { title: 'Leave it', onPress: () => go(then) },
    },
    new: {
      title: 'Your new online copy is ready',
      body: <Text style={styles.body}>{closed ? 'The old one is closed. ' : ''}Now connect your AI apps again.</Text>,
      yes: { title: 'Connect an app', onPress: () => router.replace('/sharing/pair') },
      no: { title: 'Later', onPress: leave },
    },
    empty: {
      title: 'Your new online copy is ready',
      body: <Text style={styles.body}>{closed ? 'The old one is closed. ' : ''}Your folders aren’t in it yet.</Text>,
      yes: { title: 'Send my folders', onPress: send },
      no: { title: 'Later', onPress: leave },
    },
  }[step];

  return (
    <View style={[styles.screen, { paddingTop: insets.top, paddingBottom: Math.max(insets.bottom, 16) }]}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text ref={heading} accessibilityRole="header" style={styles.title}>{view.title}</Text>
        {view.body}
      </ScrollView>
      <View style={styles.actions}>
        <ErrorNote message={problem?.message ?? null} />
        {problem?.plan ? (
          <Button title="See the subscription" kind="secondary" onPress={() => router.push('/subscription')} />
        ) : null}
        <Button title={view.yes.title} onPress={view.yes.onPress} busy={busy} />
        <Button title={view.no.title} kind="secondary" onPress={view.no.onPress} disabled={busy} />
      </View>
    </View>
  );
}

const DEVICE = Platform.OS === 'ios' ? 'iPhone' : 'phone';

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 24, paddingTop: 40, gap: 18 },
  title: { ...type.title, fontFamily: editorialFont, fontWeight: weight.regular, fontSize: 32, lineHeight: 39, color: colors.text },
  body: { ...type.body, fontWeight: weight.regular, color: colors.text },
  strong: { fontWeight: weight.semibold },
  safe: { backgroundColor: colors.safeBg, borderRadius: 12, padding: 14 },
  actions: { paddingHorizontal: 24, paddingTop: 12, gap: 12 },
});
