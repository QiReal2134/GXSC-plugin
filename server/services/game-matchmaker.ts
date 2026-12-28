/* ==========================================================================
   Level Devil Online 2P Matchmaker & Realtime SSE Relay
   - Quick matchmaking queue (FIFO) + private room code invite
   - WebRTC signaling over SSE + HTTP state relay fallback
   - Server-authoritative round progression, win verification & disconnect grace
   ========================================================================== */

import {
  GAME_VERSUS_RACE_COUNT,
  GAME_VERSUS_WIN_SCORE,
  type GameMatchSignal,
  type GameMatchState,
  type GamePeerSession,
} from '../../../shared/schemas/game';
import { randomId } from '../../../server/services/password';

export interface MatchPlayerInfo {
  userId: string;
  name: string;
  avatarUrl: string | null;
  rating: number;
}

export interface ActiveMatch {
  id: string;
  p1: MatchPlayerInfo;
  p2: MatchPlayerInfo;
  scores: { p1: number; p2: number };
  round: number;
  levelIdx: number;
  roundSeed: number;
  relaySeq: [number, number];
  deck: number[];
  status: 'active' | 'settling' | 'finished';
  createdAt: number;
  roundStartedAt: number;
  updatedAt: number;
  peerSession?: { id: string; next: 'offer' | 'answer' | 'done' };
}

export interface MatchFinishSummary {
  matchId: string;
  p1Score: number;
  p2Score: number;
  winnerSlot: 0 | 1;
  winnerUserId: string;
  finishReason: 'score' | 'forfeit' | 'disconnect';
  ratingDelta: { p1: number; p2: number };
  newRating: { p1: number; p2: number };
}

export type OnMatchFinishFn = (
  match: ActiveMatch,
  winnerSlot: 0 | 1,
  finishReason: 'score' | 'forfeit' | 'disconnect'
) => Promise<{
  ratingDelta: { p1: number; p2: number };
  newRating: { p1: number; p2: number };
}>;

interface StreamClient {
  p2p: boolean;
  send: (event: string, data: unknown) => void;
  close?: () => void;
}

interface QueueEntry {
  player: MatchPlayerInfo;
  renewedAt: number;
}

interface WaitingRoom {
  code: string;
  host: MatchPlayerInfo;
  createdAt: number;
}

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_TTL_MS = 10 * 60_000;
const MATCH_IDLE_TTL_MS = 15 * 60_000;
const QUEUE_TTL_MS = 60_000;
const DISCONNECT_GRACE_MS = 12_000;
const DISCONNECT_RETRY_MS = 30_000;
const MAX_STREAMS_PER_USER = 3;
const MIN_ROUND_DURATION_MS = 1500;

function buildShuffledDeck(): number[] {
  const deck = Array.from({ length: GAME_VERSUS_RACE_COUNT }, (_, i) => i);
  for (let i = deck.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = deck[i]!;
    deck[i] = deck[j]!;
    deck[j] = tmp;
  }
  return deck;
}

function generateRoundSeed(): number {
  return Math.floor(Math.random() * 0x100000000) >>> 0;
}

function drawNextLevel(deck: number[]): number {
  if (deck.length === 0) {
    deck.push(...buildShuffledDeck());
  }
  return deck.pop() ?? 0;
}

function generateRoomCode(existing: Map<string, WaitingRoom>): string {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    let code = '';
    for (let i = 0; i < 6; i += 1) {
      code += ROOM_CODE_ALPHABET[Math.floor(Math.random() * ROOM_CODE_ALPHABET.length)];
    }
    if (!existing.has(code)) return code;
  }
  return randomId('RM').slice(-6).toUpperCase();
}

export function computeEloUpdate(
  ratingA: number,
  ratingB: number,
  winnerSlot: 0 | 1
): { ratingDelta: { p1: number; p2: number }; newRating: { p1: number; p2: number } } {
  const k = 32;
  const expectedA = 1 / (1 + Math.pow(10, (ratingB - ratingA) / 400));
  const actualA = winnerSlot === 0 ? 1 : 0;
  const deltaA = Math.round(k * (actualA - expectedA));
  const deltaB = -deltaA;
  const nextA = Math.max(100, ratingA + deltaA);
  const nextB = Math.max(100, ratingB + deltaB);
  return {
    ratingDelta: { p1: nextA - ratingA, p2: nextB - ratingB },
    newRating: { p1: nextA, p2: nextB },
  };
}

export class GameMatchmaker {
  private readonly now: () => number;
  private readonly minRoundDurationMs: number;

  constructor(
    private readonly stunUrls: string[] = [],
    opts: { now?: () => number; minRoundDurationMs?: number } = {},
  ) {
    this.now = opts.now ?? (() => Date.now());
    this.minRoundDurationMs = opts.minRoundDurationMs ?? MIN_ROUND_DURATION_MS;
  }

  private readonly streams = new Map<string, Set<StreamClient>>();
  private readonly queue = new Map<string, QueueEntry>();
  private readonly rooms = new Map<string, WaitingRoom>();
  private readonly userToRoom = new Map<string, string>();
  private readonly matches = new Map<string, ActiveMatch>();
  private readonly userToMatch = new Map<string, string>();
  private readonly disconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();

  renewQueue(userId: string) {
    const entry = this.queue.get(userId);
    if (entry && this.streams.has(userId)) entry.renewedAt = this.now();
  }

  private cleanupStale(nowMs = this.now()): void {
    for (const [uid, entry] of this.queue) {
      if (nowMs - entry.renewedAt >= QUEUE_TTL_MS) this.queue.delete(uid);
    }
    for (const [code, room] of this.rooms.entries()) {
      if (nowMs - room.createdAt > ROOM_TTL_MS) {
        this.rooms.delete(code);
        if (this.userToRoom.get(room.host.userId) === code) {
          this.userToRoom.delete(room.host.userId);
        }
      }
    }
    for (const [matchId, match] of this.matches.entries()) {
      // Direct games have no periodic state POSTs while both streams are live.
      if (match.status === 'settling' || match.peerSession?.next === 'done') continue;
      if (nowMs - match.updatedAt > MATCH_IDLE_TTL_MS) {
        this.matches.delete(matchId);
        if (this.userToMatch.get(match.p1.userId) === matchId) this.userToMatch.delete(match.p1.userId);
        if (this.userToMatch.get(match.p2.userId) === matchId) this.userToMatch.delete(match.p2.userId);
      }
    }
  }

  getLobbyCounts(): { queuedCount: number; activeMatches: number; waitingRooms: number } {
    this.cleanupStale();
    return {
      queuedCount: this.queue.size,
      activeMatches: this.matches.size,
      waitingRooms: this.rooms.size,
    };
  }

  serializeMatchForUser(match: ActiveMatch, userId: string) {
    const mySlot: 0 | 1 = match.p1.userId === userId ? 0 : 1;
    return {
      matchId: match.id,
      mySlot,
      p1: match.p1,
      p2: match.p2,
      scores: { ...match.scores },
      round: match.round,
      levelIdx: match.levelIdx,
      seed: match.roundSeed,
      winScore: GAME_VERSUS_WIN_SCORE,
    };
  }

  private pushToUser(userId: string, event: string, data: unknown): void {
    const clients = this.streams.get(userId);
    if (!clients || clients.size === 0) return;
    for (const client of clients) {
      try {
        client.send(event, data);
      } catch {
        /* ignore broken stream */
      }
    }
  }

  registerStream(
    userId: string,
    send: (event: string, data: unknown) => void,
    onMatchFinish: OnMatchFinishFn,
    p2p = false,
    close?: () => void
  ): () => void {
    this.cleanupStale();
    const client: StreamClient = { p2p, send, close };
    let set = this.streams.get(userId);
    if (!set) {
      set = new Set();
      this.streams.set(userId, set);
    }
    while (set.size >= MAX_STREAMS_PER_USER) {
      const oldest = set.values().next().value;
      if (!oldest) break;
      set.delete(oldest);
      try {
        oldest.close?.();
      } catch {
        /* ignore broken stream close */
      }
    }
    set.add(client);
    this.renewQueue(userId);

    const existingTimer = this.disconnectTimers.get(userId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.disconnectTimers.delete(userId);
    }

    // Push immediate snapshot so reconnects resume cleanly
    const matchId = this.userToMatch.get(userId);
    const match = matchId ? this.matches.get(matchId) : undefined;
    if (match && match.status === 'active') {
      client.send('match_found', this.serializeMatchForUser(match, userId));
      this.refreshPeerSession(match);
    } else if (this.queue.has(userId)) {
      client.send('queue_status', { state: 'queued', queuedCount: this.queue.size });
    } else if (this.userToRoom.has(userId)) {
      client.send('room_waiting', { code: this.userToRoom.get(userId) });
    } else {
      client.send('connected', { ok: true });
    }

    return () => {
      const currentSet = this.streams.get(userId);
      if (currentSet?.delete(client)) {
        if (currentSet.size === 0) {
          this.streams.delete(userId);
          this.scheduleDisconnectGrace(userId, onMatchFinish);
        }
        const activeId = this.userToMatch.get(userId);
        const active = activeId && this.matches.get(activeId);
        if (active) this.refreshPeerSession(active);
      }
    };
  }

  private latestStream(userId: string): StreamClient | undefined {
    const clients = this.streams.get(userId);
    if (!clients || clients.size === 0) return undefined;
    let last: StreamClient | undefined;
    for (const c of clients) last = c;
    return last;
  }

  // Start once both players have an active P2P-capable stream. Targeting only
  // the latest stream per user prevents stale mobile reconnect sockets or an
  // extra tab from permanently suppressing negotiation or racing on answers.
  private refreshPeerSession(match: ActiveMatch): void {
    const players = [match.p1.userId, match.p2.userId] as const;
    const latest = players.map((id) => this.latestStream(id));
    const ready = latest.every((c) => Boolean(c?.p2p));
    if (!ready && !match.peerSession) return;
    match.updatedAt = this.now();
    if (!ready) {
      delete match.peerSession;
      for (const id of players) this.pushToUser(id, 'peer_stop', { matchId: match.id });
      return;
    }
    const sessionId = randomId('rtc');
    match.peerSession = { id: sessionId, next: 'offer' };
    const session: GamePeerSession = { matchId: match.id, sessionId, stunUrls: this.stunUrls };
    for (let i = 0; i < players.length; i += 1) {
      const target = latest[i];
      const clients = this.streams.get(players[i]!);
      if (clients) {
        for (const c of clients) {
          if (c !== target) {
            try { c.send('peer_stop', { matchId: match.id }); } catch { /* ignore */ }
          }
        }
      }
      try { target?.send('peer_connect', session); } catch { /* ignore */ }
    }
  }

  relaySignal(userId: string, signal: GameMatchSignal): boolean {
    const match = this.matches.get(signal.matchId);
    const session = match?.peerSession;
    if (!match || match.status !== 'active' || !session || session.id !== signal.sessionId) return false;
    if (session.next !== signal.type) return false;
    const offer = signal.type === 'offer';
    if (userId !== (offer ? match.p1 : match.p2).userId) return false;
    session.next = offer ? 'answer' : 'done';
    const recipient = this.latestStream((offer ? match.p2 : match.p1).userId);
    try { recipient?.send('peer_signal', signal); } catch { /* ignore */ }
    return true;
  }

  private scheduleDisconnectGrace(userId: string, onMatchFinish: OnMatchFinishFn, delayMs = DISCONNECT_GRACE_MS): void {
    if (this.disconnectTimers.has(userId)) return;
    const timer = setTimeout(() => {
      this.disconnectTimers.delete(userId);
      if (this.streams.has(userId)) return;

      // Remove from queue if disconnected
      this.queue.delete(userId);
      const roomCode = this.userToRoom.get(userId);
      if (roomCode) {
        this.userToRoom.delete(userId);
        this.rooms.delete(roomCode);
      }

      // Forfeit active match if still disconnected
      const matchId = this.userToMatch.get(userId);
      if (matchId) {
        void this.finishByLeave(userId, matchId, 'disconnect', onMatchFinish).catch(error => {
          console.error('[game] 对局结算失败，将在稍后重试', matchId, error);
          if (!this.streams.has(userId) && this.userToMatch.get(userId) === matchId && this.matches.has(matchId)) {
            this.scheduleDisconnectGrace(userId, onMatchFinish, DISCONNECT_RETRY_MS);
          }
        });
      }
    }, delayMs);
    timer.unref?.();
    this.disconnectTimers.set(userId, timer);
  }

  private removeUserFromWaiting(userId: string): void {
    this.queue.delete(userId);
    const existingCode = this.userToRoom.get(userId);
    if (existingCode) {
      this.userToRoom.delete(userId);
      this.rooms.delete(existingCode);
    }
  }

  private createActiveMatch(p1: MatchPlayerInfo, p2: MatchPlayerInfo): ActiveMatch {
    const deck = buildShuffledDeck();
    const levelIdx = drawNextLevel(deck);
    const now = this.now();
    const match: ActiveMatch = {
      id: randomId('ldm'),
      p1,
      p2,
      scores: { p1: 0, p2: 0 },
      round: 1,
      levelIdx,
      roundSeed: generateRoundSeed(),
      relaySeq: [-1, -1],
      deck,
      status: 'active',
      createdAt: now,
      roundStartedAt: now,
      updatedAt: now,
    };
    this.matches.set(match.id, match);
    this.userToMatch.set(p1.userId, match.id);
    this.userToMatch.set(p2.userId, match.id);

    this.pushToUser(p1.userId, 'match_found', this.serializeMatchForUser(match, p1.userId));
    this.pushToUser(p2.userId, 'match_found', this.serializeMatchForUser(match, p2.userId));
    this.refreshPeerSession(match);
    return match;
  }

  enqueue(player: MatchPlayerInfo): {
    status: 'matched' | 'queued' | 'offline';
    match?: ReturnType<GameMatchmaker['serializeMatchForUser']>;
    queuedCount: number;
  } {
    this.cleanupStale();
    if (!this.streams.has(player.userId)) return { status: 'offline', queuedCount: this.queue.size };
    const existingMatchId = this.userToMatch.get(player.userId);
    if (existingMatchId) {
      const existingMatch = this.matches.get(existingMatchId);
      if (existingMatch) {
        return {
          status: 'matched',
          match: this.serializeMatchForUser(existingMatch, player.userId),
          queuedCount: this.queue.size,
        };
      }
    }

    this.removeUserFromWaiting(player.userId);

    // Find first waiting opponent
    let opponentEntry: QueueEntry | null = null;
    for (const [uid, entry] of this.queue.entries()) {
      if (uid !== player.userId && this.streams.has(uid)) {
        opponentEntry = entry;
        this.queue.delete(uid);
        break;
      }
    }

    if (opponentEntry) {
      const match = this.createActiveMatch(opponentEntry.player, player);
      return {
        status: 'matched',
        match: this.serializeMatchForUser(match, player.userId),
        queuedCount: this.queue.size,
      };
    }

    this.queue.set(player.userId, { player, renewedAt: this.now() });
    return { status: 'queued', queuedCount: this.queue.size };
  }

  cancelWaiting(userId: string): void {
    this.removeUserFromWaiting(userId);
  }

  createRoom(player: MatchPlayerInfo): { code: string } | { error: string } {
    this.cleanupStale();
    const existingMatchId = this.userToMatch.get(player.userId);
    if (existingMatchId && this.matches.has(existingMatchId)) {
      return { error: '你当前已在一场对局中' };
    }
    this.removeUserFromWaiting(player.userId);
    const code = generateRoomCode(this.rooms);
    this.rooms.set(code, { code, host: player, createdAt: this.now() });
    this.userToRoom.set(player.userId, code);
    return { code };
  }

  joinRoom(
    player: MatchPlayerInfo,
    rawCode: string
  ): { match: ReturnType<GameMatchmaker['serializeMatchForUser']> } | { error: string } {
    this.cleanupStale();
    const code = rawCode.trim().toUpperCase();
    const room = this.rooms.get(code);
    if (!room) {
      return { error: '房间不存在或已过期' };
    }
    if (room.host.userId === player.userId) {
      return { error: '不能加入自己创建的房间' };
    }
    const existingMatchId = this.userToMatch.get(player.userId);
    if (existingMatchId && this.matches.has(existingMatchId)) {
      return { error: '你当前已在一场对局中' };
    }

    this.rooms.delete(code);
    this.userToRoom.delete(room.host.userId);
    this.removeUserFromWaiting(player.userId);

    const match = this.createActiveMatch(room.host, player);
    return { match: this.serializeMatchForUser(match, player.userId) };
  }

  relayState(userId: string, payload: GameMatchState & { seq?: number }): boolean {
    const match = this.matches.get(payload.matchId);
    if (!match || match.status !== 'active' || match.round !== payload.round) return false;
    let slot: 0 | 1;
    let opponentId: string;
    if (match.p1.userId === userId) {
      slot = 0;
      opponentId = match.p2.userId;
    } else if (match.p2.userId === userId) {
      slot = 1;
      opponentId = match.p1.userId;
    } else {
      return false;
    }
    if (typeof payload.seq === 'number') {
      if (payload.seq <= match.relaySeq[slot]) return true;
      match.relaySeq[slot] = payload.seq;
    }
    match.updatedAt = this.now();
    this.pushToUser(opponentId, 'peer_state', {
      ...payload,
      slot,
    });
    return true;
  }

  async claimRoundWin(
    userId: string,
    matchId: string,
    round: number,
    onMatchFinish: OnMatchFinishFn
  ): Promise<{ accepted: boolean; finished?: boolean }> {
    const match = this.matches.get(matchId);
    if (!match || match.status !== 'active') return { accepted: false };
    if (match.round !== round) return { accepted: false };
    const nowMs = this.now();
    if (this.minRoundDurationMs > 0 && nowMs - match.roundStartedAt < this.minRoundDurationMs) {
      return { accepted: false };
    }

    let winnerSlot: 0 | 1;
    if (match.p1.userId === userId) winnerSlot = 0;
    else if (match.p2.userId === userId) winnerSlot = 1;
    else return { accepted: false };

    if (winnerSlot === 0) match.scores.p1 += 1;
    else match.scores.p2 += 1;
    match.updatedAt = nowMs;

    if (match.scores.p1 >= GAME_VERSUS_WIN_SCORE || match.scores.p2 >= GAME_VERSUS_WIN_SCORE) {
      try {
        await this.settle(match, winnerSlot, 'score', onMatchFinish);
      } catch (error) {
        // Retrying this round must not count the winning point twice.
        if (winnerSlot === 0) match.scores.p1 -= 1;
        else match.scores.p2 -= 1;
        throw error;
      }
      return { accepted: true, finished: true };
    }

    match.round += 1;
    match.roundStartedAt = nowMs;
    match.levelIdx = drawNextLevel(match.deck);
    match.roundSeed = generateRoundSeed();
    match.relaySeq = [-1, -1];
    const nextRoundPayload = {
      matchId: match.id,
      round: match.round,
      levelIdx: match.levelIdx,
      seed: match.roundSeed,
      scores: { ...match.scores },
      lastWinnerSlot: winnerSlot,
    };
    this.pushToUser(match.p1.userId, 'round_start', nextRoundPayload);
    this.pushToUser(match.p2.userId, 'round_start', nextRoundPayload);
    return { accepted: true, finished: false };
  }

  async finishByLeave(
    userId: string,
    matchId: string | undefined,
    reason: 'forfeit' | 'disconnect',
    onMatchFinish: OnMatchFinishFn
  ): Promise<boolean> {
    const resolvedId = matchId || this.userToMatch.get(userId);
    if (!resolvedId) return false;
    const match = this.matches.get(resolvedId);
    if (!match || match.status !== 'active') return false;

    let winnerSlot: 0 | 1;
    if (match.p1.userId === userId) winnerSlot = 1;
    else if (match.p2.userId === userId) winnerSlot = 0;
    else return false;

    await this.settle(match, winnerSlot, reason, onMatchFinish);
    return true;
  }

  private async settle(
    match: ActiveMatch,
    winnerSlot: 0 | 1,
    reason: MatchFinishSummary['finishReason'],
    onMatchFinish: OnMatchFinishFn
  ): Promise<void> {
    // Reserve both players until commit; a failed write can then be retried.
    match.status = 'settling';
    let ratingRes: Awaited<ReturnType<OnMatchFinishFn>>;
    try {
      ratingRes = await onMatchFinish(match, winnerSlot, reason);
    } catch (error) {
      match.status = 'active';
      match.updatedAt = this.now();
      throw error;
    }
    match.status = 'finished';
    this.matches.delete(match.id);
    for (const player of [match.p1, match.p2]) {
      if (this.userToMatch.get(player.userId) === match.id) this.userToMatch.delete(player.userId);
    }

    const summary: MatchFinishSummary = {
      matchId: match.id,
      p1Score: match.scores.p1,
      p2Score: match.scores.p2,
      winnerSlot,
      winnerUserId: winnerSlot === 0 ? match.p1.userId : match.p2.userId,
      finishReason: reason,
      ratingDelta: ratingRes.ratingDelta,
      newRating: ratingRes.newRating,
    };
    this.pushToUser(match.p1.userId, 'match_end', summary);
    this.pushToUser(match.p2.userId, 'match_end', summary);
  }
}
