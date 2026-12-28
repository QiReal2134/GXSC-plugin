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
  onFallback?: (info: GamePeerDiagnostic) => void;
  currentRound: () => number | undefined;
}

const NEGOTIATION_TIMEOUT_MS = 15_000;
const ICE_GATHER_TIMEOUT_MS = 3_500;
const ICE_PUBLIC_GRACE_MS = 400;
const ICE_DISCONNECT_GRACE_MS = 4_000;
const PEER_STALL_TIMEOUT_MS = 6_000;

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
  const timeout = setTimeout(() => close('negotiation-timeout'), NEGOTIATION_TIMEOUT_MS);

  function close(reason = 'manual') {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    if (disconnectTimer) {
      clearTimeout(disconnectTimer);
      disconnectTimer = undefined;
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
  channel.onopen = () => {
    if (closed) return;
    clearTimeout(timeout);
    if (disconnectTimer) {
      clearTimeout(disconnectTimer);
      disconnectTimer = undefined;
    }
    lastReceivedAt = performance.now();
    callbacks.onTransport('p2p');
  };
  channel.onmessage = ({ data }) => {
    if (closed || typeof data !== 'string' || data.length > 1024) return;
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
    callbacks.onState({ ...packet, slot: mySlot === 0 ? 1 : 0 });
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
      if (channel.bufferedAmount > 4096) return true; // Drop instead of queueing old positions.
      try {
        channel.send(JSON.stringify({ ...state, seq: ++sent }));
        return true;
      } catch {
        close('send-error');
        return false;
      }
    },
    close: () => close('manual'),
  };
}
