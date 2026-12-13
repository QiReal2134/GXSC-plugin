import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGamePeer } from '../web/views/game/gamePeer';
import type { GameMatchState } from '@shared/schemas/game';

const session = { matchId: 'match', sessionId: 'session', stunUrls: [] };
const frame: GameMatchState = {
  matchId: session.matchId, round: 1, x: 5, y: 42, vx: 2, vy: 0, facing: 1,
  dead: false, respawnDelay: 0, inputs: { left: false, right: true, jump: false, down: false },
};

function setup(slot: 0 | 1) {
  const channel = {
    readyState: 'connecting',
    bufferedAmount: 0,
    send: vi.fn(),
    close: vi.fn(),
    onopen: vi.fn(),
    onmessage: vi.fn(),
  };
  const pc = {
    iceGatheringState: 'complete',
    localDescription: { sdp: 'local' },
    createDataChannel: vi.fn(() => channel),
    createOffer: vi.fn(async () => ({ type: 'offer' })),
    createAnswer: vi.fn(async () => ({ type: 'answer' })),
    setLocalDescription: vi.fn(),
    setRemoteDescription: vi.fn(),
    close: vi.fn(),
  };
  vi.stubGlobal('RTCPeerConnection', class { constructor() { return pc; } });
  const callbacks = {
    signal: vi.fn(async () => ({ ok: true })),
    onState: vi.fn(),
    onTransport: vi.fn(),
    currentRound: () => 1,
  };
  const peer = createGamePeer(session, slot, callbacks)!;
  return { peer, channel, pc, ...callbacks };
}

describe('game peer transport', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('batches ICE into the offer, switches from relay to direct and falls back on a stalled channel', async () => {
    const { peer, channel, pc, signal, onTransport } = setup(0);
    pc.iceGatheringState = 'gathering';
    expect(peer.send(frame)).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(signal).not.toHaveBeenCalled();
    pc.localDescription.sdp = 'with candidates';
    await vi.advanceTimersByTimeAsync(1500);
    expect(signal).toHaveBeenCalledWith({
      matchId: 'match', sessionId: 'session', type: 'offer', sdp: 'with candidates',
    });
    expect(pc.createDataChannel).toHaveBeenCalledWith('state', expect.objectContaining({
      ordered: false, maxRetransmits: 0,
    }));
    channel.readyState = 'open';
    channel.onopen();
    expect(onTransport).toHaveBeenLastCalledWith('p2p');
    expect(peer.send(frame)).toBe(true);
    expect(JSON.parse(channel.send.mock.calls[0]![0])).toEqual({ ...frame, seq: 1 });
    channel.bufferedAmount = 10000;
    expect(peer.send(frame)).toBe(true);
    expect(channel.send).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3100);
    expect(peer.send(frame)).toBe(false);
    expect(onTransport).toHaveBeenLastCalledWith('relay');
    expect(pc.close).toHaveBeenCalledOnce();
  });

  it('answers only the current offer and applies only fresh, valid opponent snapshots', async () => {
    const { peer, channel, pc, signal, onState } = setup(1);
    const offer = { matchId: 'match', sessionId: 'session', type: 'offer', sdp: 'remote' } as const;
    await peer.receiveSignal({ ...offer, sessionId: 'old' });
    expect(pc.setRemoteDescription).not.toHaveBeenCalled();
    await peer.receiveSignal(offer);
    await peer.receiveSignal(offer);
    expect(pc.setRemoteDescription).toHaveBeenCalledOnce();
    expect(signal).toHaveBeenCalledWith({ ...offer, type: 'answer', sdp: 'local' });
    channel.onopen();
    const receive = (fields: object) => channel.onmessage({ data: JSON.stringify({ ...frame, ...fields }) });
    channel.onmessage({ data: 'bad json' });
    receive({ seq: 3, round: 2 });
    receive({ seq: 3, matchId: 'other' });
    receive({ seq: 3, x: 1e6 });
    receive({ seq: 2, slot: 1 });
    receive({ seq: 1 });
    receive({ seq: 2 });
    expect(onState).toHaveBeenCalledOnce();
    expect(onState).toHaveBeenCalledWith({ ...frame, slot: 0 });
    peer.close();
    receive({ seq: 3 });
    expect(onState).toHaveBeenCalledOnce();
  });

  it('cleans up on negotiation timeout or exit during ICE gathering', async () => {
    const guest = setup(1);
    vi.advanceTimersByTime(10000);
    expect(guest.onTransport).toHaveBeenLastCalledWith('relay');
    expect(guest.channel.close).toHaveBeenCalledOnce();
    const host = setup(0);
    host.pc.iceGatheringState = 'gathering';
    await vi.advanceTimersByTimeAsync(100);
    host.peer.close();
    await vi.runAllTimersAsync();
    expect(host.signal).not.toHaveBeenCalled();
    expect(host.pc.close).toHaveBeenCalledOnce();
  });
});
