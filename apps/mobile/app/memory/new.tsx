import React, { useMemo, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Redirect, router } from 'expo-router';
import { type MemoryType } from '@northkeep/core';
import { topScopes } from '../../src/lib/search';
import { MAX_SCALE_DENSE } from '../../src/lib/type-scale';
import { useVaultSession } from '../../src/lib/vault-session';
import {
  Button,
  ErrorNote,
  FieldLabel,
  TypeChips,
  colors,
  type,
  weight,
} from '../../src/ui';

/**
 * Add a memory: writes through Vault.remember -> save, appending to the hash
 * chain and syncing across devices.
 */
export default function NewMemory() {
  const session = useVaultSession();
  const [content, setContent] = useState('');
  const [scope, setScope] = useState('personal');
  const [memType, setMemType] = useState<MemoryType>('semantic');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const quickScopes = useMemo(() => {
    const merged = new Set<string>(['personal', 'work', 'inbox']);
    for (const s of topScopes(session.entries, 6)) {
      merged.add(s);
    }
    return [...merged];
  }, [session.entries]);

  if (session.status !== 'unlocked') return <Redirect href="/unlock" />;

  async function onSave() {
    setError(null);
    setBusy(true);
    try {
      await session.addMemory({
        content: content.trim(),
        type: memType,
        scope: scope.trim() || 'personal',
        source: 'mobile',
      });
      router.back();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <FieldLabel style={styles.firstLabel}>Memory</FieldLabel>
        <TextInput
          style={styles.contentInput}
          value={content}
          onChangeText={setContent}
          placeholder="What should NorthKeep remember?"
          placeholderTextColor={colors.muted}
          multiline
          autoFocus
        />

        <FieldLabel>Type</FieldLabel>
        <TypeChips value={memType} onChange={setMemType} />

        <FieldLabel>Scope</FieldLabel>
        <View style={styles.scopeChips}>
          {quickScopes.map((s) => {
            const selected = scope.trim() === s;
            return (
              <Pressable
                key={s}
                onPress={() => setScope(s)}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                style={[styles.scopeChip, selected && styles.scopeChipActive]}
              >
                <Text
                  style={[styles.scopeChipText, selected && styles.scopeChipTextActive]}
                  maxFontSizeMultiplier={MAX_SCALE_DENSE}
                >
                  {s}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <TextInput
          style={styles.input}
          value={scope}
          onChangeText={setScope}
          placeholder="personal"
          placeholderTextColor={colors.muted}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Text style={styles.hint}>
          Scope groups related memories (for example personal, work, or inbox). It is also the
          boundary you choose if you share with an AI app.
        </Text>

        <ErrorNote message={error} />
        <Button
          title="Save memory"
          onPress={() => void onSave()}
          busy={busy}
          disabled={content.trim().length === 0}
          style={styles.saveButton}
        />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { paddingHorizontal: 16, paddingBottom: 48, paddingTop: 12 },
  firstLabel: { marginTop: 4 },
  contentInput: {
    backgroundColor: colors.card,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    color: colors.text,
    padding: 14,
    ...type.callout,
    fontWeight: weight.regular,
    minHeight: 128,
    textAlignVertical: 'top',
  },
  scopeChips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 10,
  },
  scopeChip: {
    minHeight: 34,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scopeChipActive: {
    borderColor: colors.accent,
    backgroundColor: colors.accent,
  },
  scopeChipText: {
    ...type.footnote,
    color: colors.muted,
    fontWeight: weight.semibold,
  },
  scopeChipTextActive: {
    color: colors.bg,
  },
  input: {
    backgroundColor: colors.card,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    color: colors.text,
    padding: 12,
    ...type.body,
  },
  hint: { ...type.footnote, color: colors.muted, marginTop: 8 },
  saveButton: { marginTop: 24 },
});
