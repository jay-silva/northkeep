import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { ChangeView, ShownText } from '@northkeep/core';
import { plainHeadings, spokenChange } from './lib/change-words';
import { colors, type } from './ui';

/** Text with each hidden or look-alike character named at its place (ADR 0114 D7). */
export function Pieces({ pieces, plain = false, onSource }: { pieces: ShownText[]; plain?: boolean; onSource?: (source: string) => void }) {
  return (
    <>
      {pieces.map((piece, i) => (
        <React.Fragment key={i}>
          {plain ? plainHeadings(piece.text, i === 0 || pieces[i - 1]!.text.endsWith('\n')) : piece.text}
          {piece.note ? <Text style={styles.note}> ({piece.note}) </Text> : null}
          {piece.source ? <Text style={styles.source} onPress={() => onSource?.(piece.source!)}>{`\u00a0${piece.source}\u00a0`.replace(/ /g, '\u00a0')}</Text> : null}
        </React.Fragment>
      ))}
    </>
  );
}

/** Every changed word, struck out or marked, with a little of its line around it. */
export function ChangeText({ view, isNew = false, onSource }: { view: ChangeView; isNew?: boolean; onSource?: (source: string) => void }) {
  if (view.mode === 'full') {
    return (
      <View style={styles.full}>
        <Text style={styles.small}>{view.reason}</Text>
        <Text style={styles.label}>Before</Text>
        <Text style={styles.text}><Pieces pieces={view.before} onSource={onSource} /></Text>
        <Text style={styles.label}>After</Text>
        <Text style={styles.text}><Pieces pieces={view.after} onSource={onSource} /></Text>
      </View>
    );
  }
  return (
    <Text style={styles.text} accessibilityLabel={spokenChange(view, isNew)}>
      {view.parts.map((part, i) => (
        <React.Fragment key={i}>
          {part.skipped ? <Text style={styles.skipped}>{part.skipped === 'words' ? ' … ' : i === 0 ? '…\n' : i === view.parts.length - 1 && part.pieces.length === 0 ? '\n…' : '\n…\n'}</Text> : null}
          <Text style={part.kind === 'cut' ? styles.cut : part.kind === 'add' && !isNew ? styles.add : null}>
            <Pieces pieces={part.pieces} plain={part.kind === 'same' || isNew} onSource={onSource} />
          </Text>
          {part.kind === 'cut' && view.parts[i + 1]?.kind === 'add' ? ' ' : null}
        </React.Fragment>
      ))}
    </Text>
  );
}

const styles = StyleSheet.create({
  full: { gap: 6 },
  text: { ...type.body, color: colors.text },
  small: { ...type.footnote, color: colors.muted },
  label: { ...type.caption, color: colors.muted },
  skipped: { color: colors.muted },
  cut: { color: colors.danger, textDecorationLine: 'line-through' },
  add: { color: colors.accent, fontWeight: '600' },
  // Filled, because an app can type the same words but never this.
  source: { fontSize: type.caption.fontSize, fontWeight: '400', color: colors.text, backgroundColor: colors.border, textDecorationLine: 'none' },
  note: { ...type.caption, color: colors.danger, fontWeight: '600' },
});
