import { create } from 'zustand';
import type { Session } from '@supabase/supabase-js';
import { decode } from 'base64-arraybuffer';
import { supabase } from '../lib/supabase';
import type { UserRow } from '../types/database';
import { getOrCreateDeviceKeyPair, publishPublicKey, deleteDeviceKeyPair } from '../lib/keystore';
import { deleteLocalAccountData } from '../lib/localDb';
import { relayClient } from '../lib/relayClient';
import { registerForPushNotifications, clearPushToken } from '../lib/push';
import { normalizeUsername, usernameFormatError, isUsernameTaken } from '../lib/username';
import { clearBinding } from '../lib/simBinding';

// FILE PURPOSE: The zustand store owning the Supabase auth session +
// profile row, and the glue that wires a signed-in session into the rest
// of the app (device E2E key publishing, relay socket connect/disconnect,
// push registration). See each method's own doc comment below for details.
interface AuthState {
  session: Session | null;
  profile: UserRow | null;
  initializing: boolean;
  /** Set when the last refreshProfile() call failed (RLS, network, etc.) —
   * previously this failed completely silently, leaving profile stuck at
   * null forever with no indication anything was wrong. */
  profileError: string | null;
  /** true once auth.users exists but public.users row (fully-verified profile) doesn't yet */
  needsProfileSetup: boolean;
  initialize: () => Promise<void>;
  refreshProfile: () => Promise<void>;
  /** Generates (if needed) and publishes this device's E2E public key for
   * the current session. Called from the auth-state-change listener below,
   * but also awaited directly from the fresh-signup flow (finish-setup.tsx)
   * — see that call site for why: navigating into the app is not itself
   * gated on this finishing, so without an explicit await there, a
   * brand-new account can reach the chat list and receive/send its first
   * message before its own key has finished publishing. No-ops if there's
   * no active session. Safe to call multiple times — publishPublicKey()
   * itself already no-ops once the exact key is on record. */
  ensureDeviceKeyPublished: () => Promise<void>;
  updateProfile: (patch: Partial<Pick<UserRow, 'display_name' | 'bio' | 'status_visibility'>>) => Promise<void>;
  /** Resolves to null on success, or a user-facing error message. */
  changeUsername: (username: string) => Promise<string | null>;
  /** Uploads to Supabase Storage (never the users table directly) and saves
   * the resulting public URL on the profile. Resolves to null on success,
   * or a user-facing error message. */
  uploadAvatar: (base64: string, mime: string) => Promise<string | null>;
  signOut: () => Promise<void>;
  /** Permanently deletes the signed-in account (server data, then everything
   * on this phone) and signs out. Resolves to null on success, or a
   * user-facing error message — nothing is removed locally unless the server
   * confirmed the deletion. */
  deleteAccount: () => Promise<string | null>;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  session: null,
  profile: null,
  initializing: true,
  profileError: null,
  needsProfileSetup: false,

  // Called once at app startup: restores any existing Supabase session,
  // then subscribes to future auth-state changes (sign-in, sign-out, token
  // refresh) to keep profile, the relay connection, and push registration
  // all in sync with the current session.
  initialize: async () => {
    const { data } = await supabase.auth.getSession();
    set({ session: data.session });
    if (data.session) await get().refreshProfile();
    set({ initializing: false });

    // Every (re)connect asks for a CURRENT token — getSession() refreshes an
    // expired one — instead of reusing the token captured at login.
    relayClient.setTokenProvider(async () => (await supabase.auth.getSession()).data.session?.access_token ?? null);

    supabase.auth.onAuthStateChange(async (_event, session) => {
      set({ session });
      if (session) {
        await get().refreshProfile();
        await get().ensureDeviceKeyPublished();
        relayClient.connect(session.access_token, session.user.id);
        if (!get().needsProfileSetup) {
          registerForPushNotifications(session.user.id).catch(() => {});
        }
      } else {
        set({ profile: null, needsProfileSetup: false });
        relayClient.disconnect();
      }
    });
  },

  ensureDeviceKeyPublished: async () => {
    const session = get().session;
    if (!session) return;
    // Every caller of this method awaits it specifically to gate
    // navigation/relay-connect on it finishing (see finish-setup.tsx,
    // index.tsx, and the auth-state-change listener above) — which means
    // this must NEVER reject, or whichever await is blocking on it never
    // resolves either, permanently stranding the caller. That's exactly
    // what happened: getOrCreateDeviceKeyPair() (a local SecureStore call,
    // not a network request — invisible to any server-side log) had no
    // try/catch here, so any failure reading/writing the keychain left
    // finish-setup.tsx's unguarded `await ensureDeviceKeyPublished();
    // router.replace(...)` block permanently stuck before its
    // router.replace ever ran — a login/signup that looks fully successful
    // server-side (every Supabase call in the logs shows 200/101) but
    // never leaves the loading spinner client-side. publishPublicKey was
    // already wrapped in .catch(() => {}) below; this closes the matching
    // gap on the SecureStore side instead of just at one of its callers.
    try {
      const kp = await getOrCreateDeviceKeyPair(session.user.id);
      await publishPublicKey(session.user.id, kp.publicKey).catch((e: any) => {
        // Not fatal for login, but it means other people can't encrypt to
        // this device yet — it retries on the next auth event/app launch.
        // eslint-disable-next-line no-console
        console.error('[auth] publishPublicKey failed:', e?.message ?? e);
      });
    } catch (e: any) {
      // eslint-disable-next-line no-console
      console.error('[auth] ensureDeviceKeyPublished failed (device key unavailable this session):', e?.message ?? e);
    }
  },

  refreshProfile: async () => {
    const session = get().session;
    if (!session) return;
    const { data, error } = await supabase.from('users').select('*').eq('id', session.user.id).maybeSingle();
    if (error) {
      // eslint-disable-next-line no-console
      console.error('[auth] refreshProfile failed:', error.message);
      set({ profileError: error.message });
      return;
    }
    set({ profile: data as UserRow | null, needsProfileSetup: !data || !data.email_verified, profileError: null });
  },

  updateProfile: async (patch) => {
    const session = get().session;
    if (!session) return;
    const { error } = await supabase.from('users').update(patch).eq('id', session.user.id);
    if (!error) set((s) => ({ profile: s.profile ? { ...s.profile, ...patch } : s.profile }));
  },

  changeUsername: async (raw) => {
    const session = get().session;
    if (!session) return 'Not signed in.';
    const username = normalizeUsername(raw);
    const formatError = usernameFormatError(username);
    if (formatError) return formatError;
    if (username === get().profile?.username) return null; // no-op
    // Pre-check for a friendly error; the DB unique constraint is the real
    // guarantee, so a race between check and update still surfaces below.
    if (await isUsernameTaken(username, session.user.id)) return 'That username is taken — try another.';
    const { error } = await supabase.from('users').update({ username }).eq('id', session.user.id);
    if (error) {
      return error.code === '23505' ? 'That username is taken — try another.' : error.message;
    }
    set((s) => ({ profile: s.profile ? { ...s.profile, username } : s.profile }));
    return null;
  },

  uploadAvatar: async (base64, mime) => {
    const session = get().session;
    if (!session) return 'Not signed in.';
    const ext = mime === 'image/png' ? 'png' : 'jpg';
    // Path's first segment must match auth.uid() — enforced by the
    // avatars_owner_* storage policies (migration 0005_avatar_url.sql).
    // A fresh filename per upload (not a fixed "avatar.jpg") sidesteps
    // stale-CDN-cache issues where a same-named replacement wouldn't
    // visibly update for other users for a while.
    const path = `${session.user.id}/${Date.now()}.${ext}`;
    const { error: uploadError } = await supabase.storage.from('avatars').upload(path, decode(base64), {
      contentType: mime,
      upsert: false,
    });
    if (uploadError) return uploadError.message;

    const { data: publicUrlData } = supabase.storage.from('avatars').getPublicUrl(path);
    const avatarUrl = publicUrlData.publicUrl;

    const previousUrl = get().profile?.avatar_url ?? null;
    const { error: updateError } = await supabase.from('users').update({ avatar_url: avatarUrl }).eq('id', session.user.id);
    if (updateError) return updateError.message;
    set((s) => ({ profile: s.profile ? { ...s.profile, avatar_url: avatarUrl } : s.profile }));

    // Best-effort cleanup of the previous photo — not required for
    // correctness (the profile row already points at the new one) and must
    // never fail the upload the user is actually waiting on.
    if (previousUrl) {
      const prevPath = previousUrl.split('/avatars/')[1];
      if (prevPath) supabase.storage.from('avatars').remove([prevPath]).catch(() => {});
    }
    return null;
  },

  // Ends the Supabase session and disconnects the relay socket. Local
  // on-device data (chat history in localDb.ts, secure-store keys) is
  // deliberately left untouched — signing out doesn't erase history.
  signOut: async () => {
    // Before the session goes away: stop this account's pushes from reaching
    // this device (see clearPushToken). Needs the still-valid session.
    const userId = get().session?.user.id;
    if (userId) await clearPushToken(userId);
    // SIM binding (issue 46): forget this account's bound SIM on this phone.
    // Signing in again needs the password, and that sign-in binds whatever
    // SIM is in the phone then. This is the only way to move to a new SIM.
    if (userId) await clearBinding(userId);
    relayClient.disconnect();
    await supabase.auth.signOut();
    // Setting session to null also fires every store's auth subscription
    // (chat, contacts, groups, presence, sessions, call log), which is what
    // clears the previous account's in-memory data — see chatStore.wire().
    set({ session: null, profile: null, needsProfileSetup: false });
  },

  deleteAccount: async () => {
    const session = get().session;
    if (!session) return 'You are not signed in.';
    const wsUrl = process.env.EXPO_PUBLIC_RELAY_WS_URL;
    if (!wsUrl) return 'Account deletion is unavailable right now. Please try again later.';
    const userId = session.user.id;
    // Use a CURRENT token (the stored one may be about to expire).
    const fresh = (await supabase.auth.getSession()).data.session?.access_token ?? session.access_token;
    // Stop this phone's pushes while the session is still valid; harmless if
    // it fails (the server removes the account's tokens anyway).
    await clearPushToken(userId);
    let res: Response;
    try {
      res = await fetch(wsUrl.replace(/^ws/, 'http').replace(/\/$/, '') + '/account/delete', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fresh}` },
      });
    } catch {
      return 'Could not reach the server. Check your connection and try again.';
    }
    if (!res.ok) {
      const body: any = await res.json().catch(() => null);
      return body?.error ? `${body.error}. Please try again.` : 'Could not delete your account. Please try again.';
    }
    // The server confirmed: now remove everything this account left on the phone.
    relayClient.disconnect();
    await deleteLocalAccountData(userId);
    await deleteDeviceKeyPair(userId);
    await clearBinding(userId);
    // The user no longer exists server-side, so only end the LOCAL session.
    await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
    set({ session: null, profile: null, needsProfileSetup: false });
    return null;
  },
}));
