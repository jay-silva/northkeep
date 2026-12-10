import React, { useMemo, useState } from 'react';
import {
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Redirect, router } from 'expo-router';
import type { MemoryType } from '@northkeep/core';
import { syncAgeLine } from '../src/lib/sync-flow';
import { userFacingSyncError } from '../src/lib/sync-errors';
import { useVaultSession } from '../src/lib/vault-session';
import { MAX_SCALE_DENSE } from '../src/lib/type-scale';
import {
  Button,
  ErrorNote,
  FieldLabel,
  NavRow,
  SectionCard,
  SyncPill,
  TypeChips,
  colors,
  editorialFont,
  type,
  weight,
} from '../src/ui';

export default function BrainScreen() {
  const session = useVaultSession();
  const [content, setContent] = useState('');
  const [memType, setMemType] = useState<MemoryType>('semantic');
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const inboxCount = useMemo(
    () =>
      session.entries.filter(
        (e) => e.scope === 'inbox' && e.superseded_at === null && e.forgotten_at === null,
      ).length,
    [session.entries],
  );

  const pagesResult = useMemo(() => {
    if (session.status !== 'unlocked') return { pages: [], total: 0 };
    try {
      return session.listLivingPages({ limit: 6 });
    } catch {
      return { pages: [], total: 0 };
    }
  }, [session.status, session.entries]);

  const briefLines = useMemo(() => {
    if (session.status !== 'unlocked') return [];
    try {
      return session.getGardenerBrief()?.lines ?? [];
    } catch {
      return [];
    }
  }, [session.status, session.entries]);

  const brains = useMemo(() => {
    if (session.status !== 'unlocked') return [];
    try {
      return session.listSharedBrains();
    } catch {
      return [];
    }
  }, [session.status, session.entries]);

  const proposals = useMemo(() => {
    if (session.status !== 'unlocked') return [];
    try {
      return session.listLivingPageProposals();
    } catch {
      return [];
    }
  }, [session.status, session.entries]);

  async function onAcceptProposal(id: string, key: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await session.acceptLivingPageProposal(id);
      setNotice(`Updated Living Page ${key}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function onDismissProposal(id: string, key: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await session.dismissLivingPageProposal(id);
      setNotice(`Dismissed update for ${key}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (session.status === 'locked') return <Redirect href="/unlock" />;
  if (session.status === 'unlinked') return <Redirect href="/onboarding" />;

  async function confirmReplaceIfNeeded(): Promise<boolean> {
    if (!(await session.hasUnpushedChanges())) return true;
    return new Promise<boolean>((resolve) => {
      Alert.alert(
        "Replace this phone's vault with the server's copy?",
        'Unpushed changes on this phone are kept in a backup.',
        [
          { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
          { text: 'Replace', style: 'destructive', onPress: () => resolve(true) },
        ],
        { onDismiss: () => resolve(false) },
      );
    });
  }

  async function onRefresh() {
    setRefreshing(true);
    setError(null);
    try {
      if (!(await confirmReplaceIfNeeded())) return;
      const { pulled } = await session.pullAndReload();
      if (!pulled) setError('No vault on the sync server yet. Sync from your computer first.');
    } catch (err) {
      setError(userFacingSyncError(err));
    } finally {
      setRefreshing(false);
    }
  }

  async function onCapture() {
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
  }

  const activeBrains = brains.filter((b) => !b.revoked);
  const brainsSubtitle =
    activeBrains.length > 0
      ? activeBrains.map((b) => b.local_scope_name).join(', ')
      : brains.length > 0
        ? `${brains.length} configured (revoked)`
        : 'Sync shared scopes across devices';

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <SyncPill
        status={session.syncState.status}
        detail={session.syncState.detail}
        errorKind={session.syncState.errorKind}
        ageLine={syncAgeLine(session.lastSyncedAt)}
      />
      <ScrollView
        style={styles.screen}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void onRefresh()}
            tintColor={colors.muted}
          />
        }
      >
        <FieldLabel style={styles.firstLabel}>Quick capture</FieldLabel>
        <SectionCard>
          <View style={styles.captureInner}>
            <TextInput
              value={content}
              onChangeText={setContent}
              placeholder="Capture a quick note, task, or idea..."
              placeholderTextColor={colors.muted}
              multiline
              textAlignVertical="top"
              style={styles.captureInput}
            />
            <TypeChips value={memType} onChange={setMemType} />
            <Button
              title="Capture to inbox"
              busy={busy}
              disabled={content.trim().length === 0}
              onPress={() => void onCapture()}
              style={styles.captureBtn}
            />
            {notice ? <Text style={styles.notice}>{notice}</Text> : null}
            <ErrorNote message={error && error !== session.syncState.detail ? error : null} />
          </View>
          <View style={styles.cardFooterDivider} />
          <NavRow
            icon="flash-outline"
            title="Inbox triage"
            subtitle="Promote or forget unfiled captures"
            badge={`${inboxCount} unfiled`}
            onPress={() => router.push('/capture')}
            isLast
          />
        </SectionCard>

        <FieldLabel>Gardener brief</FieldLabel>
        <SectionCard>
          <View style={styles.briefBody}>
            <Text style={briefLines.length > 0 ? styles.bodyText : styles.mutedText}>
              {briefLines.length > 0 ? briefLines.join('\n') : 'Brain is tidy.'}
            </Text>
          </View>
        </SectionCard>

        {proposals.length > 0 ? (
          <>
            <FieldLabel>Pending page updates ({proposals.length})</FieldLabel>
            <SectionCard>
              {proposals.map((prop, idx) => {
                const isLast = idx === proposals.length - 1;
                return (
                  <View
                    key={prop.id}
                    style={[styles.proposalCardRow, !isLast && styles.proposalDivider]}
                  >
                    <View style={styles.proposalHeadRow}>
                      <View style={styles.pageTextCol}>
                        <Text style={styles.pageTitle} numberOfLines={1}>
                          {prop.title || prop.key}
                        </Text>
                        <Text style={styles.pageMeta} numberOfLines={1}>
                          {prop.key} · {prop.scope} · by {prop.proposed_by}
                        </Text>
                      </View>
                    </View>
                    <Text style={styles.mutedText}>{prop.summary}</Text>
                    <View style={styles.proposalBtnRow}>
                      <Pressable
                        disabled={busy}
                        onPress={() => void onAcceptProposal(prop.id, prop.key)}
                        accessibilityRole="button"
                        accessibilityLabel={`Accept update for ${prop.title}`}
                        style={({ pressed }) => [
                          styles.acceptPill,
                          pressed && styles.rowPressed,
                          busy && styles.disabledBtn,
                        ]}
                      >
                        <Text style={styles.acceptText} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
                          Accept update
                        </Text>
                      </Pressable>
                      <Pressable
                        disabled={busy}
                        onPress={() => void onDismissProposal(prop.id, prop.key)}
                        accessibilityRole="button"
                        accessibilityLabel={`Dismiss update for ${prop.title}`}
                        style={({ pressed }) => [
                          styles.dismissPill,
                          pressed && styles.rowPressed,
                          busy && styles.disabledBtn,
                        ]}
                      >
                        <Text style={styles.dismissText} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
                          Dismiss
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                );
              })}
            </SectionCard>
          </>
        ) : null}

        <View style={styles.sectionHeaderRow}>
          <FieldLabel>Living Pages</FieldLabel>
          <Pressable
            onPress={() => router.push('/pages?mode=new')}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="New Living Page"
            style={styles.newLinkBtn}
          >
            <Ionicons name="add" size={16} color={colors.accent} />
            <Text style={styles.newLinkText} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
              New
            </Text>
          </Pressable>
        </View>
        <SectionCard>
          {pagesResult.pages.length === 0 ? (
            <View style={styles.emptyPages}>
              <Text style={styles.mutedText}>
                No Living Pages yet. Synthesize notes and memories into durable pages from your Mac
                or right here.
              </Text>
              <Button
                title="Create first Living Page"
                kind="secondary"
                onPress={() => router.push('/pages?mode=new')}
                style={styles.emptyPagesBtn}
              />
            </View>
          ) : (
            <>
              {pagesResult.pages.map((p) => (
                <Pressable
                  key={`${p.scope}:${p.key}`}
                  onPress={() =>
                    router.push(
                      `/pages?key=${encodeURIComponent(p.key)}&scope=${encodeURIComponent(p.scope)}`,
                    )
                  }
                  accessibilityRole="button"
                  accessibilityLabel={`${p.title}, key ${p.key}, scope ${p.scope}`}
                  style={({ pressed }) => [styles.pageRow, pressed && styles.rowPressed]}
                >
                  <View style={styles.pageTextCol}>
                    <Text style={styles.pageTitle} numberOfLines={1}>
                      {p.title}
                    </Text>
                    <Text style={styles.pageMeta} numberOfLines={1}>
                      {p.key} · {p.scope}
                    </Text>
                  </View>
                  {p.dirty ? (
                    <View style={styles.dirtyPill}>
                      <Text style={styles.dirtyText} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
                        Needs refresh
                      </Text>
                    </View>
                  ) : null}
                  <Ionicons name="chevron-forward" size={18} color={colors.muted} />
                </Pressable>
              ))}
              <NavRow
                icon="document-text-outline"
                title="All Living Pages & editor"
                badge={pagesResult.total > 0 ? String(pagesResult.total) : null}
                onPress={() => router.push('/pages')}
                isLast
              />
            </>
          )}
        </SectionCard>

        <FieldLabel>Shared Brains</FieldLabel>
        <SectionCard>
          <NavRow
            icon="people-outline"
            title="Shared Brains"
            subtitle={brainsSubtitle}
            badge={activeBrains.length > 0 ? `${activeBrains.length} active` : null}
            onPress={() => router.push('/brains')}
            isLast
          />
        </SectionCard>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { paddingHorizontal: 16, paddingBottom: 36, paddingTop: 12 },
  firstLabel: { marginTop: 4 },
  captureInner: { padding: 14 },
  captureInput: {
    backgroundColor: colors.surfaceInset,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    color: colors.text,
    padding: 12,
    minHeight: 88,
    ...type.body,
    marginBottom: 12,
  },
  captureBtn: { marginTop: 12 },
  notice: { ...type.subhead, color: colors.success, fontWeight: weight.medium, marginTop: 10 },
  cardFooterDivider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  briefBody: { padding: 14 },
  bodyText: { ...type.body, color: colors.text, lineHeight: 22 },
  mutedText: { ...type.subhead, color: colors.muted, lineHeight: 20 },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    paddingRight: 4,
  },
  newLinkBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    minHeight: 36,
    paddingHorizontal: 8,
    marginBottom: 2,
  },
  newLinkText: { ...type.subhead, color: colors.accent, fontWeight: weight.semibold },
  emptyPages: { padding: 14, gap: 12 },
  emptyPagesBtn: { marginTop: 2 },
  pageRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 13,
    minHeight: 52,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  rowPressed: { backgroundColor: colors.chip },
  pageTextCol: { flex: 1, gap: 2 },
  pageTitle: {
    fontFamily: editorialFont,
    fontSize: 17,
    lineHeight: 22,
    fontWeight: '600',
    color: colors.text,
  },
  pageMeta: { ...type.caption, color: colors.muted, fontWeight: weight.regular },
  dirtyPill: {
    backgroundColor: colors.warnBg,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  dirtyText: { ...type.caption, color: colors.warnText },
  proposalCardRow: { padding: 14, gap: 8 },
  proposalDivider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  proposalHeadRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  proposalBtnRow: { flexDirection: 'row', gap: 8, marginTop: 4 },
  acceptPill: {
    minHeight: 36,
    paddingHorizontal: 14,
    borderRadius: 999,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  acceptText: { ...type.footnote, color: colors.bg, fontWeight: weight.semibold },
  dismissPill: {
    minHeight: 36,
    paddingHorizontal: 14,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceInset,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dismissText: { ...type.footnote, color: colors.text, fontWeight: weight.medium },
  disabledBtn: { opacity: 0.5 },
});
