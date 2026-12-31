import React, { useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { TextLink } from '../src/simple';
import { Button, ErrorNote, colors, type, weight } from '../src/ui';
import { useVaultSession } from '../src/lib/vault-session';
import { importVaultFile } from '../src/lib/import-vault';

export default function Onboarding() {
  const session = useVaultSession();
  const insets = useSafeAreaInsets();
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [startingDemo, setStartingDemo] = useState(false);

  async function onImport() {
    setError(null);
    setImporting(true);
    try {
      const result = await importVaultFile({ afterInstall: session.reopenAfterImport });
      if (result.ok) {
        Alert.alert(
          'Your copy is here',
          'It needs your recovery key to open. Scan the code on your Mac, or paste the key.',
          [{ text: 'Next', onPress: () => router.push('/device-link') }],
        );
      } else if (result.reason === 'not-a-vault') {
        setError('That isn’t a NorthKeep file. Its name ends in .nkv.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  }

  async function onTryDemo() {
    setError(null);
    setStartingDemo(true);
    try {
      await session.startDemo();
      router.push('/demo');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingDemo(false);
    }
  }

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={[styles.content, { paddingTop: Math.max(insets.top + 24, 72) }]}
    >
      <Text style={styles.brand}>NorthKeep</Text>
      <Text accessibilityRole="header" style={styles.title}>One memory for all your AI apps</Text>
      <ErrorNote message={error} />
      <View style={styles.choices}>
        <Button title="Get started" onPress={() => router.push('/create-vault')} />
        <Button title="I have it on my Mac" kind="secondary" onPress={() => router.push('/device-link')} />
        <Button title="Try a sample" kind="secondary" onPress={() => void onTryDemo()} busy={startingDemo} />
      </View>
      <TextLink title={importing ? 'Opening…' : 'Open a saved copy'} onPress={() => !importing && void onImport()} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { flexGrow: 1, padding: 24, paddingBottom: 48, gap: 16 },
  brand: { ...type.headline, color: colors.accent },
  title: { color: colors.text, fontSize: 34, lineHeight: 41, fontWeight: weight.bold },
  choices: { gap: 12, marginTop: 16 },
});
