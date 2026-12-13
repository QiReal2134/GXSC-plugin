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
  currentRound: () => number | undefined;
}

export function createGamePeer(
  { matchId, sessionId, stunUrls }: GamePeerSession,
  mySlot: 0 | 1,
  callbacks: PeerCallbacks
): GamePeer | null {
  let pc: RTCPeerConnection | undefined;
  let channel: RTCDataChannel;
  try {
    pc = new RTCPeerConnection({ iceServers: stunUrls.length ? [{ urls: stunUrls }] : [] });
    // Fixed channel on both ends. Each snapshot supersedes all earlier ones.
    channel = pc.createDataChannel('state', {
      negotiated: true, id: 0, ordered: false, maxRetransmits: 0,
    });
  } catch {
    pc?.close();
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
  const timeout = setTimeout(close, 10_000);

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    finishGathering?.();
    channel.close();
    connection.close();
    callbacks.onTransport('relay');
  }

  // Batch ICE candidates into one offer/answer. Unreachable STUN must not
  // prevent local candidates from working on the same network.
  async function describe(type: GameMatchSignal['type']) {
    const description = type === 'offer' ? await connection.createOffer() : await connection.createAnswer();
    if (closed) return;
    await connection.setLocalDescription(description);
    if (closed) return;
    if (connection.iceGatheringState !== 'complete') {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, 2500);
        function done() {
          clearTimeout(timer);
          connection.onicegatheringstatechange = null;
          finishGathering = undefined;
          resolve();
        }
        finishGathering = done;
        connection.onicegatheringstatechange = () => {
          if (connection.iceGatheringState === 'complete') done();
        };
      });
    }
    if (closed) return;
    const sdp = connection.localDescription?.sdp;
    if (!sdp || !(await callbacks.signal({ matchId, sessionId, type, sdp })).ok) close();
  }

  callbacks.onTransport('connecting');
  connection.oniceconnectionstatechange = () => {
    if (['failed', 'disconnected', 'closed'].includes(connection.iceConnectionState)) close();
  };
  channel.onclose = channel.onerror = close;
  channel.onopen = () => {
    if (closed) return;
    clearTimeout(timeout);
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

  if (mySlot === 0) void describe('offer').catch(close);
  return {
    async receiveSignal(signal) {
      if (closed || acceptedSignal || signal.matchId !== matchId || signal.sessionId !== sessionId) return;
      if (signal.type !== (mySlot === 0 ? 'answer' : 'offer')) return;
      acceptedSignal = true;
      try {
        await connection.setRemoteDescription({ type: signal.type, sdp: signal.sdp });
        if (!closed && mySlot === 1) await describe('answer');
      } catch {
        close();
      }
    },
    send(state) {
      if (closed || channel.readyState !== 'open') return false;
      if (performance.now() - lastReceivedAt > 3000) {
        close();
        return false;
      }
      if (channel.bufferedAmount > 4096) return true; // Drop instead of queueing old positions.
      try {
        channel.send(JSON.stringify({ ...state, seq: ++sent }));
        return true;
      } catch {
        close();
        return false;
      }
    },
    close,
  };
}
