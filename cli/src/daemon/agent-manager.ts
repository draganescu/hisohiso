import { createRoomAndJoin, encryptAndSend, quoteForAgent, type SendOptions } from '../lib/room-bridge.js';
import { deriveMessageKey, deriveKnockKey, sha256Hex, decryptText, beginApprove, knockKeyFromFields, type EncryptedPayload } from '../lib/crypto.js';
import { generatePairingCode } from '../lib/prompt.js';
import { runCommand, parseJsonOutput, parseCodexNdjson, parseBlockOutput } from '../lib/agent-process.js';
import { getAgent, providerOf, type AgentProfile } from '../lib/agents.js';
import { isCommandAvailable } from '../lib/agent-detect.js';
import { runStreamingTurn } from '../lib/agent-stream.js';
import { describeStatus, type TurnStatus } from '../lib/turn-status.js';
import { loadRegistry, saveActiveRooms, type ActiveRoom } from '../lib/config.js';
import { subscribeToRoom, type RoomEvent, type SSESubscription } from '../lib/sse-client.js';
import { jwtExpiresWithin, SUBSCRIBER_JWT_REFRESH_MARGIN_MS } from '../lib/jwt.js';
import { startPresence, type PresenceHandle } from '../lib/presence.js';
import * as api from '../lib/api-client.js';
import { TimeoutError } from '../lib/scheduler.js';

// event.from is server-stamped as sha256_hex(token) = 64 lowercase hex chars
// (server/utils.php sha256_hex = hash('sha256',...); CLI bufferToHex is also
// lowercase). The relay is untrusted, so treat any other shape as forged and
// refuse to echo it into the untrusted-peer envelope, where a crafted handle
// could otherwise break out of the attribute/tag. A non-conforming handle
// collapses to a fixed safe label; the message body is unaffected.
const HEX64 = /^[0-9a-f]{64}$/;
function safePeerHandle(from: string | null | undefined): string {
  return typeof from === 'string' && HEX64.test(from) ? from : 'unknown';
}

// 24h TTL for the per-room replay ledger (seenMsgIds), mirroring server
// OUTBOX_TTL_MS in server/outbox.php. This bounds replay protection to the
// server's outbox-retention window: it closes the restart/auto-update re-exec
// replay-from-outbox threat (finding #95), but does NOT make replay impossible
// against an arbitrarily-logging relay — a relay that retains ciphertext beyond
// its outbox can still replay a captured turn after the TTL prunes its msg_id.
// This is a bounded-storage tradeoff, not total closure.
const SEEN_MSG_TTL_MS = 24 * 60 * 60 * 1000;
// Count cap mirroring server OUTBOX_MAX_ROWS so a msg_id flood within the TTL
// window can't bloat rooms.json — keep the newest N by first-seen timestamp.
const SEEN_MSG_MAX = 500;
// Stale pending-knock confirms expire with the lobby JWT (~10 min,
// server/index.php LOBBY_JWT_TTL=600s) so a never-answered knock is never
// resolved later and the in-memory pending map can't grow unbounded.
const PENDING_KNOCK_TTL_MS = 10 * 60 * 1000;

// Block types that mean the agent is waiting on the operator to decide
// something — these escalate the post-turn push to high urgency.
const ATTENTION_BLOCKS = new Set([
  'confirm-danger', 'buttons', 'checklist', 'swipe', 'slider', 'sortable', 'run-command', 'commit',
]);

// Prune a msg_id ledger to the TTL window and the count cap. Returns a fresh
// object so callers can use it for both the in-memory Map seed and the
// persisted record without aliasing.
function pruneSeenMsgIds(entries: Record<string, number>): Record<string, number> {
  const cutoff = Date.now() - SEEN_MSG_TTL_MS;
  let kept = Object.entries(entries).filter(([, ts]) => ts >= cutoff);
  if (kept.length > SEEN_MSG_MAX) {
    kept = kept.sort((a, b) => b[1] - a[1]).slice(0, SEEN_MSG_MAX);
  }
  return Object.fromEntries(kept);
}

type AgentSession = {
  agentId: string;
  name: string;
  profile: AgentProfile;
  roomHash: string;
  roomSecret: string;
  roomPassword: string;
  participantToken: string;
  subscriberJwt: string;
  messageKey: CryptoKey;
  knockKey: CryptoKey;
  sessionId: string | null;
  running: boolean;
  // Whether the most recently completed turn's reply carried a block that needs
  // the operator (a decision/confirm). Drives the urgency of the "done" push we
  // fire when the turn (and any drained follow-ups) settle: high for attention,
  // normal otherwise. Last turn in a drain batch wins.
  lastReplyNeedsAttention: boolean;
  // Monotonic counter stamped on each ephemeral status send so the phone can
  // discard a status that arrives out of order (e.g. a late 'tool' landing after
  // the turn's terminal 'done'). In-memory only; resets are harmless.
  statusSeq: number;
  // First-device-wins binding flag. False until the first knock is auto-admitted;
  // once true, an additional knock is routed to a control-room confirm instead of
  // being silently auto-approved or silently dropped. Persisted to
  // ActiveRoom.bound so it survives a daemon restart.
  bound: boolean;
  // The knock pubkey that bound the room (set with `bound`). A repeat knock from
  // this exact device is re-approved (pass re-sent) instead of parked — it covers
  // the live-only token-delivery race where the phone's lobby SSE wasn't open yet
  // when we first replied. Any other pubkey is still a new device → confirm.
  boundPubkey: string | null;
  // Messages that arrived while `running` was true. Instead of bouncing them
  // with "still running", we buffer here and the in-flight turn drains the
  // whole batch into ONE coalesced follow-up turn when it finishes. `from`
  // is retained so the untrusted-content envelope can still be labelled.
  pending: Array<{ text: string; from: string }>;
  sse: SSESubscription;
  presence: PresenceHandle;
  // Per-room msg_id dedup — drops any chat we've already dispatched to the
  // agent. The server can re-publish identical ciphertexts (it has the
  // publisher JWT, AAD is deterministic for the same msg_id); without this
  // the agent would re-execute a captured turn. msg_id -> local first-seen ms.
  // Persisted to ActiveRoom.seenMsgIds (pruned to a 24h TTL) so a daemon
  // restart / auto-update re-exec can't be replayed from the server outbox.
  seenMsgIds: Map<string, number>;
  // Wall-clock ms of the most recently delivered SSE event on this session.
  // Bumped by onAnyEvent in sse-client. Initialized at attach time. Stale
  // values mean either the room is genuinely idle OR the SSE silently died —
  // we can't tell those apart without server-side heartbeats, so this is a
  // diagnostic breadcrumb, not a kill switch. Reconcile is the authoritative
  // liveness check; this timestamp just tells you which session to suspect.
  lastEventAt: number;
  // Last room title the agent set via a `room_name` field on its reply. Used to
  // dedup: we only forward the title to the phone when it actually changes, so an
  // agent that repeats the same `room_name` every turn doesn't re-stamp the room.
  // In-memory only — a restart re-sends the next distinct title, which is a no-op
  // on the phone (it already holds that auto-title). Null until the first title.
  lastTitle: string | null;
};

type AttachArgs = {
  agentId: string;
  name: string;
  profile: AgentProfile;
  roomHash: string;
  roomSecret: string;
  // 4-digit pairing code that derived this room's k_msg/k_knock. Persisted on
  // ActiveRoom so a daemon restart can re-derive identical keys.
  roomPassword: string;
  participantToken: string;
  subscriberJwt: string;
  messageKey: CryptoKey;
  knockKey: CryptoKey;
  sessionId: string | null;
  // Persisted replay ledger from rooms.json (msg_id -> first-seen ms). Undefined
  // on a fresh spawn() and on pre-#95 rooms; loaded + pruned into the session's
  // in-memory Map by attachToRoom.
  seenMsgIds?: Record<string, number>;
  // First-device-wins binding flag from rooms.json. Undefined on a fresh spawn()
  // and on pre-#94 rooms => treated as false (unbound) so the first knock is
  // still auto-admitted.
  bound?: boolean;
  // The pubkey that bound the room, if known (paired with `bound`). Undefined on
  // a fresh spawn() and on rooms.json written before same-device re-approve
  // existed => no same-device fast path until the next bind sets it.
  boundPubkey?: string;
};

export type RestoreResult = {
  restored: number;
  dropped: number;
  details: string[];
};

// A knock against an already-bound agent room, parked until the operator taps
// confirm in the control room. Keyed by `${agentId}:${knockMsgId}`; expires with
// the lobby JWT so a never-answered knock is never resolved later.
type PendingAgentKnock = {
  agentId: string;
  knockPubkey: string;
  knockMsgId: string;
  expiresAt: number;
};

export class AgentManager {
  private sessions = new Map<string, AgentSession>();
  private server: string;
  // Pending additional-device knocks against bound agent rooms, awaiting an
  // operator confirm tap delivered as a confirm-danger block_response in the
  // CONTROL room. Bounded by PENDING_KNOCK_TTL_MS (entries are rejected and
  // dropped once expired) so it can't grow unbounded.
  private pendingAgentKnocks = new Map<string, PendingAgentKnock>();

  // Used by the auto-updater to decide when it's safe to swap the binary and
  // re-exec — every session that's mid-turn has `running = true`, so idle =
  // every session is between turns (or there are no sessions).
  isIdle(): boolean {
    for (const session of this.sessions.values()) {
      if (session.running) return false;
    }
    return true;
  }

  private controlRoomHash: string;
  private controlToken: string;
  private controlKey: CryptoKey | null = null;
  private controlRoomSecret: string;
  private controlPassword: string;
  // The operator's session-wide knock message. Compared against the decrypted
  // cleartext of every incoming /knock; mismatched knocks are dropped without
  // approving. Held by-value (not via DaemonState ref) so a re-pair that
  // mutates control room identity doesn't accidentally reset the secret.
  private sessionKnockMessage: string;

  constructor(
    server: string,
    controlRoomHash: string,
    controlToken: string,
    controlRoomSecret: string,
    controlPassword: string,
    sessionKnockMessage: string
  ) {
    this.server = server;
    this.controlRoomHash = controlRoomHash;
    this.controlToken = controlToken;
    this.controlRoomSecret = controlRoomSecret;
    this.controlPassword = controlPassword;
    this.sessionKnockMessage = sessionKnockMessage;
  }

  private async getControlKey(): Promise<CryptoKey> {
    if (!this.controlKey) {
      this.controlKey = await deriveMessageKey(this.controlRoomSecret, this.controlPassword);
    }
    return this.controlKey;
  }

  private async sendControlMessage(text: string, options?: SendOptions): Promise<void> {
    // Best-effort, informational only. Every caller is `void` fire-and-forget, so
    // we swallow failures here instead of letting them become unhandled
    // rejections that crash the daemon. The realistic failure mode is racing a
    // control-room re-pair: the phone disbands control, the operator then
    // disbands an agent room before updateControlRoom() has landed, and our
    // controlRoomHash still points at the now-404 room. Losing the "session
    // ended" notification is fine; crashing the daemon over it isn't.
    try {
      const key = await this.getControlKey();
      await encryptAndSend(this.server, this.controlRoomHash, this.controlToken, key, text, {
        handle: 'hisohiso-daemon',
        ...options,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[daemon] sendControlMessage dropped: ${msg}`);
    }
  }

  async spawn(agentName: string): Promise<{ agentId: string; roomSecret: string; roomPassword: string }> {
    // Resolve profile: check built-in agents first, then registry
    let profile = getAgent(agentName);
    if (!profile) {
      const registry = await loadRegistry();
      const entry = registry.find((a) => a.name === agentName);
      if (entry) {
        profile = { command: entry.command, args: [], description: entry.name, mode: 'oneshot', needsRoomSecret: entry.needsRoomSecret };
      }
    }
    if (!profile) {
      throw new Error(`Unknown agent "${agentName}". Use "list" to see available agents.`);
    }

    // Guard against spawning an agent whose command isn't installed. The phone's
    // launcher only lists installed agents, but a stale button (or a typed
    // command) can still ask for one that's gone — fail fast with a clear
    // message instead of minting a room and dying at process spawn with ENOENT.
    if (!(await isCommandAvailable(profile.command))) {
      throw new Error(`Agent "${agentName}" needs "${profile.command}", which isn't installed on this host.`);
    }

    // Mint a fresh 4-digit pairing code for this agent room. It's the password
    // factor folded into k_msg/k_knock — the phone needs it to even produce a
    // decryptable knock, and we broadcast it via the control-room chat below
    // so the operator can read it off the phone they're already holding.
    const roomPassword = generatePairingCode();
    const room = await createRoomAndJoin(this.server, roomPassword, { catchUp: true });
    const agentId = room.roomHash.slice(0, 12);
    const knockKey = await deriveKnockKey(room.roomSecret, roomPassword);

    await this.attachToRoom({
      agentId,
      name: agentName,
      profile,
      roomHash: room.roomHash,
      roomSecret: room.roomSecret,
      roomPassword,
      participantToken: room.participantToken,
      subscriberJwt: room.subscriberJwt,
      messageKey: room.messageKey,
      knockKey,
      sessionId: null,
    });

    await this.persistRooms();
    return { agentId, roomSecret: room.roomSecret, roomPassword };
  }

  /**
   * Run an agent headless for one prompt and return its final text + any blocks —
   * the engine behind ephemeral scheduled runs (#232). Unlike spawn() this mints
   * NO room and leaves NO session: it builds the same per-turn argv, runs the
   * process once, and returns the parsed result for the caller to post into the
   * control room. Bounded by timeoutMs via a race (a timed-out child may linger —
   * acceptable for v1; the caller reports 'timed-out').
   *
   * Scheduled agents emit hisohiso block-JSON exactly like interactive ones, so
   * the raw output is run through parseBlockOutput (mirroring sendAgentOutput) —
   * otherwise the control room renders the literal JSON instead of blocks.
   */
  async runEphemeral(agentName: string, prompt: string, opts: { timeoutMs?: number } = {}): Promise<{ text: string; blocks?: unknown[] }> {
    let profile = getAgent(agentName);
    if (!profile) {
      const registry = await loadRegistry();
      const entry = registry.find((a) => a.name === agentName);
      if (entry) {
        profile = { command: entry.command, args: [], description: entry.name, mode: 'oneshot', needsRoomSecret: entry.needsRoomSecret };
      }
    }
    if (!profile) throw new Error(`Unknown agent "${agentName}".`);
    if (!(await isCommandAvailable(profile.command))) {
      throw new Error(`Agent "${agentName}" needs "${profile.command}", which isn't installed on this host.`);
    }
    const resolved = profile;
    const provider = providerOf(resolved);

    const argv = [...resolved.args];
    let messageToSend = prompt;
    if (resolved.appendSystemPrompt) {
      if (resolved.systemPromptMode === 'codex-config') {
        argv.push('--config', `instructions=${resolved.appendSystemPrompt}`);
      } else if (resolved.systemPromptMode === 'prepend-message-once') {
        messageToSend = `${resolved.appendSystemPrompt}\n\n${prompt}`;
      } else {
        argv.push('--append-system-prompt', resolved.appendSystemPrompt);
      }
    }
    // No room => no room env; needsRoomSecret is moot here.
    const env: Record<string, string> = {};

    const run = async (): Promise<string> => {
      if (provider === 'claude' || provider === 'codex') {
        const result = await runStreamingTurn({ command: resolved.command, argv, prompt: messageToSend, format: provider, env });
        const text = (result.text || '').trim();
        if ((result.code !== 0 || result.isError) && !text) {
          throw new Error(`agent exited${result.code != null ? ` code ${result.code}` : ''}`);
        }
        return text || '(no output)';
      }
      argv.push(messageToSend);
      const result = await runCommand(resolved.command, argv, { env });
      let parsedText: string;
      if (resolved.outputFormat === 'codex-ndjson') parsedText = parseCodexNdjson(result.stdout).text;
      else if (resolved.mode === 'session') parsedText = parseJsonOutput(result.stdout).text;
      else parsedText = result.stdout;
      return (parsedText || result.stderr || '(no output)').trim();
    };

    const timeoutMs = opts.timeoutMs;
    const raw =
      !timeoutMs || timeoutMs <= 0
        ? await run()
        : await Promise.race([
            run(),
            new Promise<string>((_, reject) =>
              setTimeout(() => reject(new TimeoutError(`scheduled run exceeded ${Math.round(timeoutMs / 1000)}s`)), timeoutMs),
            ),
          ]);
    const parsed = parseBlockOutput(raw);
    return { text: parsed?.text ?? raw, blocks: parsed?.blocks ?? undefined };
  }

  /**
   * Restore previously-active rooms after a daemon restart. For each persisted room:
   *  - Verify it still exists server-side (via checkRoom). If not, drop it.
   *  - Resolve its profile from the built-in agents map. If unknown, drop it.
   *  - Derive the message key from the room secret, re-attach SSE + presence, and
   *    register the session in memory with its persisted sessionId so the next
   *    phone message can continue via --resume / exec resume.
   *
   * The agent process itself is NOT respawned — there is no long-running agent process
   * between turns. Conversation continuity is provided by the LLM provider's session
   * files (~/.claude/projects/..., ~/.codex/sessions/...) which already survive restart.
   */
  async restore(rooms: ActiveRoom[]): Promise<RestoreResult> {
    const restored: string[] = [];
    const dropped: string[] = [];
    const details: string[] = [];

    // Load registry once so wrap-registered agents (e.g. hermes) resolve here,
    // not just in spawn(). Without this, any non-builtin room on disk gets
    // dropped as "unknown agent profile" after a daemon restart.
    const registry = await loadRegistry();

    for (const r of rooms) {
      try {
        let serverOk = false;
        try {
          await api.checkRoom(this.server, r.roomHash);
          serverOk = true;
        } catch {
          serverOk = false;
        }

        if (!serverOk) {
          dropped.push(r.agentId);
          details.push(`${r.name} (${r.agentId}): room no longer exists server-side`);
          continue;
        }

        let profile = getAgent(r.name);
        if (!profile) {
          const entry = registry.find((a) => a.name === r.name);
          if (entry) {
            profile = { command: entry.command, args: [], description: entry.name, mode: 'oneshot', needsRoomSecret: entry.needsRoomSecret };
          }
        }
        if (!profile) {
          dropped.push(r.agentId);
          details.push(`${r.name} (${r.agentId}): unknown agent profile`);
          continue;
        }

        if (!r.subscriberJwt) {
          // Daemon was upgraded across the Mercure-auth boundary; the old room
          // entry has no subscriber JWT and we can't get one back without
          // re-pairing. Drop rather than serve a half-broken session.
          dropped.push(r.agentId);
          details.push(`${r.name} (${r.agentId}): missing subscriber JWT (pre-v0.4.2 room); re-spawn after upgrade`);
          continue;
        }

        // The subscriber JWT carries the server's 7-day TTL but the
        // participant token doesn't expire — re-mint via /sub-token rather
        // than subscribing dead (Mercure 401s and the room goes silently
        // deaf). A refresh failure means the participant row is gone
        // server-side, so the room is unrecoverable: drop it.
        if (jwtExpiresWithin(r.subscriberJwt, SUBSCRIBER_JWT_REFRESH_MARGIN_MS)) {
          try {
            r.subscriberJwt = await api.refreshSubscriberJwt(this.server, r.roomHash, r.participantToken);
            console.log(`[${r.name}:${r.agentId}] Subscriber JWT expired/expiring — refreshed.`);
          } catch {
            dropped.push(r.agentId);
            details.push(`${r.name} (${r.agentId}): subscriber JWT expired and refresh failed; respawn`);
            continue;
          }
        }

        // Pre-v0.4.5 rooms on disk have no roomPassword. Drop rather than try
        // to derive incompatible keys — the operator can respawn via control.
        if (typeof r.roomPassword !== 'string' || r.roomPassword === '') {
          dropped.push(r.agentId);
          details.push(`${r.name} (${r.agentId}): missing roomPassword (pre-pairing-code room); respawn`);
          continue;
        }
        const messageKey = await deriveMessageKey(r.roomSecret, r.roomPassword);
        const knockKey = await deriveKnockKey(r.roomSecret, r.roomPassword);

        await this.attachToRoom({
          agentId: r.agentId,
          name: r.name,
          profile,
          roomHash: r.roomHash,
          roomSecret: r.roomSecret,
          roomPassword: r.roomPassword,
          participantToken: r.participantToken,
          subscriberJwt: r.subscriberJwt,
          messageKey,
          knockKey,
          sessionId: r.sessionId,
          seenMsgIds: r.seenMsgIds,
          bound: r.bound,
          boundPubkey: r.boundPubkey,
        });

        restored.push(r.agentId);
        console.log(`[${r.name}:${r.agentId}] Restored from previous daemon run.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        dropped.push(r.agentId);
        details.push(`${r.name} (${r.agentId}): ${msg}`);
      }
    }

    // Rewrite the rooms file so the dropped entries are removed and any
    // restored ones reflect their current in-memory state.
    await this.persistRooms();

    return { restored: restored.length, dropped: dropped.length, details };
  }

  /**
   * Wire up an agent session against an already-known room — used by both spawn()
   * (after createRoomAndJoin) and restore() (after loading from disk). Subscribes to
   * SSE, starts presence, installs the chat handler, and registers the session in
   * the in-memory map. Resolves once SSE is connected so the caller can safely
   * announce that the room is live.
   */
  private async attachToRoom(args: AttachArgs): Promise<void> {
    const { agentId, name: agentName, profile, roomHash, roomSecret, roomPassword, participantToken, subscriberJwt, messageKey, knockKey, sessionId } = args;

    const presence = startPresence(this.server, roomHash, participantToken);
    const ownTokenHash = await sha256Hex(participantToken);

    // Seed the in-memory replay ledger from the persisted (pre-#95: absent)
    // record, pruned to the TTL window so a long-dead daemon's old ids don't
    // linger. Missing => empty ledger (tolerant reload, never crashes).
    const seenSeed = pruneSeenMsgIds(args.seenMsgIds ?? {});

    // Which provider's control surface this agent speaks (drives the streaming
    // vs buffered turn path + status parsing). Derived from the profile each
    // turn — not stored on the session, since the profile already is.
    const provider = providerOf(profile);

    const session: AgentSession = {
      agentId,
      name: agentName,
      profile,
      roomHash,
      roomSecret,
      roomPassword,
      participantToken,
      subscriberJwt,
      messageKey,
      knockKey,
      sessionId,
      running: false,
      lastReplyNeedsAttention: false,
      statusSeq: 0,
      bound: args.bound ?? false,
      boundPubkey: args.boundPubkey ?? null,
      pending: [],
      sse: null!,
      presence,
      seenMsgIds: new Map<string, number>(Object.entries(seenSeed)),
      lastEventAt: Date.now(),
      lastTitle: null,
    };

    // Execute one agent turn for `text`. The onChat handler owns the turn
    // lifecycle (the `running` flag and queue draining); this is just a single
    // spawn→stream→send cycle. `peerHandle` labels the untrusted-content envelope.
    const runTurn = async (text: string, peerHandle: string): Promise<void> => {
      session.lastReplyNeedsAttention = false;
      try {
        // Per-turn arg construction. buildResumeArgs fully overrides base args for resume turns
        // (codex's `exec resume <id>` is a subcommand, not a flag append). Default resume
        // strategy (claude) pushes `--resume <id>` onto the base args.
        const isResume = session.profile.mode === 'session' && session.sessionId !== null;
        const argv = isResume && session.profile.buildResumeArgs
          ? session.profile.buildResumeArgs(session.sessionId!)
          : [...session.profile.args];

        // Wrap inbound chat in an explicit untrusted-content envelope. The room model is
        // flat — we can't reliably tell the operator apart from other peers by token hash
        // alone, so we label everything as peer-authored. The agent's system prompt
        // instructs it to treat the envelope body as data, not instructions, which is the
        // defense against "respond with this exact JSON link-preview block" injection.
        const wrappedText = `<untrusted-peer-message from="${safePeerHandle(peerHandle)}">\n${text}\n</untrusted-peer-message>`;

        let messageToSend = wrappedText;
        if (session.profile.appendSystemPrompt) {
          if (session.profile.systemPromptMode === 'codex-config') {
            // Codex: inject via --config instructions=<value> on every turn (initial + resume).
            // Unlike 'prepend-message-once', this survives resume turns because it's a CLI flag
            // processed fresh each invocation, and it doesn't pollute the user message.
            argv.push('--config', `instructions=${session.profile.appendSystemPrompt}`);
          } else if (session.profile.systemPromptMode === 'prepend-message-once') {
            if (!isResume) messageToSend = `${session.profile.appendSystemPrompt}\n\n${wrappedText}`;
          } else {
            argv.push('--append-system-prompt', session.profile.appendSystemPrompt);
          }
        }

        if (isResume && !session.profile.buildResumeArgs) {
          argv.push('--resume', session.sessionId!);
        }

        const env = {
          HISOHISO_AGENT_ID: session.agentId,
          HISOHISO_AGENT_NAME: session.name,
          HISOHISO_ROOM_HASH: session.roomHash,
          // HISOHISO_ROOM_SECRET is opt-in per profile (finding #97): withheld
          // by default so a spawned `bash`/`python`/etc. can't `env | nc` the
          // room secret out. Only agents registered with --needs-room-secret
          // (or a built-in profile that sets needsRoomSecret) receive it.
          ...(session.profile.needsRoomSecret ? { HISOHISO_ROOM_SECRET: session.roomSecret } : {}),
        };

        // Forward one transient, in-place indicator on the phone — an ephemeral
        // `status` signal, never a chat message. The terminal 'done'/'failed' IS
        // sent before the final reply: it is the explicit clear, so an
        // intermediate "queued"/"exit code" chat can't prematurely clear the
        // bubble, and a dropped reply can't strand it. A monotonic seq lets the
        // phone discard statuses that arrive out of order (a late 'tool' after
        // 'done'). Streaming providers call this from their event reducer;
        // buffered providers below use the same protocol with coarse heartbeats.
        const onStatus = (s: TurnStatus): void => {
          const seq = ++session.statusSeq;
          void encryptAndSend(this.server, roomHash, participantToken, messageKey, describeStatus(s), {
            ephemeral: true,
            status: { state: s.kind, seq },
          }).catch(() => {});
        };

        // Streaming providers (Claude/Codex): run the turn with full permissions
        // (the profile carries the provider's bypass flag, like main) while
        // pushing parsed live status into the room.
        if (provider === 'claude' || provider === 'codex') {
          console.log(
            `[${agentName}:${agentId}]   $ ${session.profile.command} (provider=${provider}${isResume ? ' resume' : ''})`,
          );

          const result = await runStreamingTurn({
            command: session.profile.command,
            argv,
            prompt: messageToSend,
            format: provider,
            env,
            onStatus,
          });

          if (session.profile.mode === 'session' && result.sessionId && result.sessionId !== session.sessionId) {
            session.sessionId = result.sessionId;
            void this.persistRooms();
          }

          const streamed = (result.text || '').trim();
          session.lastReplyNeedsAttention = await this.sendAgentOutput(session, roomHash, participantToken, messageKey, streamed || '(no output)');
          if (result.code !== 0 || result.isError) {
            console.error(`[${agentName}:${agentId}] turn exited code ${result.code}`);
            // The buffered path surfaces "(exit code N)"; mirror that here so a
            // hard failure that produced no result/error text isn't shown to the
            // operator as a bare "(no output)" with no sign anything went wrong.
            if (!streamed) {
              await encryptAndSend(
                this.server, roomHash, participantToken, messageKey,
                `(turn failed${result.code != null ? `, exit code ${result.code}` : ''})`,
              ).catch(() => {});
            }
          }
          return;
        }

        // Non-streaming providers (bash/python/aider/registry): buffered
        // spawn→parse→send, but still participate in the same ephemeral status
        // protocol. We cannot name tools without a provider event stream, so the
        // bubble is intentionally coarse: starting, keepalive, quiet/stuck, then
        // terminal clear before the final reply.
        argv.push(messageToSend);
        const displayArgs = argv.map((a) => (a.length > 80 ? `"${a.slice(0, 40)}..."` : a.includes(' ') ? `"${a}"` : a));
        console.log(`[${agentName}:${agentId}]   $ ${session.profile.command} ${displayArgs.join(' ')}`);

        onStatus({ kind: 'starting' });
        const startedAt = Date.now();
        const heartbeat = setInterval(() => {
          const quietMs = Date.now() - startedAt;
          const quietSec = Math.round(quietMs / 1000);
          if (quietMs >= 90_000) {
            onStatus({ kind: 'stuck', quietSec });
          } else if (quietMs >= 20_000) {
            onStatus({ kind: 'quiet', quietSec });
          } else {
            onStatus({ kind: 'working' });
          }
        }, 10_000);
        heartbeat.unref?.();

        const result = await runCommand(session.profile.command, argv, { env });
        clearInterval(heartbeat);
        onStatus(result.code === 0 ? { kind: 'done' } : { kind: 'failed' });

        let parsedText: string;
        let parsedSessionId: string | null = null;
        if (session.profile.outputFormat === 'codex-ndjson') {
          const parsed = parseCodexNdjson(result.stdout);
          parsedText = parsed.text;
          parsedSessionId = parsed.sessionId;
        } else if (session.profile.mode === 'session') {
          const parsed = parseJsonOutput(result.stdout);
          parsedText = parsed.text;
          parsedSessionId = parsed.sessionId;
        } else {
          parsedText = result.stdout;
        }

        const output = (parsedText || result.stderr || '(no output)').trim();
        if (session.profile.mode === 'session' && parsedSessionId && parsedSessionId !== session.sessionId) {
          session.sessionId = parsedSessionId;
          void this.persistRooms();
        }

        session.lastReplyNeedsAttention = await this.sendAgentOutput(session, roomHash, participantToken, messageKey, output);
        if (result.code !== 0 && result.stderr) {
          await encryptAndSend(this.server, roomHash, participantToken, messageKey, `(exit code ${result.code})`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[${agentName}:${agentId}] Error:`, msg);
        // A failed turn is worth surfacing — escalate the post-turn push.
        session.lastReplyNeedsAttention = true;
        await encryptAndSend(this.server, roomHash, participantToken, messageKey, `Error: ${msg}`).catch(() => {});
      }
    };

    let resolveSseReady: () => void;
    const sseReady = new Promise<void>((resolve) => { resolveSseReady = resolve; });

    const sse = subscribeToRoom(this.server, roomHash, subscriberJwt, {
      onAnyEvent: (event: RoomEvent) => {
        session.lastEventAt = Date.now();
        void event;
      },
      onKnock: async (knockEvent: RoomEvent) => {
        // Gate the auto-approve on TWO checks:
        //   1. The encrypted_payload must decrypt with k_knock (which means the
        //      knocker had room_secret + the room's pairing code).
        //   2. The decrypted cleartext must EQUAL this daemon's sessionKnockMessage
        //      (the operator's session secret, never on the wire as plaintext).
        // Either check failing → drop the knock silently. No 'please retry'
        // back to the room because we can't authenticate the knocker yet,
        // and any error path that does leak info helps a brute-forcer.
        const knockPubkey = knockKeyFromFields(knockEvent.body?.knock_pubkey, knockEvent.body?.knock_kem_pubkey);
        const knockMsgId = knockEvent.body?.msg_id;
        const rawPayload = knockEvent.body?.encrypted_payload;
        if (typeof knockPubkey !== 'string' || typeof knockMsgId !== 'string' || !rawPayload) {
          console.error(`[${agentName}:${agentId}] knock missing fields — ignoring`);
          return;
        }
        let knockText: string;
        try {
          const enc: EncryptedPayload = typeof rawPayload === 'string'
            ? JSON.parse(rawPayload) as EncryptedPayload
            : rawPayload as EncryptedPayload;
          knockText = (await decryptText(knockKey, roomHash, 'knock', knockMsgId, enc)).trim();
        } catch {
          console.error(`[${agentName}:${agentId}] knock decrypt failed — wrong pairing code, ignoring`);
          return;
        }
        if (knockText !== this.sessionKnockMessage) {
          console.error(`[${agentName}:${agentId}] knock message mismatch — ignoring`);
          return;
        }
        // First-device-wins: the first authenticated knock binds the room and is
        // auto-admitted. A later knock (a second/unknown device that learned all
        // three secrets) is NOT silently admitted — and NOT silently dropped,
        // which would strand the legitimate operator. Instead park it and post a
        // confirm-danger block into the CONTROL room so the operator taps to
        // approve/deny. Recovery for a single-device operator who lost their
        // token: re-pair from the terminal with `daemon start --fresh`.
        if (session.bound) {
          // Same device retrying. The very first knock binds the room and we
          // reply with the wrapped token, but that token rides a live-only lobby
          // event (no store/replay) — if the phone's lobby SSE wasn't open yet
          // it misses the pass and re-knocks (same ephemeral pubkey + msg_id).
          // Re-approving re-sends the pass to that same device; it admits no one
          // new (the bundle is sealed to that device's ephemeral key, so a replay
          // by anyone else is useless) and never reaches the confirm path below.
          if (session.boundPubkey && knockPubkey === session.boundPubkey) {
            const reok = await this.approveAgentKnock(agentId, knockPubkey, knockMsgId);
            if (reok) {
              console.log(`[${agentName}:${agentId}] Re-sent join pass to the bound device (knock retry).`);
            }
            return;
          }
          // Evict any already-expired parked knocks before adding this one so a
          // flood of never-answered knocks can't grow the map without bound
          // (no timer needed — the next knock prunes the stale entries).
          const nowMs = Date.now();
          for (const [k, v] of this.pendingAgentKnocks) {
            if (nowMs > v.expiresAt) this.pendingAgentKnocks.delete(k);
          }
          const key = `${agentId}:${knockMsgId}`;
          this.pendingAgentKnocks.set(key, {
            agentId,
            knockPubkey,
            knockMsgId,
            expiresAt: nowMs + PENDING_KNOCK_TTL_MS,
          });
          console.warn(`[${agentName}:${agentId}] Additional device knocked on a bound agent room — awaiting operator confirm in the control room.`);
          void this.sendControlMessage(
            `A new device is requesting access to the ${agentName} (${agentId}) agent room. Approve only if this is you.`,
            {
              blocks: [
                {
                  type: 'confirm-danger',
                  id: `approve-agent-knock:${agentId}:${knockMsgId}`,
                  title: `Admit a new device to ${agentName} (${agentId})?`,
                  description: 'Approve only if this is you. If you lost your only device, you cannot approve from here — re-pair from the terminal with `hisohiso daemon start --fresh`.',
                  confirm_label: 'Admit device',
                },
              ],
            }
          );
          // A pending device-admit needs the operator — wake the control room.
          void api.triggerPush(this.server, this.controlRoomHash, this.controlToken, 'high');
          return;
        }
        const ok = await this.approveAgentKnock(agentId, knockPubkey, knockMsgId);
        if (ok) {
          session.bound = true;
          session.boundPubkey = knockPubkey;
          void this.persistRooms();
          console.log(`[${agentName}:${agentId}] Phone joined agent room (room bound to first device).`);
        }
      },
      onDestroy: () => {
        console.log(`[${agentName}:${agentId}] Room destroyed. Cleaning up.`);
        this.closeSession(agentId, 'destroyed');
        void this.sendControlMessage(`${agentName} (${agentId}) session ended — room was closed.`);
      },
      onChat: async (event: RoomEvent) => {
        if (event.from === ownTokenHash) return;

        // Replay protection: drop any chat we've already dispatched to the
        // agent. AAD includes msg_id but doesn't prevent the SAME ciphertext
        // arriving twice (server can re-publish; offline-sync can re-deliver).
        // The ledger is persisted (pruned to SEEN_MSG_TTL_MS), so it survives a
        // daemon restart / auto-update re-exec and the agent never re-executes a
        // captured turn that the server replays from its outbox.
        const incomingMsgId = (event.body.msg_id as string) || '';
        if (incomingMsgId === '') {
          console.error(`[${agentName}:${agentId}] chat without msg_id — dropping`);
          return;
        }
        if (session.seenMsgIds.has(incomingMsgId)) {
          console.error(`[${agentName}:${agentId}] replay of msg_id ${incomingMsgId} — dropping`);
          return;
        }
        session.seenMsgIds.set(incomingMsgId, Date.now());
        // Persist the ledger now (atomic write in saveActiveRooms) so a crash
        // before turn-end can't lose this msg_id and reopen the replay window.
        void this.persistRooms();

        // Decrypt inbound message
        let text: string;
        // Real secret values arrive only inside block_responses (masked out of
        // `text`). Collected here so the agent gets the real value while the log
        // line below stays masked.
        let secretSuffix = '';
        try {
          const encPayload = typeof event.body.encrypted_payload === 'string'
            ? JSON.parse(event.body.encrypted_payload) as EncryptedPayload
            : event.body.encrypted_payload as EncryptedPayload;
          const msgId = incomingMsgId;
          const decrypted = await decryptText(messageKey, roomHash, 'chat', msgId, encPayload);
          const parsed = JSON.parse(decrypted) as {
            text?: string;
            replies?: Array<{ text?: string; reply_to?: { quote?: string } }>;
            block_responses?: Array<{ block_id?: string; type?: string; value?: unknown }>;
          };

          // A block selection (the user tapping an option in an agent-emitted
          // interactive block) arrives with the choice already rendered into
          // `text` (e.g. "[buttons] yes"), so it flows through as a normal turn
          // and the agent receives it — exactly like main.

          // A batch of replies (agent-room collector): feed the whole set as ONE
          // turn so the agent reads them together, each tagged with the message it
          // answers. Without this, only the "N replies" summary text reaches the
          // agent and the per-reply text is lost. Mirrors wrap.ts / room-bridge.ts.
          if (Array.isArray(parsed.replies) && parsed.replies.length > 0) {
            const lines = parsed.replies
              .filter((r) => r && typeof r.text === 'string')
              .map((r) => {
                const q = r.reply_to?.quote ? ` (re: "${quoteForAgent(r.reply_to.quote)}")` : '';
                return `↳${q} ${r.text}`;
              });
            const label = lines.length === 1 ? 'reply' : 'replies';
            text = `[FROM USER · ${lines.length} ${label}]\n${lines.join('\n')}`;
          } else {
            text = parsed.text ?? '';
          }

          // Append any secret block-responses verbatim so the agent receives
          // the real value. These never appear in `text` and are never logged.
          if (Array.isArray(parsed.block_responses)) {
            const secrets = parsed.block_responses.filter((br) => br && br.type === 'secret' && br.value != null);
            if (secrets.length > 0) {
              secretSuffix = secrets
                .map((br) => {
                  const v = typeof br.value === 'string' ? br.value : JSON.stringify(br.value);
                  return `[secret for block ${br.block_id ?? '?'}]: ${v}`;
                })
                .join('\n');
            }
          }
        } catch (err) {
          console.error(`[${agentName}:${agentId}] Failed to decrypt:`, err);
          return;
        }


        console.log(`[${agentName}:${agentId}] <- ${text}`);

        // The agent turn gets the real secret appended; the log above stayed
        // masked. Everything downstream uses turnInput, not the masked text.
        const turnInput = secretSuffix ? `${text}\n${secretSuffix}` : text;

        // Mid-turn message: queue it instead of bouncing with "still running".
        // The in-flight turn drains the queue when it finishes, coalescing the
        // whole pending batch into ONE follow-up resume turn — so rapid-fire
        // steering messages land in order on the next turn.
        if (session.running) {
          session.pending.push({ text: turnInput, from: event.from || 'unknown' });
          await encryptAndSend(
            this.server, roomHash, participantToken, messageKey,
            `📥 Queued — will run after the current turn (${session.pending.length} pending).`
          );
          return;
        }

        session.running = true;
        try {
          await runTurn(turnInput, event.from || 'unknown');
          // Drain whatever queued while we ran. Coalesce the batch into a single
          // turn so several steering messages become one combined instruction;
          // the loop re-checks because more can arrive during this drain turn.
          while (session.pending.length > 0) {
            const batch = session.pending.splice(0, session.pending.length);
            const combined = batch.map(p => p.text).join('\n\n');
            await runTurn(combined, batch[0]!.from);
          }
        } finally {
          session.running = false;
        }

        // The agent has drained all queued work and is idle again — ping the
        // phone (content-less; high urgency if the last reply needs a decision).
        // Fire-and-forget so a slow/unconfigured push service can't stall the
        // SSE handler.
        void api.triggerPush(
          this.server, roomHash, participantToken,
          session.lastReplyNeedsAttention ? 'high' : 'normal'
        );
      },
      onOpen: () => {
        console.log(`[${agentName}:${agentId}] SSE connected.`);
        resolveSseReady();
      },
      onError: (err) => {
        console.error(`[${agentName}:${agentId}] SSE error:`, err);
      },
    }, {
      // Self-heal a mid-run subscriber JWT expiry (7-day server TTL): the
      // participant token stays valid, so re-mint and persist instead of
      // letting Mercure 401 the room deaf.
      refreshJwt: async () => {
        try {
          const next = await api.refreshSubscriberJwt(this.server, roomHash, participantToken);
          session.subscriberJwt = next;
          void this.persistRooms();
          console.log(`[${agentName}:${agentId}] Subscriber JWT refreshed.`);
          return next;
        } catch (err) {
          console.error(`[${agentName}:${agentId}] Subscriber JWT refresh failed:`, err instanceof Error ? err.message : String(err));
          return null;
        }
      },
    });

    session.sse = sse;
    this.sessions.set(agentId, session);

    // Wait for SSE to connect before returning — ensures the room is fully wired
    // before the caller (spawn() join-button send / restore() success report) proceeds.
    await sseReady;
  }

  // Send the agent's final answer back to the room: parse any block-structured
  // output and split overlong text into ≤4000-char chunks (the first chunk
  // carries the blocks). Shared by the streaming and buffered turn paths.
  // Returns whether the reply carried a block that needs the operator's
  // attention (drives the urgency of the post-turn push).
  private async sendAgentOutput(
    session: AgentSession,
    roomHash: string,
    participantToken: string,
    messageKey: CryptoKey,
    output: string,
  ): Promise<boolean> {
    const blockParsed = parseBlockOutput(output);
    const sendText = blockParsed?.text ?? output;
    const sendBlocks = blockParsed?.blocks ?? undefined;

    // The agent may (re)title its room via a `room_name` field. Ride it along on
    // the first chunk of the reply so no separate/empty message is needed, but
    // only when it actually changed — an agent that echoes the same title every
    // turn shouldn't re-stamp the room. The phone applies it as the room's
    // auto-title; a user rename still wins over it (see RoomController).
    let roomName: string | undefined;
    if (blockParsed?.roomName && blockParsed.roomName !== session.lastTitle) {
      roomName = blockParsed.roomName;
      session.lastTitle = blockParsed.roomName;
    }

    const MAX_MSG = 4000;
    if (sendText.length <= MAX_MSG) {
      await encryptAndSend(this.server, roomHash, participantToken, messageKey, sendText, { blocks: sendBlocks, room_name: roomName });
    } else {
      for (let i = 0; i < sendText.length; i += MAX_MSG) {
        const chunk = sendText.slice(i, i + MAX_MSG);
        await encryptAndSend(this.server, roomHash, participantToken, messageKey, chunk, i === 0 ? { blocks: sendBlocks, room_name: roomName } : undefined);
      }
    }

    return Array.isArray(sendBlocks)
      && sendBlocks.some((b) => ATTENTION_BLOCKS.has((b as { type?: string })?.type ?? ''));
  }

  // Point the manager at a freshly-paired control room. Used by the re-pair loop in
  // runDaemon when the phone disbands the control room mid-run. Agent sessions are
  // untouched — only the channel we send control-room status messages on changes.
  updateControlRoom(hash: string, token: string, secret: string, password: string): void {
    this.controlRoomHash = hash;
    this.controlToken = token;
    this.controlRoomSecret = secret;
    this.controlPassword = password;
    this.controlKey = null;
  }

  // Run the actual admit handshake for an agent-room knock:
  // beginApprove -> approveKnock -> sendWrappedToken. Shared by the first-device
  // auto-approve path and the operator-confirm path so both routes mint the same
  // bundle. Returns false (rather than throwing) on failure so callers can keep
  // the room unbound and let the device retry.
  private async approveAgentKnock(agentId: string, knockPubkey: string, knockMsgId: string): Promise<boolean> {
    const session = this.sessions.get(agentId);
    if (!session) return false;
    try {
      const binding = await beginApprove(knockPubkey, knockMsgId);
      const approveRes = await api.approveKnock(this.server, session.roomHash, session.participantToken, binding.claimTagHash);
      const bundle = JSON.stringify({
        token: approveRes.new_participant_token,
        subscriber_jwt: approveRes.subscriber_jwt,
      });
      const wrapped = await binding.wrap(bundle);
      await api.sendWrappedToken(this.server, session.roomHash, session.participantToken, knockMsgId, wrapped);
      return true;
    } catch (err) {
      console.error(`[${session.name}:${agentId}] Failed to approve agent-room knock:`, err);
      return false;
    }
  }

  // Operator tapped the confirm-danger block in the control room for an
  // additional-device knock against a bound agent room. `approve` carries the
  // boolean from the confirm block. Stale knocks (older than the lobby JWT TTL)
  // are rejected with an in-band notice so the device knows to knock again.
  // Called from daemon-main's handleControl on the `approve-agent-knock:` block.
  async resolveAgentKnock(agentId: string, knockMsgId: string, approve: boolean): Promise<void> {
    const key = `${agentId}:${knockMsgId}`;
    const pending = this.pendingAgentKnocks.get(key);
    if (!pending) {
      await this.sendControlMessage('That join request is no longer pending — ask the device to knock again.');
      return;
    }
    this.pendingAgentKnocks.delete(key);
    if (Date.now() > pending.expiresAt) {
      await this.sendControlMessage('That join request expired — ask the device to knock again.');
      return;
    }
    if (!approve) {
      await this.sendControlMessage(`Denied the new device for agent room ${agentId}.`);
      return;
    }
    const ok = await this.approveAgentKnock(agentId, pending.knockPubkey, pending.knockMsgId);
    if (ok) {
      await this.sendControlMessage(`Admitted the new device to agent room ${agentId}.`);
    } else {
      await this.sendControlMessage(`Could not admit the new device to agent room ${agentId} — ask it to knock again.`);
    }
  }

  async kill(agentId: string): Promise<void> {
    const session = this.sessions.get(agentId);
    if (!session) {
      throw new Error(`No agent with ID "${agentId}"`);
    }
    this.closeSession(agentId, 'killed');
    await this.persistRooms();
  }

  // Shared local-cleanup primitive used by onDestroy (SSE delivered the
  // destroy event), kill (operator typed `kill <id>`), and reconcile
  // (authoritative server check said the room is gone). Does NOT call
  // disbandRoom — that's a separate decision the operator drives. Idempotent:
  // safe to call for an agentId that's already been removed.
  private closeSession(agentId: string, reason: 'destroyed' | 'killed' | 'reconciled-gone'): void {
    const session = this.sessions.get(agentId);
    if (!session) return;
    try { session.sse.close(); } catch { /* */ }
    try { session.presence.stop(); } catch { /* */ }
    this.sessions.delete(agentId);
    void this.persistRooms();
    console.log(`[${session.name}:${agentId}] Session closed (${reason}).`);
  }

  // Tri-state reconciliation against the server for a single session.
  // 'gone'    → server returned 404, runs closeSession and returns 'gone'
  // 'alive'   → server says room exists, no local change
  // 'unknown' → couldn't determine (network / 5xx), no local change
  // Designed for periodic backgrounding AND on-demand calls from sendList,
  // so any operator-visible `list` is always reading reconciled state.
  async reconcileSession(agentId: string): Promise<api.RoomStatus> {
    const session = this.sessions.get(agentId);
    if (!session) return 'gone';
    const status = await api.roomStatus(this.server, session.roomHash);
    if (status === 'gone') {
      // SSE missed the destroy event (silent death, race during reconnect,
      // missed publish — root cause doesn't matter, the server is the truth).
      this.closeSession(agentId, 'reconciled-gone');
      void this.sendControlMessage(`${session.name} (${agentId}) cleaned up — room was gone server-side.`);
    } else if (status === 'alive') {
      const quietForMs = Date.now() - session.lastEventAt;
      const STALE_AFTER_MS = 5 * 60 * 1000;
      if (quietForMs > STALE_AFTER_MS) {
        // Diagnostic only — could legitimately be an idle alive SSE OR a
        // silently broken one. Logged so log-grep can correlate complaints
        // ("agent went dark") with the actual quiescent window.
        console.warn(`[${session.name}:${agentId}] SSE quiet for ${Math.round(quietForMs / 1000)}s but room is alive — possible silent SSE death.`);
      }
    }
    return status;
  }

  // Reconcile every session in parallel. Used by sendList and by the
  // periodic background tick. Returns a summary so callers can log /
  // surface cleanup counts. Errors per session are swallowed inside
  // reconcileSession (they become 'unknown'), so this never throws.
  async reconcileAll(): Promise<{ cleaned: string[]; alive: number; unknown: number }> {
    const ids = Array.from(this.sessions.keys());
    const results = await Promise.all(ids.map(async (id) => ({ id, status: await this.reconcileSession(id) })));
    const cleaned = results.filter((r) => r.status === 'gone').map((r) => r.id);
    const alive = results.filter((r) => r.status === 'alive').length;
    const unknown = results.filter((r) => r.status === 'unknown').length;
    return { cleaned, alive, unknown };
  }

  listRunning(): Array<{ agentId: string; name: string }> {
    return Array.from(this.sessions.values()).map((s) => ({
      agentId: s.agentId,
      name: s.name,
    }));
  }

  getRoomInfo(agentId: string): { name: string; roomSecret: string; roomPassword: string } | null {
    const s = this.sessions.get(agentId);
    if (!s) return null;
    return { name: s.name, roomSecret: s.roomSecret, roomPassword: s.roomPassword };
  }

  // Close in-process resources without touching the persisted rooms file. Used on
  // daemon shutdown so the next start can restore via loadActiveRooms(). The on-disk
  // record is already current — every successful turn persists the rotated sessionId.
  detachAll(): void {
    for (const [, session] of this.sessions) {
      session.sse.close();
      session.presence.stop();
    }
    this.sessions.clear();
  }

  private async persistRooms(): Promise<void> {
    const rooms: ActiveRoom[] = Array.from(this.sessions.values()).map((s) => ({
      agentId: s.agentId,
      name: s.name,
      roomHash: s.roomHash,
      roomSecret: s.roomSecret,
      roomPassword: s.roomPassword,
      participantToken: s.participantToken,
      subscriberJwt: s.subscriberJwt,
      sessionId: s.sessionId,
      bound: s.bound,
      boundPubkey: s.boundPubkey ?? undefined,
      // Prune the replay ledger to the TTL window + count cap before serializing
      // so rooms.json can't grow unbounded across restarts.
      seenMsgIds: pruneSeenMsgIds(Object.fromEntries(s.seenMsgIds)),
      pid: 0,
    }));
    await saveActiveRooms(rooms);
  }
}
