/**
 * FILE PURPOSE: The rules for SIM binding (issue 46), as plain functions
 * with no React Native imports, so every rule can be tested on a computer
 * without a phone. The native module (modules/sim-binding) only reports
 * which SIMs are in the phone; src/lib/simBinding.ts does the device work
 * (permission, hashing, secure storage); this file decides what that means.
 *
 * The idea in one paragraph: when the user first uses the app with SIM
 * binding on, we take a "fingerprint" of the SIM (a hash of a few SIM
 * details, mixed with the user's id) and keep it in secure storage on the
 * phone. Every time the app opens or comes back to the front, we take the
 * fingerprint again and compare. Same fingerprint: fine. No SIM, or a
 * different SIM: the user gets a grace period with warnings (the "graded"
 * approach DoT allows), and after that the app is blocked until the right
 * SIM is back or the user signs in again with their password on this SIM.
 */

/** What the native module reports about one SIM. */
export interface SimSubscription {
  subscriptionId: number;
  slotIndex: number;
  carrierId: number;
  mcc: string;
  mnc: string;
  isEmbedded: boolean;
  isDefault: boolean;
}

/** What the native module reports about the phone as a whole. */
export interface SimSnapshot {
  /** false on iPhone, tablets without a phone radio, or if the module is missing. */
  supported: boolean;
  permissionGranted: boolean;
  simPresent: boolean;
  subscriptions: SimSubscription[];
}

/** What we keep in secure storage, per user, on this phone only. */
export interface BindingRecord {
  v: 1;
  /** Hash of the bound SIM; null until a SIM has been bound. */
  fingerprint: string | null;
  boundAt: number | null;
  lastOkAt: number | null;
  /** When the current problem started; null while everything is fine.
   * The grace period is counted from here, so reopening the app does not
   * restart it. */
  failingSince: number | null;
}

/**
 * - off: never check (escape hatch, e.g. if a phone model misbehaves).
 * - warn: check and warn, but never block.
 * - enforce: warn during the grace period, then block.
 */
export type SimBindingMode = 'off' | 'warn' | 'enforce';

export const SIM_BINDING_MODE: SimBindingMode = 'enforce';

/** How long a user may keep using the app while a problem is unsolved.
 * 7 days is our choice, not a DoT number: long enough for someone who
 * swapped phones or travels to sort it out, short enough to matter. */
export const GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** DoT asks for a check at least every 24 hours. We check far more often
 * (every app open, every return to the front, and hourly while open), so
 * this constant is only used to report whether we are overdue. */
export const MAX_CHECK_GAP_MS = 24 * 60 * 60 * 1000;

export type FailReason = 'no_permission' | 'no_sim' | 'different_sim';

export type Decision =
  /** Nothing to do (unsupported device, mode off, or not signed in). */
  | { kind: 'skip' }
  /** No SIM bound yet and a SIM is readable: bind this one now. */
  | { kind: 'bind'; subscription: SimSubscription; fingerprint: string }
  /** The bound SIM is in the phone. */
  | { kind: 'ok' }
  /** Something is wrong. blocked = grace period over (enforce mode only). */
  | { kind: 'failing'; reason: FailReason; failingSince: number; graceEndsAt: number; blocked: boolean };

/**
 * The text that gets hashed for one SIM. Why each part:
 * - "v1": lets us change the recipe later without old hashes matching by
 *   accident.
 * - userId: the same SIM gives a different hash for each account, so the
 *   stored hashes cannot be compared across accounts.
 * - subscriptionId: Android's stable per-SIM id (see the Kotlin file).
 * - carrierId and MCC/MNC: the operator, so a reused id cannot match.
 * slotIndex is left out on purpose: moving a SIM between slots is fine.
 */
export function fingerprintSource(userId: string, sub: SimSubscription): string {
  return ['v1', userId, sub.subscriptionId, sub.carrierId, `${sub.mcc}-${sub.mnc}`].join('|');
}

/** Which SIM to bind on a dual-SIM phone: the one Android uses by default,
 * else the lowest slot. (When phone-number verification is added later,
 * the SIM of the verified number should be chosen instead.) */
export function pickSubscriptionToBind(subs: SimSubscription[]): SimSubscription | null {
  if (subs.length === 0) return null;
  const preferred = subs.find((s) => s.isDefault);
  if (preferred) return preferred;
  return [...subs].sort((a, b) => a.slotIndex - b.slotIndex)[0];
}

export interface EvaluateInput {
  mode: SimBindingMode;
  signedIn: boolean;
  snapshot: SimSnapshot;
  record: BindingRecord | null;
  /** Fingerprints of every SIM in the phone now, same order as snapshot.subscriptions. */
  currentFingerprints: string[];
  now: number;
}

/** The core decision. Pure: same input, same output. */
export function evaluate(input: EvaluateInput): Decision {
  const { mode, signedIn, snapshot, record, currentFingerprints, now } = input;
  if (mode === 'off' || !signedIn || !snapshot.supported) return { kind: 'skip' };

  const fail = (reason: FailReason): Decision => {
    // Keep the original start time if we were already failing, so the
    // grace period runs out on schedule no matter how often the app opens.
    const failingSince = record?.failingSince ?? now;
    const graceEndsAt = failingSince + GRACE_MS;
    return { kind: 'failing', reason, failingSince, graceEndsAt, blocked: mode === 'enforce' && now >= graceEndsAt };
  };

  // Without permission we cannot see any SIM. Whether bound or not, this
  // counts as failing: otherwise switching the permission off would be an
  // easy way around the check.
  if (!snapshot.permissionGranted) return fail('no_permission');

  const bound = record?.fingerprint ?? null;

  if (bound === null) {
    const sub = pickSubscriptionToBind(snapshot.subscriptions);
    if (!sub) return fail('no_sim');
    const index = snapshot.subscriptions.indexOf(sub);
    return { kind: 'bind', subscription: sub, fingerprint: currentFingerprints[index] };
  }

  // Dual-SIM: fine as long as the bound SIM is in either slot.
  if (currentFingerprints.includes(bound)) return { kind: 'ok' };

  return fail(snapshot.subscriptions.length === 0 ? 'no_sim' : 'different_sim');
}

/** The record to save after a decision. Returns null when nothing should
 * be written (skip). */
export function nextRecord(record: BindingRecord | null, decision: Decision, now: number): BindingRecord | null {
  const base: BindingRecord = record ?? { v: 1, fingerprint: null, boundAt: null, lastOkAt: null, failingSince: null };
  switch (decision.kind) {
    case 'skip':
      return null;
    case 'bind':
      return { v: 1, fingerprint: decision.fingerprint, boundAt: now, lastOkAt: now, failingSince: null };
    case 'ok':
      return { ...base, lastOkAt: now, failingSince: null };
    case 'failing':
      return { ...base, failingSince: decision.failingSince };
  }
}

/** Read a stored record defensively: anything unexpected counts as "no
 * record", which simply means the current SIM gets bound again. */
export function parseRecord(raw: string | null): BindingRecord | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw);
    if (r && r.v === 1 && (typeof r.fingerprint === 'string' || r.fingerprint === null)) {
      return {
        v: 1,
        fingerprint: r.fingerprint,
        boundAt: typeof r.boundAt === 'number' ? r.boundAt : null,
        lastOkAt: typeof r.lastOkAt === 'number' ? r.lastOkAt : null,
        failingSince: typeof r.failingSince === 'number' ? r.failingSince : null,
      };
    }
  } catch {
    // fall through
  }
  return null;
}

/** The words shown to the user for each problem. Kept here so the wording
 * is tested together with the rules. */
export function failMessage(reason: FailReason): { title: string; body: string } {
  switch (reason) {
    case 'no_permission':
      return {
        title: 'Allow SIM check',
        body: 'Indian rules ask messaging apps to check that your SIM is in this phone. Current only checks which SIM is inserted. It does not read your number, calls or messages, and nothing about your SIM leaves this phone.',
      };
    case 'no_sim':
      return {
        title: 'No SIM found',
        body: 'Put the SIM you use with Current back into this phone.',
      };
    case 'different_sim':
      return {
        title: 'Different SIM',
        body: 'This phone has a different SIM from the one Current was set up with. Put the original SIM back, or sign in again to use Current with this SIM.',
      };
  }
}
