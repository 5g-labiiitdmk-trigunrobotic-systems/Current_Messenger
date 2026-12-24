import { Linking, PermissionsAndroid, Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import {
  type BindingRecord,
  type Decision,
  type IosAuth,
  type IosHint,
  type IosRecord,
  type SimSnapshot,
  SIM_BINDING_MODE,
  evaluate,
  evaluateIos,
  fingerprintSource,
  nextIosRecord,
  nextRecord,
  parseIosRecord,
  parseRecord,
} from './simBindingLogic';

/**
 * FILE PURPOSE: The device side of SIM binding (issue 46). It asks the
 * native module what SIMs are in the phone, turns each into a hash,
 * loads and saves this user's binding record in secure storage, and asks
 * simBindingLogic.ts what to do. All decisions are in simBindingLogic.ts;
 * this file only does the steps a phone has to do.
 *
 * Android: SIM fingerprint (issue 46). iPhone: Apple's plan check for the
 * user's phone number (issue 47). Each platform has its own record in
 * secure storage and its own rules in simBindingLogic.ts.
 */

interface NativeSimBindingAndroid {
  getSnapshot(): SimSnapshot;
}

interface NativeSimBindingIos {
  isPlanCheckSupported(): boolean;
  requestPlanAuthorization(phone: string): Promise<IosAuth>;
  getPlanAuthorization(phone: string): Promise<IosAuth>;
  getPlanHint(phone: string): Promise<IosHint>;
}

const native = Platform.OS === 'android' ? requireOptionalNativeModule<NativeSimBindingAndroid>('SimBinding') : null;
const nativeIos = Platform.OS === 'ios' ? requireOptionalNativeModule<NativeSimBindingIos>('SimBinding') : null;

const UNSUPPORTED: SimSnapshot = { supported: false, permissionGranted: false, simPresent: false, subscriptions: [] };

/** One stored record per account on this phone. Secure storage (Android
 * Keystore) is used so the record cannot simply be edited to fake a match. */
function storageKey(userId: string): string {
  return `simbinding_v1_${userId}`;
}

function iosStorageKey(userId: string): string {
  return `simbinding_ios_v1_${userId}`;
}

export function readSnapshot(): SimSnapshot {
  if (!native) return UNSUPPORTED;
  try {
    return native.getSnapshot();
  } catch {
    // A failing native call must never crash the app; treat it as
    // "cannot check here", the same as an unsupported phone.
    return UNSUPPORTED;
  }
}

/** SHA-256 of the fingerprint text. Only this hash is stored; the SIM
 * details themselves are never saved or sent anywhere. */
async function hashFingerprint(text: string): Promise<string> {
  return Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, text, { encoding: Crypto.CryptoEncoding.HEX });
}

export async function loadRecord(userId: string): Promise<BindingRecord | null> {
  try {
    return parseRecord(await SecureStore.getItemAsync(storageKey(userId)));
  } catch {
    return null;
  }
}

/** Removes this account's binding on this phone. Called on sign-out, so
 * the next sign-in (which needs the password) binds the SIM in the phone
 * at that time. That is how a user who really changed SIM re-binds. */
export async function clearBinding(userId: string): Promise<void> {
  await SecureStore.deleteItemAsync(storageKey(userId)).catch(() => {});
  await SecureStore.deleteItemAsync(iosStorageKey(userId)).catch(() => {});
}

/** Runs one full check and saves the result. Safe to call often: it only
 * reads local state and never touches the network. */
export async function runSimCheck(userId: string | null, now = Date.now()): Promise<Decision> {
  if (!userId || SIM_BINDING_MODE === 'off') return { kind: 'skip' };
  if (Platform.OS === 'ios') return runIosCheck(userId, now);
  const snapshot = readSnapshot();
  if (!snapshot.supported) return { kind: 'skip' };

  const record = await loadRecord(userId);
  const currentFingerprints = await Promise.all(snapshot.subscriptions.map((s) => hashFingerprint(fingerprintSource(userId, s))));
  const decision = evaluate({ mode: SIM_BINDING_MODE, signedIn: true, snapshot, record, currentFingerprints, now });

  const toSave = nextRecord(record, decision, now);
  if (toSave) {
    try {
      await SecureStore.setItemAsync(storageKey(userId), JSON.stringify(toSave));
    } catch {
      // If saving fails we still return the decision. The next check
      // simply starts again from the old record.
    }
  }
  return decision;
}

/** Asks Android for the phone-state permission. If the user earlier chose
 * "Don't ask again", Android will not show the dialog, so we open the
 * app's settings page instead. Returns true if granted. */
export async function requestSimPermission(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  const result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.READ_PHONE_STATE, {
    title: 'Allow SIM check',
    message: 'Current checks that your SIM is in this phone. It does not read your number, calls or messages.',
    buttonPositive: 'Allow',
    buttonNegative: 'Not now',
  });
  if (result === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN) {
    await Linking.openSettings().catch(() => {});
    return false;
  }
  return result === PermissionsAndroid.RESULTS.GRANTED;
}

// ---------------------------------------------------------------------------
// iPhone (issue 47)
// ---------------------------------------------------------------------------

async function loadIosRecord(userId: string): Promise<IosRecord | null> {
  try {
    return parseIosRecord(await SecureStore.getItemAsync(iosStorageKey(userId)));
  } catch {
    return null;
  }
}

async function saveIosRecord(userId: string, record: IosRecord): Promise<void> {
  try {
    await SecureStore.setItemAsync(iosStorageKey(userId), JSON.stringify(record));
  } catch {
    // Same as Android: the next check starts again from the old record.
  }
}

async function runIosCheck(userId: string, now: number): Promise<Decision> {
  // Module missing (should not happen in a real build): skip rather than
  // nag users about something they cannot fix.
  if (!nativeIos) return { kind: 'skip' };
  let supported = false;
  try {
    supported = nativeIos.isPlanCheckSupported();
  } catch {
    return { kind: 'skip' };
  }

  const record = await loadIosRecord(userId);
  let auth: IosAuth | null = null;
  let hint: IosHint | null = null;
  if (supported && record?.phone) {
    try {
      auth = await nativeIos.getPlanAuthorization(record.phone);
      if (auth === 'authorized') hint = await nativeIos.getPlanHint(record.phone);
    } catch {
      // Apple's call failed (e.g. a temporary system error). Count it as
      // "could not check": the rules treat it like missing permission, and
      // the 7-day grace absorbs a short glitch.
      auth = auth ?? 'not_determined';
      hint = null;
    }
  }

  const decision = evaluateIos({ mode: SIM_BINDING_MODE, signedIn: true, planCheckSupported: supported, record, auth, hint, now });
  const toSave = nextIosRecord(record, decision, now);
  if (toSave) await saveIosRecord(userId, toSave);
  return decision;
}

export type SavePhoneResult = 'ok' | 'denied' | 'restricted' | 'unsupported' | 'error';

/** Saves the number the user entered (already normalized to E.164) and
 * shows Apple's permission prompt for it. The number is kept only if it
 * can be checked; "restricted" means Apple cannot check it on this iPhone,
 * which usually means a typo or a number of another SIM. */
export async function saveIosPhone(userId: string, phone: string): Promise<SavePhoneResult> {
  if (!nativeIos) return 'unsupported';
  let auth: IosAuth;
  try {
    auth = await nativeIos.requestPlanAuthorization(phone);
  } catch {
    return 'error';
  }
  if (auth === 'restricted') return 'restricted';
  if (auth === 'unsupported') return 'unsupported';
  const record = (await loadIosRecord(userId)) ?? { v: 1 as const, phone: null, boundAt: null, lastOkAt: null, failingSince: null };
  // A number is entered once; changing it means signing in again (see the
  // comment in simBindingLogic.ts), so an existing number is not replaced.
  if (!record.phone) await saveIosRecord(userId, { ...record, phone });
  return auth === 'authorized' ? 'ok' : 'denied';
}

/** Shows Apple's permission prompt again for the saved number. */
export async function requestIosPlanPermission(userId: string): Promise<boolean> {
  const record = await loadIosRecord(userId);
  if (!nativeIos || !record?.phone) return false;
  try {
    return (await nativeIos.requestPlanAuthorization(record.phone)) === 'authorized';
  } catch {
    return false;
  }
}
