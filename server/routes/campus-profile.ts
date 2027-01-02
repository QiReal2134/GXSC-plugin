import { createHash } from 'node:crypto';
import { and, count, eq, exists, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';
import { z } from 'zod';
import { ERROR_CODES } from '../../../shared/constants';
import { BLOCK_PERM, canManageAllBlocks } from '../../../shared/permissions';
import { publicPostCondition } from '../../../server/db/queries/public-post';
import { blockMembers, blocks, bookmarks, posts, postTags, postVisibilityAllow, siteConfig, tags, users } from '../../../server/db/schema';
import { checkRouteRateLimit } from '../../../server/middleware/rate-limit';
import { sanitizeTextInput } from '../../../server/middleware/security';
import { isNotEffectivelyBannedSql } from '../../../server/routes/ban-filter';
import { fail, loadEnabledForbiddenWords, ok, parseJsonBody, type AppDeps, type AppHonoEnv } from '../../../server/routes/context';
import { evaluateForbiddenWords } from '../../../server/services/moderation';
import { campusFields, type CampusCard } from '../../shared/campus-profile';

const field = (key: keyof CampusCard) => z.string().max(campusFields[key].max)
  .transform(value => sanitizeTextInput(value, { singleLine: true }));
const cardSchema = z.object({
  grade: field('grade'), cohort: field('cohort'), department: field('department'), motto: field('motto'),
}).strict();

// Each private card has a separate, fixed-length key. Never accept a target UID from a client.
function cardKey(id: string) {
  return 'gxsc:campus:' + createHash('sha256').update(id).digest('base64url');
}

export function createCampusProfileRoutes(deps: AppDeps) {
  const { db, kv } = deps;

  return new Hono<AppHonoEnv>()
    .get('/campus-profile', async c => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      c.header('Cache-Control', 'private, no-store');
      const now = new Date(deps.now?.() ?? Date.now());
      const activity = alias(posts, 'activity');
      const root = alias(posts, 'thread_root');
      const viewBit = Number(BLOCK_PERM.VIEW);
      const [[record], [lost], [saved]] = await Promise.all([
        db.select({ value: siteConfig.value }).from(siteConfig)
          .where(eq(siteConfig.key, cardKey(user.id))).limit(1),
        // Count the member's public posts and replies under the campus lost-and-found topic.
        db.select({ total: count() }).from(activity)
          .innerJoin(posts, sql`${posts.id} = coalesce(${activity.parentId}, ${activity.id})`)
          .innerJoin(users, eq(users.id, posts.authorId))
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(and(
            eq(activity.authorId, user.id), eq(activity.isAnonymous, false), eq(activity.isDeleted, false),
            eq(activity.isArchived, false), eq(activity.visibility, 'public'), eq(activity.status, 'published'),
            publicPostCondition(now),
            // Match the core's live-root rule for replies, including older rows without rootCommentId.
            or(isNull(activity.replyToId), exists(
              db.select({ id: root.id }).from(root).innerJoin(users, eq(users.id, root.authorId))
                .where(and(
                  eq(root.id, sql`coalesce(${activity.rootCommentId}, ${activity.replyToId})`),
                  eq(root.parentId, activity.parentId), isNull(root.replyToId),
                  eq(root.isDeleted, false), eq(root.isArchived, false), eq(root.status, 'published'),
                  isNotEffectivelyBannedSql(now),
                ))
            )),
            or(eq(blocks.name, '失物招领'), exists(
              db.select({ id: postTags.postId }).from(postTags).innerJoin(tags, eq(tags.id, postTags.tagId))
                .where(and(eq(postTags.postId, posts.id), eq(tags.name, '失物招领')))
            )),
          )),
        // Match the saved tab, including selected audiences and current private board membership.
        db.select({ total: count() }).from(bookmarks)
          .innerJoin(posts, eq(posts.id, bookmarks.postId))
          .innerJoin(users, eq(users.id, posts.authorId))
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(and(
            eq(bookmarks.userId, user.id), isNull(posts.parentId), eq(posts.status, 'published'),
            eq(posts.isDeleted, false), eq(posts.isArchived, false), isNotEffectivelyBannedSql(now),
            or(eq(posts.visibility, 'public'), eq(posts.authorId, user.id),
              and(eq(posts.visibility, 'selected'), exists(
                db.select({ id: postVisibilityAllow.postId }).from(postVisibilityAllow)
                  .where(and(eq(postVisibilityAllow.postId, posts.id), eq(postVisibilityAllow.userId, user.id)))
              ))),
            canManageAllBlocks(user.permissions, user.role) ? undefined : or(
              isNull(posts.blockId), eq(blocks.isPrivate, false), exists(
                db.select({ id: blockMembers.blockId }).from(blockMembers).where(and(
                  eq(blockMembers.blockId, blocks.id), eq(blockMembers.userId, user.id),
                  sql`(${blockMembers.permissions} & ${viewBit}) = ${viewBit}`,
                ))
              )),
          )),
      ]);
      const card = cardSchema.parse(record?.value ?? { grade: '', cohort: '', department: '', motto: '' });
      return ok(c, { card, lost: lost?.total ?? 0, saved: saved?.total ?? 0 });
    })
    .post('/campus-profile', async c => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      const now = deps.now?.() ?? Date.now();
      const limit = await checkRouteRateLimit(kv, 'gxsc_campus_profile', user.id, 12, 60_000, now);
      if (!limit.allowed) {
        c.header('Retry-After', String(limit.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '请稍后再保存', 429);
      }
      const parsed = await parseJsonBody(c, cardSchema);
      if (!parsed.ok) return parsed.response;
      const card = parsed.data;
      const rules = await loadEnabledForbiddenWords(db, kv);
      if (evaluateForbiddenWords(rules, { content: Object.values(card).join(' ') }).decision !== 'pass') {
        return fail(c, ERROR_CODES.FORBIDDEN_WORD, '请检查校园卡内容', 400);
      }

      const key = cardKey(user.id);
      if (Object.values(card).some(Boolean)) {
        const patch = { value: card, updatedAt: new Date(now) };
        await db.insert(siteConfig).values({ key, ...patch }).onConflictDoUpdate({ target: siteConfig.key, set: patch });
      } else {
        await db.delete(siteConfig).where(eq(siteConfig.key, key));
      }
      return ok(c, { card });
    });
}
