import React from 'react';
import { ScrollView, StyleSheet, Text } from 'react-native';
import { Redirect, Stack, useLocalSearchParams } from 'expo-router';
import { namedText } from '@northkeep/core';
import { linesOnlyIn, markedRuns, savedVersions } from '../../src/lib/version-view';
import { useVaultSession } from '../../src/lib/vault-session';
import { Pieces } from '../../src/ChangeText';
import { colors, editorialFont, type } from '../../src/ui';

/** One version, word for word: waiting, or already set aside. */
export default function FullRecord() {
  const session = useVaultSession();
  const { slug, id } = useLocalSearchParams<{ slug: string; id: string }>();
  if (session.status !== 'unlocked') return <Redirect href="/unlock" />;
  const w = session.waitingVersions.find((v) => v.project === slug);
  const waiting = w?.rows.find((r) => r.server_id === id);
  const text = waiting?.content ?? savedVersions(session.entries, slug ?? '').find((v) => v.id === id)?.content;
  const other = waiting && w ? w.local.content : null;
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Stack.Screen options={{ title: 'Full record' }} />
      <Text style={styles.title} accessibilityRole="header">
        Full record
      </Text>
      {text === undefined ? (
        <Text style={styles.small}>This version is not here any more.</Text>
      ) : (
        <>
          <Text style={styles.small}>
            Kept word for word for your AI apps.{other !== null && linesOnlyIn(text, other).length > 0 ? ' What yours doesn’t have is marked.' : ''}
          </Text>
          <Text style={styles.record} selectable>
            {(other === null ? [{ text, only: false }] : markedRuns(text, other)).map((run, i) => (
              <Text key={i} style={run.only ? styles.only : null}>
                <Pieces pieces={namedText(run.text)} />
              </Text>
            ))}
          </Text>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 20, paddingBottom: 48, gap: 14 },
  title: { fontFamily: editorialFont, fontSize: 26, lineHeight: 32, fontWeight: '600', color: colors.text },
  small: { ...type.footnote, color: colors.muted },
  record: { ...type.body, lineHeight: 23, color: colors.text },
  only: { color: colors.accent, fontWeight: '600' },
});
