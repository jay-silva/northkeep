import React, { useMemo, useState } from 'react';
import {
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Redirect, router } from 'expo-router';
import { filterProjectRows, projectRows, updatedLabel, type ProjectRow } from '../src/lib/projects';
import { syncAgeLine } from '../src/lib/sync-flow';
import { userFacingSyncError } from '../src/lib/sync-errors';
import { useVaultSession } from '../src/lib/vault-session';
import { MAX_SCALE_DENSE } from '../src/lib/type-scale';
import { ErrorNote, SearchField, SyncPill, colors, editorialFont, type, weight } from '../src/ui';
import { MilestoneTrack } from '../src/MilestoneTrack';

/**
 * Projects: browsable list of project documents in this phone's vault,
 * newest update first, with search, filter pills, and pull-to-refresh sync.
 */
export default function Projects() {
  const session = useVaultSession();
  const allRows = useMemo(() => projectRows(session.entries), [session.entries]);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'attention' | 'draft'>('all');
  const [sort, setSort] = useState<'recent' | 'name'>('recent');
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rows = useMemo(
    () => filterProjectRows(allRows, query, filter, sort),
    [allRows, query, filter, sort],
  );
  const counts = {
    all: allRows.length,
    attention: allRows.filter((row) => row.conflict).length,
    draft: allRows.filter((row) => row.draft).length,
  };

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

  const visibleError = error && error !== session.syncState.detail ? error : null;

  return (
    <View style={styles.screen}>
      <SyncPill
        status={session.syncState.status}
        detail={session.syncState.detail}
        errorKind={session.syncState.errorKind}
        ageLine={syncAgeLine(session.lastSyncedAt)}
      />
      <View style={styles.toolbar}>
        <Text style={styles.subtitle}>Pick up where you left off.</Text>
        <SearchField
          value={query}
          onChangeText={setQuery}
          placeholder="Search projects"
          accessibilityLabel="Search projects"
        />
        <View style={styles.filters}>
          {(['all', 'attention', 'draft'] as const).map((value) => {
            const selected = filter === value;
            return (
              <Pressable
                key={value}
                onPress={() => setFilter(value)}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                style={[styles.filter, selected && styles.filterSelected]}
              >
                <Text
                  style={[styles.filterText, selected && styles.filterTextSelected]}
                  maxFontSizeMultiplier={MAX_SCALE_DENSE}
                >
                  {value === 'all' ? 'All' : value === 'attention' ? 'Needs attention' : 'Drafts'}{' '}
                  {counts[value]}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <View style={styles.results}>
          <Text style={styles.metaText} accessibilityLiveRegion="polite">
            {rows.length} {rows.length === 1 ? 'project' : 'projects'}
          </Text>
          <Pressable
            onPress={() => setSort(sort === 'recent' ? 'name' : 'recent')}
            style={styles.sort}
            accessibilityRole="button"
            accessibilityLabel={`Sort: ${sort === 'recent' ? 'recently updated' : 'name'}. Tap to change.`}
          >
            <Ionicons name="swap-vertical-outline" size={14} color={colors.accent} />
            <Text style={styles.sortText} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
              {sort === 'recent' ? 'Recently updated' : 'Name'}
            </Text>
          </Pressable>
        </View>
        {visibleError ? <ErrorNote message={visibleError} /> : null}
      </View>

      <FlatList
        data={rows}
        keyExtractor={(row) => row.slug}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void onRefresh()}
            tintColor={colors.muted}
          />
        }
        contentContainerStyle={rows.length === 0 ? styles.emptyContainer : styles.listContent}
        ListEmptyComponent={
          <View>
            <Text style={styles.emptyTitle}>
              {allRows.length ? 'No matching projects' : 'No projects yet'}
            </Text>
            <Text style={styles.empty}>
              {allRows.length
                ? 'Try another search or show all projects.'
                : 'Saved projects show up here after this phone syncs. Pull down to sync now, or start a project through a connected assistant on your Mac.'}
            </Text>
            {allRows.length ? (
              <Pressable
                onPress={() => {
                  setQuery('');
                  setFilter('all');
                }}
                style={styles.clearBtn}
                accessibilityRole="button"
              >
                <Text style={styles.sortText}>Clear search and filters</Text>
              </Pressable>
            ) : null}
          </View>
        }
        renderItem={({ item }) => <ProjectCard row={item} />}
      />
    </View>
  );
}

function ProjectCard({ row }: { row: ProjectRow }) {
  return (
    <Pressable
      style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
      onPress={() => router.push(`/project/${row.slug}`)}
      accessibilityRole="button"
      accessibilityLabel={`${row.name}. ${row.statusLine}. ${row.progress ? `Milestones: ${row.progress}. ` : ''}Next action: ${row.nextAction}. ${updatedLabel(row.updatedAt)}. ${row.notes.join('. ')}`}
    >
      <View style={styles.cardHeader}>
        <Text style={styles.name}>{row.name}</Text>
        <Ionicons name="chevron-forward" size={18} color={colors.muted} />
      </View>
      <Text style={styles.status} numberOfLines={2}>
        {row.statusLine}
      </Text>
      {row.progress ? (
        <View style={styles.progress}>
          {row.milestones ? (
            <MilestoneTrack
              compact
              passed={row.milestones.passed}
              total={row.milestones.total}
              hasCurrent={row.milestones.current !== null}
            />
          ) : null}
          <Text style={styles.progressText} numberOfLines={1}>
            {row.progress}
          </Text>
        </View>
      ) : null}
      <Text style={styles.nextLabel}>Next action</Text>
      <Text style={styles.nextAction} numberOfLines={2}>
        {row.nextAction}
      </Text>
      <View style={styles.meta}>
        <Text style={styles.metaText} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
          {updatedLabel(row.updatedAt)}
        </Text>
        {row.appName ? (
          <Text style={styles.metaText} maxFontSizeMultiplier={MAX_SCALE_DENSE} numberOfLines={1}>
            by {row.appName}
          </Text>
        ) : null}
      </View>
      {row.notes.map((note) => (
        <Text key={note} style={styles.note}>
          {note}
        </Text>
      ))}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  toolbar: { paddingHorizontal: 16, paddingTop: 12 },
  subtitle: { ...type.subhead, color: colors.muted, marginBottom: 10 },
  filters: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  filter: {
    minHeight: 36,
    justifyContent: 'center',
    paddingHorizontal: 13,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
  },
  filterSelected: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  filterText: { ...type.footnote, color: colors.muted, fontWeight: weight.semibold },
  filterTextSelected: { color: colors.bg },
  results: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
    marginTop: 6,
  },
  sort: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 40,
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  sortText: { ...type.footnote, color: colors.accent, fontWeight: weight.semibold },
  clearBtn: { marginTop: 12, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  nextLabel: { ...type.caption, color: colors.muted, marginTop: 12, marginBottom: 3 },
  nextAction: { ...type.body, color: colors.text },
  listContent: { paddingHorizontal: 16, paddingBottom: 24 },
  emptyContainer: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 32 },
  emptyTitle: { ...type.headline, color: colors.text, textAlign: 'center', marginBottom: 8 },
  empty: { ...type.body, color: colors.muted, textAlign: 'center', lineHeight: 22 },
  card: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
    paddingVertical: 18,
    minHeight: 44,
  },
  cardPressed: { opacity: 0.8 },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 4,
  },
  name: {
    fontFamily: editorialFont,
    fontSize: 20,
    lineHeight: 25,
    fontWeight: '600',
    color: colors.text,
    flexShrink: 1,
  },
  status: { ...type.body, color: colors.text },
  progress: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 8 },
  progressText: {
    ...type.footnote,
    color: colors.muted,
    flexShrink: 1,
    fontVariant: ['tabular-nums'],
  },
  meta: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 12, marginTop: 8 },
  metaText: { ...type.caption, color: colors.muted, fontWeight: '400' },
  note: { ...type.footnote, color: colors.warnText, marginTop: 6 },
});
