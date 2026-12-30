import React, { useState } from 'react';
import { ScrollView, StyleSheet } from 'react-native';
import { Redirect, Stack, router } from 'expo-router';
import { newSummaryKey, newSummaryRequest } from '../../src/lib/memory-view';
import { useVaultSession } from '../../src/lib/vault-session';
import { BigInput, CopyBox, TextLink } from '../../src/simple';
import { Button, ErrorNote, colors } from '../../src/ui';

export default function NewSummary() {
  const session = useVaultSession();
  const [name, setName] = useState('');
  const [made, setMade] = useState<{ name: string; key: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (session.status !== 'unlocked') return <Redirect href="/unlock" />;

  function onCreate() {
    const key = newSummaryKey(name);
    setError(key === null ? 'Use letters or numbers in the name.' : null);
    if (key !== null) setMade({ name: name.trim(), key });
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Stack.Screen options={{ title: 'New summary' }} />
      {made ? (
        <>
          <CopyBox text={newSummaryRequest(made.name, made.key)} />
          <TextLink
            title="Write it myself"
            onPress={() => router.replace({ pathname: '/summary/edit', params: { key: made.key, scope: 'personal', title: made.name, fresh: '1' } })}
          />
        </>
      ) : (
        <>
          <BigInput value={name} onChangeText={setName} placeholder="A person, place or topic" accessibilityLabel="Name" autoFocus returnKeyType="done" onSubmitEditing={onCreate} />
          <ErrorNote message={error} />
          <Button title="Create" onPress={onCreate} disabled={name.trim() === ''} />
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, gap: 12 },
});
