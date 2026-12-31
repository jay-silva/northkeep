import React, { useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Redirect, Stack, router, useLocalSearchParams } from 'expo-router';
import { namedText } from '@northkeep/core';
import { classifyConnectorError } from '../../src/lib/connect-flow';
import { extraLine, hasNewerWork, linesOnlyIn, othersSafe, savedWhen, statusSentence, versionBase, versionWriter, versionsLead, versionsTitle } from '../../src/lib/version-view';
import { useVaultSession } from '../../src/lib/vault-session';
import { Pieces } from '../../src/ChangeText';
import { LineRow, Say } from '../../src/simple';
import { Button, ErrorNote, colors, editorialFont, type } from '../../src/ui';

export default function ChooseVersion() {
  const session = useVaultSession();
  const { slug } = useLocalSearchParams<{ slug: string }>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const pressed = useRef(false);
  if (session.status !== 'unlocked') return <Redirect href="/unlock" />;
  const w = session.waitingVersions.find((v) => v.project === slug);
  const now = new Date();

  async function keepMine() {
    if (pressed.current || !w) return;
    pressed.current = true;
    setBusy(true);
    setMessage(null);
    try {
      const result = await session.review.settleVersions(w, { kind: 'keep' });
      if (result.kind === 'done') {
        router.dismissTo(`/project/${w.project}`);
        return;
      }
      setMessage(result.message);
      await session.review.refresh();
    } catch (err) {
      setMessage(classifyConnectorError(err).message);
    } finally {
      pressed.current = false;
      setBusy(false);
    }
  }

  if (!w) {
    return (
      <View style={styles.empty}>
        <Stack.Screen options={{ title: 'Versions' }} />
        <ErrorNote message={message} />
        <Text style={styles.lead}>Nothing to choose here now.</Text>
        <Button title="Back to the project" onPress={() => router.dismissTo(`/project/${slug}`)} />
      </View>
    );
  }
  const mine = statusSentence(w.local.content);
  const count = w.rows.length;
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Stack.Screen options={{ title: 'Versions' }} />
      <Text style={styles.title} accessibilityRole="header">
        {versionsTitle(w)}
      </Text>
      <Text style={styles.lead}>{versionsLead(w)}</Text>
      <ErrorNote message={message} />
      <View style={styles.box}>
        <Text style={styles.small}>Yours, saved {savedWhen(w.local.updated_at, now)}</Text>
        <Text style={styles.status}>{mine === null ? 'Nothing written yet.' : <Pieces pieces={namedText(mine)} />}</Text>
        <Button title="Keep mine" kind={hasNewerWork(w) ? 'secondary' : 'primary'} busy={busy} disabled={busy} onPress={() => void keepMine()} />
      </View>
      <Say strong="Nothing is lost.">{othersSafe(count)}</Say>
      <Text style={styles.section} accessibilityRole="header">
        {count === 1 ? 'The other one' : `The other ${count}`}
      </Text>
      <View>
        {w.rows.map((row) => (
          <LineRow
            key={row.server_id}
            title={[versionWriter(row), versionBase(row, w, now)].filter(Boolean).join(', ')}
            note={extraLine(linesOnlyIn(row.content, w.local.content).length)}
            onPress={() => {
              if (!busy) router.push({ pathname: '/versions/one', params: { slug: w.project, id: row.server_id } });
            }}
          />
        ))}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 20, paddingBottom: 48, gap: 14 },
  empty: { flex: 1, backgroundColor: colors.bg, padding: 20, gap: 16 },
  title: { fontFamily: editorialFont, fontSize: 26, lineHeight: 32, fontWeight: '600', color: colors.text },
  lead: { ...type.callout, lineHeight: 23, color: colors.text },
  small: { ...type.footnote, color: colors.muted },
  box: { backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1, borderRadius: 14, padding: 16, gap: 12 },
  status: { ...type.callout, fontWeight: '600', lineHeight: 23, color: colors.text },
  section: { ...type.callout, fontWeight: '600', color: colors.text, marginTop: 8 },
});
