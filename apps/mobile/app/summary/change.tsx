import React from 'react';
import { ScrollView, StyleSheet, Text } from 'react-native';
import { Redirect, Stack, router, useLocalSearchParams } from 'expo-router';
import { SummaryChange } from '../../src/SummaryChange';
import { useVaultSession } from '../../src/lib/vault-session';
import { colors, type } from '../../src/ui';

export default function SummaryChangeScreen() {
  const session = useVaultSession();
  const { id } = useLocalSearchParams<{ id: string }>();
  if (session.status !== 'unlocked') return <Redirect href="/unlock" />;
  const proposal = session.listLivingPageProposals().find((p) => p.id === id);
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Stack.Screen options={{ title: 'Suggested change' }} />
      {proposal ? <SummaryChange proposal={proposal} onDone={() => router.back()} /> : <Text style={styles.done}>All done.</Text>}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, paddingBottom: 48 },
  done: { ...type.body, color: colors.muted, textAlign: 'center', padding: 32 },
});
