import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { VaultAuthError } from '@northkeep/core';
import { userFacingSyncError } from '../src/lib/sync-errors';
import { useVaultSession } from '../src/lib/vault-session';
import { Button, ErrorNote, FieldLabel, colors, type } from '../src/ui';

export default function Unlock() {
  const session = useVaultSession();
  const [passphrase, setPassphrase] = useState('');
  const [enableBiometrics, setEnableBiometrics] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const biometricTriedRef = useRef(false);

  const tryBiometrics = useCallback(async () => {
    setError(null);
    setBusy(true);
    try {
      const result = await session.unlockWithBiometrics();
      if (result === 'unlocked') router.replace('/projects');
      if (result === 'gone') {
        setEnableBiometrics(true);
        setError(FACE_ID_GONE);
      }
    } catch (err) {
      setError(describe(err));
    } finally {
      setBusy(false);
    }
  }, [session.unlockWithBiometrics]);

  useEffect(() => {
    if (session.biometricCacheEnabled && !biometricTriedRef.current) {
      biometricTriedRef.current = true;
      void tryBiometrics();
    }
  }, [session.biometricCacheEnabled, tryBiometrics]);

  async function onUnlock() {
    setError(null);
    setBusy(true);
    try {
      await session.unlockWithPassphrase(passphrase, { enableBiometricCache: enableBiometrics });
      setPassphrase('');
      router.replace('/projects');
    } catch (err) {
      setError(describe(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.title}>Unlock your vault</Text>
        <Text style={styles.body}>
          Decryption happens on this phone. Your passphrase never leaves it.
        </Text>

        <FieldLabel>Passphrase</FieldLabel>
        <TextInput
          style={styles.input}
          value={passphrase}
          onChangeText={setPassphrase}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          autoFocus
          onSubmitEditing={() => void onUnlock()}
          placeholder="Your vault passphrase"
          placeholderTextColor={colors.muted}
        />

        <View style={styles.switchRow}>
          <Text style={styles.switchLabel}>Allow Face ID or fingerprint unlock on this phone</Text>
          <Switch
            value={enableBiometrics}
            onValueChange={setEnableBiometrics}
            accessibilityLabel="Allow Face ID or fingerprint unlock on this phone"
            accessibilityHint="Caches your key so future unlocks can use Face ID or your fingerprint"
          />
        </View>

        <ErrorNote message={error} />
        <Button
          title="Unlock"
          onPress={() => void onUnlock()}
          busy={busy}
          disabled={passphrase.length === 0}
        />
        {session.biometricCacheEnabled ? (
          <Button
            title="Unlock with Face ID or fingerprint"
            kind="secondary"
            onPress={() => void tryBiometrics()}
            style={styles.secondaryButton}
          />
        ) : null}
        <Button
          title="Settings"
          kind="secondary"
          onPress={() => router.push('/settings')}
          style={styles.secondaryButton}
        />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const FACE_ID_GONE =
  'Face ID or fingerprint unlock was reset on this phone. Enter your passphrase once to set it up again.';

function describe(err: unknown): string {
  if (err instanceof VaultAuthError) {
    return 'That did not unlock the vault. Check your passphrase, and that this phone is linked to the right Mac.';
  }
  return userFacingSyncError(err);
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 20, paddingTop: 40 },
  title: { ...type.title, color: colors.text, marginBottom: 8 },
  body: { ...type.subhead, color: colors.muted, marginBottom: 8 },
  input: {
    backgroundColor: colors.card,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    color: colors.text,
    padding: 14,
    ...type.callout,
    fontWeight: '400',
    marginBottom: 4,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginVertical: 16,
    gap: 12,
  },
  switchLabel: { ...type.subhead, color: colors.text, flex: 1 },
  secondaryButton: { marginTop: 12 },
});
