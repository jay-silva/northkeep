import React, { useMemo } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Redirect } from 'expo-router';
import { useVaultSession } from '../src/lib/vault-session';
import { FieldLabel, colors, type, weight } from '../src/ui';

export default function BrainsScreen() {
  const session = useVaultSession();

  const brains = useMemo(() => {
    if (session.status !== 'unlocked') return [];
    return session.listSharedBrains();
  }, [session.status, session.entries.length, session]);

  if (session.status !== 'unlocked') {
    return <Redirect href={session.status === 'unlinked' ? '/onboarding' : '/unlock'} />;
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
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
