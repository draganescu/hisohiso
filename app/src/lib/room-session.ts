import type { RoomEvent } from './room-contracts';

export type RoomTopicScope = 'members' | 'lobby';

export type RoomLookupResponse = {
  status: 'exists';
  has_participants: boolean;
  catch_up_enabled?: boolean;
};

export type OutboxMessage = {
  msg_id: string;
  ts: number;
  sender_hash: string | null;
  // Empty string on an expired tombstone — there is nothing left to decrypt.
  encrypted_payload: string;
  // True when the server has aged this message's content out of the outbox and
  // kept only a marker. See ingestTombstone in RoomController.
  expired?: boolean;
};

export type ApiRequestOptions = {
  signal?: AbortSignal;
};

const jsonHeaders = { 'Content-Type': 'application/json' };

export const fetchRoomStatus = async (roomHash: string, options: ApiRequestOptions = {}): Promise<Response> => {
  return fetch(`/api/rooms/${roomHash}`, { signal: options.signal });
};

export const postPresence = async (
  roomHash: string,
  token: string,
  options: ApiRequestOptions = {},
): Promise<Response> => {
  return fetch(`/api/rooms/${roomHash}/presence`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'X-Chat-Token': token },
    signal: options.signal,
  });
};

export const refreshSubscriberToken = async (
  roomHash: string,
  token: string,
  options: ApiRequestOptions = {},
): Promise<Response> => {
  return fetch(`/api/rooms/${roomHash}/sub-token`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'X-Chat-Token': token },
    signal: options.signal,
  });
};

export const postEncryptedRoomMessage = async (
  roomHash: string,
  token: string,
  msgId: string,
  encryptedPayload: string,
): Promise<Response> => {
  return fetch(`/api/rooms/${roomHash}/message`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'X-Chat-Token': token },
    body: JSON.stringify({ msg_id: msgId, encrypted_payload: encryptedPayload }),
  });
};

export const fetchOutbox = async (
  roomHash: string,
  token: string,
  sinceTs: number,
): Promise<Response> => {
  return fetch(`/api/rooms/${roomHash}/outbox?since_ts=${sinceTs}`, {
    headers: { 'X-Chat-Token': token },
  });
};

export const postKnock = async (
  roomHash: string,
  msgId: string,
  encryptedPayload: string,
  knockPubkey: string,
  knockKemPubkey: string,
): Promise<Response> => {
  return fetch(`/api/rooms/${roomHash}/knock`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      msg_id: msgId,
      encrypted_payload: encryptedPayload,
      knock_pubkey: knockPubkey,
      knock_kem_pubkey: knockKemPubkey,
    }),
  });
};

export const postApprove = async (
  roomHash: string,
  token: string,
  claimTagHash: string,
): Promise<Response> => {
  return fetch(`/api/rooms/${roomHash}/approve`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'X-Chat-Token': token },
    body: JSON.stringify({ claim_tag_hash: claimTagHash }),
  });
};

export const postWrappedToken = async (
  roomHash: string,
  token: string,
  body: { knock_msg_id: string; approver_pubkey: string; nonce: string; ct: string; kem_ct?: string },
): Promise<Response> => {
  return fetch(`/api/rooms/${roomHash}/token`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'X-Chat-Token': token },
    body: JSON.stringify(body),
  });
};

export const postReject = async (roomHash: string, token: string): Promise<Response> => {
  return fetch(`/api/rooms/${roomHash}/reject`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'X-Chat-Token': token },
  });
};

export const postDisband = async (roomHash: string, token: string): Promise<Response> => {
  return fetch(`/api/rooms/${roomHash}/disband`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'X-Chat-Token': token },
  });
};

export const postLeave = async (roomHash: string, token: string): Promise<Response> => {
  return fetch(`/api/rooms/${roomHash}/leave`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'X-Chat-Token': token },
  });
};

export const postRoomSettings = async (
  roomHash: string,
  token: string,
  catchUpEnabled: boolean,
): Promise<Response> => {
  return fetch(`/api/rooms/${roomHash}/settings`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'X-Chat-Token': token },
    body: JSON.stringify({ catch_up_enabled: catchUpEnabled }),
  });
};

// --- Web push (content-less notifications) ---

// Public: the VAPID application server key the browser needs to subscribe.
export const fetchVapidPublicKey = async (options: ApiRequestOptions = {}): Promise<Response> => {
  return fetch('/api/push/vapid-public-key', { signal: options.signal });
};

export const postPushSubscribe = async (
  roomHash: string,
  token: string,
  subscription: PushSubscriptionJSON,
): Promise<Response> => {
  return fetch(`/api/rooms/${roomHash}/push-subscribe`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'X-Chat-Token': token },
    body: JSON.stringify({ subscription }),
  });
};

export const postPushUnsubscribe = async (
  roomHash: string,
  token: string,
  endpoint: string,
): Promise<Response> => {
  return fetch(`/api/rooms/${roomHash}/push-unsubscribe`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'X-Chat-Token': token },
    body: JSON.stringify({ endpoint }),
  });
};

export const postPushForeground = async (
  roomHash: string,
  token: string,
  endpoint: string,
  foreground: boolean,
  keepalive = false,
): Promise<Response> => {
  return fetch(`/api/rooms/${roomHash}/push-foreground`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'X-Chat-Token': token },
    body: JSON.stringify({ endpoint, foreground }),
    keepalive,
  });
};

// Ping the room's other subscribed devices (content-less). The PWA calls this
// after sending a chat message so a backgrounded peer gets notified — mirrors
// what the CLI daemon does on an agent turn. `excludeEndpoint` is the sender's
// own push endpoint, so the server skips it and you're never notified of your
// own message (the SW visible-client check is only a secondary guard).
export const postPushTrigger = async (
  roomHash: string,
  token: string,
  urgency: 'normal' | 'high' = 'normal',
  excludeEndpoint?: string,
): Promise<Response> => {
  return fetch(`/api/rooms/${roomHash}/push`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'X-Chat-Token': token },
    body: JSON.stringify({ urgency, ...(excludeEndpoint ? { exclude_endpoint: excludeEndpoint } : {}) }),
  });
};

export const parseRoomEvent = (raw: string, expectedRoomHash: string): RoomEvent | null => {
  const payload = JSON.parse(raw) as RoomEvent;
  if (!payload || payload.room_hash !== expectedRoomHash) return null;
  return payload;
};
