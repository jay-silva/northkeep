import React, { useMemo, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Redirect, Stack, router } from 'expo-router';
import { usePullToSync } from '../src/hooks';
import { filterProjectRows, newProjectRequest, projectRows } from '../src/lib/projects';
import { VERSIONS_ROW } from '../src/lib/version-view';
import { useVaultSession } from '../src/lib/vault-session';
import { BigInput, CopyBox, LineRow, SyncNotice, TextLink } from '../src/simple';
import { Button, ErrorNote, SearchField, colors, type } from '../src/ui';

export default function Projects() {
  const session = useVaultSession();
  const pull = usePullToSync();
  const all = useMemo(() => projectRows(session.entries), [session.entries]);
  const [query, setQuery] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [asked, setAsked] = useState<string | null>(null);
  const rows = useMemo(() => filterProjectRows(all, query ?? ''), [all, query]);

  if (session.status === 'locked') return <Redirect href="/unlock" />;
  if (session.status === 'unlinked') return <Redirect href="/onboarding" />;

  function closeNew() {
    setAdding(false);
    setAsked(null);
    setName('');
  }

  return (
    <View style={styles.screen}>
      <Stack.Screen
        options={{
          headerRight: () => (
            <Pressable
              onPress={() => setQuery((q) => (q === null ? '' : null))}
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
        data={rows}
        keyExtractor={(row) => row.slug}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={styles.list}
        refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} tintColor={colors.muted} />}
        ListHeaderComponent={
          <View style={styles.top}>
            {query !== null ? (
              <SearchField value={query} onChangeText={setQuery} placeholder="Search" autoFocus />
            ) : adding ? (
              <>
                {asked !== null ? (
                  <CopyBox text={newProjectRequest(asked)} />
                ) : (
                  <>
                    <BigInput value={name} onChangeText={setName} placeholder="Project name" accessibilityLabel="Project name" autoFocus returnKeyType="done" />
                    <Button title="Create" onPress={() => setAsked(name.trim())} disabled={name.trim() === ''} />
                  </>
                )}
                <TextLink title={asked !== null ? 'Done' : 'Cancel'} onPress={closeNew} />
              </>
            ) : (
              <TextLink title="New project" onPress={() => setAdding(true)} />
            )}
            <ErrorNote message={pull.error} />
          </View>
        }
        ListEmptyComponent={<Text style={styles.empty}>{query ? 'Nothing found.' : 'Nothing here yet.'}</Text>}
        renderItem={({ item }) => (
          <LineRow
            title={item.name}
            note={item.nextAction ? `Next: ${item.nextAction}` : null}
            warning={item.conflict ? 'Two versions. Choose one on your Mac.' : session.waitingVersions.some((w) => w.project === item.slug) ? VERSIONS_ROW : null}
            tags={item.draft ? [{ text: 'Draft' }] : []}
            onPress={() => router.push(`/project/${item.slug}`)}
          />
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  headerButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  list: { paddingHorizontal: 16, paddingBottom: 32 },
  top: { gap: 12, paddingTop: 8, paddingBottom: 4 },
  empty: { ...type.body, color: colors.muted, textAlign: 'center', paddingVertical: 32 },
});
