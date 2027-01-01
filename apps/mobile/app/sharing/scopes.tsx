import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Redirect, router, useFocusEffect, useLocalSearchParams, useNavigation } from 'expo-router';
import {
  applySyncOutcome,
  canSyncNow,
  isMovedAway,
  runConnectorSyncNow,
  runShareScopes,
  runUnshareScope,
  scopeRows,
  selectAllScopes,
  shareAllTotals,
  type ConnectorFailure,
  type KeyRow,
  type SharedScopeStore,
  unshareFailureText,
} from '../../src/lib/connect-flow';
import { loadConnectorPairedAt } from '../../src/lib/secure-store';
import { isShareableScopeName, type ShareableScopes, type ShareMark, type Vault } from '@northkeep/core';
import { folderLabels } from '../../src/lib/memory-view';
import { plainWords } from '../../src/lib/plain-words';
import { showToast } from '../../src/lib/toast';
import { useVaultSession } from '../../src/lib/vault-session';
import { Expand, LineRow, Sheet, SwitchRow } from '../../src/simple';
import { Button, ErrorNote, colors, type, weight } from '../../src/ui';

export default function ManageScopes() {
  const session = useVaultSession();
  const navigation = useNavigation();
  const params = useLocalSearchParams<{ share?: string; then?: string }>();

  // Sent here from the connect steps, so sharing a folder goes straight back to them.
  const connecting = params.then === 'connect';

  const [sharedScopes, setSharedScopes] = useState<string[]>([]);
  const [paired, setPaired] = useState(false);

  const [pendingShare, setPendingShare] = useState<string | null>(null);
  const [pendingUnshare, setPendingUnshare] = useState<string | null>(null);
  // ADR 0111: the Share all list as it was opened; the counts shown are the counts sent.
  const [shareAll, setShareAll] = useState<ShareableScopes | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  // ONE mutual exclusion across share / unshare / sync-now, so a share push
  // can never re-upload a scope an unshare is revoking (see the file header).
  const [connectorBusy, setConnectorBusy] = useState<'share' | 'unshare' | 'sync' | null>(null);
  const [scopeError, setScopeError] = useState<ConnectorFailure | null>(null);
  const [unsure, setUnsure] = useState(false);
  const [scopeNotice, setScopeNotice] = useState<string | null>(null);

  const [syncResult, setSyncResult] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<ConnectorFailure | null>(null);
  const [who, setWho] = useState(false);
  const [keyRow, setKeyRow] = useState<KeyRow | null>(null);

  useEffect(() => {
    void (async () => {
      const scopes = await session.connectorScopeStore.load();
      setSharedScopes(scopes);
      setPaired((await loadConnectorPairedAt()) !== null);
      const wanted = typeof params.share === 'string' ? params.share : null;
      if (wanted && !scopes.includes(wanted)) setPendingShare(wanted);
    })();
  }, []);

  // Connecting an app opens a second copy of this page, so the first must catch up on return.
  const scopeStore = session.connectorScopeStore;
  useFocusEffect(
    useCallback(() => {
      void scopeStore.load().then(setSharedScopes);
    }, [scopeStore]),
  );

  // The way back for anyone who chose Later, Not now or Leave it.
  const onlineKey = session.onlineKey;
  useFocusEffect(
    useCallback(() => {
      let active = true;
      onlineKey.page().then((page) => active && setKeyRow(page), () => {});
      return () => {
        active = false;
      };
    }, [onlineKey]),
  );

  if (session.status === 'locked') return <Redirect href="/unlock" />;
  if (session.status === 'unlinked') return <Redirect href="/onboarding" />;

  const rows = scopeRows(session.entries, sharedScopes);
  const store: SharedScopeStore = session.connectorScopeStore;
  const label = labeler([...rows.map((r) => r.scope), ...sharedScopes]);

  function share(mark: (vault: Vault) => ShareMark[]) {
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
      setShareAll(null);
      setUnsure((was) => outcome.kind === 'kept' || (was && outcome.kind === 'failed'));
      if (outcome.kind === 'failed') {
        if (!(await movedAway(outcome))) setScopeError(outcome);
        return;
      }
      setPendingShare(null);
      if (outcome.kind === 'kept') {
        setScopeError({ kind: 'failed', errorKind: 'network', message: outcome.message });
        return;
      }
      if (connecting) {
        showToast('Shared.');
        // Back may have been pressed while it sent; then there is nothing of ours to close.
        if (navigation.isFocused()) router.back();
        return;
      }
      setScopeNotice(
        outcome.scopes.length === 1 ? `${label(outcome.scopes[0]!)} is shared.`
        : outcome.scopes.length > 1 ? `${outcome.scopes.length} folders are shared.`
        : 'Sent.',
      );
    })().finally(() => setConnectorBusy(null));
  }

  async function movedAway(failure: ConnectorFailure): Promise<boolean> {
    if (!(await isMovedAway(failure, onlineKey.page))) return false;
    setPendingShare(null);
    if (navigation.isFocused()) router.push('/safer-key?page=moved');
    return true;
  }

  function onConfirmShare(scope: string) {
    share((vault) => vault.markScopesShared([scope]));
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
    setUnsure(false);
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
        setScopeNotice(`${label(outcome.scope)} is private again. We deleted our copy.`);
      } else {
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
      if (outcome.kind === 'failed' && (await movedAway(outcome))) return;
      if (outcome.kind === 'synced') void session.review.refresh().catch(() => undefined);
      await applySyncOutcome(outcome, {
        reloadShared: () => store.load(),
        setSharedScopes,
        setSyncResult,
        setSyncError,
        label,
      });
    })();
  }

  const plain = rows.filter((r) => !r.scope.startsWith('project:'));
  const projects = rows.filter((r) => r.scope.startsWith('project:'));
  const sharedProjects = projects.filter((r) => r.shared).length;
  const busy = connectorBusy !== null;

  const folderRow = (row: (typeof rows)[number]) => (
    <SwitchRow
      key={row.scope}
      title={label(row.scope)}
      tag={row.shared ? 'Shared' : null}
      value={row.shared}
      disabled={busy}
      onValueChange={(next) => {
        setScopeError(null);
        setScopeNotice(null);
        if (next) setPendingShare(row.scope);
        else setPendingUnshare(row.scope);
      }}
      accessibilityLabel={row.shared ? `${label(row.scope)}, shared. Stop sharing` : `Share ${label(row.scope)}`}
    />
  );
  const problem = (failure: ConnectorFailure) => (
    <>
      <ErrorNote message={plainWords(failure.message)} />
      {failure.errorKind === 'subscription-required' ? (
        <Button title="See the subscription" kind="secondary" onPress={() => router.push('/subscription')} />
      ) : null}
    </>
  );

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.lead}>They see only what you turn on, and any project they start.</Text>
        {keyRow ? (
          <LineRow
            title={KEY_ROWS[keyRow]}
            tags={keyRow === 'moved' || keyRow === 'unsent' ? [{ text: 'Needs you', warn: true }] : []}
            onPress={() => !busy && router.push(`/safer-key?page=${keyRow === 'old' ? 'close' : keyRow === 'unsent' ? 'empty' : keyRow}`)}
          />
        ) : null}
        {connecting ? null : <Button title="Connect an app" onPress={() => router.push('/sharing/pair')} />}
        {scopeError && !pendingShare ? problem(scopeError) : null}
        {unsure ? <Button title="Send again" onPress={() => share(() => [])} busy={connectorBusy === 'share'} disabled={busy} /> : null}
        {scopeNotice ? <Text style={styles.notice}>{scopeNotice}</Text> : null}
        <View>
          {rows.length === 0 ? <Text style={styles.muted}>No folders yet. Add a memory first.</Text> : null}
          {plain.map(folderRow)}
          {projects.length > 0 ? (
            <Expand title="Projects" count={sharedProjects > 0 ? `${sharedProjects} shared` : null}>
              {projects.map(folderRow)}
            </Expand>
          ) : null}
          {rows.some((r) => !r.shared && r.scope !== 'inbox' && isShareableScopeName(r.scope)) ? (
            <LineRow title="Share several" onPress={() => !busy && onOpenShareAll()} />
          ) : null}
          <LineRow title="Who can read shared folders?" onPress={() => setWho(true)} />
          <Expand title="Updates">
            <View style={styles.group}>
              <Text style={styles.muted}>
                Brings in what your apps saved. If an app wants to replace or delete something, NorthKeep asks you first.
              </Text>
              {!paired ? (
                <Text style={styles.muted}>To get projects your apps start, connect an app from this phone.</Text>
              ) : null}
              <Button
                title="Sync now"
                kind="secondary"
                onPress={onSyncNow}
                busy={connectorBusy === 'sync'}
                disabled={connectorBusy !== null || !canSyncNow({ sharedCount: sharedScopes.length, paired })}
              />
              {sharedScopes.length > 0 ? (
                <Button
                  title="Send again"
                  kind="secondary"
                  onPress={() => share(() => [])}
                  busy={connectorBusy === 'share'}
                  disabled={busy}
                />
              ) : null}
              {syncError ? problem(syncError) : null}
              {syncResult ? <Text style={styles.notice}>{syncResult}</Text> : null}
            </View>
          </Expand>
        </View>
      </ScrollView>

      {pendingShare ? (
        <Sheet
          title={`Share ${label(pendingShare)}?`}
          actions={
            <>
              <Button title="Share" onPress={() => onConfirmShare(pendingShare)} busy={connectorBusy === 'share'} disabled={busy} />
              <Button
                title="Keep private"
                kind="secondary"
                onPress={() => {
                  setPendingShare(null);
                  setScopeError(null);
                }}
                disabled={busy}
              />
            </>
          }
        >
          <Text style={[styles.body, styles.strong]}>Your web apps can read everything in it, now and later.</Text>
          <Text style={styles.body}>It’s copied to our server, which unlocks it briefly to answer them.</Text>
          <Text style={styles.body}>
            This applies on all your devices. Anything an app was waiting to add here comes in too.
          </Text>
          {scopeError ? problem(scopeError) : null}
        </Sheet>
      ) : null}

      {pendingUnshare ? (
        <Sheet
          title={`Stop sharing ${label(pendingUnshare)}?`}
          actions={
            <>
              <Button
                title="Stop sharing"
                kind="danger"
                onPress={() => onConfirmUnshare(pendingUnshare)}
                busy={connectorBusy === 'unshare'}
                disabled={busy}
              />
              <Button title="Keep sharing" kind="secondary" onPress={() => setPendingUnshare(null)} disabled={busy} />
            </>
          }
        >
          <Text style={styles.body}>We delete the copy on our server. Your memories stay on your devices.</Text>
          <Text style={[styles.body, styles.strong]}>Apps may keep what they already read.</Text>
          <Text style={styles.body}>This applies on all your devices.</Text>
        </Sheet>
      ) : null}

      {shareAll ? (
        <ShareSeveral
          list={shareAll}
          label={labeler([...shareAll.scopes.map((s) => s.scope), ...rows.map((r) => r.scope), ...sharedScopes])}
          ticked={ticked}
          busy={busy}
          onTick={onTick}
          onSelectAll={() => setTicked(new Set(selectAllScopes(shareAll)))}
          onShare={() => onConfirmShareAll(shareAll)}
          onCancel={() => setShareAll(null)}
        />
      ) : null}

      {who ? (
        <Sheet title="Who can read shared folders?" actions={<Button title="OK" onPress={() => setWho(false)} />}>
          <Text style={styles.body}>
            <Text style={styles.strong}>The apps you connect.</Text> They read everything in them.
          </Text>
          <Text style={styles.body}>
            <Text style={styles.strong}>Our server, for a moment.</Text> It unlocks them to answer your apps, then locks
            them again.
          </Text>
          <Text style={styles.body}>
            It always sees folder names, how many memories, how big they are, and when they change.
          </Text>
        </Sheet>
      ) : null}
    </View>
  );
}

const KEY_ROWS = {
  safer: 'Make your key safer',
  moved: 'Your online copy was moved or closed',
  unsent: 'Send my folders',
  old: 'Close the old online copy',
};

/** Named against every folder, so a private one can't pass for one already shared. */
function labeler(scopes: string[]): (scope: string) => string {
  return (scope) => folderLabels([...scopes, scope]).get(scope)!;
}

/** The Share several list (ADR 0111): unticked to start, and only the ticked names are shared. */
function ShareSeveral(props: {
  list: ShareableScopes;
  label: (scope: string) => string;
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
    <Sheet
      title="Share several folders"
      actions={
        <>
          <Text style={styles.body} accessibilityLiveRegion="polite">
            {total.over
              ? 'That is too much to share (5,000 memories or 4 MB in all). Untick some.'
              : total.scopes === 0
                ? 'Nothing is ticked.'
                : `${total.count} ${total.count === 1 ? 'memory' : 'memories'} will be copied off this phone.`}
          </Text>
          <Button
            title={total.scopes === 0 ? 'Share' : `Share ${total.scopes} ${total.scopes === 1 ? 'folder' : 'folders'}`}
            onPress={props.onShare}
            busy={busy}
            disabled={busy || total.scopes === 0 || total.over}
          />
          <Button title="Cancel" kind="secondary" onPress={props.onCancel} disabled={busy} />
        </>
      }
    >
      <Text style={[styles.body, styles.strong]}>Your web apps can read everything in the ones you tick, now and later.</Text>
      <Text style={styles.body}>They’re copied to our server, which unlocks them briefly to answer your apps.</Text>
      <Text style={styles.body}>
        This applies on all your devices. Anything an app was waiting to add comes in too.
      </Text>
      <Button
        title="Select all"
        kind="secondary"
        onPress={props.onSelectAll}
        disabled={busy || selectAllScopes(list).length === 0}
      />
      <View>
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
              accessibilityLabel={`${props.label(s.scope)}, ${count}`}
              style={styles.tickRow}
            >
              <View style={[styles.tickBox, on && styles.tickBoxOn, s.blocked !== null && styles.tickBoxOff]}>
                <Text style={styles.tickMark}>{on ? '✓' : ''}</Text>
              </View>
              <View style={styles.tickText}>
                <Text style={[styles.body, styles.strong]}>{props.label(s.scope)}</Text>
                <Text style={styles.small}>{count}</Text>
              </View>
            </Pressable>
          );
        })}
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, paddingBottom: 48, gap: 16 },
  lead: { ...type.callout, fontWeight: weight.regular, color: colors.text },
  body: { ...type.callout, fontWeight: weight.regular, color: colors.text },
  strong: { fontWeight: weight.semibold },
  muted: { ...type.subhead, color: colors.muted },
  small: { ...type.footnote, color: colors.muted },
  notice: { ...type.subhead, color: colors.success, fontWeight: weight.medium },
  group: { gap: 12 },
  tickText: { flexShrink: 1 },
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
