import React, { useState } from 'react';
import { StyleSheet, Text } from 'react-native';
import { router } from 'expo-router';
import { useVaultSession } from '../src/lib/vault-session';
import { BigInput, FormScreen, Say, SwitchRow } from '../src/simple';
import { Button, ErrorNote, FieldLabel, colors, type } from '../src/ui';

const MIN_PASSWORD = 8;

export default function CreateVault() {
  const session = useVaultSession();
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [enableBiometrics, setEnableBiometrics] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const canSubmit = password.length >= MIN_PASSWORD && again === password && !busy;
  const hint =
    password.length > 0 && password.length < MIN_PASSWORD ? `Use at least ${MIN_PASSWORD} characters.`
    : again.length > 0 && again !== password ? 'Those don’t match yet.'
    : null;

  async function onCreate() {
    setError(null);
    setBusy(true);
    try {
      await session.createVault(password, { enableBiometricCache: enableBiometrics });
      setPassword('');
      setAgain('');
      router.replace('/backup-secret');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <FormScreen
      footer={
        <>
          <ErrorNote message={error} />
          <Button title="Continue" onPress={() => void onCreate()} busy={busy} disabled={!canSubmit} />
        </>
      }
    >
      <Text accessibilityRole="header" style={styles.title}>Choose a password</Text>
      <Say strong="Don’t lose it. We can’t reset it." />
      <FieldLabel>Password</FieldLabel>
      <BigInput
        value={password}
        onChangeText={setPassword}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        autoFocus
        accessibilityLabel="Password"
      />
      <FieldLabel>Again</FieldLabel>
      <BigInput
        value={again}
        onChangeText={setAgain}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        onSubmitEditing={() => canSubmit && void onCreate()}
        accessibilityLabel="Password again"
      />
      {hint ? <Text style={styles.hint}>{hint}</Text> : null}
      <SwitchRow title="Unlock with my face or fingerprint" value={enableBiometrics} onValueChange={setEnableBiometrics} />
    </FormScreen>
  );
}

const styles = StyleSheet.create({
  title: { ...type.title, color: colors.text },
  hint: { ...type.subhead, color: colors.warnText },
});
