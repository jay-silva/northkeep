import React, { useCallback, useState } from 'react';
import { Alert, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { assertConnectorUrl, assertSyncUrl } from '@northkeep/sync';
import { DEFAULT_CONNECTOR_SERVER_URL } from '../src/lib/connect-flow';
import {
  loadConnectorServerUrl,
  loadSyncServerUrl,
  saveConnectorServerUrl,
  saveSyncServerUrl,
} from '../src/lib/secure-store';
import { DEFAULT_SYNC_SERVER_URL } from '../src/lib/sync-setup-flow';
import { useVaultSession } from '../src/lib/vault-session';
import { BigInput, Expand, FormScreen } from '../src/simple';
import { Button, ErrorNote, FieldLabel, colors, type, weight } from '../src/ui';

export default function Servers() {
  const session = useVaultSession();
  const [sync, setSync] = useState('');
  const [web, setWeb] = useState('');
  const [syncOn, setSyncOn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [upgrading, setUpgrading] = useState(false);

  useFocusEffect(useCallback(() => {
    void (async () => {
      const saved = await loadSyncServerUrl();
      setSyncOn(saved !== null);
      setSync(saved ?? '');
      setWeb((await loadConnectorServerUrl()) ?? DEFAULT_CONNECTOR_SERVER_URL);
    })();
  }, []));

  async function save(run: () => Promise<void>) {
    setError(null);
    setNotice(null);
    try {
      await run();
      setNotice('Saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const saveSync = () =>
    save(async () => {
      const url = assertSyncUrl(sync.trim()).toString().replace(/\/$/, '');
      await saveSyncServerUrl(url);
      setSync(url);
      setSyncOn(true);
    });
  const saveWeb = () =>
    save(async () => {
      const url = assertConnectorUrl(web.trim()).toString().replace(/\/$/, '');
      await saveConnectorServerUrl(url);
      setWeb(url);
    });

  function onUpgrade() {
    Alert.alert('Use faster updates?', 'NorthKeep on your other devices must be up to date, or they stop matching.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Use it',
        onPress: () => {
          setUpgrading(true);
          void save(() => session.upgradeToV2Sync().then(() => undefined)).finally(() => setUpgrading(false));
        },
      },
    ]);
  }

  return (
    <FormScreen footer={<><ErrorNote message={error} />{notice ? <Text style={styles.notice}>{notice}</Text> : null}</>}>
      <Text style={styles.lead}>Only change these if you run your own server.</Text>
      <FieldLabel>Your devices</FieldLabel>
      <Address value={sync} onChangeText={setSync} placeholder={DEFAULT_SYNC_SERVER_URL} label="Server for your devices" />
      <Text style={styles.small}>Saving this turns on Your devices.</Text>
      <Button title="Save" kind="secondary" disabled={sync.trim() === ''} onPress={() => void saveSync()} />
      <FieldLabel>Web and phone apps</FieldLabel>
      <Address value={web} onChangeText={setWeb} placeholder={DEFAULT_CONNECTOR_SERVER_URL} label="Server for web and phone apps" />
      <Button title="Save" kind="secondary" disabled={web.trim() === ''} onPress={() => void saveWeb()} />
      {session.status === 'unlocked' && syncOn && session.syncProtocol === 'v1' ? (
        <Expand title="Faster updates">
          <View style={styles.group}>
            <Text style={styles.small}>Sends only what changed.</Text>
            <Button title="Use it" kind="secondary" busy={upgrading} onPress={onUpgrade} />
          </View>
        </Expand>
      ) : null}
    </FormScreen>
  );
}

function Address(props: { value: string; onChangeText: (v: string) => void; placeholder: string; label: string }) {
  return (
    <BigInput
      value={props.value}
      onChangeText={props.onChangeText}
      placeholder={props.placeholder}
      accessibilityLabel={props.label}
      autoCapitalize="none"
      autoCorrect={false}
      keyboardType="url"
    />
  );
}

const styles = StyleSheet.create({
  lead: { ...type.callout, fontWeight: weight.regular, color: colors.text },
  small: { ...type.subhead, color: colors.muted },
  notice: { ...type.subhead, color: colors.success, fontWeight: weight.medium },
  group: { gap: 12 },
});
