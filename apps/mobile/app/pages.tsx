import React, { useEffect, useMemo, useState } from 'react';
import {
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
import { Redirect, useLocalSearchParams } from 'expo-router';
import type { LivingPageSummary } from '@northkeep/core';
import { MAX_SCALE_DENSE } from '../src/lib/type-scale';
import { userFacingSyncError } from '../src/lib/sync-errors';
import { useVaultSession } from '../src/lib/vault-session';
import {
  Button,
  ErrorNote,
  FieldLabel,
  SectionCard,
  colors,
  editorialFont,
  type,
  weight,
} from '../src/ui';

export default function PagesScreen() {
  const session = useVaultSession();
  const params = useLocalSearchParams<{ key?: string; scope?: string; mode?: string }>();
  const [pages, setPages] = useState<LivingPageSummary[]>([]);
  const [briefLines, setBriefLines] = useState<string[]>([]);
  const [mode, setMode] = useState<'read' | 'edit'>(params.mode === 'new' ? 'edit' : 'read');
  const [selectedKey, setSelectedKey] = useState('');
  const [selectedScope, setSelectedScope] = useState('personal');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [revision, setRevision] = useState<string | null>(null);
  const [citedCount, setCitedCount] = useState(0);
  const [citedIds, setCitedIds] = useState<string[]>([]);
  const [expandedCiteId, setExpandedCiteId] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [hasSelection, setHasSelection] = useState(params.mode === 'new');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const openPage = (key: string, scope: string, targetMode: 'read' | 'edit' = 'read') => {
    try {
      const view = session.getLivingPage(key, scope);
      setSelectedKey(view.key);
      setSelectedScope(view.scope);
      setTitle(view.title);
      setContent(view.content);
      setRevision(view.revision);
      setCitedCount(view.cited_ids.length);
      setCitedIds(view.cited_ids);
      setExpandedCiteId(null);
      setDirty(view.dirty);
      setHasSelection(true);
      setMode(targetMode);
      setStatusMsg(null);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const startNewPage = () => {
    setSelectedKey('');
    setSelectedScope('personal');
    setTitle('');
    setContent('');
    setRevision(null);
    setCitedCount(0);
    setCitedIds([]);
    setExpandedCiteId(null);
    setDirty(false);
    setHasSelection(true);
    setMode('edit');
    setStatusMsg(null);
    setError(null);
  };

  const refresh = () => {
    try {
      const listed = session.listLivingPages({ limit: 100 });
      setPages(listed.pages);
      const brief = session.getGardenerBrief();
      setBriefLines(brief?.lines ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    if (session.status !== 'unlocked') return;
    refresh();
    if (params.mode === 'new') {
      startNewPage();
    } else if (typeof params.key === 'string' && params.key.length > 0) {
      const targetScope =
        typeof params.scope === 'string' && params.scope.length > 0 ? params.scope : 'personal';
      openPage(params.key, targetScope, 'read');
    }
  }, [session.status, session.entries.length, params.key, params.scope, params.mode]);

  const citeIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    citedIds.forEach((id, idx) => map.set(id, idx + 1));
    return map;
  }, [citedIds]);

  const entryById = useMemo(
    () => new Map(session.entries.map((e) => [e.id, e])),
    [session.entries],
  );

  const matchingProposal = useMemo(() => {
    if (!hasSelection || !selectedKey) return null;
    return (
      session
        .listLivingPageProposals()
        .find((p) => p.key === selectedKey && p.scope === selectedScope) ?? null
    );
  }, [hasSelection, selectedKey, selectedScope, session.entries]);

  const onAcceptMatchingProposal = async () => {
    if (!matchingProposal) return;
    setSaving(true);
    setError(null);
    try {
      await session.acceptLivingPageProposal(matchingProposal.id);
      openPage(matchingProposal.key, matchingProposal.scope, 'read');
      refresh();
      setStatusMsg(`Accepted update for ${matchingProposal.key}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const onDismissMatchingProposal = async () => {
    if (!matchingProposal) return;
    setSaving(true);
    setError(null);
    try {
      await session.dismissLivingPageProposal(matchingProposal.id);
      refresh();
      setStatusMsg(`Dismissed update for ${matchingProposal.key}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const renderInlineContent = (rawLine: string) => {
    const citeRe = /\[m:([A-Za-z0-9_-]{2,80})\]/g;
    const nodes: React.ReactNode[] = [];
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = citeRe.exec(rawLine)) !== null) {
      if (match.index > last) {
        nodes.push(rawLine.slice(last, match.index));
      }
      const id = match[1]!;
      const num = citeIndexMap.get(id) ?? '?';
      nodes.push(
        <Text
          key={`${id}-${match.index}`}
          style={styles.inlineCiteChip}
          onPress={() => setExpandedCiteId((prev) => (prev === id ? null : id))}
        >
          {` [${num}] `}
        </Text>,
      );
      last = citeRe.lastIndex;
    }
    if (last < rawLine.length) {
      nodes.push(rawLine.slice(last));
    }
    return nodes;
  };

  const renderMarkdownBlocks = (markdown: string) => {
    const lines = markdown.replace(/\r\n/g, '\n').split('\n');
    return lines.map((raw, idx) => {
      const trimmed = raw.trim();
      if (!trimmed) return <View key={`sp-${idx}`} style={styles.mdSpacer} />;
      if (trimmed.startsWith('### ') || trimmed.startsWith('## ') || trimmed.startsWith('# ')) {
        const headingText = trimmed.replace(/^#{1,3}\s+/, '');
        return (
          <Text key={`h-${idx}`} style={styles.mdHeading}>
            {headingText}
          </Text>
        );
      }
      if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
        return (
          <View key={`li-${idx}`} style={styles.mdBulletRow}>
            <Text style={styles.mdBulletDot}>•</Text>
            <Text style={[styles.readBody, styles.mdBulletText]} selectable>
              {renderInlineContent(trimmed.slice(2).trim())}
            </Text>
          </View>
        );
      }
      return (
        <Text key={`p-${idx}`} style={styles.mdParagraph} selectable>
          {renderInlineContent(trimmed)}
        </Text>
      );
    });
  };

  if (session.status !== 'unlocked') {
    return <Redirect href={session.status === 'unlinked' ? '/onboarding' : '/unlock'} />;
  }

  const onPullRefresh = async () => {
    setRefreshing(true);
    setError(null);
    try {
      await session.pullAndReload();
      refresh();
    } catch (err) {
      setError(userFacingSyncError(err));
    } finally {
      setRefreshing(false);
    }
  };

  const onSave = async () => {
    if (!selectedKey.trim() || !title.trim()) {
      setError('Enter both a Living Page key (e.g. me or topic:rust) and title.');
      return;
    }
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    try {
      const saved = await session.saveLivingPage({
        key: selectedKey.trim(),
        scope: selectedScope.trim() || 'personal',
        title: title.trim(),
        content,
        expectedRevision: revision,
      });
      setRevision(saved.revision);
      setCitedCount(saved.cited_ids.length);
      setDirty(saved.dirty);
      setHasSelection(true);
      setMode('read');
      setStatusMsg(`Saved ${saved.key}.`);
      refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        style={styles.screen}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void onPullRefresh()}
            tintColor={colors.muted}
          />
        }
      >
        <FieldLabel style={styles.firstLabel}>Gardener brief</FieldLabel>
        <SectionCard>
          <View style={styles.cardPad}>
            <Text style={briefLines.length > 0 ? styles.bodyText : styles.mutedText}>
              {briefLines.length > 0 ? briefLines.join('\n') : 'Brain is tidy.'}
            </Text>
          </View>
        </SectionCard>

        <View style={styles.sectionHeaderRow}>
          <FieldLabel>Living Pages</FieldLabel>
          <Pressable
            onPress={startNewPage}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="New Living Page"
            style={styles.newBtn}
          >
            <Ionicons name="add" size={16} color={colors.accent} />
            <Text style={styles.newBtnText} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
              New page
            </Text>
          </Pressable>
        </View>

        <SectionCard>
          {pages.length === 0 ? (
            <View style={styles.cardPad}>
              <Text style={styles.mutedText}>
                No Living Pages yet. Tap New page to create one here, or compile pages from your
                desktop.
              </Text>
            </View>
          ) : (
            pages.map((p, idx) => {
              const active = hasSelection && p.key === selectedKey && p.scope === selectedScope;
              const isLast = idx === pages.length - 1;
              return (
                <Pressable
                  key={`${p.scope}:${p.key}`}
                  onPress={() => openPage(p.key, p.scope, 'read')}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={`${p.title}, ${p.key}, scope ${p.scope}`}
                  style={({ pressed }) => [
                    styles.pageRow,
                    !isLast && styles.rowDivider,
                    active && styles.pageRowActive,
                    pressed && styles.rowPressed,
                  ]}
                >
                  <View style={styles.pageTextCol}>
                    <Text style={styles.pageRowTitle} numberOfLines={1}>
                      {p.title}
                    </Text>
                    <Text style={styles.pageRowMeta} numberOfLines={1}>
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
                  <Ionicons
                    name="chevron-forward"
                    size={18}
                    color={active ? colors.accent : colors.muted}
                  />
                </Pressable>
              );
            })
          )}
        </SectionCard>

        {hasSelection ? (
          <>
            <View style={styles.editorHeader}>
              <FieldLabel>{revision ? 'Selected page' : 'New Living Page'}</FieldLabel>
              {revision ? (
                <View style={styles.segmented}>
                  {(['read', 'edit'] as const).map((m) => {
                    const selected = mode === m;
                    return (
                      <Pressable
                        key={m}
                        onPress={() => setMode(m)}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                        style={[styles.segBtn, selected && styles.segBtnSelected]}
                      >
                        <Text
                          style={[styles.segText, selected && styles.segTextSelected]}
                          maxFontSizeMultiplier={MAX_SCALE_DENSE}
                        >
                          {m === 'read' ? 'Read' : 'Edit'}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
            </View>

            {mode === 'read' && revision ? (
              <SectionCard>
                <View style={styles.readCard}>
                  <Text style={styles.readTitle}>{title}</Text>
                  <View style={styles.readMetaRow}>
                    <Text style={styles.readMetaPill} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
                      {selectedScope}
                    </Text>
                    <Text style={styles.readMetaText}>
                      {selectedKey} · {citedCount} {citedCount === 1 ? 'citation' : 'citations'}
                    </Text>
                    {dirty ? (
                      <View style={styles.dirtyPill}>
                        <Text style={styles.dirtyText} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
                          Needs refresh
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  {matchingProposal ? (
                    <View style={styles.proposalBanner}>
                      <Text style={styles.proposalBannerTitle}>Pending update available</Text>
                      <Text style={styles.mutedText}>{matchingProposal.summary}</Text>
                      <View style={styles.proposalBannerBtns}>
                        <Pressable
                          disabled={saving}
                          onPress={() => void onAcceptMatchingProposal()}
                          style={styles.acceptPill}
                        >
                          <Text style={styles.acceptText} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
                            Accept update
                          </Text>
                        </Pressable>
                        <Pressable
                          disabled={saving}
                          onPress={() => void onDismissMatchingProposal()}
                          style={styles.dismissPill}
                        >
                          <Text style={styles.dismissText} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
                            Dismiss
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                  ) : null}
                  <View style={styles.readDivider} />
                  {content.trim().length > 0 ? (
                    <View>{renderMarkdownBlocks(content)}</View>
                  ) : (
                    <Text style={styles.mutedText}>This page has no body content yet.</Text>
                  )}
                  {expandedCiteId ? (
                    <View style={styles.receiptBox}>
                      <View style={styles.receiptHeadRow}>
                        <Text style={styles.receiptLabel}>
                          Source [{citeIndexMap.get(expandedCiteId) ?? '?'}]
                        </Text>
                        <Pressable onPress={() => setExpandedCiteId(null)}>
                          <Text style={styles.newBtnText}>Close</Text>
                        </Pressable>
                      </View>
                      {(() => {
                        const mem = entryById.get(expandedCiteId);
                        if (!mem) {
                          return (
                            <Text style={styles.mutedText}>
                              Memory {expandedCiteId.slice(0, 8)} (sync to inspect).
                            </Text>
                          );
                        }
                        return (
                          <>
                            <Text style={styles.bodyText}>{mem.content}</Text>
                            <Text style={styles.pageRowMeta}>
                              {mem.scope} · {mem.type} · {mem.created_at.slice(0, 10)}
                            </Text>
                          </>
                        );
                      })()}
                    </View>
                  ) : null}
                </View>
              </SectionCard>
            ) : (
              <SectionCard>
                <View style={styles.formPad}>
                  <Text style={styles.inputLabel}>Key</Text>
                  <TextInput
                    value={selectedKey}
                    onChangeText={setSelectedKey}
                    placeholder="Key (e.g. me or topic:rust)"
                    placeholderTextColor={colors.muted}
                    style={styles.input}
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                  <Text style={styles.inputLabel}>Scope</Text>
                  <TextInput
                    value={selectedScope}
                    onChangeText={setSelectedScope}
                    placeholder="personal"
                    placeholderTextColor={colors.muted}
                    style={styles.input}
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                  <Text style={styles.inputLabel}>Title</Text>
                  <TextInput
                    value={title}
                    onChangeText={setTitle}
                    placeholder="Page title"
                    placeholderTextColor={colors.muted}
                    style={styles.input}
                  />
                  <Text style={styles.inputLabel}>Markdown body</Text>
                  <TextInput
                    value={content}
                    onChangeText={setContent}
                    placeholder="## Summary&#10;- Claim [m:<memory-id>]"
                    placeholderTextColor={colors.muted}
                    multiline
                    textAlignVertical="top"
                    style={[styles.input, styles.editor]}
                  />
                  <Button title="Save Living Page" busy={saving} onPress={() => void onSave()} />
                </View>
              </SectionCard>
            )}
          </>
        ) : null}

        {statusMsg ? <Text style={styles.notice}>{statusMsg}</Text> : null}
        <ErrorNote message={error} />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { paddingHorizontal: 16, paddingBottom: 48, paddingTop: 12 },
  firstLabel: { marginTop: 4 },
  cardPad: { padding: 14 },
  bodyText: { ...type.body, color: colors.text, lineHeight: 22 },
  mutedText: { ...type.subhead, color: colors.muted, lineHeight: 20 },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    paddingRight: 4,
  },
  newBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    minHeight: 36,
    paddingHorizontal: 8,
    marginBottom: 2,
  },
  newBtnText: { ...type.subhead, color: colors.accent, fontWeight: weight.semibold },
  pageRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 13,
    minHeight: 52,
    borderLeftWidth: 3,
    borderLeftColor: 'transparent',
  },
  pageRowActive: {
    borderLeftColor: colors.accent,
    backgroundColor: colors.surfaceInset,
  },
  rowDivider: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  rowPressed: { backgroundColor: colors.chip },
  pageTextCol: { flex: 1, gap: 2 },
  pageRowTitle: {
    fontFamily: editorialFont,
    fontSize: 17,
    lineHeight: 22,
    fontWeight: '600',
    color: colors.text,
  },
  pageRowMeta: { ...type.caption, color: colors.muted, fontWeight: weight.regular },
  dirtyPill: {
    backgroundColor: colors.warnBg,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  dirtyText: { ...type.caption, color: colors.warnText },
  editorHeader: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    marginTop: 4,
  },
  segmented: {
    flexDirection: 'row',
    backgroundColor: colors.card,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 999,
    padding: 3,
    marginBottom: 4,
  },
  segBtn: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 999,
    minHeight: 32,
    justifyContent: 'center',
  },
  segBtnSelected: {
    backgroundColor: colors.accent,
  },
  segText: {
    ...type.caption,
    color: colors.muted,
  },
  segTextSelected: {
    color: colors.bg,
  },
  readCard: { padding: 18 },
  readTitle: {
    fontFamily: editorialFont,
    fontSize: 24,
    lineHeight: 30,
    fontWeight: '600',
    color: colors.text,
    marginBottom: 8,
  },
  readMetaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  readMetaPill: {
    ...type.caption,
    color: colors.accent,
    backgroundColor: colors.chip,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 3,
    overflow: 'hidden',
  },
  readMetaText: { ...type.footnote, color: colors.muted },
  readDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.border,
    marginVertical: 14,
  },
  readBody: { ...type.body, color: colors.text, lineHeight: 23 },
  mdSpacer: { height: 6 },
  mdHeading: {
    ...type.caption,
    color: colors.muted,
    textTransform: 'uppercase',
    letterSpacing: 0.7,
    marginTop: 10,
    marginBottom: 4,
  },
  mdParagraph: { ...type.body, color: colors.text, lineHeight: 23, marginBottom: 6 },
  mdBulletRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, marginBottom: 6 },
  mdBulletDot: { ...type.body, color: colors.accent, lineHeight: 23 },
  mdBulletText: { flex: 1 },
  inlineCiteChip: { color: colors.accent, fontWeight: weight.semibold },
  receiptBox: {
    marginTop: 14,
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.accent,
    backgroundColor: colors.surfaceInset,
    gap: 6,
  },
  receiptHeadRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  receiptLabel: { ...type.caption, color: colors.accent, fontWeight: weight.semibold },
  proposalBanner: {
    marginTop: 12,
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.accent,
    backgroundColor: colors.surfaceInset,
    gap: 6,
  },
  proposalBannerTitle: { ...type.subhead, color: colors.text, fontWeight: weight.semibold },
  proposalBannerBtns: { flexDirection: 'row', gap: 8, marginTop: 4 },
  acceptPill: {
    minHeight: 34,
    paddingHorizontal: 13,
    borderRadius: 999,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  acceptText: { ...type.footnote, color: colors.bg, fontWeight: weight.semibold },
  dismissPill: {
    minHeight: 34,
    paddingHorizontal: 13,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dismissText: { ...type.footnote, color: colors.text, fontWeight: weight.medium },
  formPad: { padding: 14 },
  inputLabel: {
    ...type.caption,
    color: colors.muted,
    marginBottom: 6,
  },
  input: {
    backgroundColor: colors.surfaceInset,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    color: colors.text,
    padding: 12,
    ...type.body,
    marginBottom: 12,
  },
  editor: { minHeight: 160, fontFamily: 'Menlo', fontSize: 13, lineHeight: 19 },
  notice: { ...type.subhead, color: colors.success, fontWeight: weight.medium, marginTop: 12 },
});
