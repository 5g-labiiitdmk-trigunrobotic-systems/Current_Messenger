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

export type FailReason =
  | 'no_permission'
  | 'no_sim'
  | 'different_sim'
  // iPhone only (issue 47):
  | 'needs_phone' // no phone number entered yet
  | 'number_unchecked' // Apple says checks are not available for this number
  | 'no_plan'; // Apple sees no active plan for the number on this iPhone

export type Decision =
  /** Nothing to do (unsupported device, mode off, or not signed in). */
  | { kind: 'skip' }
  /** No SIM bound yet and a SIM is readable: bind this one now. */
  | { kind: 'bind'; subscription: SimSubscription; fingerprint: string }
  /** The bound SIM is in the phone. */
  | { kind: 'ok' }
  /** Something is wrong. blocked = grace period over (enforce mode only). */
  | { kind: 'failing'; reason: FailReason; failingSince: number; graceEndsAt: number; blocked: boolean }
  /** iPhone on iOS 26 or older: Apple's check does not exist there.
   * Husenbasha's decision: tell the user, never block. */
  | { kind: 'notice'; reason: 'old_ios' };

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
    case 'notice':
      return null;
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
    case 'needs_phone':
      return {
        title: 'Add your mobile number',
        body: 'Indian rules ask messaging apps to check that your SIM is in this phone. Enter the number of the SIM in this iPhone. It stays on this phone and is not sent to Current\'s servers.',
      };
    case 'number_unchecked':
      return {
        title: 'Number can\'t be checked',
        body: 'This iPhone can\'t check that number. Make sure it is the number of the SIM in this iPhone, or sign in again to enter a different number.',
      };
    case 'no_plan':
      return {
        title: 'SIM not found',
        body: 'This iPhone doesn\'t seem to have an active plan for your registered number. Put that SIM back in and make sure mobile service is on, or sign in again to use a different number.',
      };
  }
}

export function noticeMessage(): { title: string; body: string } {
  return {
    title: 'Update iOS to finish the SIM check',
    body: 'Indian rules ask messaging apps to check that your SIM is in this phone. On iPhone this needs iOS 27 or later. Update iOS when you can; you can keep using Current meanwhile.',
  };
}

// ---------------------------------------------------------------------------
// iPhone (issue 47)
//
// iOS shows apps nothing about the SIM, so there is no fingerprint. Instead,
// from iOS 27, Apple answers "is there an active cellular plan for THIS
// NUMBER on this iPhone?" once the user allows it for that number. So on
// iPhone the binding is to a phone number the user enters once:
// 1. no number yet  -> ask for it (counts as a problem, with grace)
// 2. Apple permission not given -> ask (problem, with grace)
// 3. Apple says active plan for the number -> fine (any confidence: "low"
//    only means little recent mobile activity, e.g. someone mostly on Wi-Fi)
// 4. Apple says no active plan -> problem (SIM removed or swapped)
// Same 7-day grace and pause as Android. iOS 26 and older: notice only.
// The number is kept on the phone only (Husenbasha's decision). To change
// it, the user signs in again, as on Android, so a thief cannot simply
// type in their own number.
// ---------------------------------------------------------------------------

export type IosAuth = 'authorized' | 'denied' | 'restricted' | 'not_determined' | 'unsupported';

export interface IosHint {
  available: boolean;
  highConfidence: boolean;
}

export interface IosRecord {
  v: 1;
  /** E.164, e.g. +919876543210. Kept only in this phone's secure storage. */
  phone: string | null;
  boundAt: number | null;
  lastOkAt: number | null;
  failingSince: number | null;
}

export interface IosEvaluateInput {
  mode: SimBindingMode;
  signedIn: boolean;
  planCheckSupported: boolean;
  record: IosRecord | null;
  /** Apple's permission for record.phone; null if no number yet. */
  auth: IosAuth | null;
  /** Apple's answer; null if not asked (no number or no permission). */
  hint: IosHint | null;
  now: number;
}

export function evaluateIos(input: IosEvaluateInput): Decision {
  const { mode, signedIn, planCheckSupported, record, auth, hint, now } = input;
  if (mode === 'off' || !signedIn) return { kind: 'skip' };
  if (!planCheckSupported) return { kind: 'notice', reason: 'old_ios' };

  const fail = (reason: FailReason): Decision => {
    const failingSince = record?.failingSince ?? now;
    const graceEndsAt = failingSince + GRACE_MS;
    return { kind: 'failing', reason, failingSince, graceEndsAt, blocked: mode === 'enforce' && now >= graceEndsAt };
  };

  if (!record?.phone) return fail('needs_phone');
  if (auth === 'restricted') return fail('number_unchecked');
  if (auth !== 'authorized') return fail('no_permission');
  if (!hint) return fail('no_permission');
  return hint.available ? { kind: 'ok' } : fail('no_plan');
}

export function nextIosRecord(record: IosRecord | null, decision: Decision, now: number): IosRecord | null {
  const base: IosRecord = record ?? { v: 1, phone: null, boundAt: null, lastOkAt: null, failingSince: null };
  switch (decision.kind) {
    case 'ok':
      return { ...base, boundAt: base.boundAt ?? now, lastOkAt: now, failingSince: null };
    case 'failing':
      return { ...base, failingSince: decision.failingSince };
    default:
      return null;
  }
}

export function parseIosRecord(raw: string | null): IosRecord | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw);
    if (r && r.v === 1 && (typeof r.phone === 'string' || r.phone === null)) {
      const num = (x: unknown) => (typeof x === 'number' ? x : null);
      return {
        v: 1,
        phone: typeof r.phone === 'string' && isE164(r.phone) ? r.phone : null,
        boundAt: num(r.boundAt),
        lastOkAt: num(r.lastOkAt),
        failingSince: num(r.failingSince),
      };
    }
  } catch {
    // fall through
  }
  return null;
}

export function isE164(s: string): boolean {
  return /^\+[1-9]\d{7,14}$/.test(s);
}

/** Turns what the user typed into E.164, which Apple requires. Most users
 * are in India, so a plain 10-digit number gets +91. Spaces, dashes and
 * brackets are ignored; a leading 0 or 91 before 10 digits is accepted.
 * Returns null if it cannot be a valid number. */
export function normalizePhone(input: string): string | null {
  const trimmed = input.trim();
  const plus = trimmed.startsWith('+');
  const digits = trimmed.replace(/[^\d]/g, '');
  let e164: string;
  if (plus) e164 = `+${digits}`;
  else if (digits.length === 10) e164 = `+91${digits}`;
  else if (digits.length === 11 && digits.startsWith('0')) e164 = `+91${digits.slice(1)}`;
  else if (digits.length === 12 && digits.startsWith('91')) e164 = `+${digits}`;
  else return null;
  if (e164.startsWith('+91') && !/^\+91[6-9]\d{9}$/.test(e164)) return null;
  return isE164(e164) ? e164 : null;
}
