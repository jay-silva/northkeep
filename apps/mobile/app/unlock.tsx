import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { VaultAuthError, getPlatform } from '@northkeep/core';
import { vaultPath } from '../src/lib/paths';
import { loadSyncServerUrl } from '../src/lib/secure-store';
import { userFacingSyncError } from '../src/lib/sync-errors';
import { DEFAULT_SYNC_SERVER_URL } from '../src/lib/sync-setup-flow';
import { useVaultSession } from '../src/lib/vault-session';
import { BigInput, FormScreen, SwitchRow, TextLink } from '../src/simple';
import { Button, ErrorNote, FieldLabel, colors, type, weight } from '../src/ui';

export default function Unlock() {
  const session = useVaultSession();
  const [passphrase, setPassphrase] = useState('');
  const [enableBiometrics, setEnableBiometrics] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Just connected to a computer: nothing is here yet, and no server was ever chosen.
  const [firstCopy, setFirstCopy] = useState(false);
  const biometricTriedRef = useRef(false);

  useFocusEffect(useCallback(() => {
    void loadSyncServerUrl().then((url) => {
      try {
        setFirstCopy(url === null && !getPlatform().storage.exists(vaultPath()));
      } catch {
        setFirstCopy(false);
      }
    });
  }, []));

  const tryBiometrics = useCallback(async () => {
    setError(null);
    setBusy(true);
    try {
      const result = await session.unlockWithBiometrics();
      if (result === 'unlocked') router.replace('/memories');
      if (result === 'gone') {
        // They had already chosen Face ID, so the next unlock sets it up again.
        setEnableBiometrics(true);
        setError(FACE_ID_GONE);
      }
    } catch (err) {
      setError(describe(err));
    } finally {
      setBusy(false);
    }
  }, [session.unlockWithBiometrics]);

  // Offer the biometric path immediately when a cached key exists.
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
      await session.unlockWithPassphrase(passphrase, {
        enableBiometricCache: enableBiometrics,
        ...(firstCopy ? { firstServer: DEFAULT_SYNC_SERVER_URL } : {}),
      });
      setPassphrase('');
      router.replace('/memories');
    } catch (err) {
      setError(describe(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <FormScreen
      footer={
        <>
          <ErrorNote message={error} />
          <Button
            title={firstCopy ? 'Get my memories' : 'Unlock'}
            onPress={() => void onUnlock()}
            busy={busy}
            disabled={passphrase.length === 0}
          />
          {session.biometricCacheEnabled ? (
            <Button title="Use my face or fingerprint" kind="secondary" disabled={busy} onPress={() => void tryBiometrics()} />
          ) : null}
        </>
      }
    >
      <Text accessibilityRole="header" style={styles.title}>{firstCopy ? 'Almost done' : 'Welcome back'}</Text>
      {firstCopy ? (
        <Text style={styles.body}>
          Type the password you use on your computer. We’ll bring your memories here and keep both the same.
        </Text>
      ) : null}
      <FieldLabel>Password</FieldLabel>
      <BigInput
        value={passphrase}
        onChangeText={setPassphrase}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        autoFocus
        onSubmitEditing={() => passphrase.length > 0 && !busy && void onUnlock()}
        accessibilityLabel="Password"
      />
      <SwitchRow title="Unlock with my face or fingerprint" value={enableBiometrics} onValueChange={setEnableBiometrics} />
      <TextLink title="Settings" onPress={() => router.push('/settings')} />
    </FormScreen>
  );
}

const FACE_ID_GONE = 'Type your password once to turn face or fingerprint unlock back on.';

function describe(err: unknown): string {
  if (err instanceof VaultAuthError) {
    return 'That didn’t work. Check your password. If this phone uses a computer’s memories, use that password.';
  }
  return userFacingSyncError(err);
}

const styles = StyleSheet.create({
  title: { ...type.title, color: colors.text },
  body: { ...type.callout, fontWeight: weight.regular, color: colors.text },
});
