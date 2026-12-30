import React, { useCallback, useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { getPlatform } from '@northkeep/core';
import { importVaultFile } from '../src/lib/import-vault';
import { vaultPath } from '../src/lib/paths';
import { loadSyncServerUrl } from '../src/lib/secure-store';
import { useVaultSession } from '../src/lib/vault-session';
import { LineRow, SyncNotice } from '../src/simple';
import { Button, ErrorNote, colors, type, weight } from '../src/ui';

export default function Settings() {
  const session = useVaultSession();
  const [savedUrl, setSavedUrl] = useState<string | null>(null);
  const [vaultPresent, setVaultPresent] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useFocusEffect(useCallback(() => {
    void loadSyncServerUrl().then(setSavedUrl);
    try {
      setVaultPresent(getPlatform().storage.exists(vaultPath()));
    } catch {
      setVaultPresent(null);
    }
  }, []));

  function onImport() {
    Alert.alert(
      'Import a vault file',
      (vaultPresent
        ? `The file replaces the vault on this phone${savedUrl ? ' and is pushed to your sync server the next time the app wakes' : ''}. The vault this phone holds now is kept as vault.nkv.pre-import.bak until your next import. `
        : `The file becomes this phone's vault${savedUrl ? ' and is pushed to your sync server the next time the app wakes' : ''}. `) +
        'A vault from a different account locks this phone until you wipe it and pull.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Import', style: 'destructive', onPress: () => void runImport() },
      ],
    );
  }

  async function runImport() {
    setError(null);
    setNotice(null);
    try {
      const result = await importVaultFile({ afterInstall: session.reopenAfterImport });
      if (result.ok) {
        setVaultPresent(true);
        if (session.status !== 'unlocked') {
          router.replace('/unlock');
          return;
        }
        setNotice(
          'Vault file imported.' +
            (savedUrl ? ' It is pushed to your sync server on the next wake.' : '') +
            (result.keptCopyAt ? ' The previous vault is kept as vault.nkv.pre-import.bak.' : ''),
        );
      } else if (result.reason === 'not-a-vault') {
        setError('That file is not a NorthKeep vault (.nkv).');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function onLock() {
    Alert.alert('Lock vault', 'This also turns off Face ID unlock until your next passphrase unlock.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Lock',
        style: 'destructive',
        onPress: () => {
          void session.lock({ clearBiometricCache: true }).then(() => router.replace('/unlock'));
        },
      },
    ]);
  }

  return (
    <View style={styles.screen}>
      <SyncNotice state={session.syncState} />
      <ScrollView contentContainerStyle={styles.content}>
        <ErrorNote message={error} />
        {notice ? <Text style={styles.notice}>{notice}</Text> : null}
        <View>
          <LineRow title="Your devices" tags={[{ text: savedUrl === null ? 'Off' : 'On' }]} onPress={() => router.push('/devices')} />
          <LineRow title="Recovery secret" onPress={() => router.push('/backup-secret')} />
          <LineRow title="Import" onPress={onImport} />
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
  notice: { ...type.subhead, color: colors.success, fontWeight: weight.medium },
});
