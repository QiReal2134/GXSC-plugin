/* ==========================================================================
   DB Queries · Cursor-Paginated Recommend Feed (Drizzle + PostgreSQL)
   Formula:
     score = like * w_like + comment * w_comment + follow * w_follow
           + block * w_block + time_decay * w_time + stableHashUnit(id) * w_random
           + typeBonus
   ========================================================================== */

import { and, asc, desc, eq, inArray, isNull, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { canManageAllBlocks, isSiteOwner } from '@shared/permissions';
import { isPluginEnabled } from '@shared/plugins';
import type { DbExecutor } from '../../../../server/db/client.js';
import type { KvStore } from '../../../../server/services/cache-kv.js';
import {
  blocks,
  bookmarks,
  follows,
  postLikes,
  postVisibilityAllow,
  posts,
  users,
} from '../../../../server/db/schema.js';
import { getCachedSiteConfigRow } from '../../../../server/db/queries/config.js';
import { isNotEffectivelyBannedOrNullSql } from '../../../../server/routes/ban-filter.js';
import { loadPostTagsMap } from '../../../../server/services/blog-helpers.js';
import { loadCustomTitlesForUsers } from '../../queries/custom-titles.js';
import {
  canUserSeePost,
  chunkIds,
  listActivePinned,
  loadViewableBlockIds,
  MAX_PINNED_ITEMS,
  preloadUserPollVotes,
  preloadVisibilityContext,
  serializePostItem,
  type AuthUserContext,
  type PinnedFeedItem,
  type SerializedPostItem,
} from '../../../../server/db/queries/pinned.js';

const CURSOR_WINDOW_MS = 3_600_000;

export interface RecommendOptions {
  cursor?: string | null;
  limit?: number | string | null;
  blockSlug?: string | null;
  postKind?: 'moment' | 'article';
  includePinned?: boolean;
  kv?: KvStore | null;
}

export interface RecommendResult {
  pinned: PinnedFeedItem[];
  items: SerializedPostItem[];
  nextCursor: string | null;
}

/**
 * Deterministic FNV-1a hash mapped to [0, 1) so cursor pagination scores never drift.
 */
export function stableHashUnit(id: string): number {
  const s = String(id || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

interface ParsedCursor {
  pinned: boolean | null;
  nowMs: number | null;
  score: number | null;
  id: string | null;
}

function parseRecommendCursor(rawCursor: string | null | undefined, pinFirst: boolean): ParsedCursor {
  const empty: ParsedCursor = { pinned: null, nowMs: null, score: null, id: null };
  if (!rawCursor || typeof rawCursor !== 'string' || !rawCursor.includes(':')) {
    return empty;
  }

  const parts = rawCursor.split(':');
  if (pinFirst && parts.length >= 4 && (parts[0] === '0' || parts[0] === '1') && /^\d{12,}$/.test(parts[1])) {
    const ts = Number(parts[1]);
    const sc = Number(parts[2]);
    const cid = parts.slice(3).join(':');
    if (Number.isFinite(ts) && Number.isFinite(sc) && cid) {
      return { pinned: parts[0] === '1', nowMs: ts, score: sc, id: cid };
    }
  } else if (pinFirst && parts.length >= 3 && (parts[0] === '0' || parts[0] === '1')) {
    const sc = Number(parts[1]);
    const cid = parts.slice(2).join(':');
    if (Number.isFinite(sc) && cid) {
      return { pinned: parts[0] === '1', nowMs: null, score: sc, id: cid };
    }
  } else if (parts.length >= 3 && /^\d{12,}$/.test(parts[0])) {
    const ts = Number(parts[0]);
    const sc = Number(parts[1]);
    const cid = parts.slice(2).join(':');
    if (Number.isFinite(ts) && Number.isFinite(sc) && cid) {
      return { pinned: null, nowMs: ts, score: sc, id: cid };
    }
  } else {
    const idx = rawCursor.indexOf(':');
    const sc = Number(rawCursor.slice(0, idx));
    const cid = rawCursor.slice(idx + 1);
    if (Number.isFinite(sc) && cid) {
      return { pinned: null, nowMs: null, score: sc, id: cid };
    }
  }

  return empty;
}

export async function listRecommendations(
  db: DbExecutor,
  user: AuthUserContext | null | undefined,
  opts: RecommendOptions = {},
): Promise<RecommendResult> {
  const { config } = await getCachedSiteConfigRow(db, opts.kv);
  const pollsEnabled = isPluginEnabled(config, 'polls');
  const w = config.recommendWeights;
  const bonus = config.recommendTypeBonus;
  const includePinned = opts.includePinned !== false;

  const hasLimit = opts.limit !== undefined && opts.limit !== null && String(opts.limit).trim() !== '';
  const rawLimit = hasLimit ? Number(opts.limit) : Number.NaN;
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(50, Math.floor(rawLimit)))
    : Math.max(1, Math.min(50, Number(config.perPage) || 20));

  const blockFilter = String(opts.blockSlug ?? '').trim();
  const isBlockFiltered = Boolean(blockFilter && blockFilter !== 'all');
  // The plugin can still be installed on cores predating the post_kind column.
  const postKind = 'postKind' in posts ? sql<'moment' | 'article'>`${posts.postKind}` : undefined;
  const revealAnonymousAuthor = Boolean(user && isSiteOwner(user.role));

  // Flat feeds keep pins in the same paginated list instead of a separate section.
  const pinFirst = isBlockFiltered || Boolean(opts.postKind) || !includePinned;
  const cursor = parseRecommendCursor(opts.cursor, pinFirst);
  const currentMs = Date.now();
  /* 按 30 秒时间槽对齐推荐分基准时间，确保无变更时 ETag 稳定命中 304 Not Modified */
  const bucketedNowMs = Math.floor(currentMs / 30_000) * 30_000;
  const nowMs =
    cursor.nowMs !== null && cursor.nowMs >= currentMs - CURSOR_WINDOW_MS && cursor.nowMs <= currentMs + 60_000
      ? cursor.nowMs
      : bucketedNowMs;

  const myBlockSet = user ? await loadViewableBlockIds(db, user.id) : new Set<string>();

  /* 1. Pinned items on home page 1 (when requested); on page 2+ only collect pinned IDs to exclude */
  let pinned: PinnedFeedItem[] = [];
  const excludePostIds: string[] = [];

  if (!pinFirst) {
    if (cursor.score === null) {
      pinned = await listActivePinned(db, user, myBlockSet, {
        excerptLimit: 600,
        pollsEnabled,
        revealAnonymousAuthor,
      });
      for (const p of pinned) {
        if (p.targetType === 'post') {
          excludePostIds.push(p.targetId);
        }
      }
    } else {
      const pinnedRows = await db
        .select({
          id: posts.id,
          authorId: posts.authorId,
          blockId: posts.blockId,
          visibility: posts.visibility,
          status: posts.status,
          isDeleted: posts.isDeleted,
          isArchived: posts.isArchived,
          blockIsPrivate: blocks.isPrivate,
        })
        .from(posts)
        .leftJoin(users, eq(users.id, posts.authorId))
        .leftJoin(blocks, eq(blocks.id, posts.blockId))
        .where(
          and(
            eq(posts.isPinned, true),
            isNull(posts.parentId),
            eq(posts.isDeleted, false),
            eq(posts.isArchived, false),
            eq(posts.status, 'published'),
            ne(posts.visibility, 'private'),
            isNotEffectivelyBannedOrNullSql(new Date(nowMs)),
          ),
        )
        .orderBy(desc(sql`COALESCE(${posts.publishedAt}, ${posts.createdAt})`))
        .limit(100);

      const pinnedVisCtx = await preloadVisibilityContext(db, pinnedRows, user, myBlockSet);
      for (const r of pinnedRows) {
        if (!(await canUserSeePost(db, r, user, pinnedVisCtx))) continue;
        excludePostIds.push(r.id);
        if (excludePostIds.length >= MAX_PINNED_ITEMS) break;
      }
    }
  }

  /* 2. Build SQL score expression once inside a subquery (LEFT JOIN follows, no 4× scoreExpr re-evaluation) */
  const useFollowJoin = Boolean(user && w.follow > 0);
  const followExpr = useFollowJoin
    ? sql`CASE WHEN ${posts.isAnonymous} = FALSE AND ${follows.followingId} IS NOT NULL THEN 1 ELSE 0 END`
    : sql`0`;

  const blockExpr =
    user && w.block > 0 && myBlockSet.size > 0
      ? sql`CASE WHEN ${posts.blockId} IN (${sql.join([...myBlockSet].map((id) => sql`${id}`), sql`, `)}) THEN 1 ELSE 0 END`
      : sql`0`;

  const timeDecayExpr = sql`(1.0 / (1.0 + GREATEST(0.0, (${nowMs}::double precision - EXTRACT(EPOCH FROM COALESCE(${posts.publishedAt}, ${posts.createdAt})) * 1000.0) / 3600000.0) / 24.0))`;
  const randomExpr = sql`(((hashtext(${posts.id})::bigint & 2147483647) % 10000) / 10000.0)`;
  const typeBonusExpr = pollsEnabled
    ? sql`(CASE WHEN ${posts.pollJson} IS NOT NULL THEN ${bonus.vote}::double precision ELSE ${bonus.post}::double precision END)`
    : sql`${bonus.post}::double precision`;

  const scoreExpr = sql<string>`ROUND((
    ${posts.likeCount}::double precision * ${w.like}::double precision
    + ${posts.commentCount}::double precision * ${w.comment}::double precision
    + (${followExpr})::double precision * ${w.follow}::double precision
    + (${blockExpr})::double precision * ${w.block}::double precision
    + ${timeDecayExpr} * ${w.time}::double precision
    + ${randomExpr} * ${w.random}::double precision
    + ${typeBonusExpr}
  )::numeric, 6)`;

  const conditions: SQL[] = [
    isNull(posts.parentId),
    eq(posts.isDeleted, false),
    eq(posts.isArchived, false),
    eq(posts.status, 'published'),
    isNotEffectivelyBannedOrNullSql(new Date(nowMs)),
  ];

  if (excludePostIds.length > 0) {
    conditions.push(notInArray(posts.id, excludePostIds));
  }

  if (!user) {
    conditions.push(eq(posts.visibility, 'public'));
    conditions.push(or(isNull(blocks.isPrivate), eq(blocks.isPrivate, false))!);
  } else {
    conditions.push(
      or(
        eq(posts.visibility, 'public'),
        eq(posts.authorId, user.id),
        and(
          eq(posts.visibility, 'selected'),
          sql`EXISTS (
            SELECT 1 FROM ${postVisibilityAllow} pva
            WHERE pva.post_id = ${posts.id} AND pva.user_id = ${user.id}
          )`,
        ),
      )!,
    );

    if (!canManageAllBlocks(user.permissions, user.role)) {
      conditions.push(
        myBlockSet.size > 0
          ? or(isNull(blocks.isPrivate), eq(blocks.isPrivate, false), inArray(posts.blockId, [...myBlockSet]))!
          : or(isNull(blocks.isPrivate), eq(blocks.isPrivate, false))!,
      );
    }
  }

  if (isBlockFiltered) {
    conditions.push(eq(blocks.slug, blockFilter));
  }
  if (postKind && opts.postKind) {
    conditions.push(eq(postKind, opts.postKind));
  }

  const baseSelect = db
    .select({
      id: posts.id,
      authorId: posts.authorId,
      blockId: posts.blockId,
      parentId: posts.parentId,
      ...(postKind ? { postKind: postKind.as('post_kind') } : {}),
      title: posts.title,
      slug: sql<string | null>`${posts.slug}`.as('post_slug'),
      seriesName: posts.seriesName,
      scheduledAt: posts.scheduledAt,
      tocEnabled: posts.tocEnabled,
      customSeo: posts.customSeo,
      content: sql<string>`SUBSTRING(${posts.content} FROM 1 FOR 601)`.as('content'),
      mediaIds: posts.mediaIds,
      pollJson: posts.pollJson,
      isAnonymous: posts.isAnonymous,
      visibility: posts.visibility,
      isPinned: posts.isPinned,
      status: posts.status,
      reviewReason: posts.reviewReason,
      likeCount: posts.likeCount,
      commentCount: posts.commentCount,
      viewCount: posts.viewCount,
      reportCount: posts.reportCount,
      isDeleted: posts.isDeleted,
      isArchived: posts.isArchived,
      publishedAt: posts.publishedAt,
      createdAt: posts.createdAt,
      updatedAt: posts.updatedAt,
      authorName: sql<string | null>`${users.name}`.as('author_name'),
      authorColor: users.nameColor,
      authorAvatarUrl: users.avatarUrl,
      authorBadge: users.badge,
      authorLevel: users.level,
      authorRole: users.role,
      authorSpecialTitle: users.specialTitle,
      authorIsVerified: users.isVerified,
      authorIsBanned: users.isBanned,
      blockName: sql<string | null>`${blocks.name}`.as('block_name'),
      blockSlug: sql<string | null>`${blocks.slug}`.as('block_slug'),
      blockIsPrivate: blocks.isPrivate,
      score: scoreExpr.as('score'),
    })
    .from(posts)
    .leftJoin(users, eq(users.id, posts.authorId))
    .leftJoin(blocks, eq(blocks.id, posts.blockId));

  const scored = (
    useFollowJoin
      ? baseSelect.leftJoin(
          follows,
          and(eq(follows.followerId, user!.id), eq(follows.followingId, posts.authorId)),
        )
      : baseSelect
  )
    .where(and(...conditions))
    .as('scored');

  const cursorConditions: SQL[] = [];
  if (cursor.score !== null && cursor.id !== null) {
    const cScoreNumeric = sql`CAST(${cursor.score.toFixed(6)} AS NUMERIC)`;
    const cId = cursor.id;
    if (pinFirst && cursor.pinned !== null) {
      const cPin = cursor.pinned ? 1 : 0;
      cursorConditions.push(
        sql`((CASE WHEN ${scored.isPinned} THEN 1 ELSE 0 END) < ${cPin} OR ((CASE WHEN ${scored.isPinned} THEN 1 ELSE 0 END) = ${cPin} AND (${scored.score} < ${cScoreNumeric} OR (${scored.score} = ${cScoreNumeric} AND ${scored.id} > ${cId}))))`,
      );
    } else {
      cursorConditions.push(
        sql`(${scored.score} < ${cScoreNumeric} OR (${scored.score} = ${cScoreNumeric} AND ${scored.id} > ${cId}))`,
      );
    }
  }

  const outerBase = db.select().from(scored);
  const rows = await (cursorConditions.length > 0 ? outerBase.where(and(...cursorConditions)) : outerBase)
    .orderBy(
      ...(pinFirst
        ? [desc(scored.isPinned), desc(scored.score), asc(scored.id)]
        : [desc(scored.score), asc(scored.id)]),
    )
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const pageItems: SerializedPostItem[] = pageRows.map((row) => {
    const item = serializePostItem(row, {}, { excerptLimit: 600, revealAnonymousAuthor, pollsEnabled });
    item.score = Number(row.score ?? 0);
    return item;
  });

  const last = pageItems[pageItems.length - 1];
  let nextCursor: string | null = null;
  if (hasMore && last) {
    nextCursor = pinFirst
      ? `${last.isPinned ? 1 : 0}:${nowMs}:${last.score ?? 0}:${last.id}`
      : `${nowMs}:${last.score ?? 0}:${last.id}`;
  }

  /* 3. Batch-fetch custom titles, tags & user flags ONLY for the final returned page (+ like/bookmark/tags for pinned) */
  const likedSet = new Set<string>();
  const bookmarkedSet = new Set<string>();
  const pageAuthorIds = pageItems
    .filter((it) => !it.author.isAnonymous && it.author.id)
    .map((it) => it.author.id!);
  const finalPostIds = [
    ...pageItems.map((it) => it.id),
    ...pinned.filter((p): p is SerializedPostItem => p.type === 'post').map((p) => p.id),
  ];
  const customTitlePromise = loadCustomTitlesForUsers(db, pageAuthorIds);
  const tagsPromise = loadPostTagsMap(db, finalPostIds);

  if (user) {
    const pollVoteMap = new Map<string, number>();
    const [customTitleMap, tagsMap] = await Promise.all([
      customTitlePromise,
      tagsPromise,
      finalPostIds.length > 0
        ? Promise.all([
            (async () => {
              for (const chunk of chunkIds(finalPostIds)) {
                const rows = await db
                  .select({ targetId: postLikes.targetId })
                  .from(postLikes)
                  .where(
                    and(
                      eq(postLikes.userId, user.id),
                      eq(postLikes.targetType, 'post'),
                      inArray(postLikes.targetId, chunk),
                    ),
                  );
                for (const r of rows) likedSet.add(r.targetId);
              }
            })(),
            (async () => {
              for (const chunk of chunkIds(finalPostIds)) {
                const rows = await db
                  .select({ postId: bookmarks.postId })
                  .from(bookmarks)
                  .where(and(eq(bookmarks.userId, user.id), inArray(bookmarks.postId, chunk)));
                for (const r of rows) bookmarkedSet.add(r.postId);
              }
            })(),
            (async () => {
              const voted = await preloadUserPollVotes(
                db,
                pageItems.map((it) => ({ id: it.id, pollJson: it.poll })),
                user.id,
              );
              for (const [postId, optionIndex] of voted) pollVoteMap.set(postId, optionIndex);
            })(),
          ])
        : Promise.resolve(),
    ]);

    for (const it of pageItems) {
      if (!it.author.isAnonymous && it.author.id) {
        it.author.customTitles = customTitleMap.get(it.author.id) ?? [];
      }
      it.tags = tagsMap.get(it.id) ?? [];
      it.liked = likedSet.has(it.id);
      it.bookmarked = bookmarkedSet.has(it.id);
      it.votedIndex = pollVoteMap.get(it.id) ?? null;
      it.hasVoted = it.votedIndex !== null;
    }
    for (const p of pinned) {
      if (p.type === 'post') {
        if (p.tags.length === 0) p.tags = tagsMap.get(p.id) ?? [];
        p.liked = likedSet.has(p.id);
        p.bookmarked = bookmarkedSet.has(p.id);
      }
    }
  } else {
    const [customTitleMap, tagsMap] = await Promise.all([customTitlePromise, tagsPromise]);
    for (const it of pageItems) {
      if (!it.author.isAnonymous && it.author.id) {
        it.author.customTitles = customTitleMap.get(it.author.id) ?? [];
      }
      it.tags = tagsMap.get(it.id) ?? [];
    }
    for (const p of pinned) {
      if (p.type === 'post' && p.tags.length === 0) {
        p.tags = tagsMap.get(p.id) ?? [];
      }
    }
  }

  return { pinned, items: pageItems, nextCursor };
}
