import { Hono } from 'hono';
import { and, eq, gt, isNull, or } from 'drizzle-orm';
import { ERROR_CODES } from '../../../shared/constants';
import { isPluginEnabled } from '../../../shared/plugins';
import { PERM, hasPerm } from '../../../shared/permissions';
import { recommendPinSchema, recommendQuerySchema } from '../../../shared/schemas/post';
import { type SerializedPostItem } from '../../../server/db/queries/pinned';
import { getCachedSiteConfigRow } from '../../../server/db/queries/config';
import { listRecommendations } from '../db/queries/recommend';
import { pinnedItems, votes } from '../../../server/db/schema';
import { checkRouteRateLimit } from '../../../server/middleware/rate-limit';
import { randomId } from '../../../server/services/password';
import { fail, hydrateApprovedMediaMap, ok, parseJsonBody, parseQuery, writeAudit, type AppDeps, type AppHonoEnv } from '../../../server/routes/context';
import { normalizePollObject } from '../../../server/routes/posts';
import { IDEA_PREFIX } from '../../shared/invite-campaign';

function enrichFlatPostFields(
  item: SerializedPostItem,
  mediaMap: Map<string, { id: string; url: string | null; visibility: 'public' | 'private'; status: string; mimeType: string }>
) {
  const media = item.mediaIds
    .map((id) => mediaMap.get(id))
    .filter((m): m is NonNullable<typeof m> => Boolean(m));
  const poll = normalizePollObject(item.poll);

  return {
    ...item,
    viewCount: Number(item.viewCount ?? 0),
    media,
    poll,
    blockId: item.block?.id ?? null,
    blockSlug: item.block?.slug ?? null,
    blockName: item.block?.name ?? null,
    authorId: item.author.id,
    authorName: item.author.name,
    authorRole: item.authorRole ?? null,
    authorLevel: item.author.level,
    authorNameColor: item.author.nameColor,
    authorAvatarUrl: item.author.avatarUrl,
    authorSpecialTitle: item.author.specialTitle,
    authorCustomTitles: item.author.customTitles,
    authorIsVerified: item.author.isVerified,
    isAnonymous: item.author.isAnonymous,
    /** 仅站长下发：匿名帖真实作者昵称 */
    authorRealName: item.author.realName ?? null,
  };
}

export function createRecommendRoutes(deps: AppDeps) {
  const { db, kv, storage } = deps;
  const pollsEnabled = async () => isPluginEnabled((await getCachedSiteConfigRow(db, kv)).config, 'polls');

  return new Hono<AppHonoEnv>()
    .get('/', async (c) => {
      const user = c.get('user');
      const parsed = parseQuery(c, recommendQuerySchema);
      if (!parsed.ok) return parsed.response;

      const includePinned =
        parsed.data.includePinned !== '0' && parsed.data.includePinned !== 'false';
      const postKind = 'postKind' in parsed.data ? parsed.data.postKind : undefined;

      const data = await listRecommendations(
        db,
        user ? { id: user.id, permissions: user.permissions, role: user.role } : null,
        {
          cursor: parsed.data.cursor,
          limit: parsed.data.limit,
          blockSlug: parsed.data.block,
          postKind: postKind === 'moment' || postKind === 'article' ? postKind : undefined,
          includePinned,
          kv,
        }
      );

      const allMediaIds: string[] = [];
      for (const it of data.items) allMediaIds.push(...it.mediaIds);
      for (const p of data.pinned) {
        if (p.type === 'post') allMediaIds.push(...p.mediaIds);
      }
      const mediaMap = await hydrateApprovedMediaMap(db, storage, allMediaIds);

      const items = data.items.map((it) => enrichFlatPostFields(it, mediaMap));
      const pinned = data.pinned.map((p) =>
        p.type === 'post' ? enrichFlatPostFields(p, mediaMap) : p
      );

      return ok(c, {
        pinned,
        items,
        nextCursor: data.nextCursor,
        hasMore: data.nextCursor !== null,
      });
    })

    .post('/pin', async (c) => {
      // This endpoint only accepts votes. Ordinary posts are pinned via /api/post/pin.
      if (!(await pollsEnabled())) return fail(c, ERROR_CODES.NOT_FOUND, '该功能模块未启用', 404);
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      if (!hasPerm(user.permissions, PERM.PIN_POST)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '无置顶权限', 403);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'recommend_pin', user.id, 30, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, recommendPinSchema);
      if (!parsed.ok) return parsed.response;
      const { targetType, targetId, expiresAt } = parsed.data;

      let expDate: Date | null = null;
      if (expiresAt) {
        const ts = Date.parse(expiresAt);
        if (!Number.isFinite(ts) || ts <= nowMs) {
          return fail(c, ERROR_CODES.INVALID_INPUT, 'expiresAt 必须是未来的有效 ISO 时间', 400);
        }
        expDate = new Date(ts);
      }

      const now = new Date(nowMs);
      if (targetType === 'vote' && !targetId.startsWith(IDEA_PREFIX)) {
        const vt = await db
          .select({ id: votes.id })
          .from(votes)
          .where(
            and(
              eq(votes.id, targetId),
              eq(votes.isDeleted, false),
              eq(votes.isArchived, false),
              or(isNull(votes.expiresAt), gt(votes.expiresAt, now))
            )
          )
          .limit(1);
        if (vt.length === 0) {
          return fail(c, ERROR_CODES.NOT_FOUND, '置顶目标不存在或不可置顶', 404);
        }
      } else {
        return fail(c, ERROR_CODES.NOT_FOUND, '置顶目标不存在或不可置顶', 404);
      }

      const pinOutcome = await db.transaction(async (tx) => {
        const existing = await tx
          .select({ id: pinnedItems.id, expiresAt: pinnedItems.expiresAt })
          .from(pinnedItems)
          .where(
            and(
              eq(pinnedItems.targetType, targetType),
              eq(pinnedItems.targetId, targetId)
            )
          )
          .for('update')
          .limit(1);

        if (
          existing.length > 0 &&
          (!existing[0]!.expiresAt || existing[0]!.expiresAt.getTime() > now.getTime())
        ) {
          return 'already_pinned' as const;
        }

        await tx
          .insert(pinnedItems)
          .values({
            id: randomId('pin'),
            targetType,
            targetId,
            pinnedBy: user.id,
            expiresAt: expDate,
            createdAt: now,
          })
          .onConflictDoUpdate({
            target: [pinnedItems.targetType, pinnedItems.targetId],
            set: {
              pinnedBy: user.id,
              expiresAt: expDate,
              createdAt: now,
            },
          });

        await writeAudit(
          tx,
          { id: user.id, name: user.name },
          'pin_item',
          targetType,
          targetId,
          { message: `置顶 ${targetType}:${targetId}` },
          now
        );
        return 'pinned' as const;
      });

      if (pinOutcome === 'already_pinned') {
        return fail(c, ERROR_CODES.ALREADY_PINNED, '该内容已处于置顶状态', 409);
      }

      return ok(c, {
        pinned: true,
        targetType,
        targetId,
        expiresAt: expDate ? expDate.toISOString() : null,
      });
    });
}
