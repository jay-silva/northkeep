import React, { useEffect, useState } from 'react';
import { Platform, ScrollView, StyleSheet, Text } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { memzero } from '@northkeep/core';
import { deriveConnectorToken } from '@northkeep/sync';
import { shareIdFromConnectorToken } from '../src/lib/connect-flow';
import { loadDeviceSecretHex } from '../src/lib/secure-store';
import { SUPPORT_EMAIL } from '../src/lib/sync-support-mail';
import { showToast } from '../src/lib/toast';
import { syncAllowlistHash } from '../src/lib/vault-session';
import { Button, colors, type, weight } from '../src/ui';

export default function HelpCode() {
  const [code, setCode] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    void helpCode().then(setCode, () => setCode(null));
  }, []);
  if (code === undefined) return null;
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      {code === null ? (
        <Text style={styles.body}>Set up NorthKeep first. Then your code shows here.</Text>
      ) : (
        <>
          <Text style={styles.body}>Safe to send to {SUPPORT_EMAIL}. It shows nothing from your memories.</Text>
          <Text style={styles.code} selectable>{code}</Text>
          <Button title="Copy" onPress={() => void Clipboard.setStringAsync(code).then(() => showToast('Copied'))} />
        </>
      )}
    </ScrollView>
  );
}

async function helpCode(): Promise<string | null> {
  const hex = await loadDeviceSecretHex();
  if (!hex) return null;
  const secret = Buffer.from(hex, 'hex');
  try {
    return `Sync id: ${syncAllowlistHash(hex)}\nWeb apps id: ${shareIdFromConnectorToken(deriveConnectorToken(secret))}`;
  } finally {
    memzero(secret);
  }
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, paddingBottom: 48, gap: 16 },
  body: { ...type.callout, fontWeight: weight.regular, color: colors.text },
  code: {
    color: colors.text,
    fontSize: 13,
    lineHeight: 21,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    backgroundColor: colors.card,
    borderRadius: 12,
    padding: 14,
  },
});
