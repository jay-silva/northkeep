import React, { useEffect, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Redirect, Stack, router, useLocalSearchParams } from 'expo-router';
import {
  FILE_ACCESS_LABELS,
  FILE_TYPE_LABELS,
  continueRequest,
  projectDetail,
  updatedLabel,
  type MilestoneLine,
  type MilestonesView,
  type TextBlock,
} from '../../src/lib/projects';
import type { ProjectFileReference } from '@northkeep/core';
import { MilestoneTrack } from '../../src/MilestoneTrack';
import { useSharedScopes } from '../../src/hooks';
import { VERSIONS_ROW_NOTE, savedVersions, versionsTitle } from '../../src/lib/version-view';
import { useVaultSession } from '../../src/lib/vault-session';
import { CopyBox, Expand, LineRow, Tag, TextLink } from '../../src/simple';
import { Button, colors, editorialFont, type } from '../../src/ui';

export default function ProjectDetailScreen() {
  const session = useVaultSession();
  const { slug } = useLocalSearchParams<{ slug: string }>();
  const { shared } = useSharedScopes();
  const [readMore, setReadMore] = useState(false);
  const [allNext, setAllNext] = useState(false);
  const [copying, setCopying] = useState(false);
  const result = useMemo(
    () => projectDetail(session.entries, typeof slug === 'string' ? slug : ''),
    [session.entries, slug],
  );

  const { clearVersionNotice } = session;
  useEffect(() => clearVersionNotice, [clearVersionNotice]);

  if (session.status !== 'unlocked') return <Redirect href="/unlock" />;
  if (!result.ok) {
    return (
      <View style={styles.missing}>
        <Text style={styles.missingText}>{result.message}</Text>
      </View>
    );
  }
  const d = result.detail;
  const waiting = session.waitingVersions.find((w) => w.project === d.slug);
  const notice = session.versionNotice?.project === d.slug ? session.versionNotice : null;
  const saved = savedVersions(session.entries, d.slug).length;
  const questions = d.decisions.length + d.openQuestions.length;
  const fileCount = d.files.length || (d.filesText ? 1 : 0);
  const next = allNext ? d.nextActions : d.nextActions.slice(0, 1);
  const longNext = d.nextActions.length > 1 || (d.nextActions[0]?.text.length ?? 0) > 120;

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Stack.Screen options={{ title: 'Project' }} />
      <Text style={styles.title} accessibilityRole="header">
        {d.name}
      </Text>
      {d.draft || shared?.has(`project:${d.slug}`) ? (
        <View style={styles.tags}>
          {d.draft ? <Tag text="Draft" /> : null}
          {shared?.has(`project:${d.slug}`) ? <Tag text="Shared" warn /> : null}
        </View>
      ) : null}

      {notice ? (
        <View style={styles.next} accessibilityRole="alert">
          <Text style={styles.nextText}>{notice.done}</Text>
          {notice.note ? <Text style={styles.small}>{notice.note}</Text> : null}
          {notice.tooLong && session.getMemory(notice.tooLong) ? <TextLink title="Open that memory" onPress={() => router.push(`/memory/${notice.tooLong}`)} /> : null}
        </View>
      ) : null}
      {waiting ? <LineRow title={versionsTitle(waiting)} note={VERSIONS_ROW_NOTE} onPress={() => router.push({ pathname: '/versions', params: { slug: d.slug } })} /> : null}

      {readMore ? <Blocks blocks={d.status} empty="Nothing written yet." /> : <Text style={styles.lead}>{d.lead}</Text>}
      {readMore ? (
        <Text style={styles.small}>
          {updatedLabel(d.updatedAt)}
          {d.appName && d.appName !== 'northkeep-app' ? ` by ${d.appName}` : ''}
        </Text>
      ) : null}
      <TextLink title={readMore ? 'Show less' : 'Read more'} expanded={readMore} onPress={() => setReadMore(!readMore)} />

      <View style={styles.next}>
        <Text style={styles.nextTop}>Next</Text>
        {next.length === 0 ? <Text style={styles.small}>Nothing yet.</Text> : null}
        {next.map((block, i) => (
          <Text key={i} style={styles.nextText} numberOfLines={allNext ? undefined : 4}>
            {allNext && d.nextActions.length > 1 ? `${i + 1}. ` : ''}
            {block.text}
          </Text>
        ))}
        {longNext ? (
          <TextLink
            title={allNext ? 'Show less' : d.nextActions.length > 1 ? `Show all ${d.nextActions.length}` : 'Read more'}
            expanded={allNext}
            onPress={() => setAllNext(!allNext)}
          />
        ) : null}
      </View>

      <View style={styles.buttons}>
        <Button title="Continue" style={styles.button} onPress={() => setCopying(true)} />
        <Button title="Update" kind="secondary" style={styles.button} onPress={() => router.push({ pathname: '/project-update', params: { slug: d.slug } })} />
      </View>
      {copying ? <CopyBox text={continueRequest(d)} /> : null}

      <View>
        <Expand title="Steps" count={d.milestones.kind === 'plan' ? `${d.milestones.passed} of ${d.milestones.total}` : null}>
          <Steps view={d.milestones} />
        </Expand>
        {saved > 0 ? <LineRow title="Saved versions" note={`${saved} set aside`} onPress={() => router.push({ pathname: '/versions/saved', params: { slug: d.slug } })} /> : null}
        <Expand title="More">
          <View style={styles.inner}>
            {questions > 0 ? (
              <Expand title="Decisions and open questions" count={String(questions)}>
                <Blocks blocks={d.openQuestions.map((b) => ({ ...b, text: `Open: ${b.text}` }))} />
                <Blocks blocks={d.decisions.map((b) => ({ ...b, text: `Decision: ${b.text}` }))} />
              </Expand>
            ) : null}
            {fileCount > 0 ? (
              <Expand title="Files" count={String(fileCount)}>
                <Files files={d.files} text={d.filesText} />
              </Expand>
            ) : null}
            {d.whatWhy.length > 0 ? (
              <Expand title="About">
                <Blocks blocks={d.whatWhy} />
              </Expand>
            ) : null}
            <Expand title="History" count={d.log.length > 0 ? String(d.log.length) : null}>
              {d.log.length === 0 ? <Text style={styles.small}>Nothing yet.</Text> : d.log.map((entry, i) => <Item key={i} text={entry} />)}
            </Expand>
          </View>
        </Expand>
      </View>
    </ScrollView>
  );
}

function Files({ files, text }: { files: ProjectFileReference[]; text: string | null }) {
  return (
    <>
      {files.map((file, i) => (
        <View key={i} style={styles.file}>
          <Text style={styles.fileLabel} selectable>
            {file.label}
          </Text>
          <Text style={styles.small}>
            {FILE_TYPE_LABELS[file.type]}, {FILE_ACCESS_LABELS[file.access]}
          </Text>
          <Text style={styles.mono} selectable>
            {file.locator}
          </Text>
          {file.context ? (
            <Text style={styles.body} selectable>
              {file.context}
            </Text>
          ) : null}
        </View>
      ))}
      {text ? (
        <Text style={styles.mono} selectable>
          {text}
        </Text>
      ) : null}
    </>
  );
}

function Steps({ view }: { view: MilestonesView }) {
  switch (view.kind) {
    case 'absent':
      return <Text style={styles.small}>No steps yet.</Text>;
    case 'none':
      return <Text style={styles.small}>No steps planned: {view.reason}</Text>;
    case 'unreadable':
      return <Text style={styles.warn}>These steps cannot be read here. Open NorthKeep on your Mac to repair them.</Text>;
    case 'plan':
      return (
        <>
          <MilestoneTrack passed={view.passed} total={view.total} hasCurrent={view.nowOn !== null} />
          {view.lines.map((line, i) => (
            <MilestoneRow key={line.id} line={line} last={i === view.lines.length - 1} />
          ))}
        </>
      );
  }
}

function Blocks({ blocks, empty }: { blocks: TextBlock[]; empty?: string }) {
  if (blocks.length === 0) return empty ? <Text style={styles.small}>{empty}</Text> : null;
  return (
    <>
      {blocks.map((block, i) =>
        block.kind === 'item' ? (
          <Item key={i} text={block.text} />
        ) : (
          <Text key={i} style={styles.paragraph} selectable>
            {block.text}
          </Text>
        ),
      )}
    </>
  );
}

function MilestoneRow({ line, last }: { line: MilestoneLine; last: boolean }) {
  const passed = line.mark === 'you' || line.mark === 'agent';
  return (
    <View style={[styles.milestone, line.mark === 'current' && styles.milestoneCurrent, last && styles.milestoneLast]} accessible accessibilityLabel={line.label}>
      <View style={[styles.dot, line.mark === 'you' && styles.dotYou, line.mark === 'agent' && styles.dotAgent, line.mark === 'current' && styles.dotCurrent]}>
        {passed ? <Text style={[styles.check, line.mark === 'agent' && styles.checkAgent]}>{'✓'}</Text> : null}
        {line.mark === 'current' ? <View style={styles.dotInner} /> : null}
      </View>
      <View style={styles.milestoneText}>
        <Text style={[styles.milestoneTitle, passed && styles.milestoneTitlePassed]} selectable>
          {line.title}
        </Text>
        {line.sub ? <Text style={styles.milestoneSub} selectable>{line.sub}</Text> : null}
      </View>
    </View>
  );
}

function Item({ text }: { text: string }) {
  return (
    <View style={styles.item}>
      <Text style={styles.bullet} accessibilityElementsHidden importantForAccessibility="no">
        {'•'}
      </Text>
      <Text style={styles.itemText} selectable>
        {text}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 20, paddingBottom: 48, gap: 12 },
  missing: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32, backgroundColor: colors.bg },
  missingText: { ...type.body, color: colors.muted, textAlign: 'center' },
  title: { fontFamily: editorialFont, fontSize: 26, lineHeight: 32, fontWeight: '600', color: colors.text },
  tags: { flexDirection: 'row', gap: 8 },
  lead: { ...type.callout, fontWeight: '400', lineHeight: 23, color: colors.text },
  small: { ...type.footnote, color: colors.muted },
  next: { backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1, borderRadius: 14, padding: 16, gap: 6 },
  nextTop: { ...type.subhead, color: colors.accent, fontWeight: '600' },
  nextText: { ...type.callout, lineHeight: 23, color: colors.text },
  buttons: { flexDirection: 'row', gap: 10 },
  button: { flex: 1 },
  inner: { paddingLeft: 12 },
  warn: { ...type.body, color: colors.warnText },
  milestone: { flexDirection: 'row', gap: 12, paddingVertical: 12, minHeight: 44, borderBottomWidth: 1, borderBottomColor: colors.border },
  milestoneLast: { borderBottomWidth: 0 },
  milestoneCurrent: { backgroundColor: colors.card, marginHorizontal: -20, paddingHorizontal: 17, borderLeftWidth: 3, borderLeftColor: colors.accent },
  dot: { width: 22, height: 22, borderRadius: 11, borderWidth: 2, borderColor: colors.border, alignItems: 'center', justifyContent: 'center', marginTop: 1 },
  dotYou: { backgroundColor: colors.accentStrong, borderColor: colors.accentStrong },
  dotAgent: { borderColor: colors.accent },
  dotCurrent: { borderColor: colors.accent },
  dotInner: { width: 9, height: 9, borderRadius: 5, backgroundColor: colors.accent },
  check: { fontSize: 12, lineHeight: 14, fontWeight: '700', color: '#ffffff' },
  checkAgent: { color: colors.accent },
  milestoneText: { flex: 1 },
  milestoneTitle: { ...type.body, color: colors.text },
  milestoneTitlePassed: { color: colors.muted },
  milestoneSub: { ...type.footnote, color: colors.muted, marginTop: 3 },
  paragraph: { ...type.body, color: colors.text, marginBottom: 8 },
  body: { ...type.body, color: colors.text, marginTop: 4 },
  item: { flexDirection: 'row', gap: 8, marginBottom: 8 },
  bullet: { ...type.body, color: colors.muted },
  itemText: { ...type.body, color: colors.text, flex: 1 },
  file: {
    backgroundColor: colors.card,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 12,
    marginBottom: 8,
  },
  fileLabel: { ...type.callout, color: colors.text },
  mono: { ...type.footnote, color: colors.text, fontFamily: 'Menlo', marginTop: 4 },
});
