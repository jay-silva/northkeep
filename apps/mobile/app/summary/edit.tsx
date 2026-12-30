import React, { useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text } from 'react-native';
import { useHeaderHeight } from 'expo-router/react-navigation';
import { Redirect, Stack, router, useLocalSearchParams } from 'expo-router';
import { plainSummaryText } from '@northkeep/core';
import { useSharedScopes } from '../../src/hooks';
import { addBoxNote } from '../../src/lib/memory-view';
import { showToast } from '../../src/lib/toast';
import { useVaultSession, type VaultSession } from '../../src/lib/vault-session';
import { BigInput } from '../../src/simple';
import { Button, ErrorNote, FieldLabel, colors, type } from '../../src/ui';

interface Draft {
  title: string;
  text: string;
  revision: string | null;
}

function startDraft(session: VaultSession, params: { key: string; scope: string; title?: string; fresh?: string }): Draft | null {
  try {
    const page = session.getLivingPage(params.key, params.scope);
    return { title: page.title, text: plainSummaryText(page.content), revision: page.revision };
  } catch {
    return params.fresh ? { title: params.title ?? '', text: '', revision: null } : null;
  }
}

export default function EditSummary() {
  const session = useVaultSession();
  const headerHeight = useHeaderHeight();
  const params = useLocalSearchParams<{ key: string; scope: string; title?: string; fresh?: string }>();
  const { shared, loading } = useSharedScopes();
  const [draft] = useState(() => startDraft(session, params));
  const [title, setTitle] = useState(draft?.title ?? '');
  const [text, setText] = useState(draft?.text ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (session.status !== 'unlocked') return <Redirect href="/unlock" />;
  if (!draft) return <Text style={styles.missing}>This summary is gone.</Text>;
  const { revision } = draft;
  const note = loading ? null : addBoxNote(shared, params.scope);

  async function onSave() {
    setBusy(true);
    setError(null);
    try {
      await session.saveLivingPage({ key: params.key, scope: params.scope, title, text, expectedRevision: revision });
      showToast('Saved');
      if (revision === null) router.replace({ pathname: '/summary', params: { key: params.key, scope: params.scope } });
      else router.back();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined} keyboardVerticalOffset={headerHeight}>
      <Stack.Screen options={{ title: revision === null ? 'New summary' : 'Edit summary' }} />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive">
        <FieldLabel style={styles.label}>Name</FieldLabel>
        <BigInput value={title} onChangeText={setTitle} accessibilityLabel="Name" />
        <FieldLabel style={styles.label}>Summary</FieldLabel>
        <BigInput value={text} onChangeText={setText} multiline accessibilityLabel="Summary" style={styles.body} />
        {note ? <Text style={styles.warn}>{note}</Text> : null}
        <ErrorNote message={error} />
        <Button title="Save" onPress={() => void onSave()} busy={busy} disabled={title.trim() === '' || text.trim() === ''} />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, paddingBottom: 48, gap: 12 },
  label: { marginTop: 0, marginBottom: -6 },
  body: { minHeight: 200 },
  warn: { ...type.footnote, color: colors.warnText },
  missing: { ...type.body, color: colors.muted, textAlign: 'center', padding: 32 },
});
