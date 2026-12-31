import React, { useMemo, useState, useSyncExternalStore } from 'react';
import { AccessibilityInfo, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Redirect, Stack, router } from 'expo-router';
import type { LivingPageSummary, MemoryEntry } from '@northkeep/core';
import { usePullToSync, useSharedScopes } from '../src/hooks';
import {
  AI_NOTES_SCOPE,
  DEFAULT_SCOPE,
  addBoxNote,
  folderName,
  folders,
  isInstruction,
  memoryTitle,
  searchEverything,
  summaryKeyOf,
  tabEntries,
  type MemoryTab,
} from '../src/lib/memory-view';
import { memoryDelete } from '../src/lib/delayed-delete';
import { showToast } from '../src/lib/toast';
import { useVaultSession } from '../src/lib/vault-session';
import { BigInput, Dropdown, LineRow, Sheet, SyncNotice, Tabs, TextLink } from '../src/simple';
import { Button, ErrorNote, SearchField, colors, type } from '../src/ui';

const TABS = [
  { value: 'memories', label: 'Memories' },
  { value: 'summaries', label: 'Summaries' },
  { value: 'notes', label: 'AI notes' },
] as const;
const ALL = '';

type Row = { kind: 'memory'; entry: MemoryEntry } | { kind: 'summary'; page: Pick<LivingPageSummary, 'key' | 'scope' | 'title'> };

export default function Memories() {
  const session = useVaultSession();
  const { shared, loading } = useSharedScopes();
  const pull = usePullToSync();
  const [tab, setTab] = useState<MemoryTab>('memories');
  const [folder, setFolder] = useState(ALL);
  const [query, setQuery] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const [asking, setAsking] = useState(false);
  const going = useSyncExternalStore(memoryDelete.subscribe, memoryDelete.pending);

  const allFolders = useMemo(() => folders(session.entries), [session.entries]);
  const inFolder = folder !== ALL && allFolders.includes(folder) ? folder : ALL;
  const saveTo = tab === 'memories' && inFolder !== ALL ? inFolder : DEFAULT_SCOPE;

  const allRows = useMemo((): Row[] => {
    if (session.status !== 'unlocked') return [];
    if (query !== null) return searchEverything(session.entries, query).map((entry) => ({ kind: 'memory', entry }));
    if (tab !== 'summaries') return tabEntries(session.entries, tab, inFolder || null).map((entry) => ({ kind: 'memory', entry }));
    const pages: LivingPageSummary[] = [];
    let cursor: string | null = null;
    do {
      const listed = session.listLivingPages({ limit: 100, ...(cursor ? { cursor } : {}) });
      pages.push(...listed.pages);
      cursor = listed.next_cursor;
    } while (cursor);
    return pages.map((page) => ({ kind: 'summary', page }));
  }, [session, tab, inFolder, query]);

  const rows = allRows.filter((row) => row.kind !== 'memory' || !going.has(row.entry.id));
  // Summaries turn up in a search. They are deleted on their own page, so they are never picked.
  const pickable = rows.flatMap((row) => (row.kind === 'memory' && summaryKeyOf(row.entry) === null ? [row.entry] : []));
  const chosen = picked === null ? [] : pickable.filter((entry) => picked.has(entry.id));
  const allChosen = chosen.length === pickable.length;
  // The search box and folder menu step aside while picking, so say what "all" covers.
  const listed = query !== null ? (query.trim() === '' ? null : `Found for “${query.trim()}”`) : tab === 'notes' ? 'AI notes' : inFolder === ALL ? null : folderName(inFolder);

  if (session.status === 'locked') return <Redirect href="/unlock" />;
  if (session.status === 'unlinked') return <Redirect href="/onboarding" />;

  async function onSave() {
    const content = text.trim();
    if (content === '' || saving) return;
    setSaving(true);
    setError(null);
    try {
      await session.addMemory({ content, type: 'semantic', scope: saveTo, source: 'mobile' });
      setText('');
      setTab('memories');
      showToast(`Saved to ${folderName(saveTo)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  function stopPicking() {
    setPicked(null);
    setAsking(false);
  }

  function toggle(id: string) {
    setPicked((was) => {
      const next = new Set(was);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function onDelete() {
    const ids = chosen.map((entry) => entry.id);
    stopPicking();
    if (ids.length === 0) return;
    memoryDelete.start(ids, session.forgetMemories, () => showToast('Nothing was deleted. Try again.'));
    AccessibilityInfo.announceForAccessibility(`${ids.length} deleted. You have 10 seconds to undo.`);
  }

  function sharedTag(scope: string) {
    return shared?.has(scope) ? [{ text: 'Shared', warn: true }] : [];
  }

  function renderRow({ item }: { item: Row }) {
    if (item.kind === 'summary') {
      const { key, scope, title } = item.page;
      return (
        <LineRow title={title || key} tags={sharedTag(scope)} onPress={() => router.push({ pathname: '/summary', params: { key, scope } })} />
      );
    }
    const { entry } = item;
    const summaryKey = summaryKeyOf(entry);
    if (summaryKey !== null) {
      return (
        <LineRow
          title={memoryTitle(entry.content)}
          tags={[{ text: 'Summary' }, ...sharedTag(entry.scope)]}
          onPress={() => router.push({ pathname: '/summary', params: { key: summaryKey, scope: entry.scope } })}
        />
      );
    }
    return (
      <LineRow
        title={memoryTitle(entry.content)}
        tags={[
          ...(isInstruction(entry) ? [{ text: 'Instruction', warn: true }] : []),
          ...(query !== null && entry.scope === AI_NOTES_SCOPE ? [{ text: 'AI notes' }] : []),
          ...sharedTag(entry.scope),
        ]}
        picked={picked === null ? undefined : picked.has(entry.id)}
        onPress={() => (picked === null ? router.push(`/memory/${entry.id}`) : toggle(entry.id))}
      />
    );
  }

  const note = loading ? null : addBoxNote(shared, saveTo);

  return (
    <View style={styles.screen}>
      <Stack.Screen
        options={{
          headerRight: () => (
            <Pressable
              onPress={() => {
                stopPicking();
                setQuery((q) => (q === null ? '' : null));
              }}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={query === null ? 'Search' : 'Close search'}
              style={styles.headerButton}
            >
              <Ionicons name={query === null ? 'search' : 'close'} size={22} color={colors.accent} />
            </Pressable>
          ),
        }}
      />
      <SyncNotice state={session.syncState} />
      <FlatList
        data={picked === null ? rows : rows.filter((row) => row.kind === 'memory' && summaryKeyOf(row.entry) === null)}
        extraData={picked}
        keyExtractor={(row) => (row.kind === 'memory' ? row.entry.id : `${row.page.scope}:${row.page.key}`)}
        renderItem={renderRow}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.list}
        refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} tintColor={colors.muted} />}
        ListHeaderComponent={
          <View style={styles.top}>
            {picked !== null ? (
              listed === null ? null : <Text style={styles.listed} numberOfLines={1}>{listed}</Text>
            ) : query !== null ? (
              <SearchField value={query} onChangeText={setQuery} placeholder="Search" autoFocus />
            ) : (
              <>
                <BigInput value={text} onChangeText={setText} placeholder="Remember…" accessibilityLabel="Remember" multiline style={styles.addInput} />
                {text.trim() !== '' && note ? <Text style={styles.note}>{note}</Text> : null}
                <Button title="Save" onPress={() => void onSave()} busy={saving} disabled={text.trim() === ''} />
                <Tabs tabs={TABS} value={tab} onChange={setTab} />
                {tab === 'memories' ? (
                  <Dropdown
                    label="Folder"
                    value={inFolder}
                    onChange={setFolder}
                    options={[
                      { value: ALL, label: 'All folders' },
                      ...allFolders.map((scope) => ({ value: scope, label: folderName(scope), shared: shared?.has(scope) })),
                    ]}
                  />
                ) : null}
                {tab === 'summaries' ? <TextLink title="New summary" onPress={() => router.push('/summary/new')} /> : null}
              </>
            )}
            <ErrorNote message={error ?? pull.error} />
            {pickable.length === 0 ? null : picked === null ? (
              <TextLink title="Select" onPress={() => setPicked(new Set())} />
            ) : (
              <TextLink title={allChosen ? 'Clear all' : `Choose all ${pickable.length}`} onPress={() => setPicked(new Set(allChosen ? [] : pickable.map((entry) => entry.id)))} />
            )}
          </View>
        }
        ListEmptyComponent={
          query !== null && query.trim() === '' ? null : <Text style={styles.empty}>{query !== null ? 'Nothing found.' : tab === 'memories' ? 'Nothing here yet. Type something above and save it.' : 'Nothing here yet.'}</Text>
        }
      />
      {picked !== null ? (
        <View style={styles.bar}>
          <Text style={styles.count}>{chosen.length} chosen</Text>
          <Button title="Cancel" kind="secondary" onPress={stopPicking} />
          <Button title="Delete" kind="danger" onPress={() => setAsking(true)} disabled={chosen.length === 0} />
        </View>
      ) : null}
      {asking && chosen.length > 0 ? (
        <Sheet
          title={chosen.length === 1 ? 'Delete 1 memory?' : `Delete ${chosen.length} memories?`}
          actions={
            <>
              <Button title={`Delete ${chosen.length}`} kind="danger" onPress={onDelete} />
              <Button title={chosen.length === 1 ? 'Keep it' : 'Keep them'} kind="secondary" onPress={() => setAsking(false)} />
            </>
          }
        >
          {chosen.slice(0, 3).map((entry) => (
            <Text key={entry.id} style={styles.name} numberOfLines={2}>
              {memoryTitle(entry.content)}
            </Text>
          ))}
          {chosen.length > 3 ? <Text style={styles.quiet}>And {chosen.length - 3} more</Text> : null}
          <Text style={styles.quiet}>
            You get 10 seconds to undo. After that {chosen.length === 1 ? 'it’s' : 'they’re'} gone for good, though an older backup may still hold a copy.
          </Text>
        </Sheet>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  headerButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  list: { paddingHorizontal: 16, paddingBottom: 32 },
  top: { gap: 12, paddingTop: 12, paddingBottom: 8 },
  addInput: { minHeight: 56, maxHeight: 200 },
  bar: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, paddingVertical: 10, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  count: { ...type.callout, color: colors.text, flex: 1 },
  listed: { ...type.callout, color: colors.text },
  name: { ...type.callout, color: colors.text },
  quiet: { ...type.subhead, color: colors.muted },
  note: { ...type.footnote, color: colors.warnText },
  empty: { ...type.body, color: colors.muted, textAlign: 'center', paddingVertical: 32 },
});
