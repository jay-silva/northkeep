import React from 'react';
import { ScrollView, StyleSheet, Text } from 'react-native';
import { Redirect, Stack, router, useLocalSearchParams } from 'expo-router';
import { namedText } from '@northkeep/core';
import { savedVersions, savedWhen, statusSentence, versionWriter } from '../../src/lib/version-view';
import { useVaultSession } from '../../src/lib/vault-session';
import { LineRow } from '../../src/simple';
import { colors, editorialFont, type } from '../../src/ui';

/** A row takes plain text, so a hidden character's name goes in the words. */
function namedLine(text: string | null): string | null {
  return text === null ? null : namedText(text).map((piece) => (piece.note ? `${piece.text} (${piece.note}) ` : piece.text)).join('');
}

export default function SavedVersions() {
  const session = useVaultSession();
  const { slug } = useLocalSearchParams<{ slug: string }>();
  if (session.status !== 'unlocked') return <Redirect href="/unlock" />;
  const saved = savedVersions(session.entries, slug ?? '');
  const now = new Date();
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Stack.Screen options={{ title: 'Saved versions' }} />
      <Text style={styles.title} accessibilityRole="header">
        Saved versions
      </Text>
      {saved.length === 0 ? <Text style={styles.small}>Nothing here yet.</Text> : null}
      {saved.map((v) => (
        <LineRow
          key={v.id}
          title={`${versionWriter(v)}, set aside ${savedWhen(v.saved_at, now)}`}
          note={namedLine(statusSentence(v.content))}
          onPress={() => router.push({ pathname: '/versions/full', params: { slug: slug ?? '', id: v.id } })}
        />
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 20, paddingBottom: 48 },
  title: { fontFamily: editorialFont, fontSize: 26, lineHeight: 32, fontWeight: '600', color: colors.text, marginBottom: 8 },
  small: { ...type.footnote, color: colors.muted },
});
