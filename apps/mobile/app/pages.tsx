import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Redirect } from 'expo-router';
import { useVaultSession } from '../src/lib/vault-session';
import { Button, ErrorNote, FieldLabel, colors, type, weight } from '../src/ui';
import type { LivingPageSummary } from '@northkeep/core';

export default function PagesScreen() {
  const session = useVaultSession();
  const [pages, setPages] = useState<LivingPageSummary[]>([]);
  const [briefLines, setBriefLines] = useState<string[]>([]);
  const [selectedKey, setSelectedKey] = useState('');
  const [selectedScope, setSelectedScope] = useState('personal');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [revision, setRevision] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const refresh = () => {
    try {
      const listed = session.listLivingPages({ limit: 100 });
      setPages(listed.pages);
      const brief = session.getGardenerBrief();
      setBriefLines(brief?.lines ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    if (session.status === 'unlocked') {
      refresh();
    }
  }, [session.status, session.entries.length]);

  if (session.status !== 'unlocked') {
    return <Redirect href={session.status === 'unlinked' ? '/onboarding' : '/unlock'} />;
  }

  const openPage = (key: string, scope: string) => {
    try {
      const view = session.getLivingPage(key, scope);
      setSelectedKey(view.key);
      setSelectedScope(view.scope);
      setTitle(view.title);
      setContent(view.content);
      setRevision(view.revision);
      setStatusMsg(`Loaded ${view.key}`);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const onSave = async () => {
    if (!selectedKey.trim() || !title.trim()) {
      setError('Enter both a Living Page key (e.g. me or topic:rust) and title.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const saved = await session.saveLivingPage({
        key: selectedKey.trim(),
        scope: selectedScope.trim() || 'personal',
        title: title.trim(),
        content,
        expectedRevision: revision,
      });
      setRevision(saved.revision);
      setStatusMsg(`Saved ${saved.key}`);
      refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <FieldLabel>Gardener brief</FieldLabel>
      <View style={styles.card}>
        <Text style={styles.bodyText}>
          {briefLines.length > 0 ? briefLines.join('\n') : 'Brain is tidy.'}
        </Text>
      </View>

      <FieldLabel>Living Pages</FieldLabel>
      {pages.length === 0 ? (
        <Text style={styles.mutedText}>
          No Living Pages yet. Create one below or compile pages from your desktop.
        </Text>
      ) : (
        pages.map((p) => (
          <Button
            key={`${p.scope}:${p.key}`}
            title={`${p.title} (${p.key} - ${p.scope})${p.dirty ? ' [dirty]' : ''}`}
            kind="secondary"
            onPress={() => openPage(p.key, p.scope)}
            style={styles.listBtn}
          />
        ))
      )}

      <FieldLabel>Page editor</FieldLabel>
      <TextInput
        value={selectedKey}
        onChangeText={setSelectedKey}
        placeholder="Key (e.g. me or topic:rust)"
        placeholderTextColor={colors.muted}
        style={styles.input}
        autoCapitalize="none"
      />
      <TextInput
        value={selectedScope}
        onChangeText={setSelectedScope}
        placeholder="Scope (personal)"
        placeholderTextColor={colors.muted}
        style={styles.input}
        autoCapitalize="none"
      />
      <TextInput
        value={title}
        onChangeText={setTitle}
        placeholder="Page title"
        placeholderTextColor={colors.muted}
        style={styles.input}
      />
      <TextInput
        value={content}
        onChangeText={setContent}
        placeholder="## Summary&#10;- Claim [m:<memory-id>]"
        placeholderTextColor={colors.muted}
        multiline
        textAlignVertical="top"
        style={[styles.input, styles.editor]}
      />
      <Button title="Save Living Page" busy={saving} onPress={() => void onSave()} />
      {statusMsg ? <Text style={styles.notice}>{statusMsg}</Text> : null}
      <ErrorNote message={error} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 20, paddingBottom: 48 },
  card: {
    backgroundColor: colors.card,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    marginBottom: 16,
  },
  bodyText: { ...type.subhead, color: colors.text, lineHeight: 20 },
  mutedText: { ...type.subhead, color: colors.muted, marginBottom: 14 },
  listBtn: { marginBottom: 8 },
  input: {
    backgroundColor: colors.card,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    color: colors.text,
    padding: 12,
    ...type.body,
    marginBottom: 10,
  },
  editor: { minHeight: 140, fontFamily: 'monospace', fontSize: 13 },
  notice: { ...type.subhead, color: colors.accent, fontWeight: weight.medium, marginTop: 10 },
});
