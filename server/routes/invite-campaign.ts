import { createHash } from 'node:crypto';
import { and, asc, count, desc, eq, isNull, like, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { ERROR_CODES, MAX_CUSTOM_TITLES_PER_USER } from '../../../shared/constants';
import { canAdminCap, hasPerm, PERM } from '../../../shared/permissions';
import { isPluginEnabled } from '../../../shared/plugins';
import { isPgUniqueViolation, type DbTransaction } from '../../../server/db/client';
import { getCachedSiteConfigRow, getSiteConfigRow } from '../../../server/db/queries/config';
import { customTitles, siteConfig, userCustomTitles, users, voteRecords, votes } from '../../../server/db/schema';
import { invalidateUserCustomTitlesCache, type AuthUser } from '../../../server/middleware/auth';
import { checkRouteRateLimit } from '../../../server/middleware/rate-limit';
import { sanitizeTextInput } from '../../../server/middleware/security';
import { isNotEffectivelyBannedSql } from '../../../server/routes/ban-filter';
import { fail, loadEnabledForbiddenWords, ok, parseJsonBody, parseQuery, writeAudit,
  type AppContext, type AppDeps, type AppHonoEnv } from '../../../server/routes/context';
import { evaluateForbiddenWords } from '../../../server/services/moderation';
import { randomId } from '../../../server/services/password';
import { FRAME_IDS, IDEA_PREFIX, type InviteCampaign } from '../../shared/invite-campaign';
import { inviteFrameKey, readInviteFrames } from '../queries/custom-titles';

const PAGE_SIZE = 60;
const ideaId = z.string().startsWith(IDEA_PREFIX).max(64);
const pageSchema = z.object({ offset: z.coerce.number().int().min(0).max(2_147_483_647).default(0) });
const frameSchema = z.object({ action: z.enum(['claim', 'equip', 'unequip']), frame: z.enum(FRAME_IDS) });
const titleSchema = z.object({
  title: z.string().trim().transform(name => name.normalize('NFKC'))
    .refine(name => !name || /^(?=.*[\p{Script=Han}a-zA-Z0-9])[\p{Script=Han}a-zA-Z0-9·]{2,12}$/u.test(name),
      '称号限 2 至 12 个汉字、英文字母、数字或中点')
    .refine(name => !/admin|dev|ownn?er|moderator|官方|管理|站长|站長|校长|校長|版主|认证|認證|客服|审核|審核|^lv\d+$/i
      .test(name.replaceAll('·', '')), '请勿使用官方、管理或等级称号'),
});
function ideaText(min: number, max: number, label: string) {
  return z.string().max(max).transform(s => sanitizeTextInput(s, { singleLine: true }))
    .refine(s => s.length >= min, `${label}至少需要 ${min} 个字`);
}
const ideaSchema = z.object({ name: ideaText(2, 20, '名称'), description: ideaText(1, 120, '简介') });

// A separate title per creator keeps the existing admin controls, uniqueness
// constraint, grant cap, backup and badge hydration in effect.
function personalTitleId(userId: string) {
  return 'gxsc-title:' + createHash('sha256').update(userId).digest('base64url');
}

function canModerate(user: AuthUser) {
  return canAdminCap(user.permissions, 'moderatePost', user.role);
}

// A standalone, one-option vote stores the proposed frame name and its design
// description. It is never associated with a forum post or a regular post poll.
const activeIdea = and(like(votes.id, IDEA_PREFIX + '%'), isNull(votes.postId),
  eq(votes.isDeleted, false), eq(votes.isArchived, false));

async function listIdeas(db: AppDeps['db'], user: AuthUser, offset: number, now: Date) {
  const rows = await db.select({
    id: votes.id, name: votes.title, options: votes.optionsJson, authorId: votes.authorId,
    votes: count(voteRecords.userId),
    voted: sql<boolean>`COALESCE(bool_or(${voteRecords.userId} = ${user.id}), false)`,
  }).from(votes)
    .innerJoin(users, eq(users.id, votes.authorId))
    .leftJoin(voteRecords, eq(voteRecords.voteId, votes.id))
    .where(and(activeIdea, isNotEffectivelyBannedSql(now)))
    .groupBy(votes.id)
    .orderBy(desc(eq(votes.authorId, user.id)), desc(votes.createdAt), asc(votes.id))
    .limit(PAGE_SIZE + 1).offset(offset);
  return {
    ideas: rows.slice(0, PAGE_SIZE).map(({ id, name, options, authorId, votes, voted }) => ({
      id, name, description: options[0] ?? '', votes, voted,
      mine: authorId === user.id, canRemove: authorId === user.id || canModerate(user),
    })),
    hasMore: rows.length > PAGE_SIZE,
  };
}

export function createInviteCampaignRoutes(deps: AppDeps) {
  const { db, kv } = deps;
  const now = () => new Date(deps.now?.() ?? Date.now());

  async function write(
    c: AppContext, module: 'levels' | 'polls',
    run: (tx: DbTransaction, user: AuthUser, date: Date) => Promise<Response>,
  ) {
    const user = c.get('user')!;
    const response = await db.transaction(async tx => {
      const { config } = await getSiteConfigRow(tx, 'share');
      if (!isPluginEnabled(config, 'invites') || !isPluginEnabled(config, module)) {
        return fail(c, ERROR_CODES.NOT_FOUND, '活动模块未启用', 404);
      }
      return run(tx, user, now());
    });
    if (response.ok && module === 'levels') invalidateUserCustomTitlesCache(db, user.id);
    return response;
  }

  async function allowed(...texts: string[]) {
    const rules = await loadEnabledForbiddenWords(db, kv);
    return texts.every(content => evaluateForbiddenWords(rules, { content }).decision === 'pass');
  }

  return new Hono<AppHonoEnv>()
    .use('*', async (c, next) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      if (user.isBanned || !hasPerm(user.permissions, PERM.ENTER_SITE)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '当前账号无法参与活动', 403);
      }
      const read = c.req.method === 'GET';
      const limit = await checkRouteRateLimit(kv, read ? 'campaign_read' : 'campaign_write',
        user.id, read ? 90 : 30, 60_000, now().getTime());
      if (!limit.allowed) {
        c.header('Retry-After', String(limit.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }
      c.header('Cache-Control', 'private, no-store');
      await next();
    })
    .get('/', async c => {
      const user = c.get('user')!;
      const parsed = parseQuery(c, pageSchema);
      if (!parsed.ok) return parsed.response;
      const { config } = await getCachedSiteConfigRow(db, kv);
      const levelsEnabled = isPluginEnabled(config, 'levels');
      const pollsEnabled = isPluginEnabled(config, 'polls');
      const [row] = await db.select({
        count: users.inviteUsedCount, title: customTitles.name, frames: siteConfig.value,
      }).from(users)
        .leftJoin(userCustomTitles, and(eq(users.id, userCustomTitles.userId),
          eq(userCustomTitles.titleId, personalTitleId(user.id))))
        .leftJoin(customTitles, eq(userCustomTitles.titleId, customTitles.id))
        .leftJoin(siteConfig, eq(siteConfig.key, inviteFrameKey(users.id)))
        .where(eq(users.id, user.id));
      if (!row) return fail(c, ERROR_CODES.UNAUTHORIZED, '用户不存在', 401);
      return ok(c, {
        count: row.count, levelsEnabled, pollsEnabled, title: levelsEnabled ? row.title : null,
        ...readInviteFrames(levelsEnabled ? row.frames : null),
        ...(pollsEnabled ? await listIdeas(db, user, parsed.data.offset, now()) : { ideas: [], hasMore: false }),
      } satisfies InviteCampaign);
    })
    .post('/title', async c => {
      const parsed = await parseJsonBody(c, titleSchema);
      if (!parsed.ok) return parsed.response;
      const { title } = parsed.data;
      if (title && !hasPerm(c.get('user')!.permissions, PERM.CREATE_POST)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '当前账号无法设置称号', 403);
      }
      if (title && !await allowed(title)) return fail(c, ERROR_CODES.FORBIDDEN_WORD, '称号含不当词汇', 400);
      try {
        return await write(c, 'levels', async (tx, user, date) => {
          const id = personalTitleId(user.id);
          // Same lock order as the admin grant/revoke API.
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`custom-title:${id}`}))`);
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`title-grant-user:${user.id}`}))`);
          const [owner] = await tx.select({ count: users.inviteUsedCount }).from(users).where(eq(users.id, user.id));
          if (!owner || (title && owner.count < 10)) return fail(c, ERROR_CODES.FORBIDDEN, '邀请满 10 人后可设置称号', 403);
          const holders = await tx.select({ creator: customTitles.createdBy, holder: userCustomTitles.userId })
            .from(customTitles).leftJoin(userCustomTitles, eq(customTitles.id, userCustomTitles.titleId))
            .where(eq(customTitles.id, id));
          if (holders.length) {
            // A moderator may have revoked this title or granted it to someone else.
            if (holders.some(row => row.creator !== user.id || row.holder !== user.id)) {
              return fail(c, ERROR_CODES.FORBIDDEN, '此称号由管理员维护，请联系管理员', 403);
            }
            if (title) await tx.update(customTitles).set({ name: title, updatedAt: date }).where(eq(customTitles.id, id));
            else await tx.delete(customTitles).where(eq(customTitles.id, id));
          } else if (title) {
            const [held] = await tx.select({ total: count() }).from(userCustomTitles).where(eq(userCustomTitles.userId, user.id));
            if (held!.total >= MAX_CUSTOM_TITLES_PER_USER) return fail(c, ERROR_CODES.CONFLICT, '持有称号已达上限', 409);
            await tx.insert(customTitles).values({ id, name: title, color: '#7956D1', createdBy: user.id,
              createdAt: date, updatedAt: date });
            await tx.insert(userCustomTitles).values({ titleId: id, userId: user.id, grantedAt: date });
          } else return ok(c, { ok: true });
          await writeAudit(tx, user, 'set_invite_title', 'custom_title', id, { title }, date);
          return ok(c, { ok: true });
        });
      } catch (error) {
        if (isPgUniqueViolation(error)) return fail(c, ERROR_CODES.CONFLICT, '称号已被使用，请换一个', 409);
        throw error;
      }
    })
    .post('/frame', async c => {
      const parsed = await parseJsonBody(c, frameSchema);
      if (!parsed.ok) return parsed.response;
      const { action, frame } = parsed.data;
      return write(c, 'levels', async (tx, user, date) => {
        // Registration updates this same row, so concurrent redemptions see a
        // committed invite total and cannot spend a single milestone twice.
        const [owner] = await tx.select({ count: users.inviteUsedCount }).from(users)
          .where(eq(users.id, user.id)).for('update');
        if (!owner) return fail(c, ERROR_CODES.UNAUTHORIZED, '用户不存在', 401);
        const key = inviteFrameKey(user.id);
        const [stored] = await tx.select({ value: siteConfig.value }).from(siteConfig).where(eq(siteConfig.key, key));
        const state = readInviteFrames(stored?.value);
        if (!state.frames.includes(frame)) {
          if (action !== 'claim') return fail(c, ERROR_CODES.FORBIDDEN, '请先领取此头像框', 403);
          const threshold = 10 + 5 * (state.frames.length + 1);
          if (owner.count < threshold) return fail(c, ERROR_CODES.FORBIDDEN, `邀请满 ${threshold} 人后可领取新头像框`, 403);
          state.frames.push(frame);
        }
        if (action !== 'unequip') state.equippedFrame = frame;
        else if (state.equippedFrame === frame) state.equippedFrame = null;
        await tx.insert(siteConfig).values({ key, value: state, updatedAt: date })
          .onConflictDoUpdate({ target: siteConfig.key, set: { value: state, updatedAt: date } });
        return ok(c, { ok: true });
      });
    })
    .post('/ideas', async c => {
      const parsed = await parseJsonBody(c, ideaSchema);
      if (!parsed.ok) return parsed.response;
      const { name, description } = parsed.data;
      if (!hasPerm(c.get('user')!.permissions, PERM.CREATE_POST | PERM.CREATE_VOTE)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '当前账号无法投稿', 403);
      }
      if (!await allowed(name, description)) return fail(c, ERROR_CODES.FORBIDDEN_WORD, '投稿含不当词汇', 400);
      return write(c, 'polls', async (tx, user, date) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`gxsc-ideas:${user.id}`}))`);
        const own = await tx.select({ name: votes.title }).from(votes).where(and(activeIdea, eq(votes.authorId, user.id)));
        if (own.length >= 3) return fail(c, ERROR_CODES.CONFLICT, '最多同时保留 3 个创意，请先撤回旧稿', 409);
        if (own.some(idea => idea.name === name)) return fail(c, ERROR_CODES.CONFLICT, '你已提交过同名创意', 409);
        await tx.insert(votes).values({
          id: IDEA_PREFIX + randomId(), authorId: user.id, title: name, optionsJson: [description], createdAt: date,
        });
        return ok(c, { ok: true });
      });
    })
    .post('/vote', async c => {
      const parsed = await parseJsonBody(c, z.object({ id: ideaId, voted: z.boolean() }));
      if (!parsed.ok) return parsed.response;
      const { id, voted } = parsed.data;
      return write(c, 'polls', async (tx, user, date) => {
        if (!hasPerm(user.permissions, PERM.CREATE_VOTE)) return fail(c, ERROR_CODES.FORBIDDEN, '账号暂无投票权限', 403);
        const [idea] = await tx.select({ owner: votes.authorId }).from(votes).innerJoin(users, eq(users.id, votes.authorId))
          .where(and(activeIdea, eq(votes.id, id), isNotEffectivelyBannedSql(date))).for('share', { of: votes });
        if (!idea) return fail(c, ERROR_CODES.NOT_FOUND, '该创意不存在或已撤回', 404);
        if (idea.owner === user.id) return fail(c, ERROR_CODES.FORBIDDEN, '不能投票给自己的创意', 403);
        if (voted) {
          await tx.insert(voteRecords).values({ voteId: id, userId: user.id, optionIndex: 0, createdAt: date })
            .onConflictDoNothing();
        } else {
          await tx.delete(voteRecords).where(and(eq(voteRecords.voteId, id), eq(voteRecords.userId, user.id)));
        }
        return ok(c, { ok: true });
      });
    })
    .post('/remove', async c => {
      const parsed = await parseJsonBody(c, z.object({ id: ideaId }));
      if (!parsed.ok) return parsed.response;
      const { id } = parsed.data;
      return write(c, 'polls', async (tx, user, date) => {
        const [idea] = await tx.delete(votes)
          .where(and(activeIdea, eq(votes.id, id), canModerate(user) ? undefined : eq(votes.authorId, user.id)))
          .returning({ owner: votes.authorId, name: votes.title });
        if (!idea) return fail(c, ERROR_CODES.NOT_FOUND, '创意不存在或无权撤回', 404);
        if (idea.owner !== user.id) await writeAudit(tx, user, 'remove_invite_idea', 'vote', id, idea, date);
        return ok(c, { ok: true });
      });
    });
}
