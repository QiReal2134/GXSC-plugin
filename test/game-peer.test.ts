import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGamePeer, decodePeerStateBinary } from '../web/views/game/gamePeer';
import type { GameMatchState } from '@shared/schemas/game';

const session = { matchId: 'match', sessionId: 'session', stunUrls: [] };
const frame: GameMatchState = {
  matchId: session.matchId, round: 1, x: 5, y: 42, vx: 2, vy: 0, facing: 1,
  dead: false, respawnDelay: 0, inputs: { left: false, right: true, jump: false, down: false },
};

function setup(slot: 0 | 1, stunUrls: string[] = []) {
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
    iceConnectionState: 'new',
    localDescription: { sdp: 'local' },
    onicecandidate: null as null | ((ev: { candidate: { candidate: string } | null }) => void),
    oniceconnectionstatechange: null as null | (() => void),
    onicegatheringstatechange: null as null | (() => void),
    createDataChannel: vi.fn(() => channel),
    createOffer: vi.fn(async () => ({ type: 'offer' })),
    createAnswer: vi.fn(async () => ({ type: 'answer' })),
    setLocalDescription: vi.fn(),
    setRemoteDescription: vi.fn(),
    close: vi.fn(),
  };
  let iceConfig: RTCConfiguration | undefined;
  vi.stubGlobal('RTCPeerConnection', class {
    constructor(config?: RTCConfiguration) {
      iceConfig = config;
      return pc;
    }
  });
  const callbacks = {
    signal: vi.fn(async () => ({ ok: true })),
    onState: vi.fn(),
    onTransport: vi.fn(),
    onFallback: vi.fn(),
    currentRound: () => 1,
  };
  const peer = createGamePeer({ ...session, stunUrls }, slot, callbacks)!;
  return { peer, channel, pc, getIceConfig: () => iceConfig, ...callbacks };
}

describe('game peer transport', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('batches ICE into the offer, switches from relay to direct and falls back on a stalled channel', async () => {
    const { peer, channel, pc, signal, onTransport, onFallback, getIceConfig } = setup(0, [
      'stun:stun.miwifi.com:3478',
      'stun:stun.cloudflare.com:3478',
    ]);
    expect(getIceConfig()?.iceServers).toEqual([
      { urls: 'stun:stun.miwifi.com:3478' },
      { urls: 'stun:stun.cloudflare.com:3478' },
    ]);
    pc.iceGatheringState = 'gathering';
    expect(peer.send(frame)).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(signal).not.toHaveBeenCalled();
    pc.localDescription.sdp = 'with candidates';
    await vi.advanceTimersByTimeAsync(2500);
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
    const sentBin = channel.send.mock.calls.find((c) => c[0] instanceof ArrayBuffer && c[0].byteLength === 28)?.[0] as ArrayBuffer;
    expect(sentBin).toBeInstanceOf(ArrayBuffer);
    expect(decodePeerStateBinary(sentBin, 'match', 0)).toEqual({ ...frame, slot: 0, seq: 1 });
    channel.bufferedAmount = 1000;
    const beforeDrop = channel.send.mock.calls.length;
    expect(peer.send(frame)).toBe(true);
    expect(channel.send).toHaveBeenCalledTimes(beforeDrop);
    vi.advanceTimersByTime(6100);
    expect(peer.send(frame)).toBe(false);
    expect(onTransport).toHaveBeenLastCalledWith('relay');
    expect(onFallback).toHaveBeenCalledWith(expect.objectContaining({ reason: 'peer-stalled' }));
    expect(pc.close).toHaveBeenCalledOnce();
  });

  it('finishes ICE gathering shortly after receiving a public srflx candidate', async () => {
    const { pc, signal, onFallback } = setup(0, ['stun:stun.miwifi.com:3478']);
    pc.iceGatheringState = 'gathering';
    await vi.advanceTimersByTimeAsync(50);
    pc.localDescription.sdp = 'with srflx';
    pc.onicecandidate?.({ candidate: { candidate: 'candidate:1 1 udp 1686052607 1.2.3.4 54321 typ srflx' } });
    await vi.advanceTimersByTimeAsync(450);
    expect(signal).toHaveBeenCalledWith({
      matchId: 'match', sessionId: 'session', type: 'offer', sdp: 'with srflx',
    });
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('tolerates brief ICE disconnected state and closes only after grace expires', () => {
    const { pc, channel, onTransport, onFallback } = setup(1);
    channel.readyState = 'open';
    channel.onopen();
    pc.iceConnectionState = 'disconnected';
    pc.oniceconnectionstatechange?.();
    vi.advanceTimersByTime(2000);
    pc.iceConnectionState = 'connected';
    pc.oniceconnectionstatechange?.();
    vi.advanceTimersByTime(3000);
    expect(pc.close).not.toHaveBeenCalled();
    pc.iceConnectionState = 'disconnected';
    pc.oniceconnectionstatechange?.();
    vi.advanceTimersByTime(4100);
    expect(pc.close).toHaveBeenCalledOnce();
    expect(onTransport).toHaveBeenLastCalledWith('relay');
    expect(onFallback).toHaveBeenCalledWith(expect.objectContaining({ reason: 'ice-disconnected' }));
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
    const receive = (fields: object) => channel.onmessage?.({ data: JSON.stringify({ ...frame, ...fields }) });
    channel.onmessage?.({ data: 'bad json' });
    receive({ seq: 3, round: 2 });
    receive({ seq: 3, matchId: 'other' });
    receive({ seq: 3, x: 1e6 });
    receive({ seq: 2, slot: 1 });
    receive({ seq: 1 });
    receive({ seq: 2 });
    expect(onState).toHaveBeenCalledOnce();
    expect(onState).toHaveBeenCalledWith({ ...frame, seq: 2, slot: 0 });
    const detachedOnMessage = channel.onmessage;
    peer.close();
    expect(channel.onmessage).toBeNull();
    detachedOnMessage?.({ data: JSON.stringify({ ...frame, seq: 3 }) });
    expect(onState).toHaveBeenCalledOnce();
  });

  it('cleans up on negotiation timeout or exit during ICE gathering', async () => {
    const guest = setup(1);
    vi.advanceTimersByTime(15000);
    expect(guest.onTransport).toHaveBeenLastCalledWith('relay');
    expect(guest.onFallback).toHaveBeenCalledWith(expect.objectContaining({ reason: 'negotiation-timeout' }));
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
