import React, { useMemo, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text } from 'react-native';
import { useHeaderHeight } from 'expo-router/react-navigation';
import { Redirect, router, useLocalSearchParams } from 'expo-router';
import { MEMORY_TYPES, projectWorkingMemoryMessage, type MemoryEntry, type MemoryType } from '@northkeep/core';
import { useSharedScopes } from '../../src/hooks';
import {
  AI_NOTES_SCOPE,
  KIND_LABELS,
  folderName,
  folderScope,
  folders,
  isInstruction,
  projectOf,
  savedBy,
  shareNote,
  summaryKeyOf,
} from '../../src/lib/memory-view';
import { showToast } from '../../src/lib/toast';
import { useVaultSession } from '../../src/lib/vault-session';
import { BigInput, Dropdown, Expand } from '../../src/simple';
import { Button, ErrorNote, FieldLabel, colors, type } from '../../src/ui';

// '+' is not allowed in a folder's name, so this can never be a real one.
const NEW_FOLDER = '+new';

export default function MemoryScreen() {
  const session = useVaultSession();
  const { id } = useLocalSearchParams<{ id: string }>();
  // Kept from the first look: a save gives the memory a new id while this screen is still open.
  const [entry] = useState(() => session.getMemory(id));

  if (session.status !== 'unlocked') return <Redirect href="/unlock" />;
  if (!entry) return <Text style={styles.missing}>This memory has changed or is gone.</Text>;
  const key = summaryKeyOf(entry);
  if (key !== null) return <Redirect href={{ pathname: '/summary', params: { key, scope: entry.scope } }} />;
  const project = projectOf(entry);
  if (project !== null) return <Redirect href={`/project/${project}`} />;
  return <Editor entry={entry} />;
}

function Editor({ entry }: { entry: MemoryEntry }) {
  const session = useVaultSession();
  const headerHeight = useHeaderHeight();
  const { shared, loading } = useSharedScopes();
  const [text, setText] = useState(entry.content);
  const [folder, setFolder] = useState(entry.scope);
  const [newFolder, setNewFolder] = useState('');
  const [kind, setKind] = useState<MemoryType>(entry.type);
  const [busy, setBusy] = useState<'save' | 'delete' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const options = useMemo(
    () => [...new Set([...folders(session.entries), AI_NOTES_SCOPE, entry.scope])],
    [session.entries, entry.scope],
  );
  const scope = folder === NEW_FOLDER ? folderScope(newFolder) : folder;
  const note = loading || scope === '' ? null : shareNote(shared, scope);

  async function onSave() {
    const content = text.trim();
    const problem = content === '' ? 'Write something first.' : scope === '' ? 'Name the folder first.' : projectWorkingMemoryMessage(kind, scope);
    if (problem) return setError(problem);
    const patch = {
      ...(content !== entry.content.trim() ? { content } : {}),
      ...(scope !== entry.scope ? { scope } : {}),
      ...(kind !== entry.type ? { type: kind } : {}),
    };
    if (Object.keys(patch).length === 0) return router.back();
    setBusy('save');
    setError(null);
    try {
      await session.editMemory(entry.id, patch);
      showToast('Saved');
      router.back();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(null);
    }
  }

  async function runDelete() {
    setBusy('delete');
    setError(null);
    try {
      await session.forgetMemory(entry.id);
      showToast('Deleted');
      router.back();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(null);
    }
  }

  function onDelete() {
    Alert.alert('Delete this memory?', 'You can’t undo this. An older backup file may still hold a copy.', [
      { text: 'Keep it', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => void runDelete() },
    ]);
  }

  return (
    <KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined} keyboardVerticalOffset={headerHeight}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive">
        {isInstruction(entry) ? <Text style={styles.warn}>This tells your AI apps how to act. Delete it to stop that.</Text> : null}
        <BigInput value={text} onChangeText={setText} multiline accessibilityLabel="Memory" />
        <FieldLabel style={styles.label}>Folder</FieldLabel>
        <Dropdown
          label="Folder"
          value={folder}
          onChange={setFolder}
          options={[
            ...options.map((s) => ({ value: s, label: folderName(s), shared: shared?.has(s) })),
            { value: NEW_FOLDER, label: 'New folder…' },
          ]}
        />
        {folder === NEW_FOLDER ? (
          <BigInput value={newFolder} onChangeText={setNewFolder} placeholder="Folder name" accessibilityLabel="New folder name" autoFocus />
        ) : null}
        {note ? <Text style={styles.warn}>{note}</Text> : null}
        <ErrorNote message={error} />
        <Button title="Save" onPress={() => void onSave()} busy={busy === 'save'} disabled={busy !== null} />
        <Button title="Delete" kind="secondary" onPress={onDelete} busy={busy === 'delete'} disabled={busy !== null} />
        <Expand title="Details">
          <Text style={styles.small}>
            {savedBy(entry)} on {entry.created_at.slice(0, 10)}.
          </Text>
          <FieldLabel>Kind</FieldLabel>
          <Dropdown label="Kind" value={kind} onChange={(k) => setKind(k as MemoryType)} options={MEMORY_TYPES.map((t) => ({ value: t, label: KIND_LABELS[t] }))} />
        </Expand>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, paddingBottom: 48, gap: 12 },
  label: { marginTop: 0, marginBottom: -6 },
  warn: { ...type.footnote, color: colors.warnText },
  small: { ...type.footnote, color: colors.muted },
  missing: { ...type.body, color: colors.muted, textAlign: 'center', padding: 32 },
});
