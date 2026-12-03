import React, { useEffect, useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { router } from 'expo-router';
import { getPlatform } from '@northkeep/core';
import { assertSyncUrl } from '@northkeep/sync';
import { importVaultFile } from '../src/lib/import-vault';
import { vaultPath } from '../src/lib/paths';
import {
  loadLastSyncVersion,
  loadSyncServerUrl,
  saveSyncServerUrl,
} from '../src/lib/secure-store';
import { syncAgeLabel } from '../src/lib/sync-flow';
import { useVaultSession, syncAllowlistHash } from '../src/lib/vault-session';
import { loadDeviceSecretHex } from '../src/lib/secure-store';
import * as Clipboard from 'expo-clipboard';
import { Button, ErrorNote, FieldLabel, colors, type } from '../src/ui';

/**
 * Settings (M6-1): sync server, device info, lock, sign out / wipe local.
 * assertSyncUrl is reused from @northkeep/sync so the https-or-loopback rule
 * matches desktop exactly.
 *
 * NEEDS ON-DEVICE VALIDATION: assertSyncUrl relies on the global URL class;
 * React Native's URL implementation must be confirmed to parse protocol and
 * hostname correctly on Hermes.
 */
export default function Settings() {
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

  useEffect(() => {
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
        setVaultPresent(null); // platform adapters not wired in yet
      }
    })();
  }, []);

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

  function onImport() {
    // An import is a user write: it replaces this phone's vault and the next
    // wake pushes it (ADR 0044, eighth review). Say so before the picker opens,
    // the way pull-to-refresh warns before it replaces.
    Alert.alert(
      'Import a vault file',
      (vaultPresent
        ? 'The file replaces the vault on this phone and is pushed to your sync server the next time the app wakes. The vault this phone holds now is kept as vault.nkv.pre-import.bak until your next import. '
        : 'The file becomes this phone\'s vault and is pushed to your sync server the next time the app wakes. ') +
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
        // The import closed the open vault under the gate (ADR 0044, seventh
        // review). A vault of the same lineage reopened with the key already
        // held and the session is still unlocked; anything else left the phone
        // locked, and leaving Settings rendering as though nothing happened is
        // the "stranded session" wound from the fourth review. Route to unlock.
        if (session.status !== 'unlocked') {
          router.replace('/unlock');
          return;
        }
        setNotice(
          result.keptCopyAt
            ? 'Vault file imported. It is pushed to your sync server on the next wake; the previous vault is kept as vault.nkv.pre-import.bak.'
            : 'Vault file imported. It is pushed to your sync server on the next wake.',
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
        'Your vault on your Mac and on the sync server is untouched. You can link again anytime.',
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
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <FieldLabel>Sync</FieldLabel>
      {savedUrl === null ? (
        <>
          <Button title="Enable sync" onPress={() => router.push('/sync-setup')} />
          <Text style={styles.footnote}>
            Keeps an end-to-end encrypted copy of your vault on your account. Or set a custom
            server below.
          </Text>
        </>
      ) : null}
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
      <Button title="Save server" kind={savedUrl === null ? 'secondary' : 'primary'} onPress={() => void onSaveServer()} disabled={serverUrl.trim().length === 0} />
      <Text style={styles.footnote}>
        An automatic pull keeps the previous copy as vault.nkv.auto-pull.bak.
      </Text>

      <FieldLabel>Cloud Connect</FieldLabel>
      <Button title="Cloud Connect" kind="secondary" onPress={() => router.push('/sharing')} />
      <Text style={styles.footnote}>
        Make chosen memory scopes readable inside the AI apps you use (Claude, ChatGPT, Manus).
        Private by default: you pick each scope, confirm what leaves this phone, and can unshare
        anytime. One exception: a new project an AI app creates, which this phone does not have
        yet, is marked Shared when it arrives, and later edits to it are pushed.
      </Text>

      <FieldLabel>This device</FieldLabel>
      <Info label="Linked" value={session.accountIdShort ? `yes (account ${session.accountIdShort})` : 'no'} />
      <Info label="Vault on this phone" value={vaultPresent === null ? 'unknown' : vaultPresent ? 'yes' : 'no'} />
      <Info label="Last synced" value={syncAgeLabel(session.lastSyncedAt) ?? 'never'} />
      <Info label="Last synced version" value={lastVersion > 0 ? String(lastVersion) : 'never'} />
      <Info
        label="Sync protocol"
        value={session.syncProtocol === 'v2' ? 'Delta Sync (v2)' : 'Snapshot (v1)'}
      />
      <Info label="Sync server" value={savedUrl ?? 'not set'} />
      <Info label="Face ID unlock" value={session.biometricCacheEnabled ? 'on' : 'off'} />

      {session.status === 'unlocked' && savedUrl !== null && session.syncProtocol === 'v1' ? (
        <Button
          title="Upgrade to Delta Sync (v2)"
          kind="secondary"
          busy={upgradingV2}
          onPress={onUpgradeV2}
          style={styles.stackedButton}
        />
      ) : null}

      {syncId ? (
        <>
          <Info label="Sync id" value={`${syncId.slice(0, 12)}...`} />
          <Button
            title={copied ? 'Sync id copied' : 'Copy sync id'}
            kind="secondary"
            onPress={() => {
              void Clipboard.setStringAsync(syncId).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              });
            }}
          />
          <Text style={styles.footnote}>
            Send this to support to have sync enabled on your account during the beta. It is a
            one-way id: it identifies your account and reveals nothing about your memories, and it
            cannot decrypt anything. Cloud Connect uses a separate id, shown on its own screen.
          </Text>
        </>
      ) : null}

      <FieldLabel>Recovery</FieldLabel>
      <Button
        title="Back up recovery secret"
        kind="secondary"
        onPress={() => router.push('/backup-secret')}
      />
      <Text style={styles.footnote}>
        Shows the secret stored on this phone. You need it plus your passphrase to open your vault
        on a new phone. Face ID or your passcode is required to view it.
      </Text>

      <FieldLabel>Vault file</FieldLabel>
      <Button title="Import a vault file (.nkv)" kind="secondary" onPress={() => void onImport()} />

      <ErrorNote message={error} />
      {notice ? <Text style={styles.notice}>{notice}</Text> : null}

      <FieldLabel>Second Brain</FieldLabel>
      <Button
        title="Living Pages & Gardener Brief"
        kind="secondary"
        onPress={() => router.push('/pages')}
        style={styles.stackedButton}
      />
      <Button
        title="Quick Capture & Inbox Triage"
        kind="secondary"
        onPress={() => router.push('/capture')}
        style={styles.stackedButton}
      />
      <Button
        title="Shared Brains"
        kind="secondary"
        onPress={() => router.push('/brains')}
        style={styles.stackedButton}
      />

      <FieldLabel>Diagnostics</FieldLabel>
      <Button
        title="On-device model eval (Tier-2 gate)"
        kind="secondary"
        onPress={() => router.push('/model-eval')}
        style={styles.stackedButton}
      />

      <FieldLabel>Session</FieldLabel>
      {session.status === 'unlocked' ? (
        <Button title="Lock vault" kind="secondary" onPress={onLock} style={styles.stackedButton} />
      ) : null}
      <Button title="Sign out and wipe this phone" kind="danger" onPress={onWipe} style={styles.stackedButton} />
      <Text style={styles.footnote}>
        Wiping removes everything NorthKeep stored on this phone. It does not touch your Mac or
        the encrypted copy on the sync server.
      </Text>
    </ScrollView>
  );
}

function Info({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.infoRow}>
      <Text style={styles.infoLabel}>{label}</Text>
      <Text style={styles.infoValue} selectable>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 20, paddingBottom: 48 },
  input: {
    backgroundColor: colors.card,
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
    gap: 16,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  infoLabel: { ...type.subhead, color: colors.muted },
  infoValue: { ...type.subhead, color: colors.text, flexShrink: 1, textAlign: 'right' },
  notice: { ...type.subhead, color: '#4cc38a', marginVertical: 8 },
  stackedButton: { marginBottom: 12 },
  footnote: { ...type.footnote, color: colors.muted },
});
