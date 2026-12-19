import { Linking, PermissionsAndroid, Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import {
  type BindingRecord,
  type Decision,
  type SimSnapshot,
  SIM_BINDING_MODE,
  evaluate,
  fingerprintSource,
  nextRecord,
  parseRecord,
} from './simBindingLogic';

/**
 * FILE PURPOSE: The device side of SIM binding (issue 46). It asks the
 * native module what SIMs are in the phone, turns each into a hash,
 * loads and saves this user's binding record in secure storage, and asks
 * simBindingLogic.ts what to do. All decisions are in simBindingLogic.ts;
 * this file only does the steps a phone has to do.
 *
 * Android only for now. On iPhone the native module is not linked, so the
 * snapshot says "not supported" and the logic skips the check.
 */

interface NativeSimBinding {
  getSnapshot(): SimSnapshot;
}

const native = Platform.OS === 'android' ? requireOptionalNativeModule<NativeSimBinding>('SimBinding') : null;

const UNSUPPORTED: SimSnapshot = { supported: false, permissionGranted: false, simPresent: false, subscriptions: [] };

/** One stored record per account on this phone. Secure storage (Android
 * Keystore) is used so the record cannot simply be edited to fake a match. */
function storageKey(userId: string): string {
  return `simbinding_v1_${userId}`;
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
}

/** Runs one full check and saves the result. Safe to call often: it only
 * reads local state and never touches the network. */
export async function runSimCheck(userId: string | null, now = Date.now()): Promise<Decision> {
  if (!userId || SIM_BINDING_MODE === 'off') return { kind: 'skip' };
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
