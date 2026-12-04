import React, { useMemo, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Redirect } from 'expo-router';
import { MAX_SCALE_DENSE } from '../src/lib/type-scale';
import { userFacingSyncError } from '../src/lib/sync-errors';
import { useVaultSession } from '../src/lib/vault-session';
import {
  Button,
  ErrorNote,
  FieldLabel,
  SectionCard,
  colors,
  editorialFont,
  type,
  weight,
} from '../src/ui';

export default function BrainsScreen() {
  const session = useVaultSession();
  const [syncing, setSyncing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const brains = useMemo(() => {
    if (session.status !== 'unlocked') return [];
    return session.listSharedBrains();
  }, [session.status, session.entries.length, session]);

  if (session.status !== 'unlocked') {
    return <Redirect href={session.status === 'unlinked' ? '/onboarding' : '/unlock'} />;
  }

  async function onSyncBrains(isPullRefresh = false) {
    setError(null);
    setNotice(null);
    if (isPullRefresh) setRefreshing(true);
    else setSyncing(true);
    try {
      await session.pullAndReload();
      setNotice('Shared Brains synced.');
    } catch (err) {
      setError(userFacingSyncError(err));
    } finally {
      setSyncing(false);
      setRefreshing(false);
    }
  }

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => void onSyncBrains(true)}
          tintColor={colors.muted}
        />
      }
    >
      {session.syncProtocol === 'v2' ? (
        <View style={styles.actions}>
          <Button
            title="Sync Shared Brains"
            kind="secondary"
            busy={syncing}
            onPress={() => void onSyncBrains(false)}
          />
          <ErrorNote message={error} />
          {notice ? <Text style={styles.notice}>{notice}</Text> : null}
        </View>
      ) : (
        <ErrorNote message={error} />
      )}

      <FieldLabel style={session.syncProtocol !== 'v2' ? styles.firstLabel : undefined}>
        Configured Shared Brains
      </FieldLabel>
      <SectionCard>
        {brains.length === 0 ? (
          <View style={styles.emptyPad}>
            <Text style={styles.bodyText}>
              No Shared Brains configured yet. Create or pair Shared Brains from NorthKeep on your
              desktop app or CLI.
            </Text>
          </View>
        ) : (
          brains.map((b, idx) => {
            const isLast = idx === brains.length - 1;
            return (
              <View key={b.brain_id} style={[styles.brainRow, !isLast && styles.rowDivider]}>
                <View style={styles.brainTop}>
                  <Text style={styles.title}>{b.local_scope_name}</Text>
                  <View style={[styles.statusPill, b.revoked ? styles.revokedPill : styles.activePill]}>
                    <Text
                      style={[styles.statusText, b.revoked ? styles.revokedText : styles.activeText]}
                      maxFontSizeMultiplier={MAX_SCALE_DENSE}
                    >
                      {b.revoked ? 'Revoked' : 'Active'}
                    </Text>
                  </View>
                </View>
                <Text style={styles.meta}>
                  Role: {b.role} · Epoch {b.current_epoch}
                </Text>
                <Text style={styles.idText} selectable>
                  {b.brain_id}
                </Text>
              </View>
            );
          })
        )}
      </SectionCard>
      <Text style={styles.footnote}>
        Shared Brains synchronize end-to-end encrypted deltas through your NorthKeep account. Pair
        new devices and rotate keys from your desktop app or CLI.
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { paddingHorizontal: 16, paddingBottom: 48, paddingTop: 12 },
  firstLabel: { marginTop: 4 },
  actions: { marginBottom: 8 },
  notice: { ...type.subhead, color: colors.success, fontWeight: weight.medium, marginTop: 10 },
  emptyPad: { padding: 14 },
  brainRow: { padding: 16 },
  rowDivider: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  brainTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    marginBottom: 4,
  },
  title: {
    fontFamily: editorialFont,
    fontSize: 19,
    lineHeight: 24,
    fontWeight: '600',
    color: colors.text,
    flexShrink: 1,
  },
  statusPill: {
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  activePill: {
    backgroundColor: colors.chip,
    borderWidth: 1,
    borderColor: colors.accentStrong,
  },
  revokedPill: {
    backgroundColor: '#3b1a1c',
    borderWidth: 1,
    borderColor: '#5c282a',
  },
  statusText: { ...type.caption },
  activeText: { color: colors.accent },
  revokedText: { color: '#ff9599' },
  meta: { ...type.subhead, color: colors.muted, marginBottom: 6 },
  idText: { ...type.caption, color: colors.muted, fontFamily: 'Menlo', fontWeight: weight.regular },
  bodyText: { ...type.body, color: colors.text, lineHeight: 22 },
  footnote: { ...type.footnote, color: colors.muted, marginTop: 12, paddingHorizontal: 2 },
});
