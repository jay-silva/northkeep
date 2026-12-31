import React, { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AccessibilityInfo, Keyboard, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Clipboard from 'expo-clipboard';
import { useHeaderHeight } from 'expo-router/react-navigation';
import { Ionicons } from '@expo/vector-icons';
import { memoryDelete } from './lib/delayed-delete';
import { pendingDeleteStore } from './lib/pending-delete-store';
import { onToast, showToast } from './lib/toast';
import { MAX_SCALE_DENSE } from './lib/type-scale';
import type { VaultSession } from './lib/vault-session';
import { Button, SyncPill, colors, type, weight } from './ui';

/** Quiet while syncing works. A failure or a replaced copy always shows. */
export function SyncNotice({ state }: { state: VaultSession['syncState'] }) {
  if (state.status !== 'error' && state.status !== 'conflict-recovered') return null;
  return <SyncPill status={state.status} detail={state.detail} errorKind={state.errorKind} />;
}

export function Tag({ text, warn }: { text: string; warn?: boolean }) {
  return (
    <View style={[styles.tag, warn && styles.tagWarn]}>
      <Text style={[styles.tagText, warn && styles.tagTextWarn]} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
        {text}
      </Text>
    </View>
  );
}

export function LineRow({
  title,
  note,
  warning,
  tags = [],
  onPress,
  danger,
  picked,
}: {
  title: string;
  note?: string | null;
  warning?: string | null;
  tags?: Array<{ text: string; warn?: boolean }>;
  onPress: () => void;
  danger?: boolean;
  /** Set while choosing several: the row is a checkbox and opens nothing. */
  picked?: boolean;
}) {
  // At large text sizes one line shows only a word or two.
  const large = useWindowDimensions().fontScale > 1.3;
  const spoken = [title, ...tags.map((t) => t.text), note, warning].filter(Boolean).join('. ');
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole={picked === undefined ? 'button' : 'checkbox'}
      accessibilityState={picked === undefined ? undefined : { checked: picked }}
      accessibilityLabel={spoken}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
    >
      {picked === undefined ? null : <Ionicons name={picked ? 'checkbox' : 'square-outline'} size={26} color={picked ? colors.accent : colors.muted} />}
      <View style={styles.rowText}>
        <Text style={[styles.rowTitle, danger && styles.danger]} numberOfLines={large ? 3 : note ? 2 : 1}>
          {title}
        </Text>
        {note ? (
          <Text style={styles.rowNote} numberOfLines={large ? 3 : 1}>
            {note}
          </Text>
        ) : null}
        {warning ? <Text style={styles.rowWarning}>{warning}</Text> : null}
      </View>
      {tags.map((t) => (
        <Tag key={t.text} {...t} />
      ))}
      {picked === undefined ? <Ionicons name="chevron-forward" size={16} color={colors.muted} /> : null}
    </Pressable>
  );
}

export function TextLink({ title, onPress, expanded }: { title: string; onPress: () => void; expanded?: boolean }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={expanded === undefined ? undefined : { expanded }}
      style={({ pressed }) => [styles.link, pressed && styles.pressed]}
    >
      <Text style={styles.linkText}>{title}</Text>
    </Pressable>
  );
}

/** A closed row that opens in place, so a page starts short. */
export function Expand({
  title,
  count,
  startOpen = false,
  children,
}: {
  title: string;
  count?: string | null;
  startOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(startOpen);
  return (
    <View style={styles.expand}>
      <Pressable
        onPress={() => setOpen((was) => !was)}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={count ? `${title}, ${count}` : title}
        style={({ pressed }) => [styles.expandHead, pressed && styles.pressed]}
      >
        <Text style={styles.expandTitle}>{title}</Text>
        {count ? (
          <Text style={styles.expandCount} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
            {count}
          </Text>
        ) : null}
        <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={18} color={colors.muted} />
      </Pressable>
      {open ? <View style={styles.expandBody}>{children}</View> : null}
    </View>
  );
}

export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
}: {
  tabs: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (next: T) => void;
}) {
  return (
    <View style={styles.tabs}>
      {tabs.map((tab) => {
        const selected = tab.value === value;
        return (
          <Pressable
            key={tab.value}
            onPress={() => onChange(tab.value)}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            style={[styles.tab, selected && styles.tabOn]}
          >
            <Text style={[styles.tabText, selected && styles.tabTextOn]} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
              {tab.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Opens in the page, not over it, so the app switcher's cover still hides it. */
export function Dropdown({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: ReadonlyArray<{ value: string; label: string; shared?: boolean }>;
  value: string;
  onChange: (next: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const chosen = options.find((o) => o.value === value);
  const chosenText = chosen ? `${chosen.label}${chosen.shared ? ' · Shared' : ''}` : '';
  return (
    <View style={styles.dropdown}>
      <Pressable
        onPress={() => setOpen((was) => !was)}
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${chosenText}`}
        accessibilityState={{ expanded: open }}
        style={({ pressed }) => [styles.dropHead, pressed && styles.pressed]}
      >
        <Text style={styles.dropText} numberOfLines={1}>
          {chosenText}
        </Text>
        <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={18} color={colors.muted} />
      </Pressable>
      {open ? (
        <ScrollView style={styles.dropList} nestedScrollEnabled keyboardShouldPersistTaps="handled">
          {options.map((o) => (
            <Pressable
              key={o.value}
              onPress={() => {
                setOpen(false);
                onChange(o.value);
              }}
              accessibilityRole="button"
              accessibilityState={{ selected: o.value === value }}
              style={({ pressed }) => [styles.dropOption, pressed && styles.pressed]}
            >
              <Text style={[styles.dropText, o.value === value && styles.dropChosen]} numberOfLines={1}>
                {o.label}
                {o.shared ? ' · Shared' : ''}
              </Text>
              {o.value === value ? <Ionicons name="checkmark" size={18} color={colors.accent} /> : null}
            </Pressable>
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
}

/** The lines a person must see before deciding. Never folded away. */
export function Say({ strong, children }: { strong?: string; children?: React.ReactNode }) {
  return (
    <View style={styles.say}>
      <Text style={styles.sayText}>
        {strong ? <Text style={styles.sayStrong}>{strong}</Text> : null}
        {strong && children ? ' ' : null}
        {children}
      </Text>
    </View>
  );
}

export function Step({ n, title, children }: { n: number; title: string; children?: React.ReactNode }) {
  return (
    <View style={styles.step}>
      <View style={styles.stepBadge}>
        <Text style={styles.stepNumber} maxFontSizeMultiplier={MAX_SCALE_DENSE}>
          {n}
        </Text>
      </View>
      <View style={styles.stepBody}>
        <Text style={styles.stepTitle}>{title}</Text>
        {children}
      </View>
    </View>
  );
}

export function SwitchRow({
  title,
  note,
  tag,
  value,
  disabled,
  onValueChange,
  accessibilityLabel,
}: {
  title: string;
  note?: string | null;
  tag?: string | null;
  value: boolean;
  disabled?: boolean;
  onValueChange: (next: boolean) => void;
  accessibilityLabel?: string;
}) {
  return (
    <View style={styles.row}>
      <View style={styles.rowText}>
        <Text style={styles.rowTitle}>{title}</Text>
        {note ? <Text style={styles.rowNote}>{note}</Text> : null}
      </View>
      {tag ? <Tag text={tag} warn /> : null}
      <Switch value={value} disabled={disabled} onValueChange={onValueChange} accessibilityLabel={accessibilityLabel ?? title} />
    </View>
  );
}

/** A question over the page. Not a Modal: that would sit above the app switcher's cover. */
export function Sheet({ title, children, actions }: { title: string; children: React.ReactNode; actions: React.ReactNode }) {
  const heading = useRef<Text>(null);
  useEffect(() => {
    Keyboard.dismiss();
    const later = setTimeout(() => {
      if (heading.current) AccessibilityInfo.sendAccessibilityEvent(heading.current, 'focus');
    }, 100);
    return () => clearTimeout(later);
  }, []);
  return (
    <View style={styles.veil} accessibilityViewIsModal>
      <View style={styles.sheet}>
        <ScrollView contentContainerStyle={styles.sheetBody} keyboardShouldPersistTaps="handled">
          <Text ref={heading} accessibilityRole="header" style={styles.sheetTitle}>
            {title}
          </Text>
          {children}
        </ScrollView>
        <View style={styles.sheetActions}>{actions}</View>
      </View>
    </View>
  );
}

/** Words to paste into an AI app, for work this phone cannot do itself. */
export function CopyBox({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <View style={styles.copyBox}>
      <Text style={styles.copyLead}>Paste this in your AI app</Text>
      <Text style={styles.copyText} selectable>
        {text}
      </Text>
      <Button
        title={copied ? 'Copied' : 'Copy'}
        onPress={() => {
          void Clipboard.setStringAsync(text).then(() => {
            setCopied(true);
            AccessibilityInfo.announceForAccessibility('Copied');
          });
        }}
      />
    </View>
  );
}

/** Room between the header and the footer; a tall box must never outgrow it. */
const FormRoom = createContext(Infinity);

/** A form whose buttons stay above the keyboard, and whose focused box stays in view. */
export function FormScreen({ footer, children }: { footer: React.ReactNode; children: React.ReactNode }) {
  const headerHeight = useHeaderHeight();
  // The home-bar gap tucks behind the keyboard, so the button sits close to it.
  const { bottom } = useSafeAreaInsets();
  const [room, setRoom] = useState(Infinity);
  const scroll = useRef<ScrollView>(null);
  const body = useRef<View>(null);

  // Measured each time: a remembered scroll position goes stale after a flick.
  function reveal() {
    const input = TextInput.State.currentlyFocusedInput();
    const frame = scroll.current?.getNativeScrollRef();
    if (!input || !body.current || !frame) return;
    frame.measureInWindow((_fx, frameTop, _fw, frameHeight) => {
      body.current?.measureInWindow((_bx, bodyTop) => {
        input.measureInWindow((_ix, top, _iw, height) => {
          const now = frameTop - bodyTop + FORM_PAD;
          const above = top - 12 - frameTop;
          const below = top + height + 12 - (frameTop + frameHeight);
          if (above >= 0 && below <= 0) return;
          scroll.current?.scrollTo({ y: Math.max(0, now + (above < 0 ? above : Math.min(above, below))) });
        });
      });
    });
  }
  // After the keyboard has settled: a scroll during its animation is cut short.
  useEffect(() => {
    const shown = Keyboard.addListener('keyboardDidShow', reveal);
    return () => shown.remove();
  }, []);
  useEffect(() => {
    const later = setTimeout(reveal, 320);
    return () => clearTimeout(later);
  }, [room]);

  return (
    <KeyboardAvoidingView style={styles.form} behavior={Platform.OS === 'ios' ? 'padding' : undefined} keyboardVerticalOffset={headerHeight - bottom}>
      <ScrollView
        ref={scroll}
        style={styles.formScroll}
        contentContainerStyle={styles.formContent}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        onLayout={(e) => setRoom(e.nativeEvent.layout.height)}
        onContentSizeChange={reveal}
      >
        <FormRoom.Provider value={room}>
          <View ref={body} style={styles.formBody} onFocus={() => setTimeout(reveal, 50)}>
            {children}
          </View>
        </FormRoom.Provider>
      </ScrollView>
      <View style={[styles.formFooter, { paddingBottom: 10 + bottom }]}>{footer}</View>
    </KeyboardAvoidingView>
  );
}

export function BigInput(props: React.ComponentProps<typeof TextInput>) {
  const room = useContext(FormRoom);
  const tall = Math.max(TALL_MIN, Math.min(TALL_MAX, room - 32));
  return (
    <TextInput
      placeholderTextColor={colors.muted}
      {...props}
      style={[styles.input, props.multiline && styles.inputTall, props.multiline && { maxHeight: tall }, props.style]}
    />
  );
}

const FORM_PAD = 16;
const TALL_MIN = 110;
const TALL_MAX = 320;

export function Toast() {
  const [message, setMessage] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const stop = onToast((next) => {
      if (timer.current) clearTimeout(timer.current);
      Keyboard.dismiss(); // it would cover the message
      setMessage(next);
      AccessibilityInfo.announceForAccessibility(next);
      timer.current = setTimeout(() => setMessage(null), 2200);
    });
    return () => {
      stop();
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
  if (message === null) return null;
  return (
    <View style={styles.toastWrap} pointerEvents="none">
      <View style={styles.toast}>
        <Ionicons name="checkmark-circle" size={18} color={colors.success} />
        <Text style={styles.toastText}>{message}</Text>
      </View>
    </View>
  );
}

/** Stays up on every screen until the time to undo is over. */
export function UndoDelete({ unlocked, forget }: { unlocked: boolean; forget: (ids: string[]) => Promise<void> }) {
  const latest = useRef(forget);
  latest.current = forget;
  useEffect(() => memoryDelete.setReady(unlocked), [unlocked]);
  useEffect(() => memoryDelete.resume(pendingDeleteStore, (ids) => latest.current(ids), () => showToast('Nothing was deleted. Try again.')), []);
  const count = useSyncExternalStore(memoryDelete.subscribe, memoryDelete.pending).size;
  if (count === 0 || !unlocked) return null;
  return (
    <View style={styles.toastWrap} pointerEvents="box-none">
      <View style={[styles.toast, styles.undo]}>
        <Text style={styles.toastText}>{count} deleted</Text>
        <Pressable
          onPress={() => {
            if (memoryDelete.undo()) showToast('Back where they were');
          }}
          accessibilityRole="button"
          style={({ pressed }) => [styles.undoButton, pressed && styles.pressed]}
        >
          <Text style={styles.undoText}>Undo</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  form: { flex: 1, backgroundColor: colors.bg },
  formScroll: { flex: 1 },
  formContent: { padding: FORM_PAD, paddingBottom: 24 },
  formBody: { gap: 12 },
  formFooter: { paddingHorizontal: 16, paddingVertical: 10, gap: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  pressed: { opacity: 0.7 },
  danger: { color: colors.removed },
  tag: { backgroundColor: colors.chip, borderRadius: 999, paddingHorizontal: 9, paddingVertical: 3 },
  tagWarn: { backgroundColor: colors.warnBg },
  tagText: { ...type.caption, color: colors.accent },
  tagTextWarn: { color: colors.warnText },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 56,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  rowText: { flex: 1, gap: 2 },
  rowTitle: { ...type.callout, fontWeight: weight.medium, color: colors.text },
  rowNote: { ...type.subhead, color: colors.muted },
  rowWarning: { ...type.footnote, color: colors.warnText },
  link: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start', paddingRight: 16 },
  linkText: { ...type.callout, color: colors.accent },
  expand: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  expandHead: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 54, paddingVertical: 10 },
  expandTitle: { ...type.callout, color: colors.text, flex: 1 },
  expandCount: { ...type.subhead, color: colors.muted },
  expandBody: { paddingBottom: 14 },
  tabs: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  tab: {
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  tabText: { ...type.subhead, color: colors.muted, fontWeight: weight.semibold },
  tabTextOn: { color: colors.bg },
  dropdown: { borderWidth: 1, borderColor: colors.border, borderRadius: 10, backgroundColor: colors.card, overflow: 'hidden' },
  dropHead: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 46, paddingHorizontal: 14 },
  dropText: { ...type.body, color: colors.text, flex: 1 },
  dropChosen: { color: colors.accent, fontWeight: weight.semibold },
  dropList: { maxHeight: 264, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  dropOption: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 46, paddingHorizontal: 14 },
  copyBox: { backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1, borderRadius: 14, padding: 16, gap: 12 },
  copyLead: { ...type.callout, color: colors.text },
  copyText: { ...type.body, color: colors.muted },
  input: {
    backgroundColor: colors.card,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 12,
    color: colors.text,
    padding: 14,
    ...type.callout,
    fontWeight: weight.regular,
    minHeight: 50,
  },
  inputTall: { minHeight: 110, textAlignVertical: 'top' },
  say: { backgroundColor: colors.warnBg, borderRadius: 12, padding: 14 },
  sayText: { ...type.callout, fontWeight: weight.regular, color: colors.text },
  sayStrong: { fontWeight: weight.semibold, color: colors.text },
  step: { flexDirection: 'row', gap: 12 },
  stepBadge: { width: 32, height: 32, borderRadius: 16, backgroundColor: colors.chip, alignItems: 'center', justifyContent: 'center' },
  stepNumber: { ...type.callout, fontWeight: weight.semibold, color: colors.accent },
  stepBody: { flex: 1, gap: 10, paddingTop: 4 },
  stepTitle: { ...type.headline, color: colors.text },
  veil: { ...StyleSheet.absoluteFill, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'flex-end' },
  sheet: { maxHeight: '92%', backgroundColor: colors.card, borderTopLeftRadius: 20, borderTopRightRadius: 20, borderWidth: 1, borderColor: colors.border },
  sheetBody: { padding: 20, paddingBottom: 8, gap: 12 },
  sheetTitle: { ...type.title, color: colors.text },
  sheetActions: { padding: 20, paddingTop: 12, gap: 10 },
  toastWrap: { position: 'absolute', left: 0, right: 0, bottom: 96, alignItems: 'center' },
  toast: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.chip,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 18,
    paddingVertical: 12,
  },
  toastText: { ...type.callout, color: colors.text },
  undo: { paddingVertical: 2, paddingRight: 6 },
  undoButton: { minHeight: 44, paddingHorizontal: 14, justifyContent: 'center' },
  undoText: { ...type.callout, fontWeight: weight.semibold, color: colors.accent },
});
