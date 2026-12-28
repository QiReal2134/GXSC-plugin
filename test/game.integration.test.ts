import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '@server/app';
import { GameMatchmaker, computeEloUpdate, type OnMatchFinishFn } from '../server/services/game-matchmaker';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { users } from '@server/db/schema';
import { hashPassword } from '@server/services/password';
import { MemoryKvStore } from '@server/services/cache-kv';
import { MemoryStorageService } from '@server/services/storage-r2';
import { saveSiteConfig } from '@server/db/queries/config';

const ORIGIN = 'https://wall.school.test';
const SETUP_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';

interface Envelope<T = Record<string, unknown>> {
  success: boolean;
  data?: T;
  error?: { code: string; message: string };
}

function extractSessionCookie(res: Response): string {
  const match = /cardien_session=([^;]+)/.exec(res.headers.get('set-cookie') || '');
  if (!match) throw new Error('Missing session cookie');
  return `cardien_session=${match[1]}`;
}

async function createHarness() {
  const dbHandle: PgliteDbHandle = await createPgliteDb({ applySchema: true });
  let clockMs = Date.now();
  const kv = new MemoryKvStore({ now: () => clockMs });
  await saveSiteConfig(dbHandle.db, { plugins: { game: true } }, true, kv);
  const app = createApp({
    db: dbHandle.db,
    kv,
    storage: new MemoryStorageService(),
    smsSender: { send: async () => ({}) },
    now: () => clockMs,
    env: {
      NODE_ENV: 'production',
      SETUP_TOKEN,
      SITE_ORIGIN: ORIGIN,
      IP_RATE_LIMIT: 500,
    },
  });

  async function req(
    path: string,
    opts: { method?: string; body?: unknown; cookie?: string; ip?: string } = {}
  ): Promise<Response> {
    const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
    const headers: Record<string, string> = { 'EO-Connecting-IP': opts.ip ?? '203.0.113.42' };
    if (method !== 'GET') {
      headers.Origin = ORIGIN;
      headers['Sec-Fetch-Site'] = 'same-origin';
      headers['Content-Type'] = 'application/json';
    }
    if (opts.cookie) headers.Cookie = opts.cookie;
    return app.request(`${ORIGIN}${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  }

  async function createAndLoginUser(id: string, username: string, name: string): Promise<string> {
    const passwordHash = await hashPassword('Pass1234!');
    await dbHandle.db.insert(users).values({
      id,
      username,
      name,
      passwordHash,
      role: 'user',
    });
    const res = await req('/api/auth/login', {
      body: { account: username, password: 'Pass1234!' },
    });
    expect(res.status).toBe(200);
    return extractSessionCookie(res);
  }

  const streams: Response[] = [];
  async function connect(...cookies: string[]) {
    for (const cookie of cookies) {
      const res = await req('/api/game/match/stream', { cookie });
      expect(res.status).toBe(200);
      streams.push(res);
    }
  }

  return {
    connect,
    dbHandle,
    req,
    createAndLoginUser,
    advanceMs: (ms: number) => {
      clockMs += ms;
    },
    async close() {
      await Promise.all(streams.map(res => res.body?.cancel()));
      await dbHandle.close();
    },
  };
}

describe('Game (Level Devil) leaderboard & online 2P matchmaking APIs', () => {
  let h: Awaited<ReturnType<typeof createHarness>>;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  it('syncs campaign progress monotonically and ranks campaign leaderboard accurately', async () => {
    const cookieA = await h.createAndLoginUser('u_game_a', 'gamer_a', '玩家A');
    const cookieB = await h.createAndLoginUser('u_game_b', 'gamer_b', '玩家B');

    const syncA1 = await h.req('/api/game/progress', {
      cookie: cookieA,
      body: { completed: [0, 1, 2], keys: ['1-1'], totalDeaths: 12, playSeconds: 180 },
    });
    expect(syncA1.status).toBe(200);

    // Syncing a subset merges monotonically without losing earlier levels
    const syncA2 = await h.req('/api/game/progress', {
      cookie: cookieA,
      body: { completed: [3], keys: [], totalDeaths: 15, playSeconds: 210 },
    });
    const syncA2Body = (await syncA2.json()) as Envelope<{ completed: number[]; keys: string[] }>;
    expect(syncA2Body.success).toBe(true);
    expect(syncA2Body.data?.completed).toEqual([0, 1, 2, 3]);
    expect(syncA2Body.data?.keys).toEqual(['1-1']);

    // Player B finishes 4 levels too, with 1 key, but fewer deaths -> ranks #1
    const syncB = await h.req('/api/game/progress', {
      cookie: cookieB,
      body: { completed: [0, 1, 2, 3], keys: ['1-1'], totalDeaths: 5, playSeconds: 190 },
    });
    expect(syncB.status).toBe(200);

    const boardRes = await h.req('/api/game/leaderboard?mode=campaign&limit=10', { cookie: cookieA });
    expect(boardRes.status).toBe(200);
    const board = (await boardRes.json()) as Envelope<{
      items: Array<{ rank: number; userId: string; completedCount: number; totalDeaths: number }>;
      myStats: { rank: number | null; completedCount: number } | null;
    }>;
    expect(board.success).toBe(true);
    expect(board.data?.items.map((x) => x.userId)).toEqual(['u_game_b', 'u_game_a']);
    expect(board.data?.myStats?.rank).toBe(2);
    expect(board.data?.myStats?.completedCount).toBe(4);
  });

  it('merges cloud saves when three devices sync at once', async () => {
    const cookie = await h.createAndLoginUser('u_sync', 'sync_user', '同步用户');
    const results = await Promise.all([1, 2, 3].map(n => h.req('/api/game/progress', {
      cookie, body: { completed: [n], keys: ['key' + n], totalDeaths: n, playSeconds: 10 - n },
    })));
    expect(results.map(res => res.status)).toEqual([200, 200, 200]);
    const progress = await h.req('/api/game/progress', { cookie });
    expect((await progress.json()).data).toMatchObject({
      completed: [1, 2, 3], keys: ['key1', 'key2', 'key3'], totalDeaths: 3, playSeconds: 9,
    });
  });

  it('rolls back both ratings on a failed match record and permits a single retry', async () => {
    const host = await h.createAndLoginUser('u_tx1', 'tx_host', '房主');
    const guest = await h.createAndLoginUser('u_tx2', 'tx_guest', '访客');
    expect((await h.req('/api/game/match/queue', { cookie: host, body: {} })).status).toBe(409);
    await h.connect(host, guest);
    await h.req('/api/game/match/queue', { cookie: host, body: {} });
    const joined = await h.req('/api/game/match/queue', { cookie: guest, body: {} });
    const { matchId } = (await joined.json()).data.match;
    const leave = () => h.req('/api/game/match/leave', { cookie: host, body: { matchId } });
    await h.dbHandle.client.exec('ALTER TABLE game_level_devil_matches ADD CONSTRAINT test_failure CHECK (false)');
    expect((await leave()).status).toBe(500);
    await h.dbHandle.client.exec('ALTER TABLE game_level_devil_matches DROP CONSTRAINT test_failure');
    for (const cookie of [host, guest]) {
      const progress = await h.req('/api/game/progress', { cookie });
      expect((await progress.json()).data).toMatchObject({ versusWins: 0, versusLosses: 0, versusRating: 1000 });
    }
    expect((await (await leave()).json()).data.forfeited).toBe(true);
    expect((await (await leave()).json()).data.forfeited).toBe(false);
    const progress = await h.req('/api/game/progress', { cookie: guest });
    expect((await progress.json()).data.versusWins).toBe(1);
  });

  it('pairs players in quick matchmaking, relays state, settles 5-point match and updates ELO', async () => {
    const cookie1 = await h.createAndLoginUser('u_vs_1', 'vs_p1', '红方');
    const cookie2 = await h.createAndLoginUser('u_vs_2', 'vs_p2', '棕方');
    const cookie3 = await h.createAndLoginUser('u_vs_3', 'vs_p3', '旁观者');

    await h.connect(cookie1, cookie2);
    const q1 = await h.req('/api/game/match/queue', { cookie: cookie1, body: {} });
    const q1Body = (await q1.json()) as Envelope<{ status: string; queuedCount: number }>;
    expect(q1Body.data?.status).toBe('queued');
    expect(q1Body.data?.queuedCount).toBe(1);

    const q2 = await h.req('/api/game/match/queue', { cookie: cookie2, body: {} });
    const q2Body = (await q2.json()) as Envelope<{
      status: string;
      match?: { matchId: string; mySlot: number; round: number };
    }>;
    expect(q2Body.data?.status).toBe('matched');
    const matchId = q2Body.data?.match?.matchId;
    expect(matchId).toBeTruthy();
    expect(q2Body.data?.match?.mySlot).toBe(1);

    // Member state sync succeeds; non-member state sync is rejected
    const syncMember = await h.req('/api/game/match/sync', {
      cookie: cookie1,
      body: {
        matchId,
        round: 1,
        x: 64,
        y: 120,
        vx: 40,
        vy: 0,
        facing: 1,
        dead: false,
        respawnDelay: 0,
        inputs: { left: false, right: true, jump: false, down: false },
      },
    });
    expect(((await syncMember.json()) as Envelope<{ ok: boolean }>).data?.ok).toBe(true);

    const syncOutsider = await h.req('/api/game/match/sync', {
      cookie: cookie3,
      body: {
        matchId,
        round: 1,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        facing: 1,
        dead: false,
        respawnDelay: 0,
        inputs: { left: false, right: false, jump: false, down: false },
      },
    });
    expect(((await syncOutsider.json()) as Envelope<{ ok: boolean }>).data?.ok).toBe(false);

    // P1 wins 5 rounds (5:1)
    for (let round = 1; round <= 6; round += 1) {
      const winnerCookie = round === 2 ? cookie2 : cookie1;
      // Instant claim before minimum round duration is rejected
      const tooFastRes = await h.req('/api/game/match/round-win', {
        cookie: winnerCookie,
        body: { matchId, round },
      });
      expect(((await tooFastRes.json()) as Envelope<{ accepted: boolean }>).data?.accepted).toBe(false);
      h.advanceMs(2000);
      const winRes = await h.req('/api/game/match/round-win', {
        cookie: winnerCookie,
        body: { matchId, round },
      });
      const winBody = (await winRes.json()) as Envelope<{ accepted: boolean; finished?: boolean }>;
      expect(winBody.data?.accepted).toBe(true);
      expect(Boolean(winBody.data?.finished)).toBe(round === 6);
    }

    // Verify versus leaderboard & recent match history
    const vsBoardRes = await h.req('/api/game/leaderboard?mode=versus&limit=10');
    const vsBoard = (await vsBoardRes.json()) as Envelope<{
      items: Array<{ userId: string; versusWins: number; versusLosses: number; versusRating: number }>;
    }>;
    expect(vsBoard.data?.items[0]?.userId).toBe('u_vs_1');
    expect(vsBoard.data?.items[0]?.versusWins).toBe(1);
    expect(vsBoard.data?.items[0]?.versusRating).toBeGreaterThan(1000);
    expect(vsBoard.data?.items[1]?.userId).toBe('u_vs_2');
    expect(vsBoard.data?.items[1]?.versusLosses).toBe(1);
    expect(vsBoard.data?.items[1]?.versusRating).toBeLessThan(1000);

    const lobbyRes = await h.req('/api/game/lobby');
    const lobby = (await lobbyRes.json()) as Envelope<{
      recentMatches: Array<{ p1Score: number; p2Score: number; winnerUserId: string }>;
    }>;
    expect(lobby.data?.recentMatches.length).toBe(1);
    expect(lobby.data?.recentMatches[0]?.p1Score).toBe(5);
    expect(lobby.data?.recentMatches[0]?.p2Score).toBe(1);
    expect(lobby.data?.recentMatches[0]?.winnerUserId).toBe('u_vs_1');
  });

  it('supports friend room create, join, and forfeit settlement', async () => {
    const cookie1 = await h.createAndLoginUser('u_rm_1', 'room_host', '房主');
    const cookie2 = await h.createAndLoginUser('u_rm_2', 'room_guest', '挑战者');

    const createRes = await h.req('/api/game/match/room', { cookie: cookie1, body: {} });
    const created = (await createRes.json()) as Envelope<{ code: string }>;
    expect(created.success).toBe(true);
    const code = created.data?.code ?? '';
    expect(code).toMatch(/^[A-Z0-9]{6}$/);

    const joinRes = await h.req('/api/game/match/room/join', {
      cookie: cookie2,
      body: { code },
    });
    const joined = (await joinRes.json()) as Envelope<{ match: { matchId: string } }>;
    expect(joined.success).toBe(true);
    const matchId = joined.data?.match.matchId;
    expect(matchId).toBeTruthy();

    // Host forfeits -> guest wins
    const leaveRes = await h.req('/api/game/match/leave', {
      cookie: cookie1,
      body: { matchId },
    });
    expect(((await leaveRes.json()) as Envelope<{ forfeited: boolean }>).data?.forfeited).toBe(true);

    const lobbyRes = await h.req('/api/game/lobby');
    const lobby = (await lobbyRes.json()) as Envelope<{
      recentMatches: Array<{ winnerUserId: string; finishReason: string }>;
    }>;
    expect(lobby.data?.recentMatches[0]?.winnerUserId).toBe('u_rm_2');
    expect(lobby.data?.recentMatches[0]?.finishReason).toBe('forfeit');
  });

  it('streams SSE match_found, peer_state, and round_start events without ETag buffering deadlock', async () => {
    const cookie1 = await h.createAndLoginUser('u_sse_1', 'sse_p1', '实时玩家1');
    const cookie2 = await h.createAndLoginUser('u_sse_2', 'sse_p2', '实时玩家2');

    const stream1Res = await h.req('/api/game/match/stream', { cookie: cookie1 });
    expect(stream1Res.status).toBe(200);
    expect(stream1Res.headers.get('content-type')).toContain('text/event-stream');
    expect(stream1Res.body).toBeTruthy();

    const stream2Res = await h.req('/api/game/match/stream', { cookie: cookie2 });
    expect(stream2Res.status).toBe(200);
    expect(stream2Res.body).toBeTruthy();

    const reader1 = stream1Res.body!.getReader();
    const reader2 = stream2Res.body!.getReader();
    const decoder = new TextDecoder();

    const readChunk = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
      const { value, done } = await reader.read();
      expect(done).toBe(false);
      return decoder.decode(value);
    };

    // 1. Initial connected event flushes immediately (not buffered by ETag)
    expect(await readChunk(reader1)).toContain('event: connected');
    expect(await readChunk(reader2)).toContain('event: connected');

    // 2. P1 queues, P2 queues -> P1 immediately receives match_found via SSE
    await h.req('/api/game/match/queue', { cookie: cookie1, body: {} });
    const q2Res = await h.req('/api/game/match/queue', { cookie: cookie2, body: {} });
    const q2Body = (await q2Res.json()) as Envelope<{ match: { matchId: string } }>;
    const matchId = q2Body.data!.match.matchId;

    const p1Matched = await readChunk(reader1);
    expect(p1Matched).toContain('event: match_found');
    expect(p1Matched).toContain(matchId);

    const p2Matched = await readChunk(reader2);
    expect(p2Matched).toContain('event: match_found');
    expect(p2Matched).toContain(matchId);

    // 3. P1 syncs position -> P2 immediately receives peer_state via SSE
    await h.req('/api/game/match/sync', {
      cookie: cookie1,
      body: {
        matchId,
        round: 1,
        x: 123.5,
        y: 210,
        vx: 80,
        vy: -120,
        facing: 1,
        dead: false,
        respawnDelay: 0,
        inputs: { left: false, right: true, jump: true, down: false },
      },
    });
    const peerChunk = await readChunk(reader2);
    expect(peerChunk).toContain('event: peer_state');
    expect(peerChunk).toContain('"x":123.5');

    // 4. P1 wins round 1 -> both receive round_start via SSE
    h.advanceMs(2000);
    await h.req('/api/game/match/round-win', {
      cookie: cookie1,
      body: { matchId, round: 1 },
    });
    expect(await readChunk(reader1)).toContain('event: round_start');
    expect(await readChunk(reader2)).toContain('event: round_start');

    await reader1.cancel();
    await reader2.cancel();
  });

  it('negotiates P2P only for two opted-in match members and replaces stale sessions on reconnect', async () => {
    const host = await h.createAndLoginUser('u_pc_1', 'pc_host', '房主');
    const guest = await h.createAndLoginUser('u_pc_2', 'pc_guest', '客人');
    const other = await h.createAndLoginUser('u_pc_3', 'pc_other', '旁观者');
    const open = async (cookie: string, p2p = true) => {
      const stream = await h.req('/api/game/match/stream' + (p2p ? '?p2p=1' : ''), { cookie });
      const reader = stream.body!.getReader();
      return {
        close: () => reader.cancel(),
        async next(event: string) {
          const chunk = new TextDecoder().decode((await reader.read()).value);
          expect(chunk).toContain('event: ' + event);
          return JSON.parse(chunk.split('data: ')[1]!);
        },
      };
    };
    const p1 = await open(host);
    await p1.next('connected');
    const room = await h.req('/api/game/match/room', { cookie: host, body: {} });
    const { code } = (await room.json()).data;
    const legacy = await open(guest, false);
    await legacy.next('connected');
    await h.req('/api/game/match/room/join', { cookie: guest, body: { code } });
    const { matchId } = await p1.next('match_found');
    await legacy.next('match_found');
    await legacy.close();

    // A late stream must receive its match snapshot before the new session.
    const p2 = await open(guest);
    await p2.next('match_found');
    const session = await p2.next('peer_connect');
    expect(session).toEqual(await p1.next('peer_connect'));
    expect(session.matchId).toBe(matchId);
    const offer = { matchId, sessionId: session.sessionId, type: 'offer', sdp: 'v=0\r\n' };
    const answer = { ...offer, type: 'answer' };
    const post = (cookie: string, body: unknown) => h.req('/api/game/match/signal', { cookie, body });
    const signal = async (cookie: string, body: unknown) => (await (await post(cookie, body)).json()).data.ok;
    expect((await post(host, { ...offer, sdp: 'x'.repeat(16385) })).status).toBe(400);
    expect(await signal(other, offer)).toBe(false);
    expect(await signal(guest, offer)).toBe(false);
    expect(await signal(guest, answer)).toBe(false);
    expect(await signal(host, offer)).toBe(true);
    expect(await p2.next('peer_signal')).toEqual(offer);
    expect(await signal(host, offer)).toBe(false);
    expect(await signal(guest, answer)).toBe(true);
    expect(await p1.next('peer_signal')).toEqual(answer);

    await p2.close();
    expect(await p1.next('peer_stop')).toEqual({ matchId });
    const rejoined = await open(guest);
    await rejoined.next('match_found');
    const fresh = await rejoined.next('peer_connect');
    expect(fresh).toEqual(await p1.next('peer_connect'));
    expect(fresh.sessionId).not.toBe(session.sessionId);
    expect(await signal(host, offer)).toBe(false);
    expect(await signal(host, { ...offer, sessionId: fresh.sessionId })).toBe(true);
    await rejoined.close();
    await p1.close();
  });
});

it('expires unrenewed queue entries and skips disconnected opponents', () => {
  let now = 0;
  const mm = new GameMatchmaker([], { now: () => now });
  const a = { userId: 'a', name: 'A', avatarUrl: null, rating: 1000 };
  const b = { ...a, userId: 'b' };
  const connect = (id: string) => mm.registerStream(id, () => {}, async () => computeEloUpdate(1000, 1000, 0));
  expect(mm.enqueue(a).status).toBe('offline');
  const leave = connect('a');
  connect('b');
  expect(mm.enqueue(a).status).toBe('queued');
  now += 40_000;
  mm.renewQueue('a');
  now += 40_000;
  expect(mm.getLobbyCounts().queuedCount).toBe(1);
  now += 40_000;
  expect(mm.getLobbyCounts().queuedCount).toBe(0);
  mm.enqueue(a);
  leave();
  expect(mm.enqueue(b).status).toBe('queued');
});

it('holds players during settlement and restores the round after a failed score write', async () => {
  const matches = new GameMatchmaker([], { minRoundDurationMs: 0 });
  const a = { userId: 'a', name: 'A', avatarUrl: null, rating: 1000 };
  const b = { ...a, userId: 'b', name: 'B' };
  for (const player of [a, b]) matches.registerStream(player.userId, () => {}, async () => computeEloUpdate(1000, 1000, 0));
  matches.enqueue(a);
  const id = matches.enqueue(b).match!.matchId;
  const scores: number[] = [];
  let reject!: (error: Error) => void;
  const finish: OnMatchFinishFn = async (match, slot) => {
    scores.push(match.scores.p1);
    if (scores.length === 1) return new Promise((_, fail) => { reject = fail; });
    return computeEloUpdate(1000, 1000, slot);
  };
  for (let i = 1; i <= 4; i++) await matches.claimRoundWin('a', id, i, finish);
  const pending = matches.claimRoundWin('a', id, 5, finish);
  expect(matches.enqueue(a).match?.matchId).toBe(id);
  expect(matches.createRoom(b)).toHaveProperty('error');
  expect(await matches.finishByLeave('b', id, 'forfeit', finish)).toBe(false);
  reject(new Error('write failed'));
  await expect(pending).rejects.toThrow('write failed');
  expect(await matches.claimRoundWin('a', id, 5, finish)).toEqual({ accepted: true, finished: true });
  expect(scores).toEqual([5, 5]);
  expect(matches.getLobbyCounts().activeMatches).toBe(0);
});

it('delivers identical deterministic round seeds to both players across match_found and round_start', async () => {
  const matches = new GameMatchmaker([], { minRoundDurationMs: 0 });
  const events: Record<string, Array<{ event: string; data: Record<string, unknown> }>> = { a: [], b: [] };
  const a = { userId: 'a', name: 'A', avatarUrl: null, rating: 1000 };
  const b = { ...a, userId: 'b', name: 'B' };
  const finish: OnMatchFinishFn = async (_m, slot) => computeEloUpdate(1000, 1000, slot);
  for (const player of [a, b]) {
    matches.registerStream(player.userId, (event, data) => {
      events[player.userId]!.push({ event, data: data as Record<string, unknown> });
    }, finish);
  }
  matches.enqueue(a);
  const joined = matches.enqueue(b).match!;
  const foundA = events.a!.find((e) => e.event === 'match_found')!.data;
  const foundB = events.b!.find((e) => e.event === 'match_found')!.data;
  expect(foundA.mySlot).toBe(0);
  expect(foundB.mySlot).toBe(1);
  expect(typeof foundA.seed).toBe('number');
  expect(foundA.seed).toBe(foundB.seed);

  await matches.claimRoundWin('b', joined.matchId, 1, finish);
  const r2A = events.a!.find((e) => e.event === 'round_start')!.data;
  const r2B = events.b!.find((e) => e.event === 'round_start')!.data;
  expect(typeof r2A.seed).toBe('number');
  expect(r2A.seed).toBe(r2B.seed);
  expect(r2A.levelIdx).toBe(r2B.levelIdx);
});

it('drops out-of-order HTTP relay frames and negotiates P2P on the latest stream even with a stale tab', () => {
  const matches = new GameMatchmaker(['stun:stun.miwifi.com:3478'], { minRoundDurationMs: 0 });
  const aEvents: Array<{ event: string; data: unknown }> = [];
  const bOldEvents: Array<{ event: string; data: unknown }> = [];
  const bNewEvents: Array<{ event: string; data: unknown }> = [];
  const finish: OnMatchFinishFn = async (_m, slot) => computeEloUpdate(1000, 1000, slot);
  const a = { userId: 'a', name: 'A', avatarUrl: null, rating: 1000 };
  const b = { ...a, userId: 'b', name: 'B' };

  matches.registerStream('a', (event, data) => aEvents.push({ event, data }), finish, true);
  matches.registerStream('b', (event, data) => bOldEvents.push({ event, data }), finish, true);
  matches.enqueue(a);
  const joined = matches.enqueue(b).match!;

  // Extra/stale SSE stream for B must still trigger peer_connect on the latest stream only.
  aEvents.length = 0;
  matches.registerStream('b', (event, data) => bNewEvents.push({ event, data }), finish, true);
  expect(aEvents.some((e) => e.event === 'peer_connect')).toBe(true);
  expect(bNewEvents.some((e) => e.event === 'peer_connect')).toBe(true);
  expect(bOldEvents.some((e) => e.event === 'peer_stop')).toBe(true);

  bNewEvents.length = 0;
  const base = {
    matchId: joined.matchId, round: 1, y: 144, vx: 0, vy: 0, facing: 1 as const,
    dead: false, respawnDelay: 0, inputs: { left: false, right: true, jump: false, down: false },
  };
  expect(matches.relayState('a', { ...base, x: 120, seq: 5 })).toBe(true);
  expect(matches.relayState('a', { ...base, x: 100, seq: 4 })).toBe(true);
  expect(matches.relayState('a', { ...base, x: 140, seq: 6 })).toBe(true);
  const relayed = bNewEvents.filter((e) => e.event === 'peer_state').map((e) => (e.data as { x: number }).x);
  expect(relayed).toEqual([120, 140]);
});
