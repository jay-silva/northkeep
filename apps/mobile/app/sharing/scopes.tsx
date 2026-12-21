import React, { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { Redirect, useLocalSearchParams } from 'expo-router';
import {
  applySyncOutcome,
  canSyncNow,
  runConnectorSyncNow,
  runShareScopes,
  runUnshareScope,
  scopeRows,
  selectAllScopes,
  shareAllTotals,
  type ConnectorFailure,
  type SharedScopeStore,
  unshareFailureText,
} from '../../src/lib/connect-flow';
import { loadConnectorPairedAt } from '../../src/lib/secure-store';
import type { ShareableScopes, Vault } from '@northkeep/core';
import { useVaultSession } from '../../src/lib/vault-session';
import { Button, ErrorNote, FieldLabel, colors, type } from '../../src/ui';

/**
 * Manage sharing (Wave 3): the per-scope Share toggles, the LOUD plaintext
 * confirmation (invariant #1: private by default, per-scope opt-in, honest about
 * plaintext leaving the phone, unshare deletes server-side), AND Sync
 * app-written memories.
 *
 * WHY SYNC LIVES HERE, not on its own screen: share, unshare, and sync share ONE
 * mutual-exclusion lock (`connectorBusy`). That single lock is invariant-#1
 * safety, not cosmetics -- independent busy flags once let an unshare complete
 * while a sync-now was mid-flight, and the sync's write-back push re-uploaded the
 * just-revoked scope's plaintext. Sync now no longer pushes (ADR 0063 D1), but a
 * share push racing an unshare is the same hazard. Keeping all three in one
 * component keeps the one lock intact (popping a screen does not abort an
 * in-flight push). All state transitions live in the pure, tested
 * src/lib/connect-flow.ts.
 *
 * Entry: /sharing/scopes, or /sharing/scopes?share=<scope> from the journal
 * guide, which preselects that scope's confirmation on entry.
 */
export default function ManageScopes() {
  const session = useVaultSession();
  const params = useLocalSearchParams<{ share?: string }>();

  const [sharedScopes, setSharedScopes] = useState<string[]>([]);
  const [paired, setPaired] = useState(false);

  const [pendingShare, setPendingShare] = useState<string | null>(null);
  const [pendingUnshare, setPendingUnshare] = useState<string | null>(null);
  // ADR 0111: the Share all list as it was opened; the counts shown are the counts sent.
  const [shareAll, setShareAll] = useState<ShareableScopes | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [sendAgain, setSendAgain] = useState(false);
  // ONE mutual exclusion across share / unshare / sync-now, so a share push
  // can never re-upload a scope an unshare is revoking (see the file header).
  const [connectorBusy, setConnectorBusy] = useState<'share' | 'unshare' | 'sync' | null>(null);
  const [scopeError, setScopeError] = useState<ConnectorFailure | null>(null);
  const [scopeNotice, setScopeNotice] = useState<string | null>(null);

  const [syncResult, setSyncResult] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<ConnectorFailure | null>(null);

  // Bootstrap: shared list; then honor ?share=scope from the journal guide by
  // preselecting that scope's confirmation. Runs once; params.share only
  // preselects on entry.
  useEffect(() => {
    void (async () => {
      const scopes = await session.connectorScopeStore.load();
      setSharedScopes(scopes);
      setPaired((await loadConnectorPairedAt()) !== null);
      const wanted = typeof params.share === 'string' ? params.share : null;
      if (wanted && !scopes.includes(wanted)) setPendingShare(wanted);
    })();
  }, []);

  if (session.status === 'locked') return <Redirect href="/unlock" />;
  if (session.status === 'unlinked') return <Redirect href="/onboarding" />;

  const rows = scopeRows(session.entries, sharedScopes);
  // Vault-backed (ADR 0038): marks live in the vault and sync to every device.
  const store: SharedScopeStore = session.connectorScopeStore;

  function share(mark: (vault: Vault) => string[]) {
    if (connectorBusy) return;
    setConnectorBusy('share');
    setScopeError(null);
    setScopeNotice(null);
    void (async () => {
      const outcome = await runShareScopes({
        stamp: () => session.connectorShareStamp(),
        mark: () => session.connectorMarkShared(mark),
        pushScopes: (scopes, stamp) => session.connectorPushScopes(scopes, stamp),
        marksToUndo: (error, added) => session.connectorMarksToUndo(error, added),
        unmark: (scopes) => session.connectorUnmarkShared(scopes),
        syncVault: () => session.connectorSyncVault(),
      });
      setSharedScopes(await store.load());
      setConnectorBusy(null);
      if (outcome.kind === 'failed') {
        setShareAll(null);
        setScopeError(outcome);
        return;
      }
      setPendingShare(null);
      setShareAll(null);
      setSendAgain(outcome.kind === 'unknown');
      if (outcome.kind === 'unknown') {
        setScopeError({ kind: 'failed', errorKind: 'network', message: outcome.message });
        return;
      }
      const what =
        outcome.scopes.length === 1 ? `"${outcome.scopes[0]}" is shared.`
        : outcome.scopes.length > 1 ? `${outcome.scopes.length} scopes are shared.`
        : 'Sent.';
      setScopeNotice(
        `${what} ${outcome.pushed} ${outcome.pushed === 1 ? 'memory' : 'memories'} on the connector now match your vault.`,
      );
    })();
  }

  function onConfirmShare(scope: string) {
    share((vault) => {
      if (vault.sharedScopes().includes(scope)) return [];
      vault.setScopeShared(scope, true);
      return [scope];
    });
  }

  function onConfirmShareAll(list: ShareableScopes) {
    const listed = list.scopes.filter((s) => ticked.has(s.scope)).map(({ scope, count }) => ({ scope, count }));
    share((vault) => vault.shareListed(listed));
  }

  function onOpenShareAll() {
    setScopeError(null);
    setScopeNotice(null);
    setPendingShare(null);
    setPendingUnshare(null);
    setTicked(new Set());
    setShareAll(session.connectorShareable());
  }

  function onTick(scope: string) {
    const next = new Set(ticked);
    if (!next.delete(scope)) next.add(scope);
    setTicked(next);
  }

  function onConfirmUnshare(scope: string) {
    if (connectorBusy) return;
    setConnectorBusy('unshare');
    setScopeError(null);
    setScopeNotice(null);
    void (async () => {
      const outcome = await runUnshareScope(
        { store, unshare: (s) => session.connectorUnshareScope(s) },
        scope,
      );
      setConnectorBusy(null);
      setPendingUnshare(null);
      if (outcome.kind === 'unshared') {
        setSharedScopes(await store.load());
        setSendAgain(false);
        setScopeNotice(`"${outcome.scope}" is private again. The server copies were deleted.`);
      } else {
        // Each failure message says what is true about the server copies.
        setScopeError({ ...outcome, message: unshareFailureText(outcome) });
      }
    })();
  }

  function onSyncNow() {
    if (connectorBusy) return;
    setConnectorBusy('sync');
    setSyncError(null);
    setSyncResult(null);
    void (async () => {
      const outcome = await runConnectorSyncNow({
        store,
        downSync: () => session.connectorDownSync(),
        paired: async () => (await loadConnectorPairedAt()) !== null,
      });
      setConnectorBusy(null);
      await applySyncOutcome(outcome, {
        reloadShared: () => store.load(),
        setSharedScopes,
        setSyncResult,
        setSyncError,
      });
    })();
  }

  const pendingCount = pendingShare
    ? rows.find((r) => r.scope === pendingShare)?.count ?? 0
    : 0;

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={styles.reminder}>
        <Text style={styles.reminderText}>
          The connector server can read the scopes you share, including a new project an AI app
          creates, which is marked Shared when it arrives. Everything else stays on this phone.
        </Text>
      </View>
      <FieldLabel>Scopes</FieldLabel>
      <Text style={styles.footnote}>
        Every scope is private until you turn Share on, and turning it on shows a confirmation
        first. One exception: a new project an AI app creates, which this phone does not have yet,
        is marked Shared when it arrives, and later edits to it are pushed. What an app writes into
        one of your private projects is held until you share it.
      </Text>
      {rows.length === 0 ? (
        <Text style={styles.footnote}>No scopes yet. Add memories, then share a scope here.</Text>
      ) : null}
      {rows.some((r) => !r.shared) && !shareAll ? (
        <Button
          title="Share all"
          kind="secondary"
          onPress={onOpenShareAll}
          disabled={connectorBusy !== null}
          style={styles.shareAllButton}
        />
      ) : null}
      {shareAll ? (
        <ShareAllCard
          list={shareAll}
          ticked={ticked}
          busy={connectorBusy !== null}
          onTick={onTick}
          onSelectAll={() => setTicked(new Set(selectAllScopes(shareAll)))}
          onShare={() => onConfirmShareAll(shareAll)}
          onCancel={() => setShareAll(null)}
        />
      ) : null}
      {rows.map((row) => (
        <View key={row.scope} style={styles.scopeRow}>
          <View style={styles.scopeName}>
            <Text style={styles.scopeTitle}>{row.scope}</Text>
            <Text style={styles.scopeCount}>
              {row.count} {row.count === 1 ? 'memory' : 'memories'}
              {row.shared ? '  ·  SHARED' : ''}
            </Text>
          </View>
          <Switch
            value={row.shared}
            disabled={connectorBusy !== null}
            onValueChange={(next) => {
              setScopeError(null);
              setScopeNotice(null);
              setShareAll(null);
              if (next) {
                setPendingUnshare(null);
                setPendingShare(row.scope); // the confirm card drives the real change
              } else {
                setPendingShare(null);
                setPendingUnshare(row.scope);
              }
            }}
            accessibilityLabel={row.shared ? `Unshare ${row.scope}` : `Share ${row.scope}`}
          />
        </View>
      ))}

      {pendingShare ? (
        <View style={styles.confirmCard}>
          <Text style={styles.confirmTitle}>Share "{pendingShare}"?</Text>
          <Text style={styles.confirmBody}>
            The {pendingCount} {pendingCount === 1 ? 'memory' : 'memories'} in "{pendingShare}"
            will be copied off this phone to NorthKeep's connector server, so the AI apps you pair
            can read them.
          </Text>
          <Text style={styles.confirmBody}>
            The connector stores shared memories encrypted and decrypts them briefly to answer each
            request from your AI apps, so it can read them while it does. Scope names, memory counts, and sizes are visible to the server as
            metadata.
          </Text>
          <Text style={styles.confirmBody}>
            Every scope you have not shared stays private, except a new project an AI app
            creates, which is marked Shared when it arrives. Unsharing deletes the server copies;
            your vault keeps everything.
          </Text>
          <Text style={styles.confirmBody}>
            Sharing applies to this scope on every device that syncs this vault, including your
            Mac, and so does unsharing.
          </Text>
          <Button
            title="Share this scope"
            onPress={() => onConfirmShare(pendingShare)}
            busy={connectorBusy === 'share'}
            disabled={connectorBusy !== null}
            style={styles.stackedButton}
          />
          <Button
            title="Cancel"
            kind="secondary"
            onPress={() => setPendingShare(null)}
            disabled={connectorBusy !== null}
            style={styles.stackedButton}
          />
        </View>
      ) : null}

      {pendingUnshare ? (
        <View style={styles.confirmCard}>
          <Text style={styles.confirmTitle}>Unshare "{pendingUnshare}"?</Text>
          <Text style={styles.confirmBody}>
            This removes the server copies of these memories, so your paired AI apps can no longer
            read them. Your vault keeps everything.
          </Text>
          <Button
            title="Unshare"
            onPress={() => onConfirmUnshare(pendingUnshare)}
            busy={connectorBusy === 'unshare'}
            disabled={connectorBusy !== null}
            style={styles.stackedButton}
          />
          <Button
            title="Cancel"
            kind="secondary"
            onPress={() => setPendingUnshare(null)}
            disabled={connectorBusy !== null}
            style={styles.stackedButton}
          />
        </View>
      ) : null}

      {scopeError ? <ErrorNote message={scopeError.message} /> : null}
      {sendAgain ? (
        <Button
          title="Send again"
          onPress={() => share(() => [])}
          busy={connectorBusy === 'share'}
          disabled={connectorBusy !== null}
          style={styles.stackedButton}
        />
      ) : null}
      {scopeNotice ? <Text style={styles.notice}>{scopeNotice}</Text> : null}

      <FieldLabel>Sync app-written memories</FieldLabel>
      <Text style={styles.footnote}>
        Bring memories you created inside your AI apps into this vault. This phone adds new
        memories and new projects only. Replacements and deletions wait for your Mac, which also
        keeps the connector's copy up to date. Once this phone is paired it also brings in a new
        project an AI app created: that project is marked Shared, and later edits to it are pushed
        from your Mac.
      </Text>
      {!paired ? (
        <Text style={styles.footnote}>
          This phone has no pairing on record. If you paired it before version 0.22.0, pair again
          (Sharing, then Pair an AI app) so it can receive projects an AI app creates.
        </Text>
      ) : null}
      <Button
        title="Sync app-written memories"
        kind="secondary"
        onPress={onSyncNow}
        busy={connectorBusy === 'sync'}
        disabled={connectorBusy !== null || !canSyncNow({ sharedCount: sharedScopes.length, paired })}
        style={styles.stackedButton}
      />
      {syncError ? <ErrorNote message={syncError.message} /> : null}
      {syncResult ? <Text style={styles.notice}>{syncResult}</Text> : null}
    </ScrollView>
  );
}

/** The Share all list (ADR 0111): unticked to start, and only the ticked names are shared. */
function ShareAllCard(props: {
  list: ShareableScopes;
  ticked: ReadonlySet<string>;
  busy: boolean;
  onTick: (scope: string) => void;
  onSelectAll: () => void;
  onShare: () => void;
  onCancel: () => void;
}) {
  const { list, ticked, busy } = props;
  const total = shareAllTotals(list, ticked);
  return (
    <View style={styles.confirmCard}>
      <Text style={styles.confirmTitle}>Share all</Text>
      <Text style={styles.confirmBody}>
        Tick the scopes your AI apps may read in full. Nothing is shared until you tap Share.
      </Text>
      <Button
        title="Select all"
        kind="secondary"
        onPress={props.onSelectAll}
        disabled={busy || selectAllScopes(list).length === 0}
      />
      <View style={styles.tickList}>
        {list.scopes.map((s) => {
          const on = ticked.has(s.scope);
          const why =
            s.blocked === 'too_large' ? '. One is too large to share. Shorten it first.'
            : s.blocked === 'name' ? '. This name cannot be shared.'
            : s.turned_off_before ? '. Sharing was turned off before, so Select all skips it.'
            : '';
          const count = `${s.count} ${s.count === 1 ? 'memory' : 'memories'}${why}`;
          return (
            <Pressable
              key={s.scope}
              onPress={() => props.onTick(s.scope)}
              disabled={busy || s.blocked !== null}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: on, disabled: busy || s.blocked !== null }}
              accessibilityLabel={`${s.scope}, ${count}`}
              style={styles.tickRow}
            >
              <View style={[styles.tickBox, on && styles.tickBoxOn, s.blocked !== null && styles.tickBoxOff]}>
                <Text style={styles.tickMark}>{on ? '✓' : ''}</Text>
              </View>
              <View style={styles.scopeName}>
                <Text style={styles.scopeTitle}>{s.scope}</Text>
                <Text style={styles.scopeCount}>{count}</Text>
              </View>
            </Pressable>
          );
        })}
      </View>
      <Text style={styles.confirmBody} accessibilityLiveRegion="polite">
        {total.over
          ? 'That is more than Cloud Connect can hold (5,000 memories or 4 MB in all). Untick some scopes.'
          : total.scopes === 0
            ? 'Nothing is ticked.'
            : `${total.count} ${total.count === 1 ? 'memory' : 'memories'} will be copied off this phone.`}
      </Text>
      <Text style={styles.footnote}>
        Cloud Connect stores them encrypted and briefly decrypts them to answer your apps. It can
        always see scope names, counts, sizes and when they change. This applies on every device
        that syncs this vault. Scopes you make later start private. If a connected app saved
        something to a private project, sharing that project lets it in. Turning sharing off for a
        scope deletes it from our server.
      </Text>
      <Button
        title={total.scopes === 0 ? 'Share' : `Share ${total.scopes} ${total.scopes === 1 ? 'scope' : 'scopes'}`}
        onPress={props.onShare}
        busy={busy}
        disabled={busy || total.scopes === 0 || total.over}
        style={styles.stackedButton}
      />
      <Button title="Cancel" kind="secondary" onPress={props.onCancel} disabled={busy} style={styles.stackedButton} />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 20, paddingBottom: 48 },
  reminder: { backgroundColor: colors.warnBg, borderRadius: 8, padding: 12, marginBottom: 4 },
  reminderText: { ...type.footnote, color: colors.warnText, fontWeight: '600' },
  footnote: { ...type.footnote, color: colors.muted, marginBottom: 8 },
  notice: { ...type.footnote, color: '#4cc38a', marginVertical: 8 },
  scopeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    backgroundColor: colors.card,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
    marginBottom: 8,
  },
  scopeName: { flexShrink: 1 },
  scopeTitle: { ...type.body, color: colors.text, fontWeight: '600' },
  scopeCount: { ...type.caption, color: colors.muted, fontWeight: '400', marginTop: 2 },
  confirmCard: {
    backgroundColor: colors.card,
    borderColor: colors.warnText,
    borderWidth: 1,
    borderRadius: 12,
    padding: 16,
    marginTop: 8,
    marginBottom: 8,
  },
  confirmTitle: { ...type.headline, color: colors.text, marginBottom: 8 },
  confirmBody: { ...type.subhead, color: colors.text, marginBottom: 8 },
  stackedButton: { marginTop: 12 },
  shareAllButton: { marginBottom: 12 },
  tickList: { marginVertical: 12 },
  tickRow: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 52, paddingVertical: 6 },
  tickBox: {
    width: 24,
    height: 24,
    borderRadius: 6,
    borderWidth: 2,
    borderColor: colors.muted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tickBoxOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  tickBoxOff: { opacity: 0.35 },
  tickMark: { ...type.footnote, color: colors.bg, fontWeight: '700' },
});
