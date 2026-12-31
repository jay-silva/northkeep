import React, { useEffect, useRef } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { Redirect, Stack, router } from 'expo-router';
import type { MemoryEntry } from '@northkeep/core';
import { useVaultSession } from '../src/lib/vault-session';
import { Button, colors, useFullBleed } from '../src/ui';

export default function Demo() {
  const session = useVaultSession();

  const exitRef = useRef(session.exitDemo);
  exitRef.current = session.exitDemo;
  useEffect(() => {
    return () => {
      void exitRef.current();
    };
  }, []);

  const bleed = useFullBleed();

  // If we somehow land here without an active demo (e.g. deep link), bounce back.
  if (!session.isDemo) return <Redirect href="/onboarding" />;

  return (
    <View style={styles.screen}>
      <Stack.Screen options={{ title: 'Sample', headerBackVisible: false }} />

      <View style={[styles.banner, bleed]}>
        <Text style={styles.bannerTitle}>Just a sample</Text>
        <Text style={styles.bannerBody}>
          None of this is real, and it stays on this phone.
        </Text>
      </View>

      <FlatList
        data={session.entries}
        keyExtractor={(entry) => entry.id}
        contentContainerStyle={styles.listContent}
        renderItem={({ item }) => <DemoCard entry={item} />}
        ListFooterComponent={
          <View style={styles.footer}>
            <Button
              title="Start my own"
              onPress={() => router.replace('/create-vault')}
              style={styles.footerButton}
            />
            <Button
              title="I have it on my Mac"
              kind="secondary"
              onPress={() => router.replace('/device-link')}
              style={styles.footerButton}
            />
            <Button
              title="Back"
              kind="secondary"
              onPress={() => router.replace('/onboarding')}
              style={styles.footerButton}
            />
          </View>
        }
      />
    </View>
  );
}

function DemoCard({ entry }: { entry: MemoryEntry }) {
  return (
    <View style={styles.card}>
      <Text style={styles.cardContent}>{entry.content}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  banner: {
    backgroundColor: colors.warnBg,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  bannerTitle: { color: colors.warnText, fontSize: 15, fontWeight: '700', marginBottom: 4 },
  bannerBody: { color: colors.warnText, fontSize: 13, lineHeight: 19 },
  listContent: { padding: 16, paddingBottom: 24 },
  card: {
    backgroundColor: colors.card,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 14,
    marginVertical: 6,
  },
  cardContent: { color: colors.text, fontSize: 15, lineHeight: 21 },
  footer: { marginTop: 16, gap: 12 },
  footerButton: { marginTop: 0 },
});
