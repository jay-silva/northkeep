import React from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { Redirect, router } from 'expo-router';
import { useSharedScopes } from '../src/hooks';
import { SHARING_UNKNOWN } from '../src/lib/memory-view';
import { useVaultSession } from '../src/lib/vault-session';
import { LineRow } from '../src/simple';
import { colors } from '../src/ui';

export default function Apps() {
  const session = useVaultSession();
  const { shared, loading } = useSharedScopes();
  if (session.status === 'locked') return <Redirect href="/unlock" />;
  if (session.status === 'unlinked') return <Redirect href="/onboarding" />;
  // Only for people already using it; no new sharing with people until it is rebuilt.
  const withPeople = session.listSharedBrains().length > 0;
  const count = shared?.size ?? 0;
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View>
        <LineRow
          title="Web and phone apps"
          note={!loading && shared === null ? SHARING_UNKNOWN : 'Claude, ChatGPT and others'}
          tags={count > 0 ? [{ text: `${count} ${count === 1 ? 'folder' : 'folders'} shared`, warn: true }] : []}
          onPress={() => router.push('/sharing/scopes')}
        />
        <LineRow title="Save notes from my chats" onPress={() => router.push('/journal-setup')} />
        {withPeople ? <LineRow title="Shared with people" onPress={() => router.push('/brains')} /> : null}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, paddingBottom: 48 },
});
