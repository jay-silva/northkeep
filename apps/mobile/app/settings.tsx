import React, { useCallback, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { router, useFocusEffect } from 'expo-router';
import { getPlatform } from '@northkeep/core';
import { assertSyncUrl, hostedDone } from '@northkeep/sync';
import { importVaultFile } from '../src/lib/import-vault';
import { vaultPath } from '../src/lib/paths';
import {
  loadDeviceSecretHex,
  loadHostedRecord,
  loadLastSyncVersion,
  loadSyncServerUrl,
  saveSyncServerUrl,
} from '../src/lib/secure-store';
import { syncAgeLabel } from '../src/lib/sync-flow';
import { SYNC_OFF_DELETED, userFacingSyncError } from '../src/lib/sync-errors';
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

/**
 * Settings: sync configuration, Cloud Connect, device status, vault recovery,
 * diagnostics, and session controls. Second Brain screens live in their own
 * Brain tab.
 */
export default function Settings() {
  const session = useVaultSession();
  const [serverUrl, setServerUrl] = useState('');
  const [savedUrl, setSavedUrl] = useState<string | null>(null);
  const [deleted, setDeleted] = useState(false);
  const [lastVersion, setLastVersion] = useState(0);
  const [vaultPresent, setVaultPresent] = useState<boolean | null>(null);
  const [syncId, setSyncId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [syncingNow, setSyncingNow] = useState(false);
  const [upgradingV2, setUpgradingV2] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // On focus, not once: deleting hosted data turns sync off from another screen.
  useFocusEffect(useCallback(() => {
    void (async () => {
      const url = await loadSyncServerUrl();
      setDeleted(hostedDone(await loadHostedRecord()));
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

  async function onSyncNow() {
    setError(null);
    setNotice(null);
    setSyncingNow(true);
    try {
      if (await session.hasUnpushedChanges()) {
        const proceed = await new Promise<boolean>((resolve) => {
          Alert.alert(
            "Replace this phone's vault with the server's copy?",
            'Unpushed changes on this phone are kept in a backup.',
            [
              { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
              { text: 'Replace', style: 'destructive', onPress: () => resolve(true) },
            ],
            { onDismiss: () => resolve(false) },
          );
        });
        if (!proceed) return;
      }
      const res = await session.pullAndReload();
      setLastVersion(await loadLastSyncVersion());
      if (res.pulled) setNotice('Vault synced.');
      else setError('No vault on the sync server yet. Sync from your computer first.');
    } catch (err) {
      setError(userFacingSyncError(err));
    } finally {
      setSyncingNow(false);
    }
  }

  function onImport() {
    Alert.alert(
      'Import a vault file',
      (vaultPresent
        ? `The file replaces the vault on this phone${savedUrl ? ' and is pushed to your sync server the next time the app wakes' : ''}. The vault this phone holds now is kept as vault.nkv.pre-import.bak until your next import. `
        : `The file becomes this phone's vault${savedUrl ? ' and is pushed to your sync server the next time the app wakes' : ''}. `) +
        'A vault from a different account locks this phone until you wipe it and pull.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Import', style: 'destructive', onPress: () => void runImport() },
      ],
    );
  }

  async function runImport() {
    setError(null);
    setNotice(null);
    try {
      const result = await importVaultFile({ afterInstall: session.reopenAfterImport });
      if (result.ok) {
        setVaultPresent(true);
        if (session.status !== 'unlocked') {
          router.replace('/unlock');
          return;
        }
        setNotice(
          'Vault file imported.' +
            (savedUrl ? ' It is pushed to your sync server on the next wake.' : '') +
            (result.keptCopyAt ? ' The previous vault is kept as vault.nkv.pre-import.bak.' : ''),
        );
      } else if (result.reason === 'not-a-vault') {
        setError('That file is not a NorthKeep vault (.nkv).');
      }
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

  function onLock() {
    Alert.alert('Lock vault', 'This also turns off Face ID unlock until your next passphrase unlock.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Lock',
        style: 'destructive',
        onPress: () => {
          void session.lock({ clearBiometricCache: true }).then(() => router.replace('/unlock'));
        },
      },
    ]);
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

      <FieldLabel style={styles.firstLabel}>Sync</FieldLabel>
      <SectionCard>
        <View style={styles.cardPad}>
          <View style={styles.syncStatusTop}>
            <View
              style={[
                styles.protocolBadge,
                session.syncProtocol === 'v2' ? styles.protocolV2 : styles.protocolV1,
              ]}
            >
              <Text
                style={[
                  styles.protocolText,
                  session.syncProtocol === 'v2' ? styles.protocolTextV2 : styles.protocolTextV1,
                ]}
                maxFontSizeMultiplier={MAX_SCALE_DENSE}
              >
                {session.syncProtocol === 'v2' ? 'Delta Sync (v2)' : 'Snapshot (v1)'}
              </Text>
            </View>
            <Text style={styles.lastSyncText}>
              Last synced: {syncAgeLabel(session.lastSyncedAt) ?? 'never'}
            </Text>
          </View>

          {savedUrl === null && deleted ? <Text style={styles.lastSyncText}>{SYNC_OFF_DELETED}</Text> : null}

          {savedUrl === null && !deleted ? (
            <Button
              title="Enable sync"
              onPress={() => router.push('/sync-setup')}
              style={styles.cardBtn}
            />
          ) : null}

          {session.status === 'unlocked' && savedUrl !== null ? (
            <Button
              title="Sync now"
              busy={syncingNow}
              onPress={() => void onSyncNow()}
              style={styles.cardBtn}
            />
          ) : null}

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

      <FieldLabel>Subscription</FieldLabel>
      <SectionCard>
        <NavRow
          icon="card-outline"
          title="Subscription"
          subtitle="Pays for sync and Cloud Connect"
          onPress={() => router.push('/subscription')}
          isLast
        />
      </SectionCard>

      <FieldLabel>Cloud Connect</FieldLabel>
      <SectionCard>
        <NavRow
          icon="cloud-outline"
          title="Cloud Connect"
          subtitle="Share chosen scopes with Claude, ChatGPT, or Manus"
          onPress={() => router.push('/sharing')}
          isLast
        />
      </SectionCard>
      <Text style={styles.footnote}>
        Private by default: you pick each scope, confirm what leaves this phone, and can unshare
        anytime.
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

      <FieldLabel>Vault & recovery</FieldLabel>
      <SectionCard>
        <NavRow
          icon="shield-checkmark-outline"
          title="Back up recovery secret"
          subtitle="View or copy the device secret required on a new phone"
          onPress={() => router.push('/backup-secret')}
        />
        <NavRow
          icon="document-text-outline"
          title="Import a vault file (.nkv)"
          subtitle="Replace the local vault from an encrypted backup"
          onPress={onImport}
          isLast
        />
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

      <FieldLabel>Session</FieldLabel>
      {session.status === 'unlocked' ? (
        <Button
          title="Lock vault"
          kind="secondary"
          onPress={onLock}
          style={styles.stackedButton}
        />
      ) : null}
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
  syncStatusTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    marginBottom: 12,
  },
  protocolBadge: {
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderWidth: 1,
  },
  protocolV2: {
    backgroundColor: colors.chip,
    borderColor: colors.accentStrong,
  },
  protocolV1: {
    backgroundColor: colors.warnBg,
    borderColor: colors.border,
  },
  protocolText: { ...type.caption },
  protocolTextV2: { color: colors.accent },
  protocolTextV1: { color: colors.warnText },
  lastSyncText: { ...type.footnote, color: colors.muted },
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
