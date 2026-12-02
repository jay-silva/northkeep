import React, { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Redirect } from 'expo-router';
import type { MemoryType } from '@northkeep/core';
import { useVaultSession } from '../src/lib/vault-session';
import { Button, ErrorNote, FieldLabel, TypeChips, colors, type } from '../src/ui';

export default function CaptureScreen() {
  const session = useVaultSession();
  const [content, setContent] = useState('');
  const [memType, setMemType] = useState<MemoryType>('semantic');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const inboxItems = useMemo(
    () => session.entries.filter((e) => e.scope === 'inbox' && e.superseded_at === null && e.forgotten_at === null),
    [session.entries],
  );

  if (session.status !== 'unlocked') {
    return <Redirect href={session.status === 'unlinked' ? '/onboarding' : '/unlock'} />;
  }

  const onCapture = async () => {
    const trimmed = content.trim();
    if (!trimmed) {
      setError('Enter something to capture to inbox.');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await session.addMemory({
        content: trimmed,
        type: memType,
        scope: 'inbox',
        source: 'mobile:capture',
        sourceModel: null,
        confidence: 1.0,
      });
      setContent('');
      setNotice('Captured to inbox.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onPromote = async (id: string, targetScope: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await session.promoteInbox(id, targetScope);
      setNotice(`Promoted to ${targetScope}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <FieldLabel>Quick Capture (Inbox)</FieldLabel>
      <TextInput
        value={content}
        onChangeText={setContent}
        placeholder="Capture a quick note, task, or idea..."
        placeholderTextColor={colors.muted}
        multiline
        style={[styles.input, styles.multiline]}
      />
      <TypeChips value={memType} onChange={setMemType} />
      <View style={styles.spacer} />
      <Button title="Capture to inbox" busy={busy} onPress={() => void onCapture()} />

      {notice ? <Text style={styles.notice}>{notice}</Text> : null}
      <ErrorNote message={error} />

      <FieldLabel>Unfiled inbox ({inboxItems.length})</FieldLabel>
      {inboxItems.length === 0 ? (
        <Text style={styles.mutedText}>Inbox is empty.</Text>
      ) : (
        inboxItems.map((item) => (
          <View key={item.id} style={styles.card}>
            <Text style={styles.bodyText}>{item.content}</Text>
            <View style={styles.row}>
              <Button
                title="Promote: personal"
                kind="secondary"
                disabled={busy}
                onPress={() => void onPromote(item.id, 'personal')}
                style={styles.halfBtn}
              />
              <Button
                title="Promote: work"
                kind="secondary"
                disabled={busy}
                onPress={() => void onPromote(item.id, 'work')}
                style={styles.halfBtn}
              />
            </View>
          </View>
        ))
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 20, paddingBottom: 48 },
  input: {
    backgroundColor: colors.card,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    color: colors.text,
    padding: 12,
    ...type.body,
    marginBottom: 12,
  },
  multiline: { minHeight: 96, textAlignVertical: 'top' },
  spacer: { height: 12 },
  notice: { ...type.subhead, color: colors.accent, marginTop: 10 },
  mutedText: { ...type.subhead, color: colors.muted },
  card: {
    backgroundColor: colors.card,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    marginBottom: 12,
  },
  bodyText: { ...type.body, color: colors.text, marginBottom: 10 },
  row: { flexDirection: 'row', gap: 8 },
  halfBtn: { flex: 1 },
});
