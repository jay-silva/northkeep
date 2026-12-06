import React, { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Redirect, router, Stack } from 'expo-router';
import type { MemoryEntry } from '@northkeep/core';
import { hasConversationsScope } from '../src/lib/journal-recipe';
import { filterMemories, topScopes } from '../src/lib/search';
import {
  loadJournalCardDismissed,
  saveJournalCardDismissed,
} from '../src/lib/secure-store';
import { userFacingSyncError } from '../src/lib/sync-errors';
import { syncAgeLine } from '../src/lib/sync-flow';
import { MAX_SCALE_DENSE } from '../src/lib/type-scale';
import { useVaultSession } from '../src/lib/vault-session';
import { ErrorNote, SearchField, SyncPill, colors, type, weight } from '../src/ui';

/**
 * Memories: browse, filter by scope, and keyword search over Vault.list().
 * Pull-to-refresh syncs deltas on v2 or verifies-before-replacing on v1.
 */
export default function Memories() {
  const session = useVaultSession();
  const [query, setQuery] = useState('');
  const [scopeFilter, setScopeFilter] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [journalDismissed, setJournalDismissed] = useState<boolean | null>(null);

  useEffect(() => {
    void loadJournalCardDismissed().then(setJournalDismissed);
  }, []);

  const scopes = useMemo(() => topScopes(session.entries, 6), [session.entries]);

  useEffect(() => {
    if (scopeFilter && !scopes.includes(scopeFilter)) {
      setScopeFilter(null);
    }
  }, [scopes, scopeFilter]);

  const shown = useMemo(
    () => filterMemories(session.entries, query, scopeFilter),
    [session.entries, query, scopeFilter],
  );

  if (session.status === 'locked') return <Redirect href="/unlock" />;
  if (session.status === 'unlinked') return <Redirect href="/onboarding" />;

  const showJournalCard =
    journalDismissed === false &&
    !hasConversationsScope(session.entries) &&
    query.trim().length === 0 &&
    scopeFilter === null;

  async function confirmReplace(): Promise<boolean> {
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
      if (!(await confirmReplace())) return;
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
      <Stack.Screen
        options={{
          headerRight: () => (
            <Pressable
              onPress={() => router.push('/memory/new')}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel="Add memory"
              style={styles.headerAddBtn}
            >
              <Ionicons name="add" size={24} color={colors.accent} />
            </Pressable>
          ),
        }}
      />
      <SyncPill
        status={session.syncState.status}
        detail={session.syncState.detail}
        errorKind={session.syncState.errorKind}
        ageLine={syncAgeLine(session.lastSyncedAt)}
      />
      <View style={styles.toolbar}>
        <SearchField
          value={query}
          onChangeText={setQuery}
          placeholder="Search memories"
          accessibilityLabel="Search memories"
        />
        {scopes.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.scopeChips}
          >
            <Pressable
              onPress={() => setScopeFilter(null)}
              accessibilityRole="button"
              accessibilityState={{ selected: scopeFilter === null }}
              style={[styles.scopeChip, scopeFilter === null && styles.scopeChipActive]}
            >
              <Text
                style={[styles.scopeChipText, scopeFilter === null && styles.scopeChipTextActive]}
                maxFontSizeMultiplier={MAX_SCALE_DENSE}
              >
                All
              </Text>
            </Pressable>
            {scopes.map((s) => {
              const selected = scopeFilter === s;
              return (
                <Pressable
                  key={s}
                  onPress={() => setScopeFilter(selected ? null : s)}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  style={[styles.scopeChip, selected && styles.scopeChipActive]}
                >
                  <Text
                    style={[styles.scopeChipText, selected && styles.scopeChipTextActive]}
                    maxFontSizeMultiplier={MAX_SCALE_DENSE}
                  >
                    {s}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}
        {visibleError ? <ErrorNote message={visibleError} /> : null}
      </View>

      <FlatList
        data={shown}
        keyExtractor={(entry) => entry.id}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void onRefresh()}
            tintColor={colors.muted}
          />
        }
        contentContainerStyle={shown.length === 0 ? styles.emptyContainer : styles.listContent}
        ListHeaderComponent={
          showJournalCard ? (
            <JournalSetupCard
              onOpen={() => router.push('/journal-setup')}
              onDismiss={() => {
                setJournalDismissed(true);
                void saveJournalCardDismissed();
              }}
            />
          ) : null
        }
        ListEmptyComponent={
          <Text style={styles.empty}>
            {query.trim().length > 0 || scopeFilter !== null
              ? 'No memories match that filter.'
              : 'No memories in this vault yet. Pull down to sync from your account.'}
          </Text>
        }
        renderItem={({ item }) => <MemoryCard entry={item} />}
      />
    </View>
  );
}

function JournalSetupCard({ onOpen, onDismiss }: { onOpen: () => void; onDismiss: () => void }) {
  return (
    <Pressable
      style={({ pressed }) => [styles.card, styles.journalCard, pressed && styles.cardPressed]}
      onPress={onOpen}
      accessibilityRole="button"
      accessibilityLabel="Set up your journal"
    >
      <View style={styles.journalHeader}>
        <Text style={styles.journalTitle}>Let your AI apps keep a journal</Text>
        <Pressable onPress={onDismiss} hitSlop={12} accessibilityLabel="Dismiss journal setup card">
          <Ionicons name="close" size={18} color={colors.muted} />
        </Pressable>
      </View>
      <Text style={styles.journalBody}>
        Set up a shared scope where Claude, ChatGPT, or Manus writes a short summary of each
        conversation into your vault. Three steps, a few minutes.
      </Text>
      <Text style={styles.journalLink}>Set it up</Text>
    </Pressable>
  );
}

function MemoryCard({ entry }: { entry: MemoryEntry }) {
  return (
    <Pressable
      style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
      onPress={() => router.push(`/memory/${entry.id}`)}
      accessibilityRole="button"
    >
      <View style={styles.cardMeta}>
        <View style={styles.typePill}>
          <Text style={styles.badge} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
            {entry.type}
          </Text>
        </View>
        <Text style={styles.scope} numberOfLines={1}>
          {entry.scope}
        </Text>
        <Text style={styles.date} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
          {entry.created_at.slice(0, 10)}
        </Text>
        <Ionicons name="chevron-forward" size={15} color={colors.muted} />
      </View>
      <Text style={styles.cardContent} numberOfLines={3}>
        {entry.content}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  headerAddBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toolbar: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 4 },
  scopeChips: { gap: 8, paddingTop: 10, paddingBottom: 4 },
  scopeChip: {
    minHeight: 34,
    paddingHorizontal: 13,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scopeChipActive: {
    borderColor: colors.accent,
    backgroundColor: colors.accent,
  },
  scopeChipText: {
    ...type.footnote,
    color: colors.muted,
    fontWeight: weight.semibold,
  },
  scopeChipTextActive: {
    color: colors.bg,
  },
  listContent: { paddingHorizontal: 16, paddingBottom: 24, paddingTop: 4 },
  emptyContainer: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 32 },
  empty: { ...type.body, color: colors.muted, textAlign: 'center', lineHeight: 22 },
  card: {
    backgroundColor: colors.card,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 15,
    marginVertical: 5,
  },
  cardPressed: { opacity: 0.8 },
  journalCard: { borderColor: colors.accentStrong },
  journalHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
    marginBottom: 6,
  },
  journalTitle: { ...type.body, color: colors.text, fontWeight: '700', flexShrink: 1 },
  journalBody: { ...type.footnote, color: colors.muted, marginBottom: 8 },
  journalLink: { ...type.subhead, color: colors.accent, fontWeight: '600' },
  cardMeta: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8 },
  typePill: {
    backgroundColor: colors.chip,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 2,
  },
  badge: {
    ...type.caption,
    color: colors.accent,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  scope: { ...type.caption, color: colors.muted, fontWeight: '400', flexShrink: 1 },
  date: {
    ...type.caption,
    color: colors.muted,
    fontWeight: '400',
    marginLeft: 'auto',
    fontVariant: ['tabular-nums'],
  },
  cardContent: { ...type.body, color: colors.text, lineHeight: 22 },
});
