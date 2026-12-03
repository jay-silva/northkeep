import React, { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Redirect } from 'expo-router';
import { useVaultSession } from '../src/lib/vault-session';
import { Button, ErrorNote, FieldLabel, colors, type, weight } from '../src/ui';

export default function BrainsScreen() {
  const session = useVaultSession();
  const [syncing, setSyncing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const brains = useMemo(() => {
    if (session.status !== 'unlocked') return [];
    return session.listSharedBrains();
  }, [session.status, session.entries.length, session]);

  if (session.status !== 'unlocked') {
    return <Redirect href={session.status === 'unlinked' ? '/onboarding' : '/unlock'} />;
  }

  async function onSyncBrains() {
    setError(null);
    setNotice(null);
    setSyncing(true);
    try {
      await session.pullAndReload();
      setNotice('Shared Brains synced.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      {session.syncProtocol === 'v2' ? (
        <View style={styles.actions}>
          <Button
            title="Sync Shared Brains"
            kind="secondary"
            busy={syncing}
            onPress={() => void onSyncBrains()}
          />
          <ErrorNote message={error} />
          {notice ? <Text style={styles.notice}>{notice}</Text> : null}
        </View>
      ) : null}
      <FieldLabel>Configured Shared Brains</FieldLabel>
      {brains.length === 0 ? (
        <View style={styles.card}>
          <Text style={styles.bodyText}>
            No Shared Brains configured yet. Create or pair Shared Brains from NorthKeep on your
            desktop app or CLI.
          </Text>
        </View>
      ) : (
        brains.map((b) => (
          <View key={b.brain_id} style={styles.card}>
            <Text style={styles.title}>{b.local_scope_name}</Text>
            <Text style={styles.meta}>
              Role: {b.role} | Epoch: {b.current_epoch} | Status:{' '}
              {b.revoked ? 'Revoked' : 'Active'}
            </Text>
            <Text style={styles.idText}>{b.brain_id}</Text>
          </View>
        ))
      )}
      <Text style={styles.footnote}>
        Shared Brains synchronize end-to-end encrypted deltas through your NorthKeep account. Pair
        new devices and rotate keys from your desktop app or CLI.
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 20, paddingBottom: 48 },
  actions: { marginBottom: 12 },
  notice: { ...type.subhead, color: '#4cc38a', marginTop: 8 },
  card: {
    backgroundColor: colors.card,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    marginBottom: 12,
  },
  title: { ...type.headline, color: colors.text, fontWeight: weight.semibold, marginBottom: 4 },
  meta: { ...type.subhead, color: colors.accent, marginBottom: 4 },
  idText: { ...type.footnote, color: colors.muted, fontFamily: 'monospace' },
  bodyText: { ...type.body, color: colors.text },
  footnote: { ...type.footnote, color: colors.muted, marginTop: 8 },
});
