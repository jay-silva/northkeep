import React, { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Redirect, Stack, router, useLocalSearchParams } from 'expo-router';
import { useSharedScopes } from '../../src/hooks';
import { SHARING_UNKNOWN, firstPoints, memoryTitle, refreshSummaryRequest, summaryPoints, type SummaryPoint } from '../../src/lib/memory-view';
import { useVaultSession } from '../../src/lib/vault-session';
import { CopyBox, Expand, LineRow, Tag, TextLink } from '../../src/simple';
import { Button, colors, editorialFont, type } from '../../src/ui';

export default function SummaryScreen() {
  const session = useVaultSession();
  const params = useLocalSearchParams<{ key: string; scope: string }>();
  const { shared, loading } = useSharedScopes();
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const page = useMemo(() => {
    if (session.status !== 'unlocked') return null;
    try {
      return session.getLivingPage(params.key, params.scope);
    } catch {
      return null;
    }
  }, [session, params.key, params.scope]);
  const update = useMemo(
    () => (page ? session.listLivingPageProposals().find((p) => p.key === page.key && p.scope === page.scope) : undefined),
    [session, page],
  );

  if (session.status !== 'unlocked') return <Redirect href="/unlock" />;
  if (!page) return <Text style={styles.missing}>This summary is gone.</Text>;

  const points = summaryPoints(page);
  const short = firstPoints(points);
  const hasMore = points.length > short.length || short.some((p) => p.text.length > 160);

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Stack.Screen options={{ title: 'Summary' }} />
      <Text style={styles.title} accessibilityRole="header">
        {page.title || page.key}
      </Text>
      {shared?.has(page.scope) ? (
        <View style={styles.tags}>
          <Tag text="Shared" warn />
        </View>
      ) : null}
      {!loading && shared === null ? <Text style={styles.warn}>{SHARING_UNKNOWN}</Text> : null}
      {update ? <LineRow title="An app suggested a change" onPress={() => router.push({ pathname: '/summary/change', params: { id: update.id } })} /> : null}

      <View style={styles.points}>
        {points.length === 0 ? <Text style={styles.small}>Nothing written yet.</Text> : null}
        {(open ? points : short).map((point, i) => (
          <Point key={i} point={point} open={open} />
        ))}
      </View>
      {hasMore ? <TextLink title={open ? 'Show less' : 'Read more'} expanded={open} onPress={() => setOpen(!open)} /> : null}

      <View style={styles.buttons}>
        <Button title="Edit" style={styles.button} onPress={() => router.push({ pathname: '/summary/edit', params: { key: page.key, scope: page.scope } })} />
        <Button title="Refresh" kind="secondary" style={styles.button} onPress={() => setRefreshing(true)} />
      </View>
      {page.dirty && !refreshing ? <Text style={styles.small}>Your memories changed since this was written.</Text> : null}
      {refreshing ? <CopyBox text={refreshSummaryRequest(page)} /> : null}

      {page.cited_ids.length > 0 ? (
        <Expand title={`From ${page.cited_ids.length} ${page.cited_ids.length === 1 ? 'memory' : 'memories'}`}>
          {page.cited_ids.map((id, i) => {
            const memory = session.getMemory(id);
            const label = `${i + 1}. ${memory ? memoryTitle(memory.content) : 'Changed or deleted'}`;
            return memory ? (
              <LineRow key={id} title={label} onPress={() => router.push(`/memory/${id}`)} />
            ) : (
              <Text key={id} style={styles.gone}>
                {label}
              </Text>
            );
          })}
        </Expand>
      ) : null}
    </ScrollView>
  );
}

function Point({ point, open }: { point: SummaryPoint; open: boolean }) {
  if (point.kind === 'heading') {
    return (
      <Text style={styles.heading} accessibilityRole="header">
        {point.text}
      </Text>
    );
  }
  return (
    <View style={styles.point}>
      <Text style={styles.dot} accessibilityElementsHidden importantForAccessibility="no">
        •
      </Text>
      <Text style={styles.pointText} selectable numberOfLines={open ? undefined : 3}>
        {point.text}
        {open && point.sources.length > 0 ? <Text style={styles.source}>{`  ${point.sources.join(', ')}`}</Text> : null}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 20, paddingBottom: 48, gap: 12 },
  title: { fontFamily: editorialFont, fontSize: 26, lineHeight: 32, fontWeight: '600', color: colors.text },
  tags: { flexDirection: 'row' },
  points: { gap: 10 },
  heading: { ...type.subhead, color: colors.muted, fontWeight: '600', marginTop: 8 },
  point: { flexDirection: 'row', gap: 10 },
  dot: { ...type.callout, color: colors.accent },
  pointText: { ...type.callout, fontWeight: '400', lineHeight: 23, color: colors.text, flex: 1 },
  source: { ...type.caption, color: colors.muted },
  buttons: { flexDirection: 'row', gap: 10 },
  button: { flex: 1 },
  small: { ...type.footnote, color: colors.muted },
  warn: { ...type.footnote, color: colors.warnText },
  gone: { ...type.subhead, color: colors.muted, paddingVertical: 12 },
  missing: { ...type.body, color: colors.muted, textAlign: 'center', padding: 32 },
});
