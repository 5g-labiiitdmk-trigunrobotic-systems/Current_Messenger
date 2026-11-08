import { create } from 'zustand';
import { relayClient } from '../lib/relayClient';
import { decryptPayload, type KeyPairB64 } from '../lib/crypto';
import { getOrCreateDeviceKeyPair, resolveSenderKeys, encryptForUser } from '../lib/keystore';
import { loadRecentThreads, loadEarlierMessages, loadMessageById, loadPinned, saveMessage, renameMessageId, setPinned, deleteThreadLocal, deleteMessageRow } from '../lib/localDb';
import type { ClientEvent, MessageKind, ServerEvent, EncryptedPayload } from '../types/relay';
import { useAuthStore } from './authStore';
import { useGroupStore } from './groupStore';
import { appAlert } from './alertStore';

// FILE PURPOSE: The core messaging store — in-memory + on-device-persisted
// message threads, sending (encrypt + relay send, with optimistic local
// state), and every relay message:*/typing/read event handler. See
// crypto.ts/keystore.ts for the E2E primitives this file drives, and
// localDb.ts for the persistence layer.
export interface ChatMessage {
  id: string; // messageId once known, else tempId while pending
  tempId: string;
  from: string;
  to?: string;
  groupId?: string;
  kind: MessageKind;
  text?: string;
  meta?: Record<string, unknown>;
  sentAt: string;
  status: 'sending' | 'sent' | 'delivered' | 'read' | 'failed';
  failReason?: string;
  replyToId?: string;
  reactions: Record<string, string>; // userId -> emoji
  edited?: boolean;
  deleted?: boolean;
}

// Namespaces a thread key by type so a 1:1 peerId and a group id can never
// collide in the `threads`/`pinned` maps below.
const loadingEarlier = new Set<string>(); // chat keys with a page load in flight

function chatKey(peerOrGroupId: string, isGroup: boolean) {
  return isGroup ? `group:${peerOrGroupId}` : `dm:${peerOrGroupId}`;
}

// Kinds whose real content is JSON-serialized and E2E-encrypted end to end,
// rather than sent as plaintext protocol `meta` (which only ever carries
// opaque routing hints like replyToId/targetMessageId, never content).
const RICH_KINDS = new Set<MessageKind>(['voice', 'media', 'location', 'sticker', 'poll', 'doodle', 'mood', 'game']);

/**
 * Pairwise E2E fan-out for group messages: encrypts `plaintext` separately
 * for every other member of the group, each with their own real,
 * individually-fetched public key — the exact same encryptMessage()
 * function 1-1 chats already use, just called once per recipient instead
 * of once per message. Replaces the old "encrypt with the sender's own
 * keypair as a placeholder" approach, which produced a ciphertext nobody
 * but the sender could ever decrypt.
 *
 * fetchPublicKey() is itself cached (see keystore.ts), so only the first
 * message to a given group actually pays for the lookups; every message
 * after that resolves from memory. Run in parallel rather than a
 * sequential loop so a group with several members doesn't serialize N
 * network round trips on that first send.
 *
 * A member whose key can't be fetched (e.g. they haven't published one
 * yet) is silently skipped — they just don't get this specific message,
 * same as how a 1-1 message to someone with no published key already
 * fails outright rather than sending anything.
 */
async function encryptForGroupMembers(groupId: string, me: string, plaintext: string, kp: KeyPairB64): Promise<Record<string, EncryptedPayload>> {
  const memberIds = useGroupStore.getState().groups[groupId]?.memberIds ?? [];
  const others = memberIds.filter((id) => id !== me);
  const encrypted = await Promise.all(others.map((id) => encryptForUser(plaintext, id, kp)));
  const payloads: Record<string, EncryptedPayload> = {};
  others.forEach((id, i) => {
    const p = encrypted[i];
    if (p) payloads[id] = p;
  });
  return payloads;
}

interface ChatState {
  threads: Record<string, ChatMessage[]>; // hydrated from + kept in sync with on-device SQLite (localDb.ts) — see hydrateFromLocal
  typing: Record<string, boolean>; // session-only, never persisted — a stale "is typing" on relaunch would be actively wrong, not just stale
  pinned: Record<string, string[]>;
  /** Per chat: older messages exist on this phone beyond what is loaded (see loadEarlier). */
  hasEarlier: Record<string, boolean>;
  /** Loads the next page of older messages for a chat into memory. */
  loadEarlier: (key: string) => Promise<void>;
  wired: boolean;
  wire: () => void;
  sendText: (targetId: string, isGroup: boolean, text: string, opts?: { replyToId?: string; kind?: MessageKind; meta?: Record<string, unknown> }) => Promise<void>;
  sendRich: (targetId: string, isGroup: boolean, kind: MessageKind, content: Record<string, unknown>, replyToId?: string) => Promise<void>;
  forwardMessage: (message: ChatMessage, toTargetId: string, toIsGroup: boolean) => Promise<void>;
  setTyping: (targetId: string, isGroup: boolean, isTyping: boolean) => void;
  markRead: (targetId: string, isGroup: boolean, messageId: string) => void;
  react: (targetId: string, isGroup: boolean, messageId: string, emoji: string) => void;
  editMessage: (targetId: string, isGroup: boolean, messageId: string, newText: string) => void;
  deleteLocal: (targetId: string, isGroup: boolean, messageId: string) => void;
  /** Removes a message that failed to send, completely (no "deleted" placeholder). */
  discardFailed: (targetId: string, isGroup: boolean, messageId: string) => void;
  /** Sends a failed message again as a new message and removes the failed one. */
  retryMessage: (targetId: string, isGroup: boolean, messageId: string) => Promise<void>;
  /** Own messages only — deletes from this device immediately, and asks
   * the other party's device (if connected right now) to delete its copy
   * too. See the doc comment above the 'delete' MessageKind in
   * server/src/protocol.ts for why this is live-only, not queued. */
  deleteForEveryone: (targetId: string, isGroup: boolean, messageId: string) => void;
  togglePin: (targetId: string, isGroup: boolean, messageId: string) => void;
  votePoll: (targetId: string, isGroup: boolean, messageId: string, optionIndex: number) => void;
  /** "Clear chat" — deletes every message in this one conversation from
   * local storage (this device only; never touches the other party's
   * copy, there being nothing server-side to clear from). */
  clearThread: (key: string) => void;
}

let hydrated = false;

/**
 * Loads this account's on-device chat history (see src/lib/localDb.ts) into
 * the in-memory store once, right when a session becomes available. Merges
 * rather than overwrites in case any live relay traffic already landed in
 * `threads` in the brief window before hydration completes — local rows are
 * only added for message ids not already present in memory.
 */
async function hydrateFromLocal(userId: string) {
  if (hydrated) return;
  hydrated = true;
  // `hydrated` is reset whenever the signed-in account changes (see wire()),
  // so this runs once PER ACCOUNT. It used to be a once-per-app-launch flag:
  // sign out of A and into B, and B's history was never loaded while A's
  // in-memory threads stayed on screen.
  // getDb() (src/lib/localDb.ts) now recovers on its own from the most
  // likely real-world failure (a SQLCipher key/file mismatch — see its own
  // doc comment), but this still has zero handling for whatever's left
  // over: a second, genuine failure after that recovery attempt, storage
  // quota errors, etc. Without this, any such failure vanished completely
  // — local history just looked permanently empty with nothing telling
  // the user why, indistinguishable from "there was never anything to
  // load" even though messages really had been sent/received before.
  try {
    // Only the newest page of each chat is loaded now (the rest on demand —
    // see loadEarlier); loading every message of every chat at launch made
    // start-up slower and used more memory the longer the app was used.
    const localPinned = await loadPinned(userId);
    const { threads: localThreads, hasMore } = await loadRecentThreads(userId, localPinned);
    // The account may have changed while the (async) load was running; never
    // put one account's history into another account's store.
    if (useAuthStore.getState().session?.user.id !== userId) return;
    // Anything still 'sending' in storage was interrupted (app closed or
    // killed before the relay answered) and can never be acknowledged now —
    // show it as failed instead of "sending" forever.
    const interrupted: { key: string; msg: ChatMessage }[] = [];
    for (const [key, list] of Object.entries(localThreads)) {
      localThreads[key] = list.map((m) => {
        if (m.status !== 'sending' || pendingSends.has(m.tempId)) return m;
        const failed = { ...m, status: 'failed' as const, failReason: 'interrupted' };
        interrupted.push({ key, msg: failed });
        return failed;
      });
    }
    interrupted.forEach(({ key, msg }) => saveMessage(userId, key, msg).catch(() => {}));
    useChatStore.setState((s) => {
      const threads: Record<string, ChatMessage[]> = { ...localThreads };
      for (const [key, list] of Object.entries(s.threads)) {
        const existingIds = new Set((threads[key] ?? []).map((m) => m.id));
        threads[key] = [...(threads[key] ?? []), ...list.filter((m) => !existingIds.has(m.id))].sort((a, b) => a.sentAt.localeCompare(b.sentAt));
      }
      return { threads, pinned: { ...localPinned, ...s.pinned }, hasEarlier: { ...hasMore } };
    });
  } catch (err: any) {
    console.error('[chatStore] failed to load local chat history:', err);
    appAlert('Local history unavailable', "Your saved messages on this device couldn't be loaded. New messages will still be sent and received normally.");
  }
}

// ---------------------------------------------------------------------------
// Delivery tracking for outgoing messages.
//
// A message is shown as 'sending' until the relay answers with message:sent or
// message:failed. Nothing used to cover the cases where no answer ever comes
// (connection dropped right after the send, the relay restarted, a slow network
// call never finished, the app was closed mid-send), so such messages sat on
// "sending" forever. Every outgoing message is now tracked: if it is still
// 'sending' when the connection is lost, or after SEND_ACK_TIMEOUT_MS, it is
// marked failed. A late genuine ack still wins: message:sent overwrites 'failed'.
// ---------------------------------------------------------------------------
const SEND_ACK_TIMEOUT_MS = 30_000;
const pendingSends = new Map<string, { timer: ReturnType<typeof setTimeout>; userId: string }>();

function trackSend(userId: string, tempId: string) {
  settleSend(tempId);
  const timer = setTimeout(() => {
    pendingSends.delete(tempId);
    failIfStillSending(userId, tempId, 'timeout');
  }, SEND_ACK_TIMEOUT_MS);
  pendingSends.set(tempId, { timer, userId });
}

function settleSend(tempId: string) {
  const entry = pendingSends.get(tempId);
  if (entry) clearTimeout(entry.timer);
  pendingSends.delete(tempId);
}

// Marks the message failed ONLY if it is still 'sending' (never downgrades a
// message that has since been acknowledged).
function failIfStillSending(userId: string, tempId: string, reason: string) {
  let updatedKey: string | null = null;
  let updatedMsg: ChatMessage | null = null;
  useChatStore.setState((s) => ({
    threads: mapThreads(s.threads, (key, list) =>
      list.map((m) => {
        if (m.tempId !== tempId || m.status !== 'sending') return m;
        updatedKey = key;
        updatedMsg = { ...m, status: 'failed' as const, failReason: reason };
        return updatedMsg;
      })
    ),
  }));
  if (updatedKey && updatedMsg) saveMessage(userId, updatedKey, updatedMsg).catch(() => {});
}

function failAllPendingSends(reason: string) {
  for (const [tempId, { timer, userId }] of [...pendingSends]) {
    clearTimeout(timer);
    pendingSends.delete(tempId);
    failIfStillSending(userId, tempId, reason);
  }
}

export const useChatStore = create<ChatState>((set, get) => ({
  threads: {},
  hasEarlier: {},
  typing: {},
  pinned: {},
  wired: false,

  // Subscribes to every relay event this store cares about (message
  // send/receive/typing/read) and starts local-history hydration. Call
  // once at app startup.
  wire: () => {
    if (get().wired) return;
    set({ wired: true });

    const existingUserId = useAuthStore.getState().session?.user.id;
    if (existingUserId) hydrateFromLocal(existingUserId);
    useAuthStore.subscribe((s, prev) => {
      const userId = s.session?.user.id ?? null;
      const prevUserId = prev.session?.user.id ?? null;
      // Token refreshes change `session` but not the account — ignore them.
      if (userId === prevUserId) return;
      // Signed out, or switched to a different account: drop everything that
      // belonged to the previous one before anything of the new account loads.
      if (prevUserId) {
        hydrated = false;
        set({ threads: {}, typing: {}, pinned: {}, hasEarlier: {} });
      }
      if (userId) hydrateFromLocal(userId);
    });

    // The relay has no queue: a message that was in flight when the connection
    // dropped is gone, and its acknowledgement will never arrive.
    relayClient.onStatus((status) => {
      if (status === 'reconnecting' || status === 'error' || status === 'idle') failAllPendingSends('connection_lost');
    });

    relayClient.on(async (event: ServerEvent) => {
      const me = useAuthStore.getState().session?.user.id;
      if (!me) return;

      if (event.type === 'message:sent') {
        settleSend(event.tempId);
        let updatedKey: string | null = null;
        let updatedMsg: ChatMessage | null = null;
        set((s) => ({
          threads: mapThreads(s.threads, (key, list) =>
            list.map((m) => {
              if (m.tempId !== event.tempId) return m;
              updatedKey = key;
              updatedMsg = { ...m, id: event.messageId, status: 'sent' as const };
              return updatedMsg;
            })
          ),
        }));
        if (updatedKey && updatedMsg) {
          renameMessageId(me, event.tempId, event.messageId)
            .then(() => saveMessage(me, updatedKey!, updatedMsg!))
            .catch(() => {});
        }
      }

      if (event.type === 'message:failed') {
        settleSend(event.tempId);
        let updatedKey: string | null = null;
        let updatedMsg: ChatMessage | null = null;
        set((s) => ({
          threads: mapThreads(s.threads, (key, list) =>
            list.map((m) => {
              if (m.tempId !== event.tempId) return m;
              updatedKey = key;
              updatedMsg = { ...m, status: 'failed' as const, failReason: event.reason };
              return updatedMsg;
            })
          ),
        }));
        if (updatedKey && updatedMsg) saveMessage(me, updatedKey, updatedMsg).catch(() => {});
      }

      if (event.type === 'message:receive') {
        // Same local-SecureStore risk as sendText/sendRich (see their
        // comments) — unguarded here would abort this whole handler
        // before the message is ever added to the thread, on top of
        // whatever specifically triggers "[unable to decrypt]" below.
        let kp: Awaited<ReturnType<typeof getOrCreateDeviceKeyPair>> | null = null;
        try {
          kp = await getOrCreateDeviceKeyPair(me);
        } catch (e: any) {
          // eslint-disable-next-line no-console
          console.error('[chatStore] getOrCreateDeviceKeyPair failed while receiving a message:', e?.message ?? e);
        }
        // Retries: a brand-new sender's publishPublicKey() write can still
        // be in flight (it's a background call, decoupled from message
        // delivery — see keystore.ts) at the exact moment their very first
        // message arrives here. A one-shot fetchPublicKey() null result
        // used to be treated as permanent, writing "[unable to decrypt]"
        // to local storage with nothing ever retrying it — see
        // fetchPublicKeyWithRetry's doc comment. Now that fetchPublicKey
        // no longer caches (see its own doc comment — the cache made
        // these retries a no-op once a stale value was already cached),
        // each attempt here is a genuine fresh query.
        // ALL of the sender's active keys, not just the newest: a sender
        // signed in on more than one device (or who reinstalled) may have
        // encrypted with an older key, and picking only "the newest" was the
        // root cause of "[unable to decrypt]" — see decryptPayload in
        // crypto.ts for the order keys are tried in.
        const senderKeys = await resolveSenderKeys(event.from, event.payload?.senderPublicKey);
        let text: string | undefined;
        let richMeta: Record<string, unknown> | undefined;
        const decrypted = senderKeys.length > 0 && kp ? decryptPayload(event.payload, senderKeys, kp) : null;

        if (event.kind === 'text' || event.kind === 'edit' || event.kind === 'reply') {
          text = decrypted ?? '[unable to decrypt]';
        } else if (RICH_KINDS.has(event.kind)) {
          // voice/media/location/sticker/poll: the actual content travels
          // inside the encrypted payload as JSON, never in plaintext meta.
          try {
            richMeta = decrypted ? JSON.parse(decrypted) : undefined;
          } catch {
            richMeta = undefined;
          }
        }

        const key = chatKey(event.groupId ?? event.from, !!event.groupId);
        const msg: ChatMessage = {
          id: event.messageId,
          tempId: event.messageId,
          from: event.from,
          to: event.groupId ? undefined : me,
          groupId: event.groupId,
          kind: event.kind,
          text,
          meta: richMeta ?? event.meta,
          sentAt: event.sentAt,
          status: 'delivered',
          replyToId: (event.meta?.replyToId as string) ?? undefined,
          reactions: {},
        };

        // Reactions, edits, deletes and poll votes change an EXISTING message.
        // Only the newest part of each chat is kept in memory (older pages load
        // on demand), so if the target is not loaded it is read from, changed
        // and saved back to the on-device database instead of being dropped.
        const targetId = event.meta?.targetMessageId as string | undefined;
        const applyToTarget = async (change: (m: ChatMessage) => ChatMessage | null) => {
          let updated: ChatMessage | null = null;
          let inMemory = false;
          set((s) => {
            const list = s.threads[key] ?? [];
            if (!list.some((m) => m.id === targetId)) return s;
            inMemory = true;
            return {
              threads: {
                ...s.threads,
                [key]: list.map((m) => {
                  if (m.id !== targetId) return m;
                  const next = change(m);
                  if (!next) return m;
                  updated = next;
                  return next;
                }),
              },
            };
          });
          if (!inMemory && targetId) {
            const stored = await loadMessageById(me, key, targetId).catch(() => null);
            const next = stored ? change(stored) : null;
            if (next) updated = next;
          }
          if (updated) saveMessage(me, key, updated).catch(() => {});
        };

        if (event.kind === 'reaction' && targetId) {
          await applyToTarget((m) => {
            const emoji = String(event.meta!.emoji ?? '');
            if (!emoji || emoji.length > 16) return null; // a reaction is one short emoji, never long text
            return { ...m, reactions: { ...m.reactions, [event.from]: emoji } };
          });
          return;
        }
        if (event.kind === 'edit' && targetId) {
          // Only the original sender may edit a message. The relay does not
          // check this, so without it anyone in the chat could rewrite the
          // other person's messages.
          await applyToTarget((m) => (m.from !== event.from ? null : { ...m, text, edited: true }));
          return;
        }
        if (event.kind === 'delete' && targetId) {
          // "Delete for everyone" — the sender's own copy was already marked
          // deleted locally at send time (see deleteForEveryone); this applies
          // the same tombstone on the recipient's side. Only the original
          // sender may do it.
          await applyToTarget((m) => (m.from !== event.from ? null : { ...m, deleted: true, text: undefined }));
          return;
        }
        if (event.kind === 'poll_vote' && targetId) {
          const optionIndex = Number(event.meta!.optionIndex);
          await applyToTarget((m) => {
            // A vote only applies to a real poll, for one of its options.
            const pollOptions = (m.meta?.options as unknown[] | undefined) ?? [];
            if (m.kind !== 'poll' || !Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= pollOptions.length) return null;
            return { ...m, meta: { ...m.meta, votes: { ...(m.meta?.votes as Record<string, number> | undefined), [event.from]: optionIndex } } };
          });
          return;
        }

        // The same message can reach us twice (the relay re-sending after a
        // reconnect, or a duplicate frame). Without this check it was shown
        // and saved twice. The test runs inside the state update so two
        // copies arriving at the same moment cannot both pass it.
        let duplicate = false;
        set((s) => {
          const current = s.threads[key] ?? [];
          if (current.some((m) => m.id === msg.id)) {
            duplicate = true;
            return s;
          }
          return { threads: { ...s.threads, [key]: [...current, msg] } };
        });
        if (!duplicate) saveMessage(me, key, msg).catch(() => {});
      }

      if (event.type === 'typing') {
        const key = chatKey(event.groupId ?? event.from, !!event.groupId);
        set((s) => ({ typing: { ...s.typing, [key]: event.isTyping } }));
      }

      if (event.type === 'read') {
        const key = chatKey(event.groupId ?? event.from, !!event.groupId);
        let updatedMsg: ChatMessage | null = null;
        set((s) => ({
          threads: {
            ...s.threads,
            [key]: (s.threads[key] ?? []).map((m) => {
              if (m.id !== event.messageId) return m;
              updatedMsg = { ...m, status: 'read' as const };
              return updatedMsg;
            }),
          },
        }));
        if (updatedMsg) saveMessage(me, key, updatedMsg).catch(() => {});
      }
    });
  },

  // Sends a plaintext (`text`/`edit`/`reply`-kind) message: adds an
  // optimistic 'sending' entry immediately, then encrypts (1:1, or
  // per-member fan-out for a group) and sends over the relay.
  sendText: async (targetId, isGroup, text, opts) => {
    const me = useAuthStore.getState().session?.user.id;
    if (!me || !text.trim()) return;
    const key = chatKey(targetId, isGroup);
    const tempId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

    const optimistic: ChatMessage = {
      id: tempId,
      tempId,
      from: me,
      to: isGroup ? undefined : targetId,
      groupId: isGroup ? targetId : undefined,
      kind: opts?.kind ?? 'text',
      text,
      sentAt: new Date().toISOString(),
      status: 'sending',
      replyToId: opts?.replyToId,
      reactions: {},
    };
    set((s) => ({ threads: { ...s.threads, [key]: [...(s.threads[key] ?? []), optimistic] } }));
    saveMessage(me, key, optimistic).catch(() => {});
    trackSend(me, tempId);

    const markFailed = (failReason: string) => {
      settleSend(tempId);
      const failed = { ...optimistic, status: 'failed' as const, failReason };
      set((s) => ({ threads: { ...s.threads, [key]: (s.threads[key] ?? []).map((m) => (m.tempId === tempId ? failed : m)) } }));
      saveMessage(me, key, failed).catch(() => {});
    };
    // relayClient.send() reports false when the connection isn't ready; the
    // message would otherwise be silently dropped and sit on "sending".
    const sendOrFail = (event: ClientEvent) => {
      if (!relayClient.send(event)) markFailed('not_connected');
    };

    // getOrCreateDeviceKeyPair is a local SecureStore call, not a network
    // request — its own failures used to be completely invisible: nothing
    // here caught them, so a throw skipped past the optimistic message
    // above straight to an unhandled promise rejection, meaning nothing
    // was ever sent to the relay AND no failed status ever appeared. The
    // optimistic message is now created before this call specifically so
    // that even a local key failure still leaves the user looking at a
    // clearly failed message instead of nothing happening at all.
    let kp: Awaited<ReturnType<typeof getOrCreateDeviceKeyPair>>;
    try {
      kp = await getOrCreateDeviceKeyPair(me);
    } catch (e: any) {
      // eslint-disable-next-line no-console
      console.error('[chatStore] getOrCreateDeviceKeyPair failed, message not sent:', e?.message ?? e);
      markFailed('local_key_error');
      return;
    }

    if (!isGroup) {
      // 1-1: encrypt to the one recipient's public key.
      const payload = await encryptForUser(text, targetId, kp);
      if (!payload) {
        markFailed('no_key');
        return;
      }
      sendOrFail({
        type: 'message:send',
        tempId,
        to: targetId,
        kind: opts?.kind ?? 'text',
        payload,
        meta: { ...opts?.meta, replyToId: opts?.replyToId },
      });
    } else {
      // Group: pairwise fan-out — one real ciphertext per member, each
      // encrypted to their own public key (see encryptForGroupMembers).
      // No more `plaintextEcho` in meta: that field was a dead leftover
      // from the very first commit — nothing on the receiving side ever
      // actually read it, so it never made group text readable for
      // anyone; it just sent the plaintext through the relay in the
      // clear for no functional benefit, on top of every recipient's own
      // decrypt attempt (against the old self-encrypted placeholder
      // payload) failing and rendering "[unable to decrypt]". This fixes
      // both problems by making the payload itself genuinely decryptable
      // per recipient.
      const payloads = await encryptForGroupMembers(targetId, me, text, kp);
      if (Object.keys(payloads).length === 0) {
        markFailed('no_key');
        return;
      }
      sendOrFail({
        type: 'message:send',
        tempId,
        groupId: targetId,
        kind: opts?.kind ?? 'text',
        payloads,
        meta: { ...opts?.meta, replyToId: opts?.replyToId },
      });
    }
  },

  // Same optimistic-then-encrypt-then-send flow as sendText, but for a rich
  // JSON-serialized payload (photo/voice/location/sticker/poll/etc.).
  sendRich: async (targetId, isGroup, kind, content, replyToId) => {
    const me = useAuthStore.getState().session?.user.id;
    if (!me) return;
    const key = chatKey(targetId, isGroup);
    const tempId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

    const optimistic: ChatMessage = {
      id: tempId,
      tempId,
      from: me,
      to: isGroup ? undefined : targetId,
      groupId: isGroup ? targetId : undefined,
      kind,
      meta: content,
      sentAt: new Date().toISOString(),
      status: 'sending',
      replyToId,
      reactions: {},
    };
    set((s) => ({ threads: { ...s.threads, [key]: [...(s.threads[key] ?? []), optimistic] } }));
    saveMessage(me, key, optimistic).catch(() => {});
    trackSend(me, tempId);

    const markFailed = (failReason: string) => {
      settleSend(tempId);
      const failed = { ...optimistic, status: 'failed' as const, failReason };
      set((s) => ({ threads: { ...s.threads, [key]: (s.threads[key] ?? []).map((m) => (m.tempId === tempId ? failed : m)) } }));
      saveMessage(me, key, failed).catch(() => {});
    };
    // relayClient.send() reports false when the connection isn't ready; the
    // message would otherwise be silently dropped and sit on "sending".
    const sendOrFail = (event: ClientEvent) => {
      if (!relayClient.send(event)) markFailed('not_connected');
    };

    // See the matching comment in sendText — a local SecureStore failure
    // here used to be an unhandled rejection with no failed status and no
    // relay traffic, affecting every rich kind (photo/voice/location/
    // sticker/poll) the same as plain text, since they all go through
    // this one function.
    let kp: Awaited<ReturnType<typeof getOrCreateDeviceKeyPair>>;
    try {
      kp = await getOrCreateDeviceKeyPair(me);
    } catch (e: any) {
      // eslint-disable-next-line no-console
      console.error('[chatStore] getOrCreateDeviceKeyPair failed, message not sent:', e?.message ?? e);
      markFailed('local_key_error');
      return;
    }

    const json = JSON.stringify(content);

    if (isGroup) {
      // Pairwise fan-out — same real per-member encryption as sendText,
      // covering rich content (photos/voice/polls/etc.) too. Previously
      // this path encrypted with the sender's own keypair as a
      // placeholder, which no other group member could ever decrypt —
      // there was no plaintext-meta fallback for rich content the way
      // sendText had for plain text, so a group photo/poll/voice message
      // would have rendered as empty/undecryptable to everyone but the
      // sender the moment any group screen gained the UI to send one.
      const payloads = await encryptForGroupMembers(targetId, me, json, kp);
      if (Object.keys(payloads).length === 0) {
        markFailed('no_key');
        return;
      }
      sendOrFail({ type: 'message:send', tempId, groupId: targetId, kind, payloads, meta: { replyToId } });
      return;
    }

    const payload = await encryptForUser(json, targetId, kp);
    if (!payload) {
      markFailed('no_key');
      return;
    }
    sendOrFail({ type: 'message:send', tempId, to: targetId, kind, payload, meta: { replyToId } });
  },

  // Re-sends an existing message's content to a different target, tagged
  // `forwarded: true` — a fresh send (its own encryption/tempId), not a
  // relay-level copy of the original.
  forwardMessage: async (message, toTargetId, toIsGroup) => {
    if (message.kind === 'text' || message.kind === 'reply') {
      if (message.text) await get().sendText(toTargetId, toIsGroup, message.text, { kind: 'text', meta: { forwarded: true } });
      return;
    }
    if (message.meta) await get().sendRich(toTargetId, toIsGroup, message.kind, { ...message.meta, forwarded: true });
  },

  // Broadcasts this device's typing state — session-only signaling, not a
  // stored message.
  setTyping: (targetId, isGroup, isTyping) => {
    relayClient.send({ type: 'typing', to: isGroup ? undefined : targetId, groupId: isGroup ? targetId : undefined, isTyping });
  },

  markRead: (targetId, isGroup, messageId) => {
    // This only ever notified the *other* party (a read receipt over the
    // wire, so THEY see a "read" tick on the message they sent) — it never
    // touched this device's own copy of the messages being read. Since
    // useConversationRows' unread count (src/data/conversations.ts) is
    // computed from `m.from !== me && m.status !== 'read'` on the LOCAL
    // threads state, nothing ever cleared it: opening and reading a chat
    // sent the receipt out, but the thread's own messages stayed at
    // whatever status they arrived with, forever, from this device's own
    // point of view. Marks every currently-unread received message in this
    // thread as read locally (not just the one messageId the wire receipt
    // references — opening a chat reads the whole thread, not just its
    // newest message) and persists each change, the same way every other
    // status mutation in this store already does.
    const me = useAuthStore.getState().session?.user.id;
    relayClient.send({ type: 'read', to: isGroup ? undefined : targetId, groupId: isGroup ? targetId : undefined, messageId });
    if (!me) return;
    const key = chatKey(targetId, isGroup);
    const changed: ChatMessage[] = [];
    set((s) => ({
      threads: {
        ...s.threads,
        [key]: (s.threads[key] ?? []).map((m) => {
          if (m.from === me || m.status === 'read') return m;
          const updated = { ...m, status: 'read' as const };
          changed.push(updated);
          return updated;
        }),
      },
    }));
    changed.forEach((m) => saveMessage(me, key, m).catch(() => {}));
  },

  // Adds/replaces this user's own reaction on a message, locally and over
  // the wire (as a 'reaction'-kind message carrying an empty payload —
  // reactions aren't E2E content, just routing metadata).
  react: (targetId, isGroup, messageId, emoji) => {
    const me = useAuthStore.getState().session?.user.id;
    if (!me) return;
    const key = chatKey(targetId, isGroup);
    let updatedMsg: ChatMessage | null = null;
    set((s) => ({
      threads: {
        ...s.threads,
        [key]: (s.threads[key] ?? []).map((m) => {
          if (m.id !== messageId) return m;
          updatedMsg = { ...m, reactions: { ...m.reactions, [me]: emoji } };
          return updatedMsg;
        }),
      },
    }));
    if (updatedMsg) saveMessage(me, key, updatedMsg).catch(() => {});
    relayClient.send({
      type: 'message:send',
      tempId: `react-${Date.now()}`,
      to: isGroup ? undefined : targetId,
      groupId: isGroup ? targetId : undefined,
      kind: 'reaction',
      payload: { nonce: '', ciphertext: '' },
      meta: { targetMessageId: messageId, emoji },
    });
  },

  // Records this user's poll vote locally and notifies the other
  // participant(s), same pattern as react() above.
  votePoll: (targetId, isGroup, messageId, optionIndex) => {
    const me = useAuthStore.getState().session?.user.id;
    if (!me) return;
    const key = chatKey(targetId, isGroup);
    let updatedMsg: ChatMessage | null = null;
    set((s) => ({
      threads: {
        ...s.threads,
        [key]: (s.threads[key] ?? []).map((m) => {
          if (m.id !== messageId) return m;
          updatedMsg = { ...m, meta: { ...m.meta, votes: { ...(m.meta?.votes as Record<string, number> | undefined), [me]: optionIndex } } };
          return updatedMsg;
        }),
      },
    }));
    if (updatedMsg) saveMessage(me, key, updatedMsg).catch(() => {});
    relayClient.send({
      type: 'message:send',
      tempId: `vote-${Date.now()}`,
      to: isGroup ? undefined : targetId,
      groupId: isGroup ? targetId : undefined,
      kind: 'poll_vote',
      payload: { nonce: '', ciphertext: '' },
      meta: { targetMessageId: messageId, optionIndex },
    });
  },

  // Edits a previously-sent own message: applies locally first (always
  // succeeds), then tries to sync the edit to the recipient — only wired
  // up for 1:1 chats currently, not group (no pairwise fan-out branch
  // below the way sendText/sendRich have).
  editMessage: (targetId, isGroup, messageId, newText) => {
    const me = useAuthStore.getState().session?.user.id;
    const key = chatKey(targetId, isGroup);
    let updatedMsg: ChatMessage | null = null;
    set((s) => ({
      threads: {
        ...s.threads,
        [key]: (s.threads[key] ?? []).map((m) => {
          if (m.id !== messageId) return m;
          updatedMsg = { ...m, text: newText, edited: true };
          return updatedMsg;
        }),
      },
    }));
    if (me && updatedMsg) saveMessage(me, key, updatedMsg).catch(() => {});
    (async () => {
      if (!me) return;
      try {
        const kp = await getOrCreateDeviceKeyPair(me);
        if (!isGroup) {
          const payload = await encryptForUser(newText, targetId, kp);
          if (!payload) return;
          relayClient.send({ type: 'message:send', tempId: `edit-${Date.now()}`, to: targetId, kind: 'edit', payload, meta: { targetMessageId: messageId } });
        }
      } catch (e: any) {
        // The local edit above already applied regardless — this only
        // syncs it to the other party over the wire, so a failure here
        // (same local SecureStore risk as sendText/sendRich) means the
        // edit silently never reaches them, not that it's lost locally.
        // eslint-disable-next-line no-console
        console.error('[chatStore] editMessage failed to sync to recipient:', e?.message ?? e);
      }
    })();
  },

  // "Delete for me" — tombstones a message on this device only, no wire
  // message sent (contrast deleteForEveryone below).
  deleteLocal: (targetId, isGroup, messageId) => {
    const me = useAuthStore.getState().session?.user.id;
    const key = chatKey(targetId, isGroup);
    let updatedMsg: ChatMessage | null = null;
    set((s) => ({
      threads: {
        ...s.threads,
        [key]: (s.threads[key] ?? []).map((m) => {
          if (m.id !== messageId) return m;
          updatedMsg = { ...m, deleted: true, text: undefined };
          return updatedMsg;
        }),
      },
    }));
    if (me && updatedMsg) saveMessage(me, key, updatedMsg).catch(() => {});
  },

  discardFailed: (targetId, isGroup, messageId) => {
    const me = useAuthStore.getState().session?.user.id;
    const key = chatKey(targetId, isGroup);
    let removed = false;
    set((s) => {
      const list = s.threads[key] ?? [];
      const target = list.find((m) => m.id === messageId);
      // Only ever removes a message of mine that is in the failed state.
      if (!target || target.status !== 'failed' || target.from !== me) return s;
      removed = true;
      return { threads: { ...s.threads, [key]: list.filter((m) => m.id !== messageId) } };
    });
    if (me && removed) deleteMessageRow(me, messageId).catch(() => {});
  },

  retryMessage: async (targetId, isGroup, messageId) => {
    const me = useAuthStore.getState().session?.user.id;
    if (!me) return;
    const key = chatKey(targetId, isGroup);
    const failed = (get().threads[key] ?? []).find((m) => m.id === messageId);
    if (!failed || failed.status !== 'failed' || failed.from !== me) return;
    get().discardFailed(targetId, isGroup, messageId);
    if (RICH_KINDS.has(failed.kind) && failed.meta) {
      await get().sendRich(targetId, isGroup, failed.kind, failed.meta as Record<string, unknown>, failed.replyToId);
    } else if (failed.text) {
      await get().sendText(targetId, isGroup, failed.text, { kind: failed.kind, replyToId: failed.replyToId });
    }
  },

  deleteForEveryone: (targetId, isGroup, messageId) => {
    const me = useAuthStore.getState().session?.user.id;
    if (!me) return;
    const key = chatKey(targetId, isGroup);
    let updatedMsg: ChatMessage | null = null;
    set((s) => ({
      threads: {
        ...s.threads,
        [key]: (s.threads[key] ?? []).map((m) => {
          if (m.id !== messageId) return m;
          updatedMsg = { ...m, deleted: true, text: undefined };
          return updatedMsg;
        }),
      },
    }));
    if (updatedMsg) saveMessage(me, key, updatedMsg).catch(() => {});
    // Live-only, deliberately not queued for an offline recipient — same
    // as edit/reaction/poll_vote (all of which already only apply to a
    // currently-connected recipient; see handleMessageSend's hard-fail-if-
    // offline rule in server/src/index.ts). A "delete" instruction, unlike
    // a call ring, has no natural expiry: the sender could decide to
    // delete something hours or days after sending it, so an ephemeral
    // replay-on-reconnect record (like callStore's ring replay) would
    // either need to live indefinitely — undermining the zero-persistence
    // guarantee this whole relay is built around — or expire quickly
    // enough to rarely actually help. If the recipient is offline right
    // now, their copy simply isn't reached; the sender's own copy is still
    // deleted immediately either way.
    relayClient.send({
      type: 'message:send',
      tempId: `delete-${Date.now()}`,
      to: isGroup ? undefined : targetId,
      groupId: isGroup ? targetId : undefined,
      kind: 'delete',
      payload: { nonce: '', ciphertext: '' },
      meta: { targetMessageId: messageId },
    });
  },

  // Pins/unpins a message within a thread — local-only, per device (no
  // wire message; not synced to the other party).
  togglePin: (targetId, isGroup, messageId) => {
    const me = useAuthStore.getState().session?.user.id;
    const key = chatKey(targetId, isGroup);
    let nowPinned = false;
    set((s) => {
      const cur = s.pinned[key] ?? [];
      nowPinned = !cur.includes(messageId);
      const next = nowPinned ? [...cur, messageId] : cur.filter((id) => id !== messageId);
      return { pinned: { ...s.pinned, [key]: next } };
    });
    if (me) setPinned(me, key, messageId, nowPinned).catch(() => {});
  },

  loadEarlier: async (key) => {
    const me = useAuthStore.getState().session?.user.id;
    if (!me || loadingEarlier.has(key) || !get().hasEarlier[key]) return;
    const oldest = (get().threads[key] ?? [])[0];
    if (!oldest) return;
    loadingEarlier.add(key);
    try {
      const { messages, hasMore } = await loadEarlierMessages(me, key, oldest.sentAt, oldest.id);
      // The account may have changed while loading.
      if (useAuthStore.getState().session?.user.id !== me) return;
      set((s) => {
        const current = s.threads[key] ?? [];
        const have = new Set(current.map((m) => m.id));
        const older = messages.filter((m) => !have.has(m.id));
        return {
          threads: { ...s.threads, [key]: [...older, ...current] },
          hasEarlier: { ...s.hasEarlier, [key]: hasMore },
        };
      });
    } catch {
      // The database layer already showed the error; leave the flag so the user can try again.
    } finally {
      loadingEarlier.delete(key);
    }
  },

  clearThread: (key) => {
    const me = useAuthStore.getState().session?.user.id;
    set((s) => ({
      threads: { ...s.threads, [key]: [] },
      pinned: { ...s.pinned, [key]: [] },
      hasEarlier: { ...s.hasEarlier, [key]: false },
    }));
    // Without this, the "cleared" messages were only ever wiped from
    // in-memory state — reopening the app would reload them right back
    // from local SQLite via hydrateFromLocal, since nothing had actually
    // deleted the persisted rows. This was true even before this feature
    // had a UI entry point (clearThread existed but was never called from
    // anywhere).
    if (me) deleteThreadLocal(me, key).catch(() => {});
  },
}));

// Public wrapper around chatKey — used by other files (e.g.
// data/conversations.ts) that need to look up a thread by peer/group id
// without importing the private chatKey helper directly.
export function getThreadKey(id: string, isGroup: boolean) {
  return chatKey(id, isGroup);
}

// Applies fn to every thread's message list, rebuilding the whole
// threads map — used by the message:sent/message:failed handlers above,
// which need to find one message by tempId across every thread since they
// don't know its thread key up front.
function mapThreads(threads: Record<string, ChatMessage[]>, fn: (key: string, list: ChatMessage[]) => ChatMessage[]) {
  const next: Record<string, ChatMessage[]> = {};
  for (const [key, list] of Object.entries(threads)) next[key] = fn(key, list);
  return next;
}
