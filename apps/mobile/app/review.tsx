import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Redirect, router } from 'expo-router';
import type { GardenerTemporalItem, LivingPageProposalView } from '@northkeep/core';
import { namedText, viewChange } from '@northkeep/core';
import { boxWindows, needsShowAll, type AcceptedLine, type NeedsYesItem } from '@northkeep/sync';
import type { ReviewResult, ReviewView } from '../src/lib/review-flow';
import {
  REVIEW_ALL_DONE,
  REVIEW_FORGET_CONFIRM_BODY,
  REVIEW_FORGET_CONFIRM_TITLE,
  REVIEW_FORGOTTEN_LINE,
  REVIEW_NOTHING_ACCEPTED,
  REVIEW_REPORTED_FACT,
  REVIEW_REPORTED_WORDS,
  REVIEW_SECTION_ACCEPTED,
  REVIEW_UNDO_BOTH_BODY,
  REVIEW_UNDO_CONFIRM_BODY,
  REVIEW_UNDO_CONFIRM_TITLE,
  REVIEW_VOID_LINE,
  acceptedLead,
  answerAppLine,
  answerYesLine,
  buttonLabels,
  chatSinceLine,
  checkedLine,
  reportedAnswer,
  reportedLead,
  retiredLabel,
  dayLabel,
  dueLine,
  hiddenLine,
  reviewHeading,
  sourceLines,
  waitingOnMacLine,
  yesLine,
} from '../src/lib/review-view';
import { memoryTitle } from '../src/lib/memory-view';
import { showToast } from '../src/lib/toast';
import { classifyConnectorError } from '../src/lib/connect-flow';
import { versionsTitle } from '../src/lib/version-view';
import { projectRows } from '../src/lib/projects';
import { useVaultSession } from '../src/lib/vault-session';
import { ChangeText, Pieces } from '../src/ChangeText';
import { keepPlace, spoken } from '../src/lib/change-words';
import { SummaryChange } from '../src/SummaryChange';
import { Expand, LineRow, SyncNotice, TextLink } from '../src/simple';
import { Button, ErrorNote, colors, type, useAnnounce } from '../src/ui';

type Waiting =
  | { kind: 'change'; id: string; item: NeedsYesItem }
  | { kind: 'summary'; id: string; proposal: LivingPageProposalView }
  | { kind: 'reminder'; id: string; reminder: GardenerTemporalItem };

export default function Review() {
  const session = useVaultSession();
  const [view, setView] = useState<ReviewView | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const [since, setSince] = useState(0);
  // Items put off for this visit go to the back of the line, never out of it.
  const [skipped, setSkipped] = useState<string[]>([]);
  const shown = useRef<string | null>(null);
  const answered = useRef(new Set<string>()).current;
  useAnnounce(notice);
  const scroll = useRef<ScrollView>(null);
  // The message sits at the top; someone pressing Undo is further down.
  useEffect(() => {
    if (error || notice) scroll.current?.scrollTo({ y: 0 });
  }, [error, notice]);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const next = await session.review.refresh({ looked: true });
      setView(next);
      setSince((n) => Math.max(n, next.chat_since));
    } catch (err) {
      const outcome = classifyConnectorError(err);
      setError(outcome.message);
    }
  }, [session.review]);

  useEffect(() => {
    if (session.status === 'unlocked') void refresh();
  }, [session.status, refresh]);

  const queue = useMemo((): Waiting[] => {
    if (session.status !== 'unlocked') return [];
    const all: Waiting[] = [
      ...(view?.items ?? []).map((item) => ({ kind: 'change' as const, id: item.id, item })),
      ...session.listLivingPageProposals().map((proposal) => ({ kind: 'summary' as const, id: proposal.id, proposal })),
      ...session.listReminders().flatMap((reminder) => (reminder.id ? [{ kind: 'reminder' as const, id: reminder.id, reminder }] : [])),
    ];
    return all.sort((a, b) => skipped.lastIndexOf(a.id) - skipped.lastIndexOf(b.id));
  }, [session, view, skipped]);

  const names = useMemo(() => new Map(session.waitingVersions.length === 0 ? [] : projectRows(session.entries).map((p) => [p.slug, p.name])), [session.entries, session.waitingVersions]);

  if (session.status === 'locked') return <Redirect href="/unlock" />;
  if (session.status === 'unlinked') return <Redirect href="/onboarding" />;

  async function onPull() {
    setRefreshing(true);
    setNotice(null);
    await refresh();
    setRefreshing(false);
  }

  async function act(id: string, run: () => Promise<ReviewResult | void>) {
    answered.add(id);
    setBusyId(id);
    setError(null);
    setNotice(null);
    try {
      const result = await run();
      if (result && result.kind !== 'done') {
        answered.delete(id);
        setNotice(result.message);
      }
      else if (result && result.note) setNotice(result.note);
      await refresh();
    } catch (err) {
      answered.delete(id);
      setError(classifyConnectorError(err).message);
    } finally {
      setBusyId(null);
    }
  }

  function onYes(item: NeedsYesItem) {
    const run = () => act(item.id, () => session.review.yes(item, opened[item.id] === true));
    if (item.kind !== 'forget') return void run();
    Alert.alert(REVIEW_FORGET_CONFIRM_TITLE, REVIEW_FORGET_CONFIRM_BODY, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Forget', style: 'destructive', onPress: () => void run() },
    ]);
  }

  function onUndo(line: AcceptedLine) {
    Alert.alert(REVIEW_UNDO_CONFIRM_TITLE, line.state === 'both' ? REVIEW_UNDO_BOTH_BODY : REVIEW_UNDO_CONFIRM_BODY, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Undo', onPress: () => void act(line.id, () => session.review.undo(line)) },
    ]);
  }

  async function onReminderDone(id: string) {
    answered.add(id);
    setBusyId(id);
    setError(null);
    try {
      await session.editMemory(id, { dueAt: null });
      showToast('Done');
    } catch (err) {
      answered.delete(id);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  const now = new Date();
  const { current, gone } = keepPlace(queue, shown.current, answered);
  if (!gone) shown.current = current?.id ?? null;
  const nothingWaits = view !== null && queue.length === 0 && view.items.length === 0 && view.hidden === 0 && view.waiting_on_mac === 0 && view.versions.length === 0;
  const macLine = waitingOnMacLine(view?.waiting_on_mac ?? 0);
  const laterLine = hiddenLine(view?.hidden ?? 0);
  const sinceLine = chatSinceLine(since);

  function renderChange(item: NeedsYesItem) {
    const isOpen = opened[item.id] === true;
    const windows = boxWindows(item.boxes.map((b) => b.text));
    const replace = item.kind === 'replace';
    const cut = !replace && needsShowAll(item);
    const labels = buttonLabels(item.kind);
    const busy = busyId === item.id;
    return (
      <View key={item.id} style={styles.card}>
        <Text style={styles.cardTitle} accessibilityRole="header">{reviewHeading(item.kind)}</Text>
        {sourceLines(item).map((line) => (
          <Text key={line} style={styles.small}>{line}</Text>
        ))}
        {replace ? (
          <View style={styles.box}>
            <ChangeText view={viewChange(item.boxes[0]!.exact ?? item.boxes[0]!.text, item.boxes[1]!.exact ?? item.boxes[1]!.text)} />
          </View>
        ) : null}
        {replace ? <TextLink title={isOpen ? 'Hide the full text' : 'See both in full'} onPress={() => setOpened((o) => ({ ...o, [item.id]: !isOpen }))} /> : null}
        {(replace && !isOpen ? [] : item.boxes).map((box, i) => {
          const w = windows[i]!;
          const text = isOpen || !cut ? box.text : `${w.cut_start ? '… ' : ''}${w.text}${w.cut_end ? ' …' : ''}`;
          return (
            <View key={box.label} style={styles.boxWrap}>
              <Text style={styles.boxLabel}>{box.label}</Text>
              <View style={styles.box} accessible accessibilityLabel={`${box.label}: ${replace ? spoken(namedText(box.exact ?? box.text)) : text}`}>
                <Text style={styles.boxText}>{replace ? <Pieces pieces={namedText(box.exact ?? box.text)} /> : text}</Text>
              </View>
            </View>
          );
        })}
        {cut && !isOpen ? (
          <Pressable
            style={styles.showAll}
            onPress={() => setOpened((o) => ({ ...o, [item.id]: true }))}
            accessibilityRole="button"
            accessibilityLabel="Show all of the text"
          >
            <Text style={styles.showAllText}>Show all</Text>
          </Pressable>
        ) : null}
        {item.report ? (
          <>
            <Text style={styles.small}>{reportedLead(item.app)}</Text>
            <View style={styles.boxWrap}>
              <Text style={styles.boxLabel}>{REVIEW_REPORTED_WORDS}</Text>
              <View style={styles.box} accessible accessibilityLabel={`${REVIEW_REPORTED_WORDS}: ${item.report.said}`}>
                <Text style={styles.boxText}>{item.report.said}</Text>
              </View>
            </View>
            <Text style={styles.reportLine}>{reportedAnswer(item.report.answer)}</Text>
            {item.report.fact ? (
              <View style={styles.boxWrap}>
                <Text style={styles.boxLabel}>{REVIEW_REPORTED_FACT}</Text>
                <View style={styles.box} accessible accessibilityLabel={`${REVIEW_REPORTED_FACT}: ${item.report.fact.text}`}>
                  <Text style={styles.boxText}>{item.report.fact.text}</Text>
                </View>
              </View>
            ) : null}
          </>
        ) : null}
        <Text style={item.kind === 'forget' ? styles.warnLine : styles.small}>{item.report ? answerYesLine(item.report.answer) : yesLine(item.kind)}</Text>
        <View style={styles.buttons}>
          <Button
            title={labels.yes}
            kind={item.kind === 'forget' ? 'danger' : 'primary'}
            style={styles.buttonYes}
            disabled={busyId !== null || (cut && !isOpen)}
            busy={busy}
            onPress={() => onYes(item)}
          />
          <View style={styles.buttonRow}>
            <Button title={labels.no} kind="secondary" style={styles.button} disabled={busyId !== null} onPress={() => void act(item.id, () => session.review.no(item))} />
            <Button title={labels.later} kind="secondary" style={styles.button} disabled={busyId !== null} onPress={() => void act(item.id, () => session.review.notNow(item))} />
          </View>
        </View>
      </View>
    );
  }

  function renderReminder(id: string, reminder: GardenerTemporalItem) {
    const memory = session.getMemory(id);
    return (
      <View key={id} style={styles.card}>
        <Text style={styles.small}>{dueLine(reminder.date, reminder.overdue)}</Text>
        <Pressable onPress={() => router.push(`/memory/${id}`)} accessibilityRole="button" accessibilityHint="Opens the memory" style={styles.reminder}>
          <Text style={styles.cardTitle}>{memory ? memoryTitle(memory.content) : reminder.preview}</Text>
        </Pressable>
        <Button title="Done" disabled={busyId !== null} busy={busyId === id} onPress={() => void onReminderDone(id)} />
      </View>
    );
  }

  return (
    <ScrollView
      ref={scroll}
      style={styles.screen}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void onPull()} tintColor={colors.muted} />}
    >
      <SyncNotice state={session.syncState} />
      <ErrorNote message={error} />
      {notice ? (
        <View style={styles.notice} accessibilityRole="alert">
          <Text style={styles.noticeText}>{notice}</Text>
        </View>
      ) : null}
      {sinceLine ? <Text style={styles.sinceLine}>{sinceLine}</Text> : null}

      <View style={styles.section}>
        {queue.length > 1 ? <Text style={styles.small}>{queue.length} left</Text> : null}
        {view === null && error === null && !current ? <Text style={styles.small}>Checking…</Text> : null}
        {nothingWaits && !gone && error === null ? <Text style={styles.done}>{REVIEW_ALL_DONE}</Text> : null}
        {gone ? (
          <View style={styles.card} accessibilityRole="alert">
            <Text style={styles.cardTitle}>This one changed or was answered somewhere else.</Text>
            <Button
              title="See what’s waiting now"
              kind="secondary"
              onPress={() => {
                shown.current = null;
                setSkipped((ids) => [...ids]);
              }}
            />
          </View>
        ) : null}
        {current?.kind === 'change' ? renderChange(current.item) : null}
        <StartAtTop key={`top-${current?.id}`} scroll={scroll} />
        {current?.kind === 'summary' ? <SummaryChange key={current.id} proposal={current.proposal} onAnswer={(worked) => (worked ? answered.add(current.id) : answered.delete(current.id))} /> : null}
        {current?.kind === 'reminder' ? renderReminder(current.id, current.reminder) : null}
        {current && current.kind !== 'change' && queue.length > 1 ? (
          <TextLink title="Skip for now" onPress={() => {
            shown.current = null;
            setSkipped((ids) => [...ids, current.id]);
          }} />
        ) : null}
        {session.waitingVersions.map((w) => (
          <LineRow
            key={w.project}
            title={versionsTitle(w)}
            note={names.get(w.project) ?? w.project}
            onPress={() => router.push({ pathname: '/versions', params: { slug: w.project } })}
          />
        ))}
        {laterLine ? <Text style={styles.small}>{laterLine}</Text> : null}
        {macLine ? <Text style={styles.small}>{macLine}</Text> : null}
      </View>

      <Expand key={since > 0 ? 'new' : 'none'} title={REVIEW_SECTION_ACCEPTED} startOpen={since > 0}>
        <View style={styles.section}>
        {view && view.accepted.length === 0 ? <Text style={styles.small}>{REVIEW_NOTHING_ACCEPTED}</Text> : null}
        {(view?.accepted ?? []).map((line) => (
          <View key={`${line.id}:${line.at}`} style={styles.card}>
            <View style={styles.lineHead}>
              <Text style={styles.lineLead}>{acceptedLead(line)}</Text>
              <Text style={styles.small}>{dayLabel(line.at, now)}</Text>
            </View>
            {line.kind === 'answer' ? <Text style={styles.small}>{answerAppLine(line.app)}</Text> : null}
            {line.kind === 'forget' ? <Text style={styles.small}>{REVIEW_FORGOTTEN_LINE}</Text> : null}
            {line.state === 'void' ? <Text style={styles.small}>{REVIEW_VOID_LINE}</Text> : null}
            {line.box ? (
              <Pressable
                style={styles.box}
                onPress={() => router.push(`/memory/${line.box!.memory_id}`)}
                accessibilityRole="button"
                accessibilityLabel={`New: ${line.box.text}. Opens the memory.`}
              >
                <Text style={styles.boxText} numberOfLines={3}>{line.box.text.length > 120 ? `${line.box.text.slice(0, 120)} …` : line.box.text}</Text>
              </Pressable>
            ) : null}
            {line.retired ? (
              <View style={styles.boxWrap}>
                <Text style={styles.boxLabel}>{retiredLabel(line)}</Text>
                <View style={styles.box}>
                  <Text style={styles.boxText} numberOfLines={3}>{line.retired.length > 120 ? `${line.retired.slice(0, 120)} …` : line.retired}</Text>
                </View>
              </View>
            ) : null}
            {line.can_undo ? (
              <Button title="Undo" kind="secondary" style={styles.undo} disabled={busyId !== null} busy={busyId === line.id} onPress={() => onUndo(line)} />
            ) : null}
          </View>
        ))}
      </View>
      </Expand>
      <Text style={styles.small}>{checkedLine(view?.checked_at ?? null)}</Text>
    </ScrollView>
  );
}

/** Each new card starts at its heading, not where the last card's buttons were. */
function StartAtTop({ scroll }: { scroll: React.RefObject<ScrollView | null> }) {
  useEffect(() => scroll.current?.scrollTo({ y: 0, animated: false }), [scroll]);
  return null;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, paddingBottom: 32, gap: 18 },
  done: { ...type.headline, color: colors.text, textAlign: 'center', paddingVertical: 40 },
  reminder: { minHeight: 44, justifyContent: 'center' },
  small: { ...type.footnote, color: colors.muted },
  section: { gap: 12 },
  card: { backgroundColor: colors.card, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 16, gap: 10 },
  cardTitle: { ...type.headline, color: colors.text },
  boxWrap: { gap: 4 },
  boxLabel: { ...type.caption, color: colors.muted },
  box: { borderLeftWidth: 3, borderLeftColor: colors.border, backgroundColor: colors.bg, borderRadius: 6, paddingVertical: 8, paddingHorizontal: 10 },
  boxText: { ...type.body, color: colors.text },
  showAll: { alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center', paddingRight: 12 },
  showAllText: { ...type.callout, color: colors.accent },
  warnLine: { ...type.footnote, color: colors.removed, fontWeight: '600' },
  buttons: { gap: 8 },
  buttonRow: { flexDirection: 'row', gap: 8 },
  buttonYes: { minHeight: 44 },
  button: { flex: 1, minHeight: 44 },
  undo: { alignSelf: 'flex-start', minHeight: 44, paddingHorizontal: 18 },
  lineHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 },
  lineLead: { ...type.callout, color: colors.text },
  reportLine: { ...type.callout, color: colors.text },
  sinceLine: { ...type.callout, color: colors.text },
  notice: { backgroundColor: colors.warnBg, borderRadius: 8, padding: 12 },
  noticeText: { ...type.footnote, color: colors.warnText },
});
