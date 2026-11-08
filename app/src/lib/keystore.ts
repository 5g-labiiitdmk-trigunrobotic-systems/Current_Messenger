import * as SecureStore from 'expo-secure-store';
import * as Application from 'expo-application';
import { Platform } from 'react-native';
import { generateKeyPair, encryptForKeys, type KeyPairB64, type EncryptedPayload } from './crypto';
import { supabase } from './supabase';

// FILE PURPOSE: Per-device E2E keypair lifecycle — generate/load the
// device's own secret key from secure storage, publish/fetch public keys
// via Supabase's device_keys table. See crypto.ts for the actual
// encrypt/decrypt primitives these keys feed.
const SECRET_KEY_STORE_ID = 'current_e2e_secret_key';
const LAST_SEEN_REFRESH_MS = 6 * 60 * 60 * 1000;

/**
 * Loads this device's E2E keypair for the given user, generating one on
 * first run. The private key is stored ONLY in the platform secure enclave
 * (Keychain/Keystore via expo-secure-store) and is never sent anywhere.
 * Only the public key is published to Supabase (device_keys), so the
 * server/relay can never decrypt.
 *
 * Namespaced by userId — this was previously a single fixed SecureStore
 * key shared by whichever account happened to be signed in, so two
 * different accounts signed into in sequence on the same device (e.g. two
 * test accounts created back-to-back on one phone/emulator) silently
 * reused the exact same keypair. That defeats E2E identity separation
 * between them (their messages would key-agree as if they were the same
 * person) and isn't caught by anything, since getOrCreateDeviceKeyPair()
 * happily "finds" the other account's key and returns it unchanged.
 */
// Concurrent first-run callers (auth listener, finish-setup, an incoming
// message, a send) all call getOrCreateDeviceKeyPair at nearly the same
// moment. Each used to find "no key yet", generate its OWN keypair, and the
// last write to SecureStore won — while the key already published to the
// server (and used by the other side to encrypt to us) could be the loser.
// That produced permanent "[unable to decrypt]" for everything sent to this
// device. Sharing one in-flight promise per user makes the first call do the
// work and every concurrent caller get the very same keypair.
const keyPairInFlight = new Map<string, Promise<KeyPairB64>>();

export function getOrCreateDeviceKeyPair(userId: string): Promise<KeyPairB64> {
  const inFlight = keyPairInFlight.get(userId);
  if (inFlight) return inFlight;
  const p = loadOrCreateDeviceKeyPair(userId).finally(() => keyPairInFlight.delete(userId));
  keyPairInFlight.set(userId, p);
  return p;
}

/** Account deletion: removes this account's end-to-end secret key from this phone. */
export async function deleteDeviceKeyPair(userId: string): Promise<void> {
  keyPairInFlight.delete(userId);
  await SecureStore.deleteItemAsync(`${SECRET_KEY_STORE_ID}.${userId}`).catch(() => {});
}

async function loadOrCreateDeviceKeyPair(userId: string): Promise<KeyPairB64> {
  // NOT a ':' separator — expo-secure-store validates keys against
  // /^[\w.-]+$/ (confirmed by reading its actual source,
  // node_modules/expo-secure-store/src/SecureStore.ts's isValidKey/
  // ensureValidKey) and throws "Invalid key provided to SecureStore" for
  // anything outside alphanumerics, ".", "-", "_". A colon here was the
  // actual root cause of a real, universal, 100%-reproducing regression
  // on every native build: getItemAsync/setItemAsync threw on every
  // single call, for every user, the moment this namespacing was added.
  // That's invisible in this sandbox's own web-based smoke tests (they
  // never carry a real authenticated session, so this function was never
  // actually reached with a real userId) but broke every real caller:
  // sendText/sendRich/editMessage in chatStore.ts call this directly,
  // unguarded, so every message send failed silently with zero relay
  // traffic — while login kept working because ensureDeviceKeyPublished()
  // (authStore.ts) already catches this exact failure internally, and
  // calls (callStore.ts) never touch this function at all, which is
  // exactly the working-calls-but-not-messages split that was reported.
  const storeId = `${SECRET_KEY_STORE_ID}.${userId}`;
  const existingSecret = await SecureStore.getItemAsync(storeId);
  if (existingSecret) {
    const [publicKey, secretKey] = existingSecret.split('|');
    if (publicKey && secretKey) return { publicKey, secretKey };
  }
  const kp = generateKeyPair();
  await SecureStore.setItemAsync(storeId, `${kp.publicKey}|${kp.secretKey}`, {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  });
  return kp;
}

/**
 * Called on every auth state change (app launch, foreground, token refresh —
 * not just "new device"), but getOrCreateDeviceKeyPair() returns the SAME
 * public key across all of those for a given device. Blindly inserting here
 * created a new device_keys row every single time, so "Active devices"
 * counted app launches instead of devices. Skip if this exact key is
 * already on record for this user.
 */
export async function publishPublicKey(userId: string, publicKey: string) {
  const { data: existing } = await supabase.from('device_keys').select('id, last_seen_at, is_active').eq('user_id', userId).eq('public_key', publicKey).maybeSingle();
  if (existing) {
    const row = existing as { id: string; last_seen_at?: string; is_active?: boolean };
    // Issue 44: a key this device is using must never stay retired. The weekly
    // cleanup (migration 0018) only retires keys nobody has used for 30 days,
    // but if one is retired by mistake, this turns it back on at next start.
    if (row.is_active === false) {
      await supabase.from('device_keys').update({ is_active: true, last_seen_at: new Date().toISOString() }).eq('id', row.id);
      return;
    }
    // Tell the server this key is in use NOW, so senders prefer it over stale
    // rows left by old installs. At most once every 6 hours.
    if (!row.last_seen_at || Date.now() - new Date(row.last_seen_at).getTime() > LAST_SEEN_REFRESH_MS) {
      await supabase.from('device_keys').update({ last_seen_at: new Date().toISOString() }).eq('id', row.id);
    }
    return;
  }

  const deviceLabel = Platform.OS === 'ios' ? 'iOS device' : 'Android device';
  const applicationId = Application.applicationId ?? undefined;
  // supabase-js reports failures in `{ error }` instead of throwing, so the
  // old bare `await insert(...)` silently treated a failed publish as
  // success — the other side then never got a key to encrypt to for this
  // device. One retry covers a brief network blip; anything else is thrown
  // so callers (which log it) know the key is NOT on record.
  let lastError: { message: string; code?: string } | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { error } = await supabase.from('device_keys').insert({
      user_id: userId,
      public_key: publicKey,
      device_label: applicationId ? `${deviceLabel} (${applicationId})` : deviceLabel,
      is_active: true,
    });
    // 23505 = unique(user_id, public_key): another call published it first.
    if (!error || error.code === '23505') return;
    lastError = error;
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error(`publishPublicKey failed: ${lastError?.message ?? 'unknown error'}`);
}

/**
 * Fetches a contact's current active public key for encryption. Always
 * queries fresh — this used to cache successful lookups in an in-memory
 * Map with no invalidation, which was a real, serious bug: a contact's
 * key legitimately changes (reinstall, this app's own SecureStore
 * format migrations earlier this session, a second device), and once
 * that happened, every OTHER user's already-cached copy of their old key
 * stayed wrong for the rest of that sender's app session — every message
 * to that contact would keep getting encrypted against a public key
 * nobody held the matching secret key for anymore, decrypting to
 * "[unable to decrypt]" on the receiving end, permanently, until the
 * sender's app happened to restart. Worse, fetchPublicKeyWithRetry's
 * retry loop was completely powerless against this: the cache is checked
 * BEFORE any network call, so every retry just re-read the same stale
 * cached value instead of ever re-querying Supabase — a "retry" that
 * never actually retried anything once a value was cached, regardless of
 * whether that value was still correct.
 *
 * device_keys.created_at DESC + LIMIT 1 already guarantees a fresh query
 * gets the CURRENT key even if a contact has old, never-deactivated
 * key rows sitting around, so removing the cache is not just safer, it
 * makes fetchPublicKeyWithRetry's retries meaningful for the first time
 * for this specific failure mode. The cost is one extra fast, indexed
 * Supabase SELECT per message send/decrypt — a correctness-critical path
 * for an E2E-encrypted messenger is exactly where that tradeoff belongs.
 */
export async function fetchPublicKey(userId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('device_keys')
    .select('public_key')
    .eq('user_id', userId)
    .eq('is_active', true)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  return data.public_key;
}

/**
 * Same as fetchPublicKey, but retries a few times before giving up —
 * specifically for decrypting an incoming message, where a one-shot null
 * result gets turned into a permanent "[unable to decrypt]" written to
 * local storage with no later retry. A brand-new account's key can still
 * be finishing its publishPublicKey() write (a background call, not
 * something message delivery waits on) at the exact moment the very first
 * message from/to them arrives — a transient race, not a permanent one,
 * so it deserves a transient retry instead of an immediate, permanent
 * failure. Total worst case wait here is under 2 seconds.
 */
export async function fetchPublicKeyWithRetry(userId: string, attempts = 4, delayMs = 500): Promise<string | null> {
  for (let i = 0; i < attempts; i++) {
    const key = await fetchPublicKey(userId);
    if (key) return key;
    if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return null;
}

// How many of a user's newest active keys we look at. Old rows are never
// deactivated (reinstalls, test devices), so this keeps both the lookup and
// the worst-case number of decrypt attempts bounded.
const MAX_ACTIVE_KEYS = 8;
// How many of the RECIPIENT's keys a send encrypts to (extra devices only
// matter for people signed in on a few phones, not for stale rows).
const MAX_ENCRYPT_TARGET_KEYS = 4;

/**
 * Every active public key a user has published, NEWEST FIRST (empty on error
 * or if they have none). A person can be signed in on several devices, and
 * the sender/receiver of a message can't know which one was used — so
 * callers need all of them, not just the newest.
 */
export async function fetchActivePublicKeys(userId: string, limit = MAX_ACTIVE_KEYS): Promise<string[]> {
  // Newest-SEEN first (issue 44): the key a device is really using outranks
  // stale rows left behind by reinstalls. If the last_seen_at column is not
  // there yet (migration 0017 not applied), fall back to created_at so
  // messaging never breaks.
  let res = await supabase
    .from('device_keys')
    .select('public_key')
    .eq('user_id', userId)
    .eq('is_active', true)
    .order('last_seen_at', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(limit);
  if (res.error) {
    res = await supabase
      .from('device_keys')
      .select('public_key')
      .eq('user_id', userId)
      .eq('is_active', true)
      .order('created_at', { ascending: false })
      .limit(limit);
  }
  const { data, error } = res;
  if (error || !data) return [];
  const keys = (data as { public_key: string }[]).map((r) => r.public_key);
  return keys.filter((k, i) => keys.indexOf(k) === i);
}

/**
 * True if `publicKey` is an active key published by `userId`. A message names
 * the key it was sent with, but the sender could name ANY key, so the name is
 * only used after the server confirms it belongs to that sender.
 */
export async function isActiveKeyOf(userId: string, publicKey: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('device_keys')
    .select('id')
    .eq('user_id', userId)
    .eq('public_key', publicKey)
    .eq('is_active', true)
    .maybeSingle();
  return !error && !!data;
}

/**
 * The sender keys to try for an incoming message: all their recent active
 * keys, plus (issue 44) the exact key the message names even when it is older
 * than the recent list — but only if that key really belongs to the sender.
 */
export async function resolveSenderKeys(senderId: string, namedKey?: string | null): Promise<string[]> {
  const keys = await fetchActivePublicKeysWithRetry(senderId);
  if (namedKey && !keys.includes(namedKey) && (await isActiveKeyOf(senderId, namedKey))) {
    return [namedKey, ...keys];
  }
  return keys;
}

// Same retry rationale as fetchPublicKeyWithRetry, for the full key list.
export async function fetchActivePublicKeysWithRetry(userId: string, attempts = 4, delayMs = 500): Promise<string[]> {
  for (let i = 0; i < attempts; i++) {
    const keys = await fetchActivePublicKeys(userId);
    if (keys.length > 0) return keys;
    if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return [];
}

/**
 * Encrypts `plaintext` for `userId` so that EVERY device they're signed in
 * on (up to MAX_ENCRYPT_TARGET_KEYS) can read it — see encryptForKeys in
 * crypto.ts for the payload shape. Returns null if they have no published
 * key (callers treat that as the existing 'no_key' failure).
 */
export async function encryptForUser(plaintext: string, userId: string, sender: KeyPairB64): Promise<EncryptedPayload | null> {
  const keys = await fetchActivePublicKeys(userId, MAX_ENCRYPT_TARGET_KEYS);
  if (keys.length === 0) return null;
  return encryptForKeys(plaintext, keys, sender);
}
