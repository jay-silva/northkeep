import React, { useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Redirect, Stack, router, useLocalSearchParams } from 'expo-router';
import { namedText } from '@northkeep/core';
import type { WaitingVersions } from '@northkeep/sync';
import { classifyConnectorError } from '../../src/lib/connect-flow';
import { memoryTitle } from '../../src/lib/memory-view';
import { USE_CONFIRM_BODY, USE_CONFIRM_TITLE, linesOnlyIn, linesToList, statusSentence, versionBase, versionWriter } from '../../src/lib/version-view';
import { useVaultSession } from '../../src/lib/vault-session';
import { Pieces } from '../../src/ChangeText';
import { Sheet } from '../../src/simple';
import { Button, ErrorNote, colors, editorialFont, type } from '../../src/ui';

const LINES_SHOWN = 3;

export default function OneVersion() {
  const session = useVaultSession();
  const { slug, id } = useLocalSearchParams<{ slug: string; id: string }>();
  /** The version as it read when the question opened, so a refresh behind it can't change what a yes means. */
  const [asking, setAsking] = useState<WaitingVersions | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const pressed = useRef(false);
  if (session.status !== 'unlocked') return <Redirect href="/unlock" />;
  const w = session.waitingVersions.find((v) => v.project === slug);
  const row = w?.rows.find((r) => r.server_id === id);

  async function takeThis() {
    if (pressed.current || asking === null) return;
    pressed.current = true;
    setBusy(true);
    setMessage(null);
    try {
      const result = await session.review.settleVersions(asking, { kind: 'use', server_id: id });
      if (result.kind === 'done') {
        router.dismissTo(`/project/${asking.project}`);
        return;
      }
      setMessage(result.message);
      await session.review.refresh();
    } catch (err) {
      setMessage(classifyConnectorError(err).message);
    } finally {
      pressed.current = false;
      setBusy(false);
      setAsking(null);
    }
  }

  if (!w || !row) {
    return (
      <View style={styles.empty}>
        <Stack.Screen options={{ title: 'Version' }} />
        <ErrorNote message={message} />
        <Text style={styles.lead}>This version is not waiting any more.</Text>
        <Button title="Back to the project" onPress={() => router.dismissTo(`/project/${slug}`)} />
      </View>
    );
  }
  const base = versionBase(row, w, new Date());
  const status = statusSentence(row.content);
  const only = linesOnlyIn(row.content, w.local.content);
  const listed = linesToList(only, status, LINES_SHOWN);
  return (
    <View style={styles.screen}>
      <Stack.Screen options={{ title: 'Version' }} />
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title} accessibilityRole="header">
          {versionWriter(row)}
        </Text>
        {base ? <Text style={styles.small}>{base[0]!.toUpperCase() + base.slice(1)}</Text> : null}
        {status ? (
          <Text style={styles.status}>
            <Pieces pieces={namedText(status)} />
          </Text>
        ) : null}
        <ErrorNote message={message} />
        {row.pass_changes.length > 0 ? (
          <View style={styles.notice}>
            <Text style={styles.noticeTitle}>Using this one changes your finished steps</Text>
            {row.pass_changes.map((change, i) => (
              <Text key={i} style={styles.noticeText}>
                <Pieces pieces={namedText(change.text)} />
              </Text>
            ))}
          </View>
        ) : null}
        {listed.shown.length > 0 || listed.rest ? (
          <View>
            <Text style={styles.section} accessibilityRole="header">
              Only in this one
            </Text>
            {listed.shown.map((line, i) => (
              <Text key={i} style={styles.line}>
                <Pieces pieces={namedText(memoryTitle(line, true))} />
              </Text>
            ))}
            {listed.rest ? (
              <Text style={styles.more}>The rest is in the full record.</Text>
            ) : null}
          </View>
        ) : only.length > 0 ? null : (
          <Text style={styles.lead}>It has nothing yours doesn’t.</Text>
        )}
        <Button title="Use this one instead" kind="secondary" disabled={busy} onPress={() => setAsking(w)} />
        <Button title="Read the full record" kind="secondary" disabled={busy} onPress={() => router.push({ pathname: '/versions/full', params: { slug: w.project, id: row.server_id } })} />
      </ScrollView>
      {asking ? (
        <Sheet
          title={USE_CONFIRM_TITLE}
          actions={
            <>
              <Button title="Use this one" busy={busy} disabled={busy} onPress={() => void takeThis()} />
              <Button title="Cancel" kind="secondary" disabled={busy} onPress={() => setAsking(null)} />
            </>
          }
        >
          <Text style={styles.lead}>{USE_CONFIRM_BODY}</Text>
        </Sheet>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 20, paddingBottom: 48, gap: 14 },
  empty: { flex: 1, backgroundColor: colors.bg, padding: 20, gap: 16 },
  title: { fontFamily: editorialFont, fontSize: 26, lineHeight: 32, fontWeight: '600', color: colors.text },
  lead: { ...type.callout, lineHeight: 23, color: colors.text },
  small: { ...type.footnote, color: colors.muted },
  status: { ...type.callout, fontWeight: '600', lineHeight: 23, color: colors.text },
  section: { ...type.callout, fontWeight: '600', color: colors.text, marginTop: 8 },
  line: { ...type.body, color: colors.text, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: colors.border },
  more: { ...type.footnote, color: colors.muted, paddingVertical: 12 },
  notice: { backgroundColor: colors.card, borderColor: colors.warnText, borderWidth: 1, borderRadius: 14, padding: 16, gap: 8 },
  noticeTitle: { ...type.body, fontWeight: '600', color: colors.text },
  noticeText: { ...type.body, color: colors.text },
});
