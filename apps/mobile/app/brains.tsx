import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Redirect } from 'expo-router';
import { userFacingSyncError } from '../src/lib/sync-errors';
import { useVaultSession } from '../src/lib/vault-session';
import { Button, ErrorNote, colors, type, weight } from '../src/ui';

/** For people already in a shared folder. Nobody new can be added until sharing with people is rebuilt. */
export default function SharedWithPeople() {
  const session = useVaultSession();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (session.status !== 'unlocked') {
    return <Redirect href={session.status === 'unlinked' ? '/onboarding' : '/unlock'} />;
  }
  const folders = session.listSharedBrains();

  async function update() {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await session.pullAndReload();
      setNotice('Checked just now.');
    } catch (err) {
      setError(userFacingSyncError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      {folders.length === 0 ? <Text style={styles.note}>Nothing here.</Text> : null}
      <View>
        {folders.map((folder) => (
          <View key={folder.brain_id} style={styles.row}>
            <Text style={styles.name}>{folder.local_scope_name}</Text>
            <Text style={styles.note}>
              {folder.revoked ? 'You’re no longer in it' : folder.role === 'owner' ? 'You started it' : 'You joined it'}
            </Text>
          </View>
        ))}
      </View>
      {folders.some((f) => f.role === 'owner' && !f.revoked) ? (
        <Text style={styles.note}>To take someone out, type “northkeep brain --help” in Terminal on your computer.</Text>
      ) : null}
      {folders.length > 0 && session.syncProtocol === 'v2' ? (
        <Button title="Update" kind="secondary" busy={busy} onPress={() => void update()} />
      ) : null}
      <ErrorNote message={error} />
      {notice ? <Text style={styles.done} accessibilityLiveRegion="polite">{notice}</Text> : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, paddingBottom: 48, gap: 16 },
  row: { minHeight: 52, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  name: { ...type.callout, fontWeight: weight.semibold, color: colors.text },
  note: { ...type.subhead, color: colors.muted },
  done: { ...type.subhead, color: colors.success, fontWeight: weight.medium },
});
