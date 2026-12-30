import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { LivingPageError, suggestedSummaryText, tameOneLine, type LivingPageProposalView } from '@northkeep/core';
import { showToast } from './lib/toast';
import { useVaultSession } from './lib/vault-session';
import { Button, ErrorNote, colors, type } from './ui';

/** One suggested summary, shown in full before Yes can be pressed. */
export function SummaryChange({ proposal, onDone }: { proposal: LivingPageProposalView; onDone?: () => void }) {
  const session = useVaultSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function answer(run: () => Promise<unknown>, said: string) {
    setBusy(true);
    setError(null);
    try {
      await run();
      showToast(said);
      onDone?.();
    } catch (err) {
      const stale = err instanceof LivingPageError && err.code === 'stale_page';
      setError(stale ? 'This summary changed after the app suggested this, so it no longer fits. Press No.' : err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={styles.card}>
      <Text style={styles.small}>{tameOneLine(proposal.proposed_by.replace(/^mcp:/, ''), 80)} (as the app reported) wants to change a summary</Text>
      <Text style={styles.title} accessibilityRole="header">
        {tameOneLine(proposal.title || proposal.key, 200)}
      </Text>
      {proposal.summary ? <Text style={styles.small}>Its reason: “{tameOneLine(proposal.summary, 200)}”</Text> : null}
      <Text style={styles.label}>New text</Text>
      <View style={styles.box}>
        <Text style={styles.text} selectable>
          {suggestedSummaryText(proposal.content, (id) => session.getMemory(id) !== undefined)}
        </Text>
      </View>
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
  label: { ...type.caption, color: colors.muted },
  box: { borderLeftWidth: 3, borderLeftColor: colors.border, backgroundColor: colors.bg, borderRadius: 6, paddingVertical: 8, paddingHorizontal: 10 },
  text: { ...type.body, color: colors.text },
  buttons: { flexDirection: 'row', gap: 10 },
  button: { flex: 1 },
});
