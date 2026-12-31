import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AppState,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type AppStateStatus,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as LocalAuthentication from 'expo-local-authentication';
import { Redirect, Stack, router, useFocusEffect } from 'expo-router';
import { formatDeviceSecretGroups } from '../src/lib/backup-flow';
import {
  SECRET_CLIPBOARD_CLEAR_MS,
  secretClearDue,
  shouldClearClipboard,
} from '../src/lib/clipboard-clear';
import { loadDeviceSecretHex } from '../src/lib/secure-store';
import { useVaultSession } from '../src/lib/vault-session';
import { Say, SwitchRow, TextLink } from '../src/simple';
import { Button, ErrorNote, colors, type, weight } from '../src/ui';

export default function BackupSecret() {
  const session = useVaultSession();
  const [onboarding, setOnboarding] = useState(session.justCreatedVault);
  const [secretHex, setSecretHex] = useState<string | null>(null);
  const [state, setState] = useState<'checking' | 'ready' | 'denied' | 'missing' | 'error'>(
    'checking',
  );
  const [noDeviceAuth, setNoDeviceAuth] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showing, setShowing] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  // The stronger words stay unless the server was asked and nothing shared opens without the password.
  const [needsPassword, setNeedsPassword] = useState(false);
  const { onlineKey } = session;
  useFocusEffect(
    useCallback(() => {
      let active = true;
      if (!onboarding) onlineKey.needsPassword().then((yes) => active && setNeedsPassword(yes), () => active && setNeedsPassword(false));
      return () => {
        active = false;
      };
    }, [onboarding, onlineKey]),
  );

  const onboardingRef = useRef(onboarding);
  onboardingRef.current = onboarding;
  const sessionRef = useRef(session);
  sessionRef.current = session;

  const copiedSecretRef = useRef<{ secret: string; at: number } | null>(null);
  const clearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearSecretFromClipboard = useCallback(async (opts?: { onlyIfDue?: boolean }) => {
    const copied = copiedSecretRef.current;
    if (!copied) return;
    if (opts?.onlyIfDue && !secretClearDue(copied.at, Date.now())) return;
    copiedSecretRef.current = null;
    if (clearTimerRef.current) {
      clearTimeout(clearTimerRef.current);
      clearTimerRef.current = null;
    }
    try {
      const current = await Clipboard.getStringAsync();
      if (shouldClearClipboard(current, copied.secret)) await Clipboard.setStringAsync('');
    } catch {
      // Best effort: a clipboard read/write failure must never crash the screen.
    }
  }, []);

  // Clipboard-clear wiring: while foregrounded the armed timer fires at the
  // deadline. Background suspends JS timers, so on EVERY background/foreground
  // transition re-check the deadline (onlyIfDue keeps the just-copied secret
  // pasteable in the password manager the user switched to). On unmount,
  // attempt the conditional clear unconditionally: leaving this screen means
  // the backup step is done.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
      if (next === 'background' || next === 'active') {
        void clearSecretFromClipboard({ onlyIfDue: true });
      }
    });
    return () => {
      sub.remove();
      if (clearTimerRef.current) clearTimeout(clearTimerRef.current);
      void clearSecretFromClipboard();
    };
  }, [clearSecretFromClipboard]);

  const reveal = useCallback(async () => {
    setState('checking');
    setNoDeviceAuth(false);
    try {
      if (!onboardingRef.current) {
        // getEnrolledLevelAsync also detects passcode-only devices
        // (SecurityLevel.SECRET); the old hasHardwareAsync + isEnrolledAsync
        // pair skipped the prompt on an iPhone with a passcode but no
        // biometrics enrolled. authenticateAsync falls back to the device
        // passcode by default, so the prompt works on those devices too.
        const level = await LocalAuthentication.getEnrolledLevelAsync();
        if (level !== LocalAuthentication.SecurityLevel.NONE) {
          const result = await LocalAuthentication.authenticateAsync({
            promptMessage: 'Show your recovery key',
          });
          if (!result.success) {
            setState('denied');
            return;
          }
        } else {
          setNoDeviceAuth(true);
        }
      }
      const hex = await loadDeviceSecretHex();
      if (!hex) {
        setState('missing');
        return;
      }
      setSecretHex(hex);
      setState('ready');
    } catch {
      setState('error');
    }
  }, []);

  useEffect(() => {
    void reveal();
  }, [reveal]);

  useEffect(() => {
    let wentBackground = false;
    const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
      if (next === 'background') {
        wentBackground = true;
        setSecretHex(null);
        setCopied(false);
        setShowing(false);
        setState('checking');
      } else if (next === 'active' && wentBackground) {
        wentBackground = false;
        const fresh = sessionRef.current.justCreatedVault;
        onboardingRef.current = fresh;
        setOnboarding(fresh);
        void reveal();
      }
    });
    return () => sub.remove();
  }, [reveal]);

  if (!onboarding) {
    if (session.status === 'locked') return <Redirect href="/unlock" />;
    if (session.status === 'unlinked') return <Redirect href="/onboarding" />;
  }

  function onCopy() {
    if (!secretHex) return;
    const secret = secretHex;
    void (async () => {
      try {
        await Clipboard.setStringAsync(secret);
      } catch {
        return;
      }
      setCopied(true);
      copiedSecretRef.current = { secret, at: Date.now() };
      if (clearTimerRef.current) clearTimeout(clearTimerRef.current);
      clearTimerRef.current = setTimeout(() => {
        clearTimerRef.current = null;
        void clearSecretFromClipboard();
      }, SECRET_CLIPBOARD_CLEAR_MS);
    })();
  }

  function finishOnboarding() {
    session.consumeJustCreatedVault();
    router.replace({ pathname: '/sync-setup', params: { from: 'onboarding' } });
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Stack.Screen options={{ headerBackVisible: !onboarding, gestureEnabled: !onboarding }} />

      <Text accessibilityRole="header" style={styles.title}>
        {onboarding ? 'Save your recovery key' : 'Recovery key'}
      </Text>
      <Text style={styles.body}>Lose this phone and you’ll need it, with your password.</Text>
      <Say strong="We don’t have a copy.">
        {needsPassword
          ? 'Someone who finds this key can delete your online copy. They still need your password to read it.'
          : 'Anyone who finds this key can read and change the folders you share, and delete your online copy. With your password, they can read everything.'}
      </Say>
      <Text style={styles.body}>
        It opens your memories but doesn’t hold them. Turn on Your devices to keep a copy too. A Mac also
        needs the file vault.nkv.
      </Text>

      {state === 'checking' ? <Text style={styles.muted}>One moment…</Text> : null}

      {state === 'denied' ? (
        <>
          <ErrorNote message="Use Face ID or your passcode to see the key." />
          <Button title="Try again" onPress={() => void reveal()} />
        </>
      ) : null}

      {state === 'error' ? (
        <>
          <ErrorNote message="Something went wrong getting your key." />
          <Button title="Try again" onPress={() => void reveal()} />
        </>
      ) : null}

      {state === 'missing' ? <ErrorNote message="This phone has no recovery key yet. Set up NorthKeep first." /> : null}

      {state === 'ready' && secretHex ? (
        <>
          {noDeviceAuth ? (
            <Text style={styles.warn}>This phone has no passcode, so anyone holding it can see this key.</Text>
          ) : null}
          <Button title="Copy" onPress={onCopy} />
          {copied ? (
            <Text style={styles.notice}>
              Copied. Paste it somewhere safe now. We clear it from this phone’s clipboard after about a minute.
            </Text>
          ) : null}
          {showing ? (
            <View style={styles.keyBox}>
              <Text style={styles.key} selectable>
                {formatDeviceSecretGroups(secretHex)}
              </Text>
            </View>
          ) : null}
          <TextLink
            title={showing ? 'Hide the key' : 'Show the key to write it down'}
            expanded={showing}
            onPress={() => setShowing((was) => !was)}
          />
          {onboarding ? (
            <>
              <SwitchRow title="I keep a copy somewhere else" value={confirmed} onValueChange={setConfirmed} />
              <Button title="Continue" onPress={finishOnboarding} disabled={!confirmed} />
            </>
          ) : null}
        </>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 20, paddingBottom: 48, gap: 16 },
  title: { ...type.title, color: colors.text },
  body: { ...type.callout, fontWeight: weight.regular, color: colors.text },
  muted: { ...type.subhead, color: colors.muted },
  warn: { ...type.subhead, color: colors.warnText },
  notice: { ...type.subhead, color: colors.success, fontWeight: weight.medium },
  keyBox: { backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1, borderRadius: 12, padding: 16 },
  key: { color: colors.text, fontSize: 18, lineHeight: 30, fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' },
});
