import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { BokehBackground } from './BokehBackground';
import { Glass } from './Glass';
import { useTheme } from '../theme/useTheme';
import { fontFamilies } from '../theme/tokens';
import { useAuthStore } from '../state/authStore';
import { requestIosPlanPermission, requestSimPermission, runSimCheck, saveIosPhone } from '../lib/simBinding';
import { createSerialRunner } from '../lib/serialRunner';
import { type Decision, failMessage, normalizePhone, noticeMessage } from '../lib/simBindingLogic';

/**
 * FILE PURPOSE: Shows the SIM-binding screens (issue 46) on top of the app.
 * Mounted once in app/_layout.tsx, inside AppLockGate.
 *
 * When it checks: on start-up, after sign-in, every time the app comes back
 * to the front, and every hour while it stays open. DoT asks for at least
 * one check every 24 hours; checking on every return to the front costs
 * nothing (no network) and also notices a removed SIM straight away.
 *
 * iPhone (issue 47): the same screens, plus a number-entry screen (Apple's
 * check needs the user's number) and a notice for iOS 26 and older.
 *
 * What the user sees (the "graded" approach):
 * - Everything fine, iPhone, or signed out: nothing.
 * - A problem within the 7-day grace period: a screen explaining it, with
 *   "Not now" to carry on. It comes back on the next check.
 * - Grace period over: the same screen without "Not now". The app stays
 *   paused until the SIM is back, or the user signs in again with this SIM.
 *
 * The screen is drawn as an overlay rather than replacing the app, so
 * dismissing it returns the user exactly where they were.
 */
const HOURLY = 60 * 60 * 1000;

export function SimBindingGate({ children }: { children: React.ReactNode }) {
  const userId = useAuthStore((s) => s.session?.user.id ?? null);
  const signOut = useAuthStore((s) => s.signOut);
  const { tokens, a1 } = useTheme();
  const [decision, setDecision] = useState<Decision>({ kind: 'skip' });
  // "Not now" hides the warning until the next check, not for the rest of
  // the grace period, so the user keeps being reminded.
  const [dismissed, setDismissed] = useState(false);
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  // iPhone number entry (issue 47).
  const [phoneInput, setPhoneInput] = useState('');
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const userIdRef = useRef(userId);
  userIdRef.current = userId;

  // One check at a time, but a check asked for while another is running
  // is run straight after it instead of being dropped (see serialRunner.ts
  // for the cold-start bug this fixes). The runner is created once.
  const runnerRef = useRef<(() => Promise<void>) | null>(null);
  if (!runnerRef.current) {
    runnerRef.current = createSerialRunner(async () => {
      const id = userIdRef.current;
      const result = await runSimCheck(id);
      // If the account changed during the check, skip this result; the
      // change itself asked for a new check, which runs next.
      if (userIdRef.current !== id) return;
      setDecision(result);
      setDismissed(false);
    });
  }
  const check = useCallback(() => runnerRef.current!(), []);

  useEffect(() => {
    check();
  }, [userId, check]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') check();
    });
    const timer = setInterval(() => {
      if (AppState.currentState === 'active') check();
    }, HOURLY);
    return () => {
      sub.remove();
      clearInterval(timer);
    };
  }, [check]);

  // The old-iOS notice is only information, so "Not now" hides it for the
  // rest of this app session instead of until the next check.
  if (decision.kind === 'notice') {
    if (noticeDismissed) return <>{children}</>;
    const n = noticeMessage();
    return (
      <Overlay title={n.title} body={n.body}>
        {children}
        <GateButton label="OK" onPress={() => setNoticeDismissed(true)} color={a1} filled />
      </Overlay>
    );
  }

  const show = decision.kind === 'failing' && (decision.blocked || !dismissed);
  if (!show || decision.kind !== 'failing') return <>{children}</>;

  const { title, body } = failMessage(decision.reason);
  const until = new Date(decision.graceEndsAt).toLocaleDateString(undefined, { day: 'numeric', month: 'long' });
  const note = decision.blocked
    ? 'Current is paused until this is fixed.'
    : `You can keep using Current until ${until}. After that it will pause until this is fixed.`;

  const allow = async () => {
    if (Platform.OS === 'ios') {
      if (userIdRef.current) await requestIosPlanPermission(userIdRef.current);
    } else {
      await requestSimPermission();
    }
    await check();
  };

  const savePhone = async () => {
    const id = userIdRef.current;
    const phone = normalizePhone(phoneInput);
    if (!phone) {
      setPhoneError('Enter the 10-digit mobile number of the SIM in this iPhone.');
      return;
    }
    if (!id) return;
    setPhoneError(null);
    setSaving(true);
    try {
      const result = await saveIosPhone(id, phone);
      if (result === 'restricted') setPhoneError('This iPhone can\'t check that number. Is it the number of the SIM in this iPhone?');
      else if (result === 'error') setPhoneError('Couldn\'t check right now. Try again.');
      else setPhoneInput('');
    } finally {
      setSaving(false);
    }
    await check();
  };

  // "Sign in again" is how the user moves to a different SIM or number:
  // signing out clears the binding, and signing in needs the password.
  const changeLabel = Platform.OS === 'ios' ? 'Sign in again with a different number' : 'Sign in again with this SIM';
  const offersChange = decision.reason === 'different_sim' || decision.reason === 'no_plan' || decision.reason === 'number_unchecked';

  return (
    <Overlay title={title} body={body} note={note}>
      {children}
      {decision.reason === 'needs_phone' ? (
        <>
          <TextInput
            value={phoneInput}
            onChangeText={(t) => { setPhoneInput(t); setPhoneError(null); }}
            placeholder="Mobile number, e.g. 98765 43210"
            placeholderTextColor={tokens.text2}
            keyboardType="phone-pad"
            textContentType="telephoneNumber"
            autoComplete="tel"
            style={{
              alignSelf: 'stretch',
              marginTop: 4,
              paddingVertical: 12,
              paddingHorizontal: 14,
              borderRadius: 14,
              borderWidth: 1,
              borderColor: tokens.text2,
              color: tokens.text,
              fontFamily: fontFamilies.medium,
              fontSize: 15,
            }}
          />
          {phoneError && (
            <Text style={{ fontSize: 12, fontFamily: fontFamilies.medium, color: '#d9534f', textAlign: 'center' }}>{phoneError}</Text>
          )}
          <GateButton label={saving ? 'Checking…' : 'Save number'} onPress={saving ? () => {} : savePhone} color={a1} filled />
        </>
      ) : decision.reason === 'no_permission' ? (
        <GateButton label="Allow" onPress={allow} color={a1} filled />
      ) : (
        <GateButton label="Check again" onPress={check} color={a1} filled />
      )}
      {offersChange && <GateButton label={changeLabel} onPress={signOut} color={tokens.text} />}
      {decision.blocked && !offersChange && <GateButton label="Sign out" onPress={signOut} color={tokens.text} />}
      {!decision.blocked && <GateButton label="Not now" onPress={() => setDismissed(true)} color={tokens.text2} />}
    </Overlay>
  );
}

/** The card drawn over the app. The first child is the app itself; the
 * rest are the card's buttons and fields. */
function Overlay({ title, body, note, children }: { title: string; body: string; note?: string; children: React.ReactNode }) {
  const { tokens } = useTheme();
  const [app, ...controls] = React.Children.toArray(children);
  return (
    <View style={{ flex: 1 }}>
      {app}
      <View style={StyleSheet.absoluteFill}>
        <BokehBackground />
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32 }}
        >
          <Glass radius={22} style={{ padding: 26, alignItems: 'center', gap: 12, alignSelf: 'stretch' }}>
            <Text style={{ fontSize: 18, fontFamily: fontFamilies.heavy, color: tokens.text, textAlign: 'center' }}>{title}</Text>
            <Text style={{ fontSize: 13, fontFamily: fontFamilies.medium, color: tokens.text2, textAlign: 'center' }}>{body}</Text>
            {note && <Text style={{ fontSize: 12, fontFamily: fontFamilies.medium, color: tokens.text2, textAlign: 'center' }}>{note}</Text>}
            {controls}
          </Glass>
        </KeyboardAvoidingView>
      </View>
    </View>
  );
}

function GateButton({ label, onPress, color, filled }: { label: string; onPress: () => void; color: string; filled?: boolean }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="button" style={{ alignSelf: 'stretch' }}>
      <View
        style={{
          marginTop: 4,
          paddingVertical: 12,
          borderRadius: 16,
          alignItems: 'center',
          backgroundColor: filled ? color : 'transparent',
        }}
      >
        <Text style={{ color: filled ? '#fff' : color, fontFamily: fontFamilies.bold }}>{label}</Text>
      </View>
    </Pressable>
  );
}
