import React, { useCallback, useState } from 'react';
import { Alert, ScrollView, StyleSheet, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { loadSyncServerUrl } from '../src/lib/secure-store';
import { useVaultSession } from '../src/lib/vault-session';
import { LineRow, SyncNotice } from '../src/simple';
import { Button, colors } from '../src/ui';

export default function Settings() {
  const session = useVaultSession();
  const [syncOn, setSyncOn] = useState<boolean | null>(null);

  useFocusEffect(useCallback(() => {
    void loadSyncServerUrl().then((url) => setSyncOn(url !== null));
  }, []));

  function onLock() {
    Alert.alert(
      'Lock NorthKeep?',
      session.biometricCacheEnabled ? 'Next time you’ll need your password. Face or fingerprint unlock turns off.' : 'Next time you’ll need your password.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Lock',
          style: 'destructive',
          onPress: () => {
            void session.lock({ clearBiometricCache: true }).then(() => router.replace('/unlock'));
          },
        },
      ],
    );
  }

  return (
    <View style={styles.screen}>
      <SyncNotice state={session.syncState} />
      <ScrollView contentContainerStyle={styles.content}>
        <View>
          <LineRow
            title="Your devices"
            tags={syncOn === null ? [] : [{ text: syncOn ? 'On' : 'Off' }]}
            onPress={() => router.push('/devices')}
          />
          <LineRow title="Recovery key" onPress={() => router.push('/backup-secret')} />
          <LineRow title="Subscription" onPress={() => router.push('/subscription')} />
          <LineRow title="Advanced" onPress={() => router.push('/advanced')} />
        </View>
        {session.status === 'unlocked' ? <Button title="Lock" kind="secondary" onPress={onLock} /> : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, paddingBottom: 48, gap: 20 },
});
