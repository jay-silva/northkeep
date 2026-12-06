import React, { useEffect, useState } from 'react';
import {
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Redirect, router, useLocalSearchParams } from 'expo-router';
import type { MemoryEntry, MemoryType } from '@northkeep/core';
import { MAX_SCALE_DENSE } from '../../src/lib/type-scale';
import { useVaultSession } from '../../src/lib/vault-session';
import {
  Button,
  ErrorNote,
  FieldLabel,
  SectionCard,
  TypeChips,
  colors,
  type,
  weight,
} from '../../src/ui';

/**
 * Memory detail: read-only view of one entry with calm reading card, collapsible
 * provenance hashes, and in-place Edit / Forget actions.
 */
export default function MemoryDetail() {
  const session = useVaultSession();
  const { id } = useLocalSearchParams<{ id: string }>();
  const [editing, setEditing] = useState(false);

  const live = typeof id === 'string' ? session.getMemory(id) : undefined;
  const [shown, setShown] = useState<MemoryEntry | undefined>(live);
  useEffect(() => {
    if (live) setShown(live);
  }, [live]);

  if (session.status !== 'unlocked') return <Redirect href="/unlock" />;
  if (!shown) {
    return (
      <View style={styles.missing}>
        <Text style={styles.missingText}>That memory is not in the current list. Go back and refresh.</Text>
      </View>
    );
  }

  if (editing) {
    return <EditForm entry={shown} onDone={() => router.back()} onCancel={() => setEditing(false)} />;
  }
  return <ReadView entry={shown} onEdit={() => setEditing(true)} />;
}

function ReadView({ entry, onEdit }: { entry: MemoryEntry; onEdit: () => void }) {
  const session = useVaultSession();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showProvenance, setShowProvenance] = useState(false);

  function onForget() {
    Alert.alert(
      'Forget this memory',
      'The content is blanked permanently. The entry stays as a tombstone so the record that it ' +
        'existed and was forgotten remains, and your provenance chain stays intact. This cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Forget',
          style: 'destructive',
          onPress: () => {
            setBusy(true);
            setError(null);
            void session
              .forgetMemory(entry.id)
              .then(() => router.back())
              .catch((err: unknown) => {
                setError(err instanceof Error ? err.message : String(err));
                setBusy(false);
              });
          },
        },
      ],
    );
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <SectionCard>
        <View style={styles.readCardPad}>
          <View style={styles.metaRow}>
            <View style={styles.typePill}>
              <Text style={styles.badge} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
                {entry.type}
              </Text>
            </View>
            <Text style={styles.scope} numberOfLines={1}>
              {entry.scope}
            </Text>
            <Text style={styles.date} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
              {entry.created_at.slice(0, 10)}
            </Text>
          </View>
          <Text style={styles.contentText} selectable>
            {entry.content}
          </Text>
        </View>
      </SectionCard>

      <View style={styles.actions}>
        <Button title="Edit" onPress={onEdit} style={styles.actionButton} disabled={busy} />
        <Button title="Forget" kind="danger" onPress={onForget} style={styles.actionButton} busy={busy} />
      </View>
      <ErrorNote message={error} />

      <SectionCard style={styles.provenanceCard}>
        <Pressable
          onPress={() => setShowProvenance((prev) => !prev)}
          accessibilityRole="button"
          accessibilityState={{ expanded: showProvenance }}
          style={({ pressed }) => [styles.provenanceToggle, pressed && styles.rowPressed]}
        >
          <Text style={styles.provenanceTitle}>Provenance details</Text>
          <Ionicons
            name={showProvenance ? 'chevron-up' : 'chevron-down'}
            size={18}
            color={colors.muted}
          />
        </Pressable>
        {showProvenance ? (
          <View style={styles.provenanceBody}>
            <Field label="Source" value={entry.source} />
            <Field label="Model" value={entry.source_model ?? 'none'} />
            <Field label="Confidence" value={entry.confidence.toFixed(2)} />
            <Field label="Created" value={entry.created_at} />
            <Field label="Valid from" value={entry.valid_from ?? 'unset'} />
            <Field label="Entry hash" value={entry.entry_hash} mono />
            <Field label="Previous hash" value={entry.prev_hash} mono />
            <Field label="Id" value={entry.id} mono />
            {entry.metadata ? (
              <Field label="Metadata" value={JSON.stringify(entry.metadata, null, 2)} mono isLast />
            ) : null}
          </View>
        ) : null}
      </SectionCard>
    </ScrollView>
  );
}

function EditForm({
  entry,
  onDone,
  onCancel,
}: {
  entry: MemoryEntry;
  onDone: () => void;
  onCancel: () => void;
}) {
  const session = useVaultSession();
  const [content, setContent] = useState(entry.content);
  const [scope, setScope] = useState(entry.scope);
  const [memType, setMemType] = useState<MemoryType>(entry.type);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSave() {
    setError(null);
    setBusy(true);
    try {
      await session.editMemory(entry.id, {
        content: content.trim() === entry.content ? undefined : content.trim(),
        scope: scope.trim() === entry.scope ? undefined : scope.trim(),
        type: memType === entry.type ? undefined : memType,
      });
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  const unchanged =
    content.trim() === entry.content && scope.trim() === entry.scope && memType === entry.type;

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        style={styles.screen}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <FieldLabel style={styles.firstLabel}>Memory</FieldLabel>
        <TextInput
          style={styles.editContent}
          value={content}
          onChangeText={setContent}
          multiline
          autoFocus
          placeholderTextColor={colors.muted}
        />

        <FieldLabel>Type</FieldLabel>
        <TypeChips value={memType} onChange={setMemType} />

        <FieldLabel>Scope</FieldLabel>
        <TextInput
          style={styles.editScope}
          value={scope}
          onChangeText={setScope}
          autoCapitalize="none"
          autoCorrect={false}
          placeholderTextColor={colors.muted}
        />
        <Text style={styles.editNote}>
          Editing keeps the original as history and appends a new version, so your provenance chain
          stays verifiable.
        </Text>

        <ErrorNote message={error} />
        <View style={styles.actions}>
          <Button title="Cancel" kind="secondary" onPress={onCancel} style={styles.actionButton} disabled={busy} />
          <Button
            title="Save changes"
            onPress={() => void onSave()}
            style={styles.actionButton}
            busy={busy}
            disabled={unchanged || content.trim().length === 0}
          />
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function Field({
  label,
  value,
  mono,
  isLast,
}: {
  label: string;
  value: string;
  mono?: boolean;
  isLast?: boolean;
}) {
  return (
    <View style={[styles.field, isLast && styles.fieldLast]}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <Text style={[styles.fieldValue, mono && styles.mono]} selectable>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { paddingHorizontal: 16, paddingBottom: 48, paddingTop: 12 },
  firstLabel: { marginTop: 4 },
  readCardPad: { padding: 16 },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 12 },
  typePill: {
    backgroundColor: colors.chip,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  badge: {
    ...type.caption,
    color: colors.accent,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  scope: { ...type.footnote, color: colors.muted, flexShrink: 1 },
  date: {
    ...type.caption,
    color: colors.muted,
    fontWeight: weight.regular,
    marginLeft: 'auto',
    fontVariant: ['tabular-nums'],
  },
  contentText: { ...type.callout, fontWeight: weight.regular, color: colors.text, lineHeight: 24 },
  actions: { flexDirection: 'row', gap: 12, marginTop: 16, marginBottom: 8 },
  actionButton: { flex: 1 },
  provenanceCard: { marginTop: 14 },
  provenanceToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
    minHeight: 48,
  },
  rowPressed: { backgroundColor: colors.chip },
  provenanceTitle: {
    ...type.subhead,
    color: colors.muted,
    fontWeight: weight.semibold,
  },
  provenanceBody: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 6,
  },
  field: { marginBottom: 10 },
  fieldLast: { marginBottom: 6 },
  fieldLabel: { ...type.caption, color: colors.muted, marginBottom: 2 },
  fieldValue: { ...type.subhead, color: colors.text },
  mono: {
    ...type.caption,
    color: colors.text,
    fontFamily: 'Menlo',
    fontWeight: weight.regular,
    lineHeight: 18,
  },
  editContent: {
    backgroundColor: colors.card,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    color: colors.text,
    padding: 14,
    ...type.callout,
    fontWeight: weight.regular,
    minHeight: 120,
    textAlignVertical: 'top',
  },
  editScope: {
    backgroundColor: colors.card,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    color: colors.text,
    padding: 12,
    ...type.body,
  },
  editNote: { ...type.footnote, color: colors.muted, marginTop: 8, marginBottom: 4 },
  missing: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32, backgroundColor: colors.bg },
  missingText: { ...type.body, color: colors.muted, textAlign: 'center' },
});
