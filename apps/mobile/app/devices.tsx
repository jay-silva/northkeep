import React, { useCallback, useState } from 'react';
import { ScrollView, StyleSheet, Text } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { hostedDone } from '@northkeep/sync';
import { confirmReplace } from '../src/hooks';
import { loadHostedRecord, loadSyncServerUrl } from '../src/lib/secure-store';
import { syncAgeLabel } from '../src/lib/sync-flow';
import { SYNC_OFF_DELETED, userFacingSyncError } from '../src/lib/sync-errors';
import { useVaultSession } from '../src/lib/vault-session';
import { SyncNotice } from '../src/simple';
import { Button, ErrorNote, colors, type, weight } from '../src/ui';

export default function Devices() {
  const session = useVaultSession();
  const [savedUrl, setSavedUrl] = useState<string | null | undefined>(undefined);
  const [deleted, setDeleted] = useState(false);
  const [syncingNow, setSyncingNow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useFocusEffect(useCallback(() => {
    void (async () => {
      setDeleted(hostedDone(await loadHostedRecord()));
      setSavedUrl(await loadSyncServerUrl());
    })();
  }, []));

  async function onSyncNow() {
    setError(null);
    setNotice(null);
    setSyncingNow(true);
    try {
      if (!(await confirmReplace(session))) return;
      const res = await session.pullAndReload();
      if (res.pulled) setNotice('Up to date.');
      else setError('Nothing has been sent from your other devices yet.');
    } catch (err) {
      setError(userFacingSyncError(err));
    } finally {
      setSyncingNow(false);
    }
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <SyncNotice state={session.syncState} />
      <ErrorNote message={error === session.syncState.detail ? null : error} />
      {savedUrl === undefined ? null : savedUrl === null ? (
        <>
          <Text style={styles.lead}>{deleted ? SYNC_OFF_DELETED : 'Sync is off'}</Text>
          {deleted ? null : <Button title="Turn on sync" onPress={() => router.push('/sync-setup')} />}
        </>
      ) : (
        <>
          <Text style={styles.lead}>Sync is on</Text>
          <Text style={styles.small}>Last synced: {syncAgeLabel(session.lastSyncedAt) ?? 'never'}</Text>
          {session.status === 'unlocked' ? <Button title="Sync now" busy={syncingNow} onPress={() => void onSyncNow()} /> : null}
        </>
      )}
      {notice ? <Text style={styles.notice}>{notice}</Text> : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, paddingBottom: 48, gap: 12 },
  lead: { ...type.headline, color: colors.text },
  small: { ...type.subhead, color: colors.muted },
  notice: { ...type.subhead, color: colors.success, fontWeight: weight.medium },
});
