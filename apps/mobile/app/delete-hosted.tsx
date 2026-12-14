import React, { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Alert, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import {
  closedLine,
  deleteRemembered,
  deletionProgress,
  failedLine,
  prepareDeletion,
  removeRemembered,
  runDeletion,
  serverName,
  waitingTotal,
  waitingWords,
  type CloseResult,
  type DeletionProgress,
  type DeletionPrompt,
  type HostedServer,
} from '@northkeep/sync';
import { useVaultSession } from '../src/lib/vault-session';
import { Button, ErrorNote, FieldLabel, NavRow, SectionCard, WarningBanner, colors, type } from '../src/ui';

const key = (s: HostedServer): string => `${s.service} ${s.url}`;

/** Delete my hosted data (ADR 0107). The words and the steps are shared with the Mac, in @northkeep/sync. */
export default function DeleteHosted() {
  const { status, isDemo, deletionPorts: ports } = useVaultSession();
  const usable = status === 'unlocked' && !isDemo;
  const [progress, setProgress] = useState<DeletionProgress | null>(null);
  const [prompt, setPrompt] = useState<DeletionPrompt | null>(null);
  const [failed, setFailed] = useState<Array<Extract<CloseResult, { outcome: 'failed' }>>>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // State updates late; two quick taps must not start two runs.
  const acting = useRef(false);
  const page = useRef<ScrollView>(null);

  const load = useCallback(async () => {
    const now = await deletionProgress(ports);
    setProgress(now);
    setPrompt(now.done ? null : await prepareDeletion(ports));
  }, [ports]);

  const act = useCallback(async (name: string, run: () => Promise<void>) => {
    if (acting.current) return;
    acting.current = true;
    setBusy(name);
    setError(null);
    try {
      await run();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      acting.current = false;
      setBusy(null);
      // The result shows at the top; the button is at the bottom.
      if (name !== 'load') page.current?.scrollTo({ y: 0 });
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      if (usable) void act('load', load);
    }, [usable, act, load]),
  );

  const confirm = (title: string, message: string, button: string, go: () => void) =>
    Alert.alert(title, message, [
      { text: 'Cancel', style: 'cancel' },
      { text: button, style: 'destructive', onPress: go },
    ]);

  const deleteAll = (shown: number | 'any') =>
    void act('delete', async () => {
      const { results } = await runDeletion(ports, shown);
      setFailed(results.filter((r) => r.outcome === 'failed'));
      const more = results.find((r) => r.outcome === 'waiting');
      await load();
      if (more) askAgain(more, () => deleteAll('any'));
    });

  const deleteOne = (server: HostedServer, shown: number | 'any') =>
    void act(key(server), async () => {
      const result = await deleteRemembered(ports, server, shown);
      setFailed((all) => [...all.filter((f) => key(f) !== key(server)), ...(result.outcome === 'failed' ? [result] : [])]);
      await load();
      if (result.outcome === 'waiting') askAgain(result, () => deleteOne(server, 'any'));
    });

  const askAgain = (result: Extract<CloseResult, { outcome: 'waiting' }>, go: () => void) =>
    confirm(
      'More is waiting now',
      `${waitingWords(result.waiting)} your AI apps saved ${waitingTotal(result.waiting) === 1 ? 'has' : 'have'} not reached this phone and will be erased.`,
      'Delete anyway',
      go,
    );

  if (!usable) {
    return (
      <View style={[styles.screen, styles.content]}>
        <Text style={styles.body}>
          {isDemo ? 'The demo vault has no hosted data.' : 'Unlock your vault to delete its hosted data.'}
        </Text>
      </View>
    );
  }

  return (
    <ScrollView ref={page} style={styles.screen} contentContainerStyle={styles.content}>
      <Text accessibilityRole="header" style={styles.title}>Delete my hosted data</Text>
      <ErrorNote message={error} />

      {progress !== null && progress.closed.length > 0 ? (
        <>
          {progress.done ? (
            <Text style={styles.body}>
              Syncing and sharing are off. Your vault is still on this phone.
            </Text>
          ) : null}
          <SectionCard style={styles.pad}>
            {progress.closed.map((c) => (
              <View key={key(c)} style={styles.row}>
                <Text style={styles.name}>{serverName(c)}</Text>
                <Text style={styles.detail}>{closedLine(c)}</Text>
                {c.answered ? null : <Text style={styles.detail}>It could not be asked just now.</Text>}
              </View>
            ))}
          </SectionCard>
        </>
      ) : null}

      {failed.length > 0 ? (
        <WarningBanner message={failed.map((f) => `${serverName(f)}: ${failedLine(f)}`).join('\n')} />
      ) : null}

      {prompt !== null ? (
        <>
          <FieldLabel>What goes</FieldLabel>
          <Lines items={prompt.notice.goes} />
          <FieldLabel>What stays</FieldLabel>
          <Lines items={prompt.notice.stays} />
          <FieldLabel>Before you go on</FieldLabel>
          <Lines items={prompt.notice.warnings} />
          <FieldLabel>Where it is deleted</FieldLabel>
          <Lines items={prompt.notice.closes} />
        </>
      ) : null}

      {progress === null || (!progress.done && prompt === null) ? (
        error === null ? (
          <View style={styles.wait}>
            <ActivityIndicator color={colors.text} />
            <Text style={styles.detail}>Checking for anything your AI apps saved that is not on this phone yet.</Text>
          </View>
        ) : (
          <Button title="Try again" kind="secondary" onPress={() => void act('load', load)} style={styles.button} />
        )
      ) : null}

      {prompt !== null ? (
        <Button
          title={failed.length > 0 ? 'Try again' : 'Delete my hosted data'}
          kind="danger"
          busy={busy === 'delete'}
          disabled={busy !== null}
          onPress={() =>
            confirm(
              'Delete your hosted data?',
              'Syncing stops on all your devices, and this cannot be undone.',
              'Delete',
              () => deleteAll(prompt.waiting),
            )
          }
          style={styles.button}
        />
      ) : null}

      {progress?.done && progress.remembered.length > 0 ? (
        <>
          <FieldLabel>Other servers you used</FieldLabel>
          <Text style={styles.body}>
            These may still hold your data. Only choose a server you still trust, because asking it sends it this
            vault&apos;s sign-in.
          </Text>
          {progress.remembered.map((s) => (
            <SectionCard key={key(s)} style={styles.pad}>
              <Text style={styles.name}>{serverName(s)}</Text>
              <Button
                title="Delete there too"
                kind="danger"
                busy={busy === key(s)}
                disabled={busy !== null}
                onPress={() =>
                  confirm(`Delete from ${serverName(s)}?`, 'This cannot be undone.', 'Delete', () => deleteOne(s, 0))
                }
                style={styles.button}
              />
              <Button
                title="Remove from this list"
                kind="secondary"
                disabled={busy !== null}
                onPress={() =>
                  void act('remove', async () => {
                    await removeRemembered(ports, s);
                    await load();
                  })
                }
                style={styles.button}
              />
            </SectionCard>
          ))}
        </>
      ) : null}

      {progress !== null && (progress.done || prompt !== null) ? (
        <>
          <FieldLabel>Subscription</FieldLabel>
          <SectionCard>
            <NavRow
              icon="card-outline"
              title="Subscription"
              subtitle="Deleting your data does not cancel it"
              onPress={() => router.push('/subscription')}
              isLast
            />
          </SectionCard>
        </>
      ) : null}
    </ScrollView>
  );
}

function Lines({ items }: { items: string[] }) {
  return (
    <SectionCard style={styles.pad}>
      {items.map((text) => (
        <Text key={text} style={styles.line}>
          {text}
        </Text>
      ))}
    </SectionCard>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 20, paddingBottom: 48 },
  title: { ...type.title, color: colors.text, marginBottom: 8 },
  body: { ...type.subhead, color: colors.muted, marginBottom: 8 },
  pad: { padding: 14, marginBottom: 8 },
  line: { ...type.subhead, color: colors.text, paddingVertical: 4 },
  row: { paddingVertical: 6 },
  name: { ...type.body, color: colors.text, fontWeight: '600' },
  detail: { ...type.footnote, color: colors.muted, marginTop: 2 },
  wait: { gap: 12, alignItems: 'center', marginTop: 24 },
  button: { marginTop: 12 },
});
