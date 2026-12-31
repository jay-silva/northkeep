import React, { useCallback, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { Redirect, router, useFocusEffect } from 'expo-router';
import {
  CONVERSATIONS_SCOPE,
  JOURNAL_PATTERN_SCHEDULED_TASK,
  JOURNAL_PATTERN_STANDING_INSTRUCTION,
  JOURNAL_SEED_MEMORY,
  hasConversationsScope,
} from '../src/lib/journal-recipe';
import { useVaultSession } from '../src/lib/vault-session';
import { showToast } from '../src/lib/toast';
import { Expand, Step } from '../src/simple';
import { Button, ErrorNote, colors, type, weight } from '../src/ui';

export default function JournalSetup() {
  const session = useVaultSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shared, setShared] = useState(false);

  useFocusEffect(useCallback(() => {
    void session.connectorScopeStore.load().then((scopes) => setShared(scopes.includes(CONVERSATIONS_SCOPE)));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read again each time the page shows
  }, []));

  if (session.status === 'locked') return <Redirect href="/unlock" />;
  if (session.status === 'unlinked') return <Redirect href="/onboarding" />;

  // An app can only write into a shared folder that already holds a memory.
  function onShare() {
    setBusy(true);
    setError(null);
    void (async () => {
      try {
        if (!hasConversationsScope(session.entries)) await session.addMemory({ ...JOURNAL_SEED_MEMORY });
        router.push({ pathname: '/sharing/scopes', params: { share: CONVERSATIONS_SCOPE } });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    })();
  }

  function copy(value: string) {
    void Clipboard.setStringAsync(value).then(() => showToast('Copied'));
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.body}>Your AI apps can save a short note about each chat. They show under AI notes.</Text>
      <Step n={1} title="Share the AI notes folder">
        {shared ? (
          <Text style={styles.done}>Done.</Text>
        ) : (
          <>
            <Text style={styles.muted}>We’ll ask you first.</Text>
            <Button title="Share it" onPress={onShare} busy={busy} />
          </>
        )}
        <ErrorNote message={error} />
      </Step>
      <Step n={2} title="Paste this in your AI app">
        <Button title="Copy" kind={shared ? 'primary' : 'secondary'} onPress={() => copy(JOURNAL_PATTERN_STANDING_INSTRUCTION)} />
        <Expand title="See what it says">
          <Text style={styles.muted} selectable>{JOURNAL_PATTERN_STANDING_INSTRUCTION}</Text>
        </Expand>
      </Step>
      <Expand title="Or once a night">
        <View style={styles.group}>
          <Text style={styles.muted}>For apps that can run a task each night and look at your day’s chats.</Text>
          <Text style={styles.muted} selectable>{JOURNAL_PATTERN_SCHEDULED_TASK}</Text>
          <Button title="Copy" kind="secondary" onPress={() => copy(JOURNAL_PATTERN_SCHEDULED_TASK)} />
        </View>
      </Expand>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, paddingBottom: 48, gap: 20 },
  body: { ...type.callout, fontWeight: weight.regular, color: colors.text },
  muted: { ...type.subhead, color: colors.muted },
  done: { ...type.callout, color: colors.success },
  group: { gap: 12 },
});
