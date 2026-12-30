import React, { useState } from 'react';
import { StyleSheet, Text } from 'react-native';
import { Redirect, router, useLocalSearchParams } from 'expo-router';
import { projectUpdateError } from '../src/lib/project-update';
import { projectDetail } from '../src/lib/projects';
import { showToast } from '../src/lib/toast';
import { useVaultSession } from '../src/lib/vault-session';
import { BigInput, FormScreen } from '../src/simple';
import { Button, ErrorNote, FieldLabel, colors, type } from '../src/ui';

export default function ProjectUpdate() {
  const session = useVaultSession();
  const { slug } = useLocalSearchParams<{ slug: string }>();
  // The version on screen when typing starts. Never swapped for a newer one, or a save could overwrite it.
  const [start] = useState(() => {
    const found = projectDetail(session.entries, slug);
    return found.ok ? found.detail.edit : null;
  });
  const [status, setStatus] = useState(start?.status ?? '');
  const [nextActions, setNextActions] = useState(start?.nextActions ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (session.status !== 'unlocked') return <Redirect href="/unlock" />;
  if (!start) return <Text style={styles.missing}>This project cannot be changed here.</Text>;
  const from = start;

  async function onSave() {
    if (status.trim() === '') return setError('Say where it stands first.');
    const change = {
      ...(status !== from.status ? { status } : {}),
      ...(nextActions !== from.nextActions ? { nextActions } : {}),
    };
    if (Object.keys(change).length === 0) return router.back();
    setBusy(true);
    setError(null);
    try {
      await session.updateProject({ slug, revision: from.revision, ...change });
      showToast('Saved');
      router.back();
    } catch (err) {
      setError(projectUpdateError(err));
      setBusy(false);
    }
  }

  return (
    <FormScreen
      footer={
        <>
          <ErrorNote message={error} />
          <Button title="Save" onPress={() => void onSave()} busy={busy} />
        </>
      }
    >
      <FieldLabel style={styles.label}>Where it stands</FieldLabel>
      <BigInput value={status} onChangeText={setStatus} multiline accessibilityLabel="Where it stands" />
      <FieldLabel style={styles.label}>Next</FieldLabel>
      <BigInput value={nextActions} onChangeText={setNextActions} multiline accessibilityLabel="Next" />
    </FormScreen>
  );
}

const styles = StyleSheet.create({
  label: { marginTop: 0, marginBottom: -6 },
  missing: { ...type.body, color: colors.muted, textAlign: 'center', padding: 32 },
});
