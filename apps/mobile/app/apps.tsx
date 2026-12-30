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
  const count = shared?.size ?? 0;
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View>
        <LineRow
          title="What apps can read"
          note={!loading && shared === null ? SHARING_UNKNOWN : null}
          tags={count > 0 ? [{ text: `${count} shared`, warn: true }] : []}
          onPress={() => router.push('/sharing/scopes')}
        />
        <LineRow title="Connect an app" onPress={() => router.push('/sharing/pair')} />
        <LineRow title="How sharing works" onPress={() => router.push('/sharing')} />
        <LineRow title="Keep a journal" onPress={() => router.push('/journal-setup')} />
        <LineRow title="Shared folders" onPress={() => router.push('/brains')} />
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, paddingBottom: 48 },
});
