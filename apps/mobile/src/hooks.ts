import { useCallback, useState } from 'react';
import { Alert } from 'react-native';
import { useFocusEffect } from 'expo-router';
import type { SharedScopes } from './lib/memory-view';
import { userFacingSyncError } from './lib/sync-errors';
import { useVaultSession, type VaultSession } from './lib/vault-session';

/** Which folders web apps can read. Null until known, and null again if it cannot be read. */
export function useSharedScopes(): { shared: SharedScopes; loading: boolean } {
  const { connectorScopeStore, status, entries } = useVaultSession();
  const [state, setState] = useState<{ shared: SharedScopes; loading: boolean }>({ shared: null, loading: true });
  useFocusEffect(
    useCallback(() => {
      if (status !== 'unlocked') return;
      let active = true;
      connectorScopeStore.load().then(
        (scopes) => active && setState({ shared: new Set(scopes), loading: false }),
        () => active && setState({ shared: null, loading: false }),
      );
      return () => {
        active = false;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps -- a sync can change the marks along with the entries
    }, [connectorScopeStore, status, entries]),
  );
  return state;
}

/** Asks first when this phone holds changes no other device has. */
export async function confirmReplace(session: Pick<VaultSession, 'hasUnpushedChanges'>): Promise<boolean> {
  if (!(await session.hasUnpushedChanges())) return true;
  return new Promise<boolean>((resolve) => {
    Alert.alert(
      "Replace what's on this phone?",
      'Some changes here have not been sent yet. They will be kept in a backup.',
      [
        { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
        { text: 'Replace', style: 'destructive', onPress: () => resolve(true) },
      ],
      { onDismiss: () => resolve(false) },
    );
  });
}

export function usePullToSync(): { refreshing: boolean; error: string | null; onRefresh: () => void } {
  const session = useVaultSession();
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run() {
    setRefreshing(true);
    setError(null);
    try {
      if (!(await confirmReplace(session))) return;
      const { pulled } = await session.pullAndReload();
      if (!pulled) setError('Nothing has been sent from your other devices yet.');
    } catch (err) {
      setError(userFacingSyncError(err));
    } finally {
      setRefreshing(false);
    }
  }
  return {
    refreshing,
    // The strip at the top already shows a failed sync, so it is not said twice.
    error: error === session.syncState.detail ? null : error,
    onRefresh: () => void run(),
  };
}
