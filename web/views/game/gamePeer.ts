import { z } from 'zod';
import {
  gameMatchStateSyncSchema,
  type GameMatchSignal,
  type GameMatchState,
  type GamePeerSession,
} from '@shared/schemas/game';
import type { PeerStatePacket } from './levelDevilController';

const frameSchema = gameMatchStateSyncSchema.extend({
  seq: z.number().int().nonnegative().safe(),
});

export type GameTransport = 'connecting' | 'p2p' | 'relay';

export interface GamePeerDiagnostic {
  reason: string;
  iceState?: RTCIceConnectionState;
  gatheringState?: RTCIceGatheringState;
  candidates: { host: number; srflx: number; relay: number };
}

export interface GamePeer {
  receiveSignal(signal: GameMatchSignal): Promise<void>;
  /** False means the caller should relay this frame over HTTP instead. */
  send(state: GameMatchState): boolean;
  close(): void;
}

interface PeerCallbacks {
  signal: (signal: GameMatchSignal) => Promise<{ ok: boolean }>;
  onState: (packet: PeerStatePacket) => void;
  onTransport: (transport: GameTransport) => void;
  onRtt?: (rttMs: number) => void;
  onFallback?: (info: GamePeerDiagnostic) => void;
  currentRound: () => number | undefined;
}

const NEGOTIATION_TIMEOUT_MS = 15_000;
const ICE_GATHER_TIMEOUT_MS = 3_500;
const ICE_PUBLIC_GRACE_MS = 400;
const ICE_DISCONNECT_GRACE_MS = 4_000;
const PEER_STALL_TIMEOUT_MS = 6_000;
const PING_INTERVAL_MS = 1_000;
const MAX_BUFFERED_BYTES = 512;

// Compact zero-allocation binary protocol over unordered/unreliable RTCDataChannel:
// - 0x11 (28 bytes): state frame [type, flags, round, reserved, seq(u32), x(f32), y(f32), vx(f32), vy(f32), respawn(f32)]
// - 0x12 (5 bytes): ping [type, timestampMs(u32)]
// - 0x13 (5 bytes): pong [type, timestampMs(u32)]
const BIN_STATE = 0x11;
const BIN_PING = 0x12;
const BIN_PONG = 0x13;
const BIN_STATE_LEN = 28;
const BIN_PING_LEN = 5;

const FLAG_DEAD = 1 << 0;
const FLAG_FACING_LEFT = 1 << 1;
const FLAG_LEFT = 1 << 2;
const FLAG_RIGHT = 1 << 3;
const FLAG_JUMP = 1 << 4;
const FLAG_DOWN = 1 << 5;

const stateBuf = new ArrayBuffer(BIN_STATE_LEN);
const stateView = new DataView(stateBuf);

export function encodePeerStateBinary(state: GameMatchState, seq: number): ArrayBuffer {
  let flags = 0;
  if (state.dead) flags |= FLAG_DEAD;
  if (state.facing < 0) flags |= FLAG_FACING_LEFT;
  if (state.inputs.left) flags |= FLAG_LEFT;
  if (state.inputs.right) flags |= FLAG_RIGHT;
  if (state.inputs.jump) flags |= FLAG_JUMP;
  if (state.inputs.down) flags |= FLAG_DOWN;

  stateView.setUint8(0, BIN_STATE);
  stateView.setUint8(1, flags);
  stateView.setUint8(2, state.round & 0xff);
  stateView.setUint8(3, 0);
  stateView.setUint32(4, seq >>> 0, true);
  stateView.setFloat32(8, state.x, true);
  stateView.setFloat32(12, state.y, true);
  stateView.setFloat32(16, state.vx, true);
  stateView.setFloat32(20, state.vy, true);
  stateView.setFloat32(24, Math.max(0, state.respawnDelay), true);
  return stateBuf.slice(0);
}

export function decodePeerStateBinary(
  buffer: ArrayBuffer,
  matchId: string,
  slot: 0 | 1
): (PeerStatePacket & { seq: number }) | null {
  if (buffer.byteLength !== BIN_STATE_LEN) return null;
  const v = new DataView(buffer);
  if (v.getUint8(0) !== BIN_STATE) return null;
  const flags = v.getUint8(1);
  const round = v.getUint8(2);
  const seq = v.getUint32(4, true);
  const x = v.getFloat32(8, true);
  const y = v.getFloat32(12, true);
  const vx = v.getFloat32(16, true);
  const vy = v.getFloat32(20, true);
  const respawnDelay = v.getFloat32(24, true);
  if (
    round < 1 || round > 99 ||
    !Number.isFinite(x) || x < -2000 || x > 5000 ||
    !Number.isFinite(y) || y < -2000 || y > 5000 ||
    !Number.isFinite(vx) || vx < -5000 || vx > 5000 ||
    !Number.isFinite(vy) || vy < -5000 || vy > 5000 ||
    !Number.isFinite(respawnDelay) || respawnDelay < 0 || respawnDelay > 10
  ) {
    return null;
  }
  return {
    matchId,
    round,
    slot,
    seq,
    x,
    y,
    vx,
    vy,
    facing: (flags & FLAG_FACING_LEFT) ? -1 : 1,
    dead: Boolean(flags & FLAG_DEAD),
    respawnDelay,
    inputs: {
      left: Boolean(flags & FLAG_LEFT),
      right: Boolean(flags & FLAG_RIGHT),
      jump: Boolean(flags & FLAG_JUMP),
      down: Boolean(flags & FLAG_DOWN),
    },
  };
}

function encodePingFrame(type: number, tsMs: number): ArrayBuffer {
  const b = new ArrayBuffer(BIN_PING_LEN);
  const v = new DataView(b);
  v.setUint8(0, type);
  v.setUint32(1, (Math.round(tsMs) >>> 0), true);
  return b;
}

export function createGamePeer(
  { matchId, sessionId, stunUrls }: GamePeerSession,
  mySlot: 0 | 1,
  callbacks: PeerCallbacks
): GamePeer | null {
  const candidates = { host: 0, srflx: 0, relay: 0 };
  let pc: RTCPeerConnection | undefined;
  let channel: RTCDataChannel;
  try {
    // Separate iceServers entries avoid multi-URL array quirks on older browsers (e.g. Firefox 115).
    pc = new RTCPeerConnection({
      iceServers: stunUrls.map((url) => ({ urls: url })),
    });
    // Fixed channel on both ends. Each snapshot supersedes all earlier ones.
    channel = pc.createDataChannel('state', {
      negotiated: true, id: 0, ordered: false, maxRetransmits: 0,
    });
    channel.binaryType = 'arraybuffer';
  } catch {
    pc?.close();
    callbacks.onFallback?.({ reason: 'init-error', candidates });
    callbacks.onTransport('relay');
    return null;
  }
  const connection = pc;
  let closed = false;
  let acceptedSignal = false;
  let sent = 0;
  let received = -1;
  let lastReceivedAt = 0;
  let finishGathering: (() => void) | undefined;
  let disconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  const timeout = setTimeout(() => close('negotiation-timeout'), NEGOTIATION_TIMEOUT_MS);

  function close(reason = 'manual') {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    if (disconnectTimer) {
      clearTimeout(disconnectTimer);
      disconnectTimer = undefined;
    }
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = undefined;
    }
    finishGathering?.();
    connection.onicecandidate = null;
    connection.oniceconnectionstatechange = null;
    connection.onicegatheringstatechange = null;
    channel.onopen = null;
    channel.onclose = null;
    channel.onerror = null;
    channel.onmessage = null;
    const iceState = connection.iceConnectionState;
    const gatheringState = connection.iceGatheringState;
    try {
      channel.close();
    } catch {
      /* ignore */
    }
    try {
      connection.close();
    } catch {
      /* ignore */
    }
    if (reason !== 'manual') {
      callbacks.onFallback?.({ reason, iceState, gatheringState, candidates: { ...candidates } });
    }
    callbacks.onTransport('relay');
  }

  function recordCandidate(raw: string | undefined) {
    if (!raw) return;
    const match = /\btyp\s+(host|srflx|relay)\b/i.exec(raw);
    const typ = match?.[1]?.toLowerCase();
    if (typ === 'host' || typ === 'srflx' || typ === 'relay') {
      candidates[typ] += 1;
    }
  }

  // Batch ICE candidates into one offer/answer. Proceed shortly after a public
  // reflexive/relay candidate arrives so one unreachable STUN cannot stall setup.
  async function describe(type: GameMatchSignal['type']) {
    const description = type === 'offer' ? await connection.createOffer() : await connection.createAnswer();
    if (closed) return;
    await connection.setLocalDescription(description);
    if (closed) return;
    if (connection.iceGatheringState !== 'complete') {
      await new Promise<void>((resolve) => {
        let earlyTimer: ReturnType<typeof setTimeout> | undefined;
        const timer = setTimeout(done, ICE_GATHER_TIMEOUT_MS);
        function done() {
          clearTimeout(timer);
          if (earlyTimer) {
            clearTimeout(earlyTimer);
            earlyTimer = undefined;
          }
          connection.onicegatheringstatechange = null;
          connection.onicecandidate = null;
          finishGathering = undefined;
          resolve();
        }
        finishGathering = done;
        connection.onicegatheringstatechange = () => {
          if (connection.iceGatheringState === 'complete') done();
        };
        connection.onicecandidate = (ev) => {
          if (!ev?.candidate) {
            done();
            return;
          }
          recordCandidate(ev.candidate.candidate);
          if (!earlyTimer && (candidates.srflx > 0 || candidates.relay > 0)) {
            earlyTimer = setTimeout(done, ICE_PUBLIC_GRACE_MS);
          }
        };
      });
    }
    if (closed) return;
    const sdp = connection.localDescription?.sdp;
    if (!sdp) {
      close('empty-sdp');
      return;
    }
    const res = await callbacks.signal({ matchId, sessionId, type, sdp });
    if (!res.ok) close('signal-rejected');
  }

  callbacks.onTransport('connecting');
  connection.oniceconnectionstatechange = () => {
    if (closed) return;
    const state = connection.iceConnectionState;
    if (state === 'connected' || state === 'completed') {
      if (disconnectTimer) {
        clearTimeout(disconnectTimer);
        disconnectTimer = undefined;
      }
    } else if (state === 'disconnected') {
      if (!disconnectTimer) {
        disconnectTimer = setTimeout(() => {
          disconnectTimer = undefined;
          close('ice-disconnected');
        }, ICE_DISCONNECT_GRACE_MS);
      }
    } else if (state === 'failed' || state === 'closed') {
      close(`ice-${state}`);
    }
  };
  channel.onclose = () => close('channel-closed');
  channel.onerror = () => close('channel-error');
  function sendPing() {
    if (closed || channel.readyState !== 'open') return;
    try {
      channel.send(encodePingFrame(BIN_PING, performance.now()));
    } catch {
      /* ignore transient ping error */
    }
  }

  channel.onopen = () => {
    if (closed) return;
    clearTimeout(timeout);
    if (disconnectTimer) {
      clearTimeout(disconnectTimer);
      disconnectTimer = undefined;
    }
    lastReceivedAt = performance.now();
    callbacks.onTransport('p2p');
    sendPing();
    pingTimer = setInterval(sendPing, PING_INTERVAL_MS);
  };
  channel.onmessage = ({ data }) => {
    if (closed) return;
    const remoteSlot: 0 | 1 = mySlot === 0 ? 1 : 0;

    if (data instanceof ArrayBuffer) {
      if (data.byteLength === BIN_PING_LEN) {
        const v = new DataView(data);
        const type = v.getUint8(0);
        if (type === BIN_PING) {
          lastReceivedAt = performance.now();
          try {
            channel.send(encodePingFrame(BIN_PONG, v.getUint32(1, true)));
          } catch {
            /* ignore */
          }
          return;
        }
        if (type === BIN_PONG) {
          const now = performance.now();
          lastReceivedAt = now;
          const sentTs = v.getUint32(1, true);
          const rtt = ((Math.round(now) >>> 0) - sentTs) >>> 0;
          if (rtt < 10_000) callbacks.onRtt?.(rtt);
          return;
        }
      }
      const pkt = decodePeerStateBinary(data, matchId, remoteSlot);
      if (!pkt || pkt.round !== callbacks.currentRound() || pkt.seq <= received) return;
      received = pkt.seq;
      lastReceivedAt = performance.now();
      callbacks.onState(pkt);
      return;
    }

    // Backward-compatible JSON fallback for older peers.
    if (typeof data !== 'string' || data.length > 1024) return;
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      return;
    }
    const result = frameSchema.safeParse(raw);
    if (!result.success) return;
    const { seq, ...packet } = result.data;
    if (packet.matchId !== matchId || packet.round !== callbacks.currentRound() || seq <= received) return;
    received = seq;
    lastReceivedAt = performance.now();
    callbacks.onState({ ...packet, seq, slot: remoteSlot });
  };

  if (mySlot === 0) void describe('offer').catch(() => close('offer-error'));
  return {
    async receiveSignal(signal) {
      if (closed || acceptedSignal || signal.matchId !== matchId || signal.sessionId !== sessionId) return;
      if (signal.type !== (mySlot === 0 ? 'answer' : 'offer')) return;
      acceptedSignal = true;
      try {
        await connection.setRemoteDescription({ type: signal.type, sdp: signal.sdp });
        if (!closed && mySlot === 1) await describe('answer');
      } catch {
        close('remote-sdp-error');
      }
    },
    send(state) {
      if (closed || channel.readyState !== 'open') return false;
      if (performance.now() - lastReceivedAt > PEER_STALL_TIMEOUT_MS) {
        close('peer-stalled');
        return false;
      }
      if (channel.bufferedAmount > MAX_BUFFERED_BYTES) return true; // Drop instead of queueing old positions.
      try {
        channel.send(encodePeerStateBinary(state, ++sent));
        return true;
      } catch {
        close('send-error');
        return false;
      }
    },
    close: () => close('manual'),
  };
}
