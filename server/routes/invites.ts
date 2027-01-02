import { randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { and, desc, eq, gt, isNull, not, or, sql } from 'drizzle-orm';
import { ERROR_CODES, type SiteConfig } from '../../../shared/constants';
import { getUserInviteQuota, MIN_LEVEL, type InviteQuotaInput } from '../../../shared/levels';
import { isPluginEnabled } from '../../../shared/plugins';
import { PERM, hasPerm } from '../../../shared/permissions';
import { createInviteCodeSchema } from '../../../shared/schemas/auth';
import { getCachedSiteConfigRow, getSiteConfigRow } from '../../../server/db/queries/config';
import { inviteCodes, users } from '../../../server/db/schema';
import { checkRouteRateLimit } from '../../../server/middleware/rate-limit';
import { sanitizeTextInput } from '../../../server/middleware/security';
import { randomId } from '../../../server/services/password';
import { fail, ok, parseJsonBody, type AppDeps, type AppHonoEnv } from '../../../server/routes/context';
import { isEffectivelyBanned } from '../../../shared/ban';
import { InviteConsumeError, type PreflightInvite, type ConsumeInvite } from '../../../server/extension-contract';
import { createInviteCampaignRoutes } from './invite-campaign';

const INVITE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const checkInviteSchema = z.object({ code: z.string().trim().min(1).max(128) });

function generateInviteCodeString(): string {
  const bytes = randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i += 1) {
    out += INVITE_ALPHABET[bytes[i]! % INVITE_ALPHABET.length];
  }
  return out;
}

function inviteQuota(config: SiteConfig, user: InviteQuotaInput): number | null {
  return getUserInviteQuota({ ...user, level: isPluginEnabled(config, 'levels') ? user.level : MIN_LEVEL });
}

export const preflightInvite: PreflightInvite = async (db, config, inviteCodeInput, nowMs) => {
  const [preInvite] = await db
    .select()
    .from(inviteCodes)
    .where(eq(inviteCodes.code, inviteCodeInput))
    .limit(1);
  if (
    !preInvite ||
    preInvite.isRevoked ||
    (preInvite.expiresAt && preInvite.expiresAt.getTime() <= nowMs) ||
    preInvite.usedCount >= preInvite.maxUses
  ) {
    return new InviteConsumeError(ERROR_CODES.INVALID_INVITE_CODE, '邀请码无效、已过期或已达使用上限');
  }
  const [preInviter] = await db
    .select({
      id: users.id,
      level: users.level,
      role: users.role,
      specialTitle: users.specialTitle,
      isBanned: users.isBanned,
      bannedUntil: users.bannedUntil,
      inviteUsedCount: users.inviteUsedCount,
    })
    .from(users)
    .where(eq(users.id, preInvite.creatorId))
    .limit(1);
  if (!preInviter || isEffectivelyBanned(preInviter.isBanned, preInviter.bannedUntil, nowMs)) {
    return new InviteConsumeError(ERROR_CODES.INVALID_INVITE_CODE, '该邀请码已失效');
  }
  const preQuota = inviteQuota(config, preInviter);
  if (preQuota !== null && preInviter.inviteUsedCount >= preQuota) {
    return new InviteConsumeError(ERROR_CODES.INVITE_QUOTA_EXCEEDED, '邀请人可用邀请次数已用尽');
  }
  return null;
};

export const consumeInvite: ConsumeInvite = async (tx, currentConfig, inviteCodeInput, now) => {
  const nowMs = now.getTime();
  const [invite] = await tx
    .select()
    .from(inviteCodes)
    .where(eq(inviteCodes.code, inviteCodeInput))
    .limit(1);

  if (
    !invite ||
    invite.isRevoked ||
    (invite.expiresAt && invite.expiresAt.getTime() <= nowMs) ||
    invite.usedCount >= invite.maxUses
  ) {
    throw new InviteConsumeError(
      ERROR_CODES.INVALID_INVITE_CODE,
      '邀请码无效、已过期或已达使用上限',
    );
  }

  // Serialize consumption with issuance before either reads the quota balance.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`user-invites:${invite.creatorId}`}))`);
  const [inviter] = await tx
    .select({
      id: users.id,
      level: users.level,
      role: users.role,
      specialTitle: users.specialTitle,
      isBanned: users.isBanned,
      bannedUntil: users.bannedUntil,
    })
    .from(users)
    .where(eq(users.id, invite.creatorId))
    .limit(1);

  if (!inviter || isEffectivelyBanned(inviter.isBanned, inviter.bannedUntil, nowMs)) {
    throw new InviteConsumeError(ERROR_CODES.INVALID_INVITE_CODE, '该邀请码已失效');
  }

  const inviterQuota = inviteQuota(currentConfig, inviter);

  const consumedCode = await tx
    .update(inviteCodes)
    .set({ usedCount: sql`${inviteCodes.usedCount} + 1` })
    .where(
      and(
        eq(inviteCodes.id, invite.id),
        eq(inviteCodes.isRevoked, false),
        or(isNull(inviteCodes.expiresAt), gt(inviteCodes.expiresAt, now)),
        sql`${inviteCodes.usedCount} < ${inviteCodes.maxUses}`,
      ),
    )
    .returning({ id: inviteCodes.id });

  if (consumedCode.length === 0) {
    throw new InviteConsumeError(
      ERROR_CODES.INVALID_INVITE_CODE,
      '邀请码已达使用上限或已失效',
    );
  }

  const notEffectivelyBanned = or(
    eq(users.isBanned, false),
    and(
      eq(users.isBanned, true),
      sql`${users.bannedUntil} IS NOT NULL AND ${users.bannedUntil} <= ${now.toISOString()}::timestamptz`,
    ),
  );
  const inviterCond =
    inviterQuota === null
      ? and(eq(users.id, inviter.id), notEffectivelyBanned)
      : and(
          eq(users.id, inviter.id),
          notEffectivelyBanned,
          sql`${users.inviteUsedCount} < ${inviterQuota}`,
        );

  const updatedInviter = await tx
    .update(users)
    .set({ inviteUsedCount: sql`${users.inviteUsedCount} + 1`, updatedAt: now })
    .where(inviterCond)
    .returning({ id: users.id });

  if (updatedInviter.length === 0) {
    throw new InviteConsumeError(
      ERROR_CODES.INVITE_QUOTA_EXCEEDED,
      '邀请人可用邀请次数已用尽',
    );
  }

  return { inviterId: inviter.id, usedInviteCode: invite.code };
};

export function createInviteRoutes(deps: AppDeps) {
  const { db, kv } = deps;
  return new Hono<AppHonoEnv>()
    .route('/invites/campaign', createInviteCampaignRoutes(deps))
    // A preview never reserves a seat. Registration rechecks and consumes it in its own transaction.
    .post('/invites/check', async (c) => {
      const now = deps.now?.() ?? Date.now();
      const rl = await checkRouteRateLimit(kv, 'invite_preview', c.get('clientIp') || 'unknown', 30, 60_000, now);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '请求过于频繁，请稍后再试', 429);
      }
      const parsed = await parseJsonBody(c, checkInviteSchema);
      if (!parsed.ok) return parsed.response;
      const { config } = await getCachedSiteConfigRow(db, kv);
      const error = await preflightInvite(db, config, parsed.data.code.toUpperCase(), now);
      return ok(c, { valid: !error });
    })

    .get('/invites', async (c) => {
      const user = c.get('user');
      if (!user) {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      }
      if (!hasPerm(user.permissions, PERM.ENTER_SITE)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '当前账号无权查看邀请码', 403);
      }
      const nowMs = deps.now?.() ?? Date.now();
      const rl = await checkRouteRateLimit(kv, 'auth_list_invites', user.id, 60, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '查询邀请码过于频繁，请稍后再试', 429);
      }
      const before = c.req.query('historyBefore');
      const now = new Date(nowMs);
      const { config } = await getCachedSiteConfigRow(db, kv);
      const { row, active, history } = await db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtext(${`user-invites:${user.id}`}))`);
        const [row] = await tx.select({
          level: users.level, role: users.role, specialTitle: users.specialTitle,
          inviteUsedCount: users.inviteUsedCount,
        }).from(users).where(eq(users.id, user.id)).limit(1);
        const owner = eq(inviteCodes.creatorId, user.id);
        const available = and(
          eq(inviteCodes.isRevoked, false),
          sql`${inviteCodes.usedCount} < ${inviteCodes.maxUses}`,
          or(isNull(inviteCodes.expiresAt), gt(inviteCodes.expiresAt, now)),
        )!;
        const active = await tx.select().from(inviteCodes).where(and(owner, available))
          .orderBy(desc(inviteCodes.createdAt), desc(inviteCodes.id));
        const cursor = before
          ? sql`(${inviteCodes.createdAt}, ${inviteCodes.id}) < (
               SELECT created_at, id FROM ${inviteCodes} WHERE id = ${before} AND creator_id = ${user.id}
             )`
          : undefined;
        const history = await tx.select().from(inviteCodes).where(and(owner, not(available), cursor))
          .orderBy(desc(inviteCodes.createdAt), desc(inviteCodes.id)).limit(51);
        return { row, active, history };
      });
      if (!row) return fail(c, ERROR_CODES.UNAUTHORIZED, '用户不存在', 401);
      const quota = inviteQuota(config, row);
      const remaining = quota === null ? null : Math.max(0, quota - row.inviteUsedCount);
      const allocated = active.reduce((n, code) => n + code.maxUses - code.usedCount, 0);
      const codes = [...active, ...history.slice(0, 50)];
      return ok(c, {
        activeCount: active.length,
        historyCursor: history.length > 50 ? history[49]!.id : null,
        allocatable: remaining === null ? null : Math.max(0, remaining - allocated),
        quota,
        usedCount: row.inviteUsedCount,
        remaining,
        codes: codes.map((item) => ({
          id: item.id,
          code: item.code,
          maxUses: item.maxUses,
          usedCount: item.usedCount,
          note: item.note,
          isRevoked: item.isRevoked,
          expiresAt: item.expiresAt ? item.expiresAt.toISOString() : null,
          createdAt: item.createdAt.toISOString(),
        })),
      });
    })

    .post('/invites', async (c) => {
      const user = c.get('user');
      if (!user) {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      }
      if (user.isBanned) {
        return fail(c, ERROR_CODES.USER_BANNED, '账号已被封禁，无法生成邀请码', 403);
      }
      if (!hasPerm(user.permissions, PERM.ENTER_SITE)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '当前账号无权生成邀请码', 403);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'auth_create_invite', user.id, 30, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '生成邀请码过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, createInviteCodeSchema);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;

      const now = new Date(nowMs);
      const expiresAt = body.expiresInDays
        ? new Date(nowMs + body.expiresInDays * 86400_000)
        : null;
      const sanitizedNote = body.note
        ? sanitizeTextInput(body.note, { singleLine: true }).slice(0, 64)
        : '';
      const note = sanitizedNote || null;

      type InviteCreateOutcome =
        | { kind: 'missing' }
        | { kind: 'disabled' }
        | { kind: 'too_many_active' }
        | { kind: 'exhausted' }
        | { kind: 'over_allocatable'; allocatable: number; activeAllocated: number; remaining: number }
        | { kind: 'conflict' }
        | {
            kind: 'created';
            invite: typeof inviteCodes.$inferSelect;
            quota: number | null;
            usedCount: number;
          };

      const outcome: InviteCreateOutcome = await db.transaction(async (tx) => {
        const { config } = await getSiteConfigRow(tx, 'share');
        if (!isPluginEnabled(config, 'invites')) return { kind: 'disabled' };
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`user-invites:${user.id}`}))`);
        const [row] = await tx
          .select({
            id: users.id,
            level: users.level,
            role: users.role,
            specialTitle: users.specialTitle,
            inviteUsedCount: users.inviteUsedCount,
          })
          .from(users)
          .where(eq(users.id, user.id))
          .limit(1);
        if (!row) return { kind: 'missing' };

        const quota = inviteQuota(config, row);

        const activeCodes = await tx
          .select({
            id: inviteCodes.id,
            maxUses: inviteCodes.maxUses,
            usedCount: inviteCodes.usedCount,
          })
          .from(inviteCodes)
          .where(
            and(
              eq(inviteCodes.creatorId, user.id),
              eq(inviteCodes.isRevoked, false),
              sql`${inviteCodes.usedCount} < ${inviteCodes.maxUses}`,
              or(isNull(inviteCodes.expiresAt), gt(inviteCodes.expiresAt, now)),
            ),
          );

        if (activeCodes.length >= 20) return { kind: 'too_many_active' };

        if (quota !== null) {
          const remaining = Math.max(0, quota - row.inviteUsedCount);
          if (remaining <= 0) return { kind: 'exhausted' };
          const activeAllocated = activeCodes.reduce(
            (sum, item) => sum + Math.max(0, Number(item.maxUses) - Number(item.usedCount)),
            0,
          );
          const allocatable = Math.max(0, remaining - activeAllocated);
          if (body.maxUses > allocatable) {
            return { kind: 'over_allocatable', allocatable, activeAllocated, remaining };
          }
        }

        for (let attempt = 0; attempt < 5; attempt += 1) {
          const code = generateInviteCodeString();
          const id = randomId('inv');
          const [inserted] = await tx
            .insert(inviteCodes)
            .values({
              id,
              code,
              creatorId: user.id,
              maxUses: body.maxUses,
              usedCount: 0,
              note,
              isRevoked: false,
              expiresAt,
              createdAt: now,
            })
            .onConflictDoNothing({ target: inviteCodes.code })
            .returning();
          if (inserted) {
            return {
              kind: 'created',
              invite: inserted,
              quota,
              usedCount: row.inviteUsedCount,
            };
          }
        }

        return { kind: 'conflict' };
      });

      if (outcome.kind === 'missing') {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '用户不存在', 401);
      }
      if (outcome.kind === 'disabled') {
        return fail(c, ERROR_CODES.NOT_FOUND, '邀请码插件未启用', 404);
      }
      if (outcome.kind === 'too_many_active') {
        return fail(
          c,
          ERROR_CODES.INVITE_QUOTA_EXCEEDED,
          '有效邀请码数量已达上限（20 个），请先作废未使用的邀请码',
          400,
        );
      }
      if (outcome.kind === 'exhausted') {
        return fail(
          c,
          ERROR_CODES.INVITE_QUOTA_EXCEEDED,
          '邀请次数已用完',
          403,
        );
      }
      if (outcome.kind === 'over_allocatable') {
        return fail(
          c,
          ERROR_CODES.INVITE_QUOTA_EXCEEDED,
          outcome.activeAllocated > 0
            ? `当前可分配邀请名额为 ${outcome.allocatable}（已有 ${outcome.activeAllocated} 个名额在有效邀请码中），请减少人数或先作废旧码`
            : `当前剩余可用邀请次数为 ${outcome.remaining}，无法生成 ${body.maxUses} 人的邀请码`,
          400,
        );
      }
      if (outcome.kind === 'conflict') {
        return fail(c, ERROR_CODES.CONFLICT, '生成邀请码失败，请重试', 500);
      }

      const { invite: created, quota, usedCount } = outcome;
      return ok(c, {
        invite: {
          id: created.id,
          code: created.code,
          maxUses: created.maxUses,
          usedCount: created.usedCount,
          note: created.note,
          isRevoked: created.isRevoked,
          expiresAt: created.expiresAt ? created.expiresAt.toISOString() : null,
          createdAt: created.createdAt.toISOString(),
        },
        quota,
        usedCount,
        remaining: quota === null ? null : Math.max(0, quota - usedCount),
      });
    })

    .delete('/invites/:id', async (c) => {
      const user = c.get('user');
      if (!user) {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      }
      if (!hasPerm(user.permissions, PERM.ENTER_SITE)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '当前账号无权操作邀请码', 403);
      }
      const nowMs = deps.now?.() ?? Date.now();
      const rl = await checkRouteRateLimit(kv, 'auth_revoke_invite', user.id, 30, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }
      const inviteId = c.req.param('id')?.trim();
      if (!inviteId) {
        return fail(c, ERROR_CODES.MISSING_ID, '缺少邀请码 ID', 400);
      }

      const [updated] = await db
        .update(inviteCodes)
        .set({ isRevoked: true })
        .where(and(eq(inviteCodes.id, inviteId), eq(inviteCodes.creatorId, user.id)))
        .returning({ id: inviteCodes.id });

      if (!updated) {
        return fail(c, ERROR_CODES.NOT_FOUND, '未找到该邀请码或无权操作', 404);
      }

      return ok(c, { revoked: true, id: updated.id });
    });
}
