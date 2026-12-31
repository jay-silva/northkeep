import React, { useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { LivingPageError, quoted, quotedAppName, summaryChange, summaryPlace, type LivingPageProposalView, type LivingPageView } from '@northkeep/core';
import { ChangeText, Pieces } from './ChangeText';
import { Cited } from './Cited';
import { showToast } from './lib/toast';
import { useVaultSession } from './lib/vault-session';
import { Button, ErrorNote, colors, type } from './ui';

/** One suggested summary: every changed word, worked out here from both exact texts (ADR 0114 D7). */
export function SummaryChange({ proposal, onAnswer, onDone }: { proposal: LivingPageProposalView; onAnswer?: (worked: boolean) => void; onDone?: () => void }) {
  const session = useVaultSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<readonly number[]>([]);

  let current: LivingPageView | null = null;
  try {
    current = session.getLivingPage(proposal.key, proposal.scope);
  } catch (err) {
    if (!(err instanceof LivingPageError) || err.code !== 'not_found') throw err;
  }
  const revision = current?.revision ?? null;
  const change = useMemo(
    () => summaryChange(current, proposal, (id) => session.citedMemory(id)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a proposal and a revision never change their text
    [proposal.id, revision],
  );

  async function answer(run: () => Promise<unknown>, said: string) {
    setBusy(true);
    setError(null);
    onAnswer?.(true);
    try {
      await run();
      showToast(said);
      onDone?.();
    } catch (err) {
      onAnswer?.(false);
      const stale = err instanceof LivingPageError && err.code === 'stale_page';
      setError(stale ? 'This summary changed after the app suggested this, so it no longer fits. Press No.' : err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={styles.card}>
      <Text style={styles.small}>{quotedAppName(proposal.proposed_by)} (as the app reported) wants to {change.is_new ? 'add' : 'change'} a summary</Text>
      <Text style={styles.title} accessibilityRole="header">
        {quoted(proposal.title || proposal.key, 200)}
      </Text>
      <Text style={styles.small}>{summaryPlace(proposal.key, proposal.scope)}</Text>
      {proposal.summary ? (
        <View style={styles.reason}>
          <Text style={styles.small}>The app’s reason</Text>
          <View style={styles.box}><Text style={styles.text}>{quoted(proposal.summary, 200)}</Text></View>
        </View>
      ) : null}
      {change.fields.map((field) => (
        <Text key={field.label} style={styles.text}>
          {field.label}: {field.before.length ? <Text style={styles.cut}><Pieces pieces={field.before} /></Text> : null}{' '}
          {field.after.length ? <Text style={styles.add}><Pieces pieces={field.after} /></Text> : 'none'}
        </Text>
      ))}
      {change.text ? (
        <View style={styles.box}>
          <ChangeText view={change.text} isNew={change.is_new} onSource={(source) => setOpen([...open, Number(source.match(/\d+$/)![0])])} />
        </View>
      ) : null}
      {change.sources.length ? <Cited sources={change.sources} open={open} onOpen={setOpen} /> : null}
      <ErrorNote message={error} />
      <View style={styles.buttons}>
        <Button title="Yes" style={styles.button} disabled={busy} onPress={() => void answer(() => session.acceptLivingPageProposal(proposal.id), 'Updated')} />
        <Button title="No" kind="secondary" style={styles.button} disabled={busy} onPress={() => void answer(() => session.dismissLivingPageProposal(proposal.id), 'Left as it was')} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1, borderRadius: 14, padding: 16, gap: 10 },
  title: { ...type.headline, color: colors.text },
  small: { ...type.footnote, color: colors.muted },
  cut: { color: colors.danger, textDecorationLine: 'line-through' },
  add: { color: colors.accent, fontWeight: '600' },
  reason: { gap: 4 },
  box: { borderLeftWidth: 3, borderLeftColor: colors.border, backgroundColor: colors.bg, borderRadius: 6, paddingVertical: 8, paddingHorizontal: 10 },
  text: { ...type.body, color: colors.text },
  buttons: { flexDirection: 'row', gap: 10 },
  button: { flex: 1 },
});
