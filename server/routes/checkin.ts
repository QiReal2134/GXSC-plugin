/* ==========================================================================
   Check-in Routes · 每日签到、连续签到奖励与事务性 EXP 结算（根治 P1-2 & P1-9）
   ========================================================================== */

import { Hono } from 'hono';
import { desc, eq } from 'drizzle-orm';
import { ERROR_CODES } from '../../../shared/constants';
import { isPluginEnabled } from '../../../shared/plugins';
import {
  clampLevel,
  computeCheckinExp,
  computeLevelInfo,
  drawDailyLuck,
  getLuckTier,
  getShanghaiDateKey,
  getShanghaiYesterdayKey,
  pickRandomDailyQuote,
  resolveUserTitles,
} from '../../../shared/levels';
import { isPgUniqueViolation, type DbExecutor } from '../../../server/db/client';
import { bumpUserExp } from '../queries/exp';
import { getCachedSiteConfigRow, getSiteConfigRow } from '../../../server/db/queries/config';
import { userCheckins, users } from '../../../server/db/schema';
import { checkRouteRateLimit } from '../../../server/middleware/rate-limit';
import { randomId } from '../../../server/services/password';
import { fail, ok, writeAudit, type AppDeps, type AppHonoEnv } from '../../../server/routes/context';

async function buildCheckinPayload(db: DbExecutor, userId: string, nowMs: number, levelsEnabled: boolean) {
  const [userRows, historyRows] = await Promise.all([
    db
      .select({
        id: users.id,
        name: users.name,
        role: users.role,
        level: users.level,
        exp: users.exp,
        nameColor: users.nameColor,
        badge: users.badge,
        specialTitle: users.specialTitle,
        isBanned: users.isBanned,
        lastCheckinDate: users.lastCheckinDate,
        checkinStreak: users.checkinStreak,
        totalCheckins: users.totalCheckins,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1),
    db
      .select({
        checkinDate: userCheckins.checkinDate,
        streak: userCheckins.streak,
        expGained: userCheckins.expGained,
        luckValue: userCheckins.luckValue,
        dailyQuote: userCheckins.dailyQuote,
        createdAt: userCheckins.createdAt,
      })
      .from(userCheckins)
      .where(eq(userCheckins.userId, userId))
      .orderBy(desc(userCheckins.checkinDate))
      .limit(14),
  ]);

  const row = userRows[0];
  if (!row) return null;

  const today = getShanghaiDateKey(nowMs);
  const yesterday = getShanghaiYesterdayKey(nowMs);
  const checkedInToday = Boolean(row.lastCheckinDate && row.lastCheckinDate >= today);

  const rawStreak = Number(row.checkinStreak || 0);
  const activeStreak =
    checkedInToday || row.lastCheckinDate === yesterday ? rawStreak : 0;
  const nextStreak = checkedInToday ? activeStreak : activeStreak + 1;
  const nextRewardExp = levelsEnabled ? computeCheckinExp(nextStreak) : 0;

  const levelInfo = computeLevelInfo(row.exp, row.level);
  const titles = resolveUserTitles({
    level: levelInfo.level,
    role: row.role,
    isBanned: row.isBanned,
    specialTitle: row.specialTitle,
    badge: row.badge,
  });

  const latestRow = historyRows[0] ?? null;
  const lastCheckinAt = latestRow?.createdAt
    ? latestRow.createdAt instanceof Date
      ? latestRow.createdAt.toISOString()
      : String(latestRow.createdAt)
    : null;
  const todayRow = historyRows.find((r) => r.checkinDate >= today) ?? null;
  const todayLuck =
    todayRow && todayRow.luckValue !== null && todayRow.luckValue !== undefined
      ? Number(todayRow.luckValue)
      : null;
  const todayLuckTier = todayLuck !== null ? getLuckTier(todayLuck) : '';
  const dailyQuote = todayRow?.dailyQuote ? String(todayRow.dailyQuote) : null;

  const history = historyRows.map((r) => ({
    date: r.checkinDate,
    checkinDate: r.checkinDate,
    streak: Number(r.streak || 1),
    expGained: Number(r.expGained || 0),
    expAwarded: Number(r.expGained || 0),
    luckValue: r.luckValue !== null && r.luckValue !== undefined ? Number(r.luckValue) : null,
    dailyQuote: r.dailyQuote || null,
    createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
  }));

  const todayRecord = todayRow
    ? {
        checkinDate: todayRow.checkinDate,
        expAwarded: Number(todayRow.expGained || 0),
        luckValue: todayLuck ?? undefined,
        luckTier: todayLuckTier,
        dailyQuote: dailyQuote ?? undefined,
      }
    : null;

  return {
    today,
    checkedInToday,
    lastCheckinDate: row.lastCheckinDate || null,
    lastCheckinAt,
    streak: activeStreak,
    totalCheckins: Number(row.totalCheckins || 0),
    nextRewardExp,
    todayLuck,
    todayLuckTier,
    dailyQuote,
    levelInfo,
    titles,
    nameColor: row.nameColor,
    todayRecord,
    recent: history,
  };
}

class AlreadyCheckedInError extends Error {}
class UserMissingError extends Error {}

export function createCheckinRoutes(deps: AppDeps) {
  const { db, kv } = deps;

  return new Hono<AppHonoEnv>()
    .get('/checkin/status', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录后查看签到状态', 401);

      const nowMs = deps.now ? deps.now() : Date.now();
      const { config } = await getCachedSiteConfigRow(db, kv);
      const payload = await buildCheckinPayload(db, user.id, nowMs, isPluginEnabled(config, 'levels'));
      if (!payload) return fail(c, ERROR_CODES.NOT_FOUND, '用户不存在', 404);
      return ok(c, payload);
    })

    .post('/checkin', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录后再签到', 401);

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'checkin', user.id, 10, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      const today = getShanghaiDateKey(nowMs);
      const yesterday = getShanghaiYesterdayKey(nowMs);
      const now = new Date(nowMs);
      const luckValue = drawDailyLuck();
      const luckTier = getLuckTier(luckValue);
      const dailyQuote = pickRandomDailyQuote();

      let expGained = 0;
      let nextStreak = 1;
      let leveledUp = false;
      let finalLevel = user.level;
      let finalExp = user.exp;
      let levelsEnabled = false;

      try {
        await db.transaction(async (tx) => {
          levelsEnabled = isPluginEnabled((await getSiteConfigRow(tx, 'share')).config, 'levels');
          const lockedRows = await tx
            .select({
              id: users.id,
              name: users.name,
              level: users.level,
              exp: users.exp,
              lastCheckinDate: users.lastCheckinDate,
              checkinStreak: users.checkinStreak,
              totalCheckins: users.totalCheckins,
            })
            .from(users)
            .where(eq(users.id, user.id))
            .for('update')
            .limit(1);

          const row = lockedRows[0];
          if (!row) throw new UserMissingError();

          if (row.lastCheckinDate && row.lastCheckinDate >= today) {
            throw new AlreadyCheckedInError();
          }

          nextStreak =
            row.lastCheckinDate === yesterday ? Number(row.checkinStreak || 0) + 1 : 1;
          expGained = levelsEnabled ? computeCheckinExp(nextStreak) : 0;
          const oldLevel = clampLevel(row.level || 1);

          await tx.insert(userCheckins).values({
            id: randomId('chk'),
            userId: user.id,
            checkinDate: today,
            streak: nextStreak,
            expGained,
            luckValue,
            dailyQuote,
            createdAt: now,
          });

          const checkinPatch = {
            lastCheckinDate: today,
            checkinStreak: nextStreak,
            totalCheckins: Number(row.totalCheckins || 0) + 1,
          };
          const expRes = levelsEnabled
            ? await bumpUserExp(tx, user.id, expGained, { now, levelsEnabled, checkinPatch })
            : null;
          if (!levelsEnabled) {
            await tx.update(users).set({ ...checkinPatch, updatedAt: now }).where(eq(users.id, user.id));
          }

          finalLevel = expRes?.level ?? oldLevel;
          finalExp = expRes?.exp ?? Number(row.exp || 0) + expGained;
          leveledUp = expRes?.leveledUp ?? finalLevel > oldLevel;

          await writeAudit(
            tx,
            { id: user.id, name: user.name },
            'daily_checkin',
            'user',
            user.id,
            {
              message: levelsEnabled
                ? `每日签到（连续 ${nextStreak} 天，+${expGained} EXP，当前 Lv${finalLevel}）`
                : `每日签到（连续 ${nextStreak} 天）`,
              streak: nextStreak,
              expGained,
              level: finalLevel,
            },
            now
          );
        });
      } catch (err) {
        if (err instanceof UserMissingError) {
          return fail(c, ERROR_CODES.NOT_FOUND, '用户不存在', 404);
        }
        if (err instanceof AlreadyCheckedInError || isPgUniqueViolation(err)) {
          return fail(c, ERROR_CODES.ALREADY_CHECKED_IN, '今日已签到，明天再来吧', 409);
        }
        throw err;
      }

      const payload = await buildCheckinPayload(db, user.id, nowMs, levelsEnabled);
      if (!payload) return fail(c, ERROR_CODES.NOT_FOUND, '用户不存在', 404);

      return ok(c, {
        ...payload,
        expGained,
        expAwarded: expGained,
        luckValue,
        luckTier,
        dailyQuote,
        level: finalLevel,
        exp: finalExp,
        leveledUp,
      });
    });
}
