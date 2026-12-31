import React, { useMemo, useState } from 'react';
import { Ionicons } from '@expo/vector-icons';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { namedText, type CitedMemory } from '@northkeep/core';
import { Pieces } from './ChangeText';
import { useVaultSession } from './lib/vault-session';
import { Button, colors, type } from './ui';

const FIRST = 3;
const CHANGED = 'This memory has changed since';

/** Each memory a change cites: its number, its first words, and the exact text on a tap. */
export function Cited({ sources }: { sources: CitedMemory[] }) {
  const [all, setAll] = useState(false);
  return (
    <View style={styles.list}>
      <Text style={styles.small}>{sources.length === 1 ? 'The memory behind this' : 'The memories behind this'}</Text>
      {(all ? sources : sources.slice(0, FIRST)).map((one) => <Row key={one.id} one={one} />)}
      {!all && sources.length > FIRST ? <Button title={`Show all ${sources.length}`} kind="secondary" onPress={() => setAll(true)} /> : null}
    </View>
  );
}

function Row({ one }: { one: CitedMemory }) {
  const session = useVaultSession();
  const [open, setOpen] = useState(false);
  const words = open ? session.citedMemory(one.id)?.content : undefined;
  const pieces = useMemo(() => (words === undefined ? null : namedText(words)), [words]);
  return (
    <View>
      <Pressable accessibilityRole="button" accessibilityLabel={`${one.number}. ${one.start}${one.changed ? ` ${CHANGED}` : ''}`} accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)} style={styles.row}>
        <Text style={[styles.text, styles.words]}>{one.number}. {one.start}{one.changed ? <Text style={styles.small}>{`\n${CHANGED}`}</Text> : null}</Text>
        <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={18} color={colors.muted} />
      </Pressable>
      {open ? <View style={styles.box}><Text style={styles.text}>{pieces ? <Pieces pieces={pieces} /> : 'This memory is no longer here.'}</Text></View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: 4 },
  small: { ...type.footnote, color: colors.muted },
  row: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8 },
  words: { flex: 1 },
  text: { ...type.body, color: colors.text },
  box: { borderLeftWidth: 3, borderLeftColor: colors.border, backgroundColor: colors.bg, borderRadius: 6, paddingVertical: 8, paddingHorizontal: 10 },
});
