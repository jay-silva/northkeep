import React, { useCallback, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { router, useFocusEffect } from 'expo-router';
import { getPlatform } from '@northkeep/core';
import { assertSyncUrl } from '@northkeep/sync';
import { vaultPath } from '../src/lib/paths';
import {
  loadDeviceSecretHex,
  loadLastSyncVersion,
  loadSyncServerUrl,
  saveSyncServerUrl,
} from '../src/lib/secure-store';
import { MAX_SCALE_DENSE } from '../src/lib/type-scale';
import { useVaultSession, syncAllowlistHash } from '../src/lib/vault-session';
import * as Clipboard from 'expo-clipboard';
import {
  Button,
  ErrorNote,
  FieldLabel,
  NavRow,
  SectionCard,
  colors,
  type,
  weight,
} from '../src/ui';

export default function Advanced() {
  const session = useVaultSession();
  const [serverUrl, setServerUrl] = useState('');
  const [savedUrl, setSavedUrl] = useState<string | null>(null);
  const [lastVersion, setLastVersion] = useState(0);
  const [vaultPresent, setVaultPresent] = useState<boolean | null>(null);
  const [syncId, setSyncId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [upgradingV2, setUpgradingV2] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useFocusEffect(useCallback(() => {
    void (async () => {
      const url = await loadSyncServerUrl();
      setSavedUrl(url);
      setServerUrl(url ?? '');
      setLastVersion(await loadLastSyncVersion());
      const hex = await loadDeviceSecretHex();
      setSyncId(hex ? syncAllowlistHash(hex) : null);
      try {
        setVaultPresent(getPlatform().storage.exists(vaultPath()));
      } catch {
        setVaultPresent(null);
      }
    })();
  }, []));

  async function onSaveServer() {
    setError(null);
    setNotice(null);
    try {
      const url = assertSyncUrl(serverUrl.trim());
      const normalized = url.toString().replace(/\/$/, '');
      await saveSyncServerUrl(normalized);
      setSavedUrl(normalized);
      setServerUrl(normalized);
      setNotice('Sync server saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function onUpgradeV2() {
    Alert.alert(
      'Upgrade to Delta Sync (v2)',
      'Upgrades this sync account to encrypted delta sync so edits, Living Pages, and Quick Capture sync incrementally across your devices. Once upgraded, older NorthKeep app builds on other devices must update to keep syncing.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Upgrade',
          onPress: () => {
            setError(null);
            setNotice(null);
            setUpgradingV2(true);
            void session
              .upgradeToV2Sync()
              .then(async () => {
                setLastVersion(await loadLastSyncVersion());
                setNotice('Account upgraded to Delta Sync (v2).');
              })
              .catch((err) => {
                setError(err instanceof Error ? err.message : String(err));
              })
              .finally(() => setUpgradingV2(false));
          },
        },
      ],
    );
  }

  function onWipe() {
    Alert.alert(
      'Sign out and wipe this phone',
      'Deletes the vault copy, the device secret, and all cached keys from this phone. ' +
        'Your other devices are not touched. If this phone has the only copy of your vault, it is gone for good.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Wipe this phone',
          style: 'destructive',
          onPress: () => {
            void session.signOutWipe().then(() => router.replace('/onboarding'));
          },
        },
      ],
    );
  }

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
    >
      <ErrorNote message={error} />
      {notice ? <Text style={styles.notice}>{notice}</Text> : null}

      <FieldLabel style={styles.firstLabel}>Sync server</FieldLabel>
      <SectionCard>
        <View style={styles.cardPad}>
          <Text style={styles.protocol}>{session.syncProtocol === 'v2' ? 'Delta Sync (v2)' : 'Snapshot (v1)'}</Text>
          {session.status === 'unlocked' && savedUrl !== null && session.syncProtocol === 'v1' ? (
            <Button
              title="Upgrade to Delta Sync (v2)"
              kind="secondary"
              busy={upgradingV2}
              onPress={onUpgradeV2}
              style={styles.cardBtn}
            />
          ) : null}

          <Text style={styles.inputLabel}>Sync server URL</Text>
          <TextInput
            style={styles.input}
            value={serverUrl}
            onChangeText={setServerUrl}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            placeholder="https://sync.northkeep.ai"
            placeholderTextColor={colors.muted}
          />
          <Button
            title="Save server"
            kind="secondary"
            onPress={() => void onSaveServer()}
            disabled={serverUrl.trim().length === 0}
          />
        </View>
      </SectionCard>
      <Text style={styles.footnote}>
        Keeps an end-to-end encrypted copy on your account. Automatic pulls keep the prior copy as
        vault.nkv.auto-pull.bak.
      </Text>

      {session.isDemo ? null : (
        <>
          <FieldLabel>Hosted data</FieldLabel>
          <SectionCard>
            <NavRow
              icon="trash-outline"
              title="Delete my hosted data"
              subtitle="Erase what our servers hold. Your vault stays on this phone"
              onPress={() => router.push('/delete-hosted')}
              isLast
            />
          </SectionCard>
        </>
      )}

      <FieldLabel>This device</FieldLabel>
      <SectionCard>
        <View style={styles.infoPad}>
          <Info
            label="Linked"
            value={session.accountIdShort ? `yes (account ${session.accountIdShort})` : 'no'}
          />
          <Info
            label="Vault on this phone"
            value={vaultPresent === null ? 'unknown' : vaultPresent ? 'yes' : 'no'}
          />
          <Info
            label="Last synced version"
            value={lastVersion > 0 ? String(lastVersion) : 'never'}
          />
          <Info label="Face ID unlock" value={session.biometricCacheEnabled ? 'on' : 'off'} />
          {syncId ? (
            <View style={[styles.infoRow, styles.infoRowLast]}>
              <Text style={styles.infoLabel}>Sync id</Text>
              <Pressable
                onPress={() => {
                  void Clipboard.setStringAsync(syncId).then(() => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 2000);
                  });
                }}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={copied ? 'Sync id copied' : 'Copy sync id'}
                style={styles.copyInline}
              >
                <Text style={styles.infoValue}>{`${syncId.slice(0, 12)}...`}</Text>
                <Ionicons
                  name={copied ? 'checkmark' : 'copy-outline'}
                  size={15}
                  color={colors.accent}
                />
                <Text style={styles.copyText} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
                  {copied ? 'Copied' : 'Copy'}
                </Text>
              </Pressable>
            </View>
          ) : (
            <Info label="Sync server" value={savedUrl ?? 'not set'} isLast />
          )}
        </View>
      </SectionCard>

      <FieldLabel>Diagnostics</FieldLabel>
      <SectionCard>
        <NavRow
          icon="hardware-chip-outline"
          title="On-device model eval"
          subtitle="Tier-2 privacy and extraction benchmark"
          onPress={() => router.push('/model-eval')}
          isLast
        />
      </SectionCard>

      <FieldLabel>Remove NorthKeep from this phone</FieldLabel>
      <Button
        title="Sign out and wipe this phone"
        kind="danger"
        onPress={onWipe}
        style={styles.stackedButton}
      />
      <Text style={styles.footnote}>
        Wiping removes everything NorthKeep stored on this phone. It does not touch your other devices
        or delete your hosted data.
      </Text>
    </ScrollView>
  );
}

function Info({
  label,
  value,
  isLast,
}: {
  label: string;
  value: string;
  isLast?: boolean;
}) {
  return (
    <View style={[styles.infoRow, isLast && styles.infoRowLast]}>
      <Text style={styles.infoLabel}>{label}</Text>
      <Text style={styles.infoValue} selectable>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { paddingHorizontal: 16, paddingBottom: 48, paddingTop: 12 },
  firstLabel: { marginTop: 4 },
  cardPad: { padding: 14 },
  infoPad: { paddingHorizontal: 14 },
  protocol: { ...type.subhead, color: colors.muted, marginBottom: 12 },
  cardBtn: { marginBottom: 12 },
  inputLabel: { ...type.caption, color: colors.muted, marginBottom: 6, marginTop: 2 },
  input: {
    backgroundColor: colors.surfaceInset,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    color: colors.text,
    padding: 12,
    ...type.body,
    marginBottom: 12,
  },
  infoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 16,
    paddingVertical: 11,
    minHeight: 42,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  infoRowLast: { borderBottomWidth: 0 },
  infoLabel: { ...type.subhead, color: colors.muted },
  infoValue: { ...type.subhead, color: colors.text, flexShrink: 1, textAlign: 'right' },
  copyInline: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  copyText: { ...type.caption, color: colors.accent },
  notice: { ...type.subhead, color: colors.success, fontWeight: weight.medium, marginVertical: 8 },
  stackedButton: { marginBottom: 12 },
  footnote: { ...type.footnote, color: colors.muted, marginTop: 8, paddingHorizontal: 2 },
});
