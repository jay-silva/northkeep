import React, { useEffect, useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native';
import Constants from 'expo-constants';
import { router } from 'expo-router';
import { getPlatform } from '@northkeep/core';
import { importVaultFile } from '../src/lib/import-vault';
import { vaultPath } from '../src/lib/paths';
import { useVaultSession } from '../src/lib/vault-session';
import { LineRow } from '../src/simple';
import { ErrorNote, colors, type, weight } from '../src/ui';

export default function Advanced() {
  const session = useVaultSession();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // A copy opened while locked, or made with another key, still needs its password.
  useEffect(() => {
    if (notice && session.status === 'locked') router.replace('/unlock');
  }, [notice, session.status]);

  async function onOpenCopy() {
    setError(null);
    setNotice(null);
    let present = true;
    try {
      present = getPlatform().storage.exists(vaultPath());
    } catch {
      // Unknown: ask as if there is something to replace.
    }
    Alert.alert(
      'Open a saved copy?',
      (present ? 'It replaces the memories on this phone. We keep the old ones as a backup until the next time you do this. ' : '') +
        'If Your devices is on, the copy goes to them too. A copy made with a different recovery key locks this phone until you erase it.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Choose file', style: 'destructive', onPress: () => void runImport() },
      ],
    );
  }

  async function runImport() {
    try {
      const result = await importVaultFile({ afterInstall: session.reopenAfterImport });
      if (result.ok) setNotice('Your copy is open.');
      else if (result.reason === 'not-a-vault') setError('That isn’t a NorthKeep file. Its name ends in .nkv.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function onErase() {
    Alert.alert(
      'Erase this phone’s copy?',
      'This removes your memories and recovery key from this phone. If they aren’t on another device too, they’re gone for good.',
      [
        { text: 'Keep it', style: 'cancel' },
        {
          text: 'Erase',
          style: 'destructive',
          onPress: () => {
            void session.signOutWipe().then(() => router.replace('/onboarding'));
          },
        },
      ],
    );
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <ErrorNote message={error} />
      {notice ? <Text style={styles.notice}>{notice}</Text> : null}
      <View>
        <LineRow title="Server addresses" onPress={() => router.push('/servers')} />
        <LineRow title="Help code for support" onPress={() => router.push('/help-code')} />
        <LineRow title="Open a saved copy" onPress={() => void onOpenCopy()} />
        <LineRow title="Test this phone’s AI model" onPress={() => router.push('/model-eval')} />
        {session.isDemo ? null : (
          <LineRow title="Delete my online copy" danger onPress={() => router.push('/delete-hosted')} />
        )}
        <LineRow title="Erase this phone’s copy" danger onPress={onErase} />
      </View>
      <Text style={styles.small}>NorthKeep {Constants.expoConfig?.version ?? ''}</Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, paddingBottom: 48, gap: 16 },
  notice: { ...type.subhead, color: colors.success, fontWeight: weight.medium },
  small: { ...type.footnote, color: colors.muted },
});
