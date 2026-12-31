import React, { useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { router } from 'expo-router';
import { LinkParseError, parseLinkUrl, parseManualSecret } from '../src/lib/link-url';
import { useVaultSession } from '../src/lib/vault-session';
import { BigInput, FormScreen, Step, TextLink } from '../src/simple';
import { Button, ErrorNote, colors, type, weight } from '../src/ui';

export default function DeviceLink() {
  const session = useVaultSession();
  const [permission, requestPermission] = useCameraPermissions();
  const [error, setError] = useState<string | null>(null);
  const [manual, setManual] = useState('');
  const [typing, setTyping] = useState(false);
  const [busy, setBusy] = useState(false);
  const handledRef = useRef(false);

  async function completeLink(deviceSecretHex: string) {
    setBusy(true);
    try {
      await session.linkDevice(deviceSecretHex);
      router.replace('/unlock');
    } catch (err) {
      handledRef.current = false;
      setError(err instanceof Error ? err.message : 'That didn’t work. Try again.');
    } finally {
      setBusy(false);
    }
  }

  function onScanned(data: string) {
    if (handledRef.current) return;
    try {
      const hex = parseLinkUrl(data);
      handledRef.current = true;
      setError(null);
      void completeLink(hex);
    } catch (err) {
      setError(err instanceof LinkParseError ? err.message : 'Could not read that code.');
    }
  }

  function onManualSubmit() {
    try {
      const hex = parseManualSecret(manual);
      setError(null);
      void completeLink(hex);
    } catch (err) {
      setError(err instanceof LinkParseError ? err.message : 'Could not read that code.');
    }
  }

  return (
    <FormScreen
      footer={
        <>
          <ErrorNote message={error} />
          {typing ? <Button title="Continue" onPress={onManualSubmit} busy={busy} disabled={manual.trim().length === 0} /> : null}
        </>
      }
    >
      {typing ? (
        <Text style={styles.body}>Paste the recovery key you saved.</Text>
      ) : (
        <>
          <Step n={1} title="On your Mac, open Settings, Your devices, Add my iPhone" />
          <Step n={2} title="Point this phone at the code" />
        </>
      )}
      {typing ? null : permission?.granted ? (
        <View style={styles.cameraBox}>
          <CameraView
            style={styles.camera}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={({ data }) => onScanned(data)}
          />
        </View>
      ) : permission !== null && !permission.canAskAgain ? (
        <Text style={styles.body}>The camera is off for NorthKeep. Turn it on in your phone’s Settings, or paste your key.</Text>
      ) : (
        <Button title="Use the camera" onPress={() => void requestPermission()} />
      )}
      <TextLink
        title={typing ? 'Use the camera instead' : 'Paste my recovery key instead'}
        onPress={() => {
          setError(null);
          setTyping((was) => !was);
        }}
      />
      {typing ? (
        <BigInput
          value={manual}
          onChangeText={setManual}
          autoCapitalize="none"
          autoCorrect={false}
          autoFocus
          accessibilityLabel="Recovery key"
          multiline
        />
      ) : null}
    </FormScreen>
  );
}

const styles = StyleSheet.create({
  body: { ...type.callout, fontWeight: weight.regular, color: colors.text },
  cameraBox: { height: 300, borderRadius: 14, overflow: 'hidden', borderWidth: 1, borderColor: colors.border },
  camera: { flex: 1 },
});
