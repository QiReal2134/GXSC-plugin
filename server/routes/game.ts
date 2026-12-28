/* ==========================================================================
   Game Routes · Level Devil 排行榜、云存档同步与在线双人匹配
   ========================================================================== */

import { Hono } from 'hono';
import { asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ERROR_CODES } from '../../../shared/constants';
import { computeNameColor } from '../../../shared/permissions';
import {
  GAME_LEVEL_COUNT,
  gameJoinRoomSchema,
  gameLeaderboardQuerySchema,
  gameMatchLeaveSchema,
  gameMatchRoundWinSchema,
  gameMatchSignalSchema,
  gameMatchStateSyncSchema,
  gameProgressSyncSchema,
} from '../../../shared/schemas/game';
import { gameLevelDevilMatches, gameLevelDevilStats, users } from '../../../server/db/schema';
import {
  GameMatchmaker,
  computeEloUpdate,
  type MatchPlayerInfo,
  type OnMatchFinishFn,
} from '../services/game-matchmaker';
import type { DbTransaction } from '../../../server/db/client';
import { isNotEffectivelyBannedSql } from '../../../server/routes/ban-filter';
import { checkRouteRateLimit } from '../../../server/middleware/rate-limit';
import { fail, ok, parseJsonBody, parseQuery, type AppDeps, type AppHonoEnv } from '../../../server/routes/context';

function sanitizeCompletedList(arr: unknown): number[] {
  if (!Array.isArray(arr)) return [];
  const set = new Set<number>();
  for (const item of arr) {
    const n = Number(item);
    if (Number.isInteger(n) && n >= 0 && n < GAME_LEVEL_COUNT) {
      set.add(n);
    }
  }
  return [...set].sort((a, b) => a - b);
}

function sanitizeKeysList(arr: unknown): string[] {
  if (!Array.isArray(arr)) return [];
  const set = new Set<string>();
  for (const item of arr) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.length > 0 && trimmed.length <= 32) {
        set.add(trimmed);
      }
    }
  }
  return [...set].sort();
}

export function createGameRoutes(deps: AppDeps) {
  const getNowMs = () => (deps.now ? deps.now() : Date.now());
  const matchmaker = new GameMatchmaker(
    deps.env.GAME_STUN_URLS.split(',')
      .map((url) => url.trim())
      .filter((url) => /^stuns?:\S+$/i.test(url)),
    { now: getNowMs }
  );

  async function enforceLimit(
    c: Parameters<typeof fail>[0],
    bucket: string,
    subject: string,
    limit: number,
    windowMs: number,
    nowMs = getNowMs()
  ) {
    const rl = await checkRouteRateLimit(deps.kv, bucket, subject, limit, windowMs, nowMs);
    if (!rl.allowed) {
      c.header('Retry-After', String(rl.retryAfterSec));
      return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
    }
    return null;
  }

  async function loadUserRating(userId: string): Promise<number> {
    const rows = await deps.db
      .select({ versusRating: gameLevelDevilStats.versusRating })
      .from(gameLevelDevilStats)
      .where(eq(gameLevelDevilStats.userId, userId))
      .limit(1);
    return rows[0]?.versusRating ?? 1000;
  }

  // Insert before locking so simultaneous first saves share a row. Use the
  // same order for both opponents, including when creating their first rows.
  async function lockStats(tx: DbTransaction, ids: string[]) {
    const ordered = [...new Set(ids)].sort();
    await tx.insert(gameLevelDevilStats).values(ordered.map(userId => ({ userId })))
      .onConflictDoNothing({ target: gameLevelDevilStats.userId });
    const rows = await tx.select().from(gameLevelDevilStats)
      .where(inArray(gameLevelDevilStats.userId, ordered))
      .orderBy(asc(gameLevelDevilStats.userId)).for('update');
    if (rows.length !== ordered.length) throw new Error('玩家统计不存在');
    return new Map(rows.map(row => [row.userId, row]));
  }

  const persistMatchFinish: OnMatchFinishFn = (match, winnerSlot, finishReason) =>
    deps.db.transaction(async tx => {
      const ids = [match.p1.userId, match.p2.userId] as const;
      const stats = await lockStats(tx, [...ids]);
      const elo = computeEloUpdate(
        stats.get(ids[0])!.versusRating, stats.get(ids[1])!.versusRating, winnerSlot
      );
      const updatedAt = new Date();
      for (const slot of [0, 1] as const) {
        const userId = ids[slot];
        const row = stats.get(userId)!;
        await tx.update(gameLevelDevilStats).set({
          versusWins: row.versusWins + Number(slot === winnerSlot),
          versusLosses: row.versusLosses + Number(slot !== winnerSlot),
          versusRating: slot === 0 ? elo.newRating.p1 : elo.newRating.p2,
          updatedAt,
        }).where(eq(gameLevelDevilStats.userId, userId));
      }
      await tx.insert(gameLevelDevilMatches).values({
        id: match.id,
        p1UserId: ids[0],
        p2UserId: ids[1],
        p1Score: match.scores.p1,
        p2Score: match.scores.p2,
        winnerUserId: ids[winnerSlot],
        finishReason,
      });
      return elo;
    });

  async function buildPlayerInfo(user: {
    id: string;
    name: string;
    avatarUrl?: string | null;
  }): Promise<MatchPlayerInfo> {
    const rating = await loadUserRating(user.id);
    return {
      userId: user.id,
      name: user.name || '用户',
      avatarUrl: user.avatarUrl ?? null,
      rating,
    };
  }

  const route = new Hono<AppHonoEnv>()
    /* 1. 排行榜（单人闯关榜 / 双人对战榜） */
    .get('/leaderboard', async (c) => {
      const parsed = parseQuery(c, gameLeaderboardQuerySchema);
      if (!parsed.ok) return parsed.response;
      const { mode, limit } = parsed.data;
      const now = deps.now ? new Date(deps.now()) : new Date();
      const notBanned = isNotEffectivelyBannedSql(now);

      const orderByClause =
        mode === 'campaign'
          ? [
              desc(gameLevelDevilStats.completedCount),
              desc(gameLevelDevilStats.keysCount),
              asc(gameLevelDevilStats.totalDeaths),
              asc(gameLevelDevilStats.playSeconds),
              asc(gameLevelDevilStats.updatedAt),
            ]
          : [
              desc(gameLevelDevilStats.versusRating),
              desc(gameLevelDevilStats.versusWins),
              asc(gameLevelDevilStats.versusLosses),
              asc(gameLevelDevilStats.updatedAt),
            ];

      const rows = await deps.db
        .select({
          userId: gameLevelDevilStats.userId,
          completedCount: gameLevelDevilStats.completedCount,
          keysCount: gameLevelDevilStats.keysCount,
          totalDeaths: gameLevelDevilStats.totalDeaths,
          playSeconds: gameLevelDevilStats.playSeconds,
          versusWins: gameLevelDevilStats.versusWins,
          versusLosses: gameLevelDevilStats.versusLosses,
          versusRating: gameLevelDevilStats.versusRating,
          updatedAt: gameLevelDevilStats.updatedAt,
          userName: users.name,
          userAvatarUrl: users.avatarUrl,
          userRole: users.role,
          userLevel: users.level,
          userNameColor: users.nameColor,
          userIsVerified: users.isVerified,
        })
        .from(gameLevelDevilStats)
        .innerJoin(users, eq(users.id, gameLevelDevilStats.userId))
        .where(
          mode === 'campaign'
            ? sql`${notBanned} AND (${gameLevelDevilStats.completedCount} > 0 OR ${gameLevelDevilStats.totalDeaths} > 0)`
            : sql`${notBanned} AND (${gameLevelDevilStats.versusWins} > 0 OR ${gameLevelDevilStats.versusLosses} > 0)`
        )
        .orderBy(...orderByClause)
        .limit(limit);

      const items = rows.map((r, index) => ({
        rank: index + 1,
        userId: r.userId,
        name: r.userName || '用户',
        avatarUrl: r.userAvatarUrl ?? null,
        role: r.userRole || 'user',
        level: r.userLevel ?? 1,
        nameColor: r.userNameColor || computeNameColor(r.userRole, r.userLevel),
        isVerified: Boolean(r.userIsVerified),
        completedCount: r.completedCount,
        keysCount: r.keysCount,
        totalDeaths: r.totalDeaths,
        playSeconds: r.playSeconds,
        versusWins: r.versusWins,
        versusLosses: r.versusLosses,
        versusRating: r.versusRating,
        updatedAt: r.updatedAt.toISOString(),
      }));

      const currentUser = c.get('user');
      let myStats: {
        rank: number | null;
        completedCount: number;
        keysCount: number;
        totalDeaths: number;
        playSeconds: number;
        versusWins: number;
        versusLosses: number;
        versusRating: number;
      } | null = null;

      if (currentUser) {
        const myRow = await deps.db
          .select()
          .from(gameLevelDevilStats)
          .where(eq(gameLevelDevilStats.userId, currentUser.id))
          .limit(1);
        const foundIdx = items.findIndex((item) => item.userId === currentUser.id);
        if (myRow[0]) {
          myStats = {
            rank: foundIdx >= 0 ? foundIdx + 1 : null,
            completedCount: myRow[0].completedCount,
            keysCount: myRow[0].keysCount,
            totalDeaths: myRow[0].totalDeaths,
            playSeconds: myRow[0].playSeconds,
            versusWins: myRow[0].versusWins,
            versusLosses: myRow[0].versusLosses,
            versusRating: myRow[0].versusRating,
          };
        }
      }

      return ok(c, {
        mode,
        totalLevels: GAME_LEVEL_COUNT,
        items,
        myStats,
        lobby: matchmaker.getLobbyCounts(),
      });
    })

    /* 2. 大厅实时状态 & 近期对战记录 */
    .get('/lobby', async (c) => {
      const recentRows = await deps.db
        .select()
        .from(gameLevelDevilMatches)
        .orderBy(desc(gameLevelDevilMatches.createdAt))
        .limit(8);

      const userIds = new Set<string>();
      for (const m of recentRows) {
        userIds.add(m.p1UserId);
        userIds.add(m.p2UserId);
      }

      const userMap = new Map<string, { name: string; avatarUrl: string | null }>();
      if (userIds.size > 0) {
        const userRows = await deps.db
          .select({ id: users.id, name: users.name, avatarUrl: users.avatarUrl })
          .from(users)
          .where(inArray(users.id, [...userIds]));
        for (const u of userRows) {
          userMap.set(u.id, { name: u.name || '用户', avatarUrl: u.avatarUrl ?? null });
        }
      }

      const recentMatches = recentRows.map((m) => ({
        id: m.id,
        p1UserId: m.p1UserId,
        p1Name: userMap.get(m.p1UserId)?.name || '用户',
        p2UserId: m.p2UserId,
        p2Name: userMap.get(m.p2UserId)?.name || '用户',
        p1Score: m.p1Score,
        p2Score: m.p2Score,
        winnerUserId: m.winnerUserId,
        finishReason: m.finishReason,
        createdAt: m.createdAt.toISOString(),
      }));

      return ok(c, {
        ...matchmaker.getLobbyCounts(),
        recentMatches,
      });
    })

    /* 3. 获取当前用户云存档 */
    .get('/progress', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);

      const rows = await deps.db
        .select()
        .from(gameLevelDevilStats)
        .where(eq(gameLevelDevilStats.userId, user.id))
        .limit(1);

      const row = rows[0];
      return ok(c, {
        completed: sanitizeCompletedList(row?.completedLevelsJson),
        keys: sanitizeKeysList(row?.collectedKeysJson),
        totalDeaths: row?.totalDeaths ?? 0,
        playSeconds: row?.playSeconds ?? 0,
        versusWins: row?.versusWins ?? 0,
        versusLosses: row?.versusLosses ?? 0,
        versusRating: row?.versusRating ?? 1000,
      });
    })

    /* 4. 同步单人闯关进度（合并并写入排行榜） */
    .post('/progress', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      const limited = await enforceLimit(c, 'game_progress', user.id, 30, 60_000);
      if (limited) return limited;

      const parsed = await parseJsonBody(c, gameProgressSyncSchema);
      if (!parsed.ok) return parsed.response;

      const progress = await deps.db.transaction(async tx => {
        const stats = await lockStats(tx, [user.id]);
        const existing = stats.get(user.id)!;
        const completed = sanitizeCompletedList([
          ...sanitizeCompletedList(existing.completedLevelsJson), ...parsed.data.completed,
        ]);
        const keys = sanitizeKeysList([
          ...sanitizeKeysList(existing.collectedKeysJson), ...parsed.data.keys,
        ]);
        const incomingSeconds = Math.floor(parsed.data.playSeconds);
        const minPlaySeconds = completed.length > existing.completedCount ? completed.length : 0;
        const counts = {
          completedCount: completed.length,
          keysCount: keys.length,
          totalDeaths: Math.max(existing.totalDeaths, parsed.data.totalDeaths),
          playSeconds: Math.max(existing.playSeconds, incomingSeconds, minPlaySeconds),
        };
        await tx.update(gameLevelDevilStats).set({
          ...counts,
          completedLevelsJson: completed,
          collectedKeysJson: keys,
          updatedAt: new Date(),
        }).where(eq(gameLevelDevilStats.userId, user.id));
        return { completed, keys, ...counts };
      });
      return ok(c, progress);
    })

    /* 5. 在线双人匹配 SSE 实时事件流 */
    .get('/match/stream', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      const limited = await enforceLimit(c, 'game_stream', user.id, 20, 60_000);
      if (limited) return limited;

      const encoder = new TextEncoder();
      let cleanup: (() => void) | null = null;
      let pingTimer: ReturnType<typeof setInterval> | null = null;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;
          const shutdown = () => {
            if (closed) return;
            closed = true;
            if (pingTimer) {
              clearInterval(pingTimer);
              pingTimer = null;
            }
            const fn = cleanup;
            cleanup = null;
            fn?.();
            try {
              controller.close();
            } catch {
              /* ignore */
            }
          };

          const send = (event: string, data: unknown) => {
            if (closed) return;
            try {
              const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
              controller.enqueue(encoder.encode(chunk));
            } catch {
              shutdown();
            }
          };

          cleanup = matchmaker.registerStream(
            user.id,
            send,
            persistMatchFinish,
            c.req.query('p2p') === '1',
            shutdown
          );
          pingTimer = setInterval(() => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(': ping\n\n'));
              matchmaker.renewQueue(user.id);
            } catch {
              shutdown();
            }
          }, 20_000);
          pingTimer.unref?.();

          c.req.raw.signal.addEventListener('abort', shutdown, { once: true });
        },
        cancel() {
          if (pingTimer) {
            clearInterval(pingTimer);
            pingTimer = null;
          }
          const fn = cleanup;
          cleanup = null;
          fn?.();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      });
    })

    /* 6. 加入在线随机匹配队列 */
    .post('/match/queue', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      const limited = await enforceLimit(c, 'game_queue', user.id, 30, 60_000);
      if (limited) return limited;

      const player = await buildPlayerInfo(user);
      const res = matchmaker.enqueue(player);
      if (res.status === 'offline') return fail(c, ERROR_CODES.CONFLICT, '请先连接对战服务', 409);
      return ok(c, res);
    })

    /* 7. 取消匹配 / 关闭等待房间 */
    .post('/match/queue/cancel', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      const limited = await enforceLimit(c, 'game_queue_cancel', user.id, 30, 60_000);
      if (limited) return limited;

      matchmaker.cancelWaiting(user.id);
      return ok(c, { cancelled: true });
    })

    /* 8. 创建好友对战房间 */
    .post('/match/room', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      const limited = await enforceLimit(c, 'game_room_create', user.id, 20, 60_000);
      if (limited) return limited;

      const player = await buildPlayerInfo(user);
      const res = matchmaker.createRoom(player);
      if ('error' in res) {
        return fail(c, ERROR_CODES.CONFLICT, res.error, 409);
      }
      return ok(c, res);
    })

    /* 9. 加入好友对战房间 */
    .post('/match/room/join', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      const limited = await enforceLimit(c, 'game_room_join', user.id, 30, 60_000);
      if (limited) return limited;

      const parsed = await parseJsonBody(c, gameJoinRoomSchema);
      if (!parsed.ok) return parsed.response;

      const player = await buildPlayerInfo(user);
      const res = matchmaker.joinRoom(player, parsed.data.code);
      if ('error' in res) {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, res.error, 400);
      }
      return ok(c, res);
    })

    /* 10. WebRTC 信令与备用状态中继 */
    .post('/match/signal', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      const limited = await enforceLimit(c, 'game_signal', user.id, 30, 60_000);
      if (limited) return limited;

      const parsed = await parseJsonBody(c, gameMatchSignalSchema);
      if (!parsed.ok) return parsed.response;

      return ok(c, { ok: matchmaker.relaySignal(user.id, parsed.data) });
    })

    .post('/match/sync', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      const limited = await enforceLimit(c, 'game_sync', user.id, 1800, 60_000);
      if (limited) return limited;

      const parsed = await parseJsonBody(
        c,
        gameMatchStateSyncSchema.extend({
          seq: z.number().int().nonnegative().safe().optional(),
        })
      );
      if (!parsed.ok) return parsed.response;

      const okRelay = matchmaker.relayState(user.id, parsed.data);
      return ok(c, { ok: okRelay });
    })

    /* 11. 上报单回合到达终点 */
    .post('/match/round-win', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      const limited = await enforceLimit(c, 'game_round_win', user.id, 30, 60_000);
      if (limited) return limited;

      const parsed = await parseJsonBody(c, gameMatchRoundWinSchema);
      if (!parsed.ok) return parsed.response;

      const res = await matchmaker.claimRoundWin(
        user.id,
        parsed.data.matchId,
        parsed.data.round,
        persistMatchFinish
      );
      return ok(c, res);
    })

    /* 12. 主动退出/认输 */
    .post('/match/leave', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      const limited = await enforceLimit(c, 'game_leave', user.id, 20, 60_000);
      if (limited) return limited;

      const parsed = await parseJsonBody(c, gameMatchLeaveSchema);
      if (!parsed.ok) return parsed.response;

      const forfeited = await matchmaker.finishByLeave(
        user.id,
        parsed.data.matchId,
        'forfeit',
        persistMatchFinish
      );
      return ok(c, { forfeited });
    });

  return route;
}
