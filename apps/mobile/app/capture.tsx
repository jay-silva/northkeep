import React, { useMemo, useState } from 'react';
import {
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Redirect } from 'expo-router';
import type { MemoryType } from '@northkeep/core';
import { MAX_SCALE_DENSE } from '../src/lib/type-scale';
import { suggestMobileInboxScopes } from '../src/lib/second-brain';
import { userFacingSyncError } from '../src/lib/sync-errors';
import { useVaultSession } from '../src/lib/vault-session';
import {
  Button,
  ErrorNote,
  FieldLabel,
  SectionCard,
  TypeChips,
  colors,
  type,
  weight,
} from '../src/ui';

const PROMOTE_SCOPES = ['personal', 'work', 'home', 'learning'] as const;

export default function CaptureScreen() {
  const session = useVaultSession();
  const [content, setContent] = useState('');
  const [memType, setMemType] = useState<MemoryType>('semantic');
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const inboxItems = useMemo(
    () =>
      session.entries.filter(
        (e) => e.scope === 'inbox' && e.superseded_at === null && e.forgotten_at === null,
      ),
    [session.entries],
  );

  const candidateScopes = useMemo(() => {
    const base: string[] = [...PROMOTE_SCOPES];
    try {
      for (const b of session.listSharedBrains()) {
        if (!b.revoked && !base.includes(b.local_scope_name)) {
          base.push(b.local_scope_name);
        }
      }
    } catch {
      /* ignore */
    }
    return base;
  }, [session.entries]);

  if (session.status !== 'unlocked') {
    return <Redirect href={session.status === 'unlinked' ? '/onboarding' : '/unlock'} />;
  }

  const onRefresh = async () => {
    setRefreshing(true);
    setError(null);
    try {
      await session.pullAndReload();
    } catch (err) {
      setError(userFacingSyncError(err));
    } finally {
      setRefreshing(false);
    }
  };

  const onCapture = async () => {
    const trimmed = content.trim();
    if (!trimmed) {
      setError('Enter something to capture to inbox.');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await session.addMemory({
        content: trimmed,
        type: memType,
        scope: 'inbox',
        source: 'mobile:capture',
        sourceModel: null,
        confidence: 1.0,
      });
      setContent('');
      setNotice('Captured to inbox.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onPromote = async (id: string, targetScope: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await session.promoteInbox(id, targetScope);
      setNotice(`Promoted to ${targetScope}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onForget = (id: string) => {
    Alert.alert(
      'Forget inbox note',
      'The content will be permanently blanked and kept only as a forgotten tombstone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Forget',
          style: 'destructive',
          onPress: () => {
            setBusy(true);
            setError(null);
            setNotice(null);
            void session
              .forgetMemory(id)
              .then(() => setNotice('Inbox note forgotten.'))
              .catch((err) => setError(err instanceof Error ? err.message : String(err)))
              .finally(() => setBusy(false));
          },
        },
      ],
    );
  };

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
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void onRefresh()}
            tintColor={colors.muted}
          />
        }
      >
        <FieldLabel style={styles.firstLabel}>Quick capture (inbox)</FieldLabel>
        <SectionCard>
          <View style={styles.composerPad}>
            <TextInput
              value={content}
              onChangeText={setContent}
              placeholder="Capture a quick note, task, or idea..."
              placeholderTextColor={colors.muted}
              multiline
              textAlignVertical="top"
              style={styles.multiline}
            />
            <TypeChips value={memType} onChange={setMemType} />
            <Button
              title="Capture to inbox"
              busy={busy}
              disabled={content.trim().length === 0}
              onPress={() => void onCapture()}
              style={styles.captureBtn}
            />
          </View>
        </SectionCard>

        {notice ? <Text style={styles.notice}>{notice}</Text> : null}
        <ErrorNote message={error} />

        <FieldLabel>Unfiled inbox ({inboxItems.length})</FieldLabel>
        {inboxItems.length === 0 ? (
          <SectionCard>
            <View style={styles.emptyPad}>
              <Text style={styles.mutedText}>
                Inbox is empty. Notes captured here wait for triage into personal, work, home, or
                learning.
              </Text>
            </View>
          </SectionCard>
        ) : (
          inboxItems.map((item) => (
            <SectionCard key={item.id} style={styles.itemCard}>
              <View style={styles.itemPad}>
                <View style={styles.itemMetaRow}>
                  <Text style={styles.typePill} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
                    {item.type}
                  </Text>
                  <Text style={styles.itemDate} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
                    {item.created_at.slice(0, 10)}
                  </Text>
                </View>
                <Text style={styles.bodyText}>{item.content}</Text>
                <Text style={styles.triageLabel}>Promote to collection (top match first)</Text>
                <View style={styles.promoteRow}>
                  {suggestMobileInboxScopes(session.entries, item.content, candidateScopes)
                    .slice(0, 5)
                    .map((target, idx) => {
                      const isTop = idx === 0;
                      return (
                        <Pressable
                          key={target}
                          disabled={busy}
                          onPress={() => void onPromote(item.id, target)}
                          accessibilityRole="button"
                          accessibilityLabel={`Promote to ${target}`}
                          style={({ pressed }) => [
                            styles.promotePill,
                            isTop && styles.promotePillPrimary,
                            pressed && styles.promotePillPressed,
                            busy && styles.disabled,
                          ]}
                        >
                          <Text
                            style={[styles.promoteText, isTop && styles.promoteTextPrimary]}
                            maxFontSizeMultiplier={MAX_SCALE_DENSE}
                          >
                            {target}
                          </Text>
                        </Pressable>
                      );
                    })}
                  <Pressable
                    disabled={busy}
                    onPress={() => onForget(item.id)}
                    accessibilityRole="button"
                    accessibilityLabel="Forget inbox note"
                    style={({ pressed }) => [
                      styles.forgetPill,
                      pressed && styles.promotePillPressed,
                      busy && styles.disabled,
                    ]}
                  >
                    <Text style={styles.forgetText} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
                      Forget
                    </Text>
                  </Pressable>
                </View>
              </View>
            </SectionCard>
          ))
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { paddingHorizontal: 16, paddingBottom: 48, paddingTop: 12 },
  firstLabel: { marginTop: 4 },
  composerPad: { padding: 14 },
  multiline: {
    backgroundColor: colors.surfaceInset,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    color: colors.text,
    padding: 12,
    ...type.body,
    minHeight: 96,
    marginBottom: 12,
  },
  captureBtn: { marginTop: 12 },
  notice: { ...type.subhead, color: colors.success, fontWeight: weight.medium, marginTop: 12 },
  emptyPad: { padding: 14 },
  mutedText: { ...type.subhead, color: colors.muted, lineHeight: 20 },
  itemCard: { marginBottom: 12 },
  itemPad: { padding: 14 },
  itemMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  typePill: {
    ...type.caption,
    color: colors.accent,
    backgroundColor: colors.chip,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 3,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    overflow: 'hidden',
  },
  itemDate: {
    ...type.caption,
    color: colors.muted,
    fontWeight: weight.regular,
    fontVariant: ['tabular-nums'],
  },
  bodyText: { ...type.body, color: colors.text, lineHeight: 22, marginBottom: 12 },
  triageLabel: { ...type.caption, color: colors.muted, marginBottom: 8 },
  promoteRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  promotePill: {
    minHeight: 38,
    paddingHorizontal: 13,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.chip,
    alignItems: 'center',
    justifyContent: 'center',
  },
  promotePillPressed: { opacity: 0.75 },
  promotePillPrimary: {
    borderColor: colors.accent,
    backgroundColor: colors.accent,
  },
  promoteText: { ...type.footnote, color: colors.text, fontWeight: weight.semibold },
  promoteTextPrimary: { color: colors.bg },
  forgetPill: {
    minHeight: 38,
    paddingHorizontal: 13,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: '#5c282a',
    backgroundColor: '#2d1819',
    alignItems: 'center',
    justifyContent: 'center',
  },
  forgetText: { ...type.footnote, color: '#ff9599', fontWeight: weight.semibold },
  disabled: { opacity: 0.5 },
});
