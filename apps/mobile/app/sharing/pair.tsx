import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { Redirect, router, useFocusEffect } from 'expo-router';
import {
  DEFAULT_CONNECTOR_SERVER_URL,
  PAIRING_CODE_TTL_SECONDS,
  classifyConnectorError,
  isMovedAway,
  mcpUrlFor,
  pairingTimeLeft,
  type ConnectorFailure,
} from '../../src/lib/connect-flow';
import { folderLabels, folderName } from '../../src/lib/memory-view';
import { plainWords } from '../../src/lib/plain-words';
import { loadConnectorServerUrl } from '../../src/lib/secure-store';
import { showToast } from '../../src/lib/toast';
import { useVaultSession } from '../../src/lib/vault-session';
import { LineRow, Say, Step, TextLink } from '../../src/simple';
import { Button, ErrorNote, colors, type, weight } from '../../src/ui';

type AppChoice = 'Claude' | 'ChatGPT' | 'your app';

const WHERE: Record<AppChoice, { find: string; then: string }> = {
  Claude: { find: 'In Claude, open Settings, Connectors, Add custom connector', then: 'Paste the address there.' },
  ChatGPT: {
    find: 'In ChatGPT, open Settings, Connectors, Create',
    then: 'Name it NorthKeep, paste the address, and pick OAuth.',
  },
  'your app': { find: 'In the app, add a custom connector', then: 'Paste the address there.' },
};

export default function ConnectApp() {
  const session = useVaultSession();
  const [server, setServer] = useState<string | null>(null);
  const [app, setApp] = useState<AppChoice | null>(null);
  const [pair, setPair] = useState<{ code: string; expiresAt: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ConnectorFailure | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [help, setHelp] = useState(false);
  const [seen, setSeen] = useState<string[] | null>(null);
  const [finished, setFinished] = useState(false);
  const [skipFolder, setSkipFolder] = useState(false);
  // A late answer must not show a code under another app's name.
  const ask = useRef(0);

  const scopeStore = session.connectorScopeStore;
  // Checked on every return, since a folder may have been turned on meanwhile.
  useFocusEffect(
    useCallback(() => {
      void scopeStore.load().then(setSeen);
    }, [scopeStore]),
  );

  useEffect(() => {
    void loadConnectorServerUrl().then((saved) => setServer(saved ?? DEFAULT_CONNECTOR_SERVER_URL));
  }, []);

  useEffect(() => {
    if (!pair) return;
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [pair]);

  if (session.status === 'locked') return <Redirect href="/unlock" />;
  if (session.status === 'unlinked') return <Redirect href="/onboarding" />;

  const url = server === null ? null : mcpUrlFor(server);
  const left = pair ? Math.round((pair.expiresAt - nowMs) / 1000) : 0;

  function copy(value: string) {
    void Clipboard.setStringAsync(value).then(() => showToast('Copied'));
  }

  function choose(next: AppChoice | null) {
    ask.current += 1;
    setApp(next);
    setPair(null);
    setFailure(null);
    setBusy(false);
    setHelp(false);
    setSkipFolder(false);
  }

  function getCode() {
    const mine = ++ask.current;
    setBusy(true);
    setFailure(null);
    void (async () => {
      try {
        const code = await session.connectorStartPairing();
        if (mine !== ask.current) return;
        setNowMs(Date.now());
        setPair({ code, expiresAt: Date.now() + PAIRING_CODE_TTL_SECONDS * 1000 });
      } catch (err) {
        const failed = classifyConnectorError(err);
        const moved = await isMovedAway(failed, session.onlineKey.page);
        if (mine !== ask.current) return;
        if (moved) router.push('/safer-key?page=moved');
        else setFailure(failed);
      } finally {
        if (mine === ask.current) setBusy(false);
      }
    })();
  }

  const problem = failure ? (
    <>
      <ErrorNote message={plainWords(failure.message)} />
      {failure.errorKind === 'subscription-required' ? (
        <Button title="See the subscription" kind="secondary" onPress={() => router.push('/subscription')} />
      ) : null}
    </>
  ) : null;

  if (app === null) {
    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.title}>Which app?</Text>
        <View>
          <LineRow title="Claude" onPress={() => choose('Claude')} />
          <LineRow title="ChatGPT" onPress={() => choose('ChatGPT')} />
          <LineRow title="Another app" onPress={() => choose('your app')} />
        </View>
      </ScrollView>
    );
  }

  if (pair === null && seen?.length === 0 && !skipFolder) {
    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.title}>First, pick what {app} can see</Text>
        <Text style={styles.body}>It can’t see anything until you turn on a folder.</Text>
        <Button title="Pick a folder" onPress={() => router.push('/sharing/scopes?then=connect')} />
        <TextLink title="Skip for now" onPress={() => setSkipFolder(true)} />
      </ScrollView>
    );
  }

  if (pair === null) {
    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.title}>Connect {app}</Text>
        <Step n={1} title="Copy this address, or type it on your computer">
          <Text style={styles.address} selectable>{url ?? ' '}</Text>
          <Button title="Copy" disabled={url === null} onPress={() => url !== null && copy(url)} />
        </Step>
        <Step n={2} title={WHERE[app].find}>
          <Text style={styles.muted}>{WHERE[app].then}</Text>
          {app === 'ChatGPT' ? <TextLink title="I don’t see Create" expanded={help} onPress={() => setHelp((was) => !was)} /> : null}
          {help ? (
            <Text style={styles.muted}>
              Turn on Developer Mode in ChatGPT: Settings, Connectors, Advanced. Some accounts have it under Security.
              Some plans don’t offer it.
            </Text>
          ) : null}
        </Step>
        <Step n={3} title={`When ${app} opens a page asking for a code, come back here`}>
          <Button title="Get my code" kind="secondary" busy={busy} onPress={getCode} />
          {problem}
        </Step>
        <TextLink title="Pick another app" onPress={() => choose(null)} />
      </ScrollView>
    );
  }

  if (finished) {
    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.title}>Now ask {app} something</Text>
        <Text style={styles.body}>{tryAsking(seen ?? [])}</Text>
        {app === 'ChatGPT' ? <Text style={styles.body}>{CHATGPT_EACH_CHAT}</Text> : null}
        <Text style={[styles.body, styles.strong]}>{sharedLine(seen ?? [], session.entries.map((e) => e.scope))}</Text>
        <Button title="Done" onPress={() => router.back()} />
      </ScrollView>
    );
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text accessibilityRole="header" style={styles.title}>Your code for {app}</Text>
      {left > 0 ? (
        <>
          <View style={styles.codeBox}>
            <Text style={styles.code} selectable adjustsFontSizeToFit numberOfLines={1}>{pair.code}</Text>
          </View>
          <Button title="Copy" kind="secondary" onPress={() => copy(pair.code)} />
        </>
      ) : null}
      <Say strong={`Use it only on the NorthKeep page that ${app} opens.`}>
        We’ll never ask for it by email, text or phone.
      </Say>
      <Text style={styles.muted}>{pairingTimeLeft(left)}</Text>
      {problem}
      {left <= 0 ? <Button title="Get a new code" kind="secondary" busy={busy} onPress={getCode} /> : null}
      {app === 'ChatGPT' ? (
        <Text style={styles.body}>{CHATGPT_EACH_CHAT}</Text>
      ) : null}
      <Button title="I’ve used it" onPress={() => setFinished(true)} />
    </ScrollView>
  );
}

const CHATGPT_EACH_CHAT = 'In each new chat, press +, More, and turn on NorthKeep.';

function tryAsking(scopes: string[]): string {
  const folder = scopes.find((s) => !s.startsWith('project:'));
  return folder ? `Try “What’s in my ${folderName(folder)} folder?”` : 'Try “What do you remember about me?”';
}

/** Named against every folder, so a private one can't pass for one already shared. */
function sharedLine(scopes: string[], all: string[]): string {
  if (scopes.length === 0) return 'You haven’t shared a folder yet.';
  if (scopes.length > 3) return `You’re sharing ${scopes.length} folders.`;
  const names = folderLabels([...scopes, ...all]);
  return `You’re sharing ${scopes.map((s) => names.get(s)!).join(', ')}.`;
}

const mono = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 20, paddingBottom: 48, gap: 18 },
  title: { ...type.title, color: colors.text },
  body: { ...type.callout, fontWeight: weight.regular, color: colors.text },
  strong: { fontWeight: weight.semibold },
  muted: { ...type.callout, fontWeight: weight.regular, color: colors.muted },
  address: { color: colors.text, fontSize: 15, lineHeight: 22, fontFamily: mono, backgroundColor: colors.card, borderRadius: 12, padding: 14 },
  codeBox: { backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1, borderRadius: 14, padding: 20, alignItems: 'center' },
  code: { color: colors.text, fontSize: 34, fontWeight: weight.bold, letterSpacing: 4, fontFamily: mono },
});
