import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import { BokehBackground } from './BokehBackground';
import { Glass } from './Glass';
import { useTheme } from '../theme/useTheme';
import { fontFamilies } from '../theme/tokens';
import { useAuthStore } from '../state/authStore';
import { requestSimPermission, runSimCheck } from '../lib/simBinding';
import { createSerialRunner } from '../lib/serialRunner';
import { type Decision, failMessage } from '../lib/simBindingLogic';

/**
 * FILE PURPOSE: Shows the SIM-binding screens (issue 46) on top of the app.
 * Mounted once in app/_layout.tsx, inside AppLockGate.
 *
 * When it checks: on start-up, after sign-in, every time the app comes back
 * to the front, and every hour while it stays open. DoT asks for at least
 * one check every 24 hours; checking on every return to the front costs
 * nothing (no network) and also notices a removed SIM straight away.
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

  const show = decision.kind === 'failing' && (decision.blocked || !dismissed);
  if (!show || decision.kind !== 'failing') return <>{children}</>;

  const { title, body } = failMessage(decision.reason);
  const until = new Date(decision.graceEndsAt).toLocaleDateString(undefined, { day: 'numeric', month: 'long' });
  const note = decision.blocked
    ? 'Current is paused until this is fixed.'
    : `You can keep using Current until ${until}. After that it will pause until this is fixed.`;

  const primary =
    decision.reason === 'no_permission'
      ? { label: 'Allow', onPress: async () => { await requestSimPermission(); await check(); } }
      : { label: 'Check again', onPress: check };

  return (
    <View style={{ flex: 1 }}>
      {children}
      <View style={StyleSheet.absoluteFill}>
        <BokehBackground />
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32 }}>
          <Glass radius={22} style={{ padding: 26, alignItems: 'center', gap: 12, alignSelf: 'stretch' }}>
            <Text style={{ fontSize: 18, fontFamily: fontFamilies.heavy, color: tokens.text }}>{title}</Text>
            <Text style={{ fontSize: 13, fontFamily: fontFamilies.medium, color: tokens.text2, textAlign: 'center' }}>{body}</Text>
            <Text style={{ fontSize: 12, fontFamily: fontFamilies.medium, color: tokens.text2, textAlign: 'center' }}>{note}</Text>
            <GateButton label={primary.label} onPress={primary.onPress} color={a1} filled />
            {decision.reason === 'different_sim' && (
              <GateButton label="Sign in again with this SIM" onPress={signOut} color={tokens.text} />
            )}
            {decision.blocked && decision.reason !== 'different_sim' && (
              <GateButton label="Sign out" onPress={signOut} color={tokens.text} />
            )}
            {!decision.blocked && <GateButton label="Not now" onPress={() => setDismissed(true)} color={tokens.text2} />}
          </Glass>
        </View>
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
