/* ==========================================================================
   Chat Routes · 公共聊天室（PG 持久化 + 同步/异步审核 + Supabase Realtime 广播）
   ========================================================================== */

import { Hono } from 'hono';
import { and, asc, desc, eq, gte, inArray, lt, gt, or, sql, type SQL } from 'drizzle-orm';
import {
  CHAT_MAX_MESSAGE_LENGTH,
  CHAT_ROOMS,
  DEFAULT_CHAT_ROOM_ID,
  ERROR_CODES,
  type ChatRoomId,
} from '../../../shared/constants';
import { resolveUserTitles, type CustomTitleBadge } from '../../../shared/levels';
import { PERM, computeNameColor, hasPerm } from '../../../shared/permissions';
import {
  deleteChatMessageSchema,
  getChatMessagesQuerySchema,
  sendChatMessageSchema,
} from '../../../shared/schemas/chat';
import { getCachedSiteConfigRow } from '../../../server/db/queries/config';
import { loadCustomTitlesForUsers } from '../queries/custom-titles';
import { chatMessages, moderationLogs, users } from '../../../server/db/schema';
import { checkRouteRateLimit } from '../../../server/middleware/rate-limit';
import { sanitizeTextInput } from '../../../server/middleware/security';
import { randomId } from '../../../server/services/password';
import { isEffectivelyBanned } from '../../../shared/ban';
import {
  broadcastChatEvent,
  fail,
  loadEnabledForbiddenWords,
  ok,
  parseJsonBody,
  parseQuery,
  readSafeJsonBody,
  resolveAdminUrl,
  scheduleBackground,
  writeAuditSafe,
  type AppDeps,
  type AppHonoEnv,
} from '../../../server/routes/context';
import { isNotEffectivelyBannedOrNullSql } from '../../../server/routes/ban-filter';

interface ChatRowWithAuthor {
  id: string;
  roomId: string;
  authorId: string;
  replyToId: string | null;
  content: string;
  moderationStatus: string;
  isDeleted: boolean;
  createdAt: Date;
  authorName: string | null;
  authorUsername: string | null;
  authorColor: string | null;
  authorAvatarUrl: string | null;
  authorBadge: string | null;
  authorRole: string | null;
  authorLevel: number | null;
  authorSpecialTitle: string | null;
  authorIsVerified?: boolean | null;
  authorIsBanned: boolean | null;
  authorBannedUntil?: Date | null;
}

interface ReplyPreviewInfo {
  id: string;
  content: string;
  isDeleted: boolean;
  authorName: string | null;
  authorIsBanned: boolean | null;
  authorBannedUntil?: Date | null;
}

function serializeChatMessage(
  row: ChatRowWithAuthor,
  replyMap: Map<string, ReplyPreviewInfo>,
  includeUsername = false,
  customTitles: readonly CustomTitleBadge[] = []
) {
  const titleInfo = resolveUserTitles({
    level: row.authorLevel ?? 1,
    role: row.authorRole ?? 'user',
    isBanned: isEffectivelyBanned(row.authorIsBanned, row.authorBannedUntil),
    specialTitle: row.authorSpecialTitle ?? null,
    badge: row.authorBadge ?? null,
  });

  const color = row.authorColor || computeNameColor(row.authorRole, row.authorLevel);
  const replyRow = row.replyToId ? replyMap.get(row.replyToId) : null;
  const replyAuthorBanned = replyRow
    ? isEffectivelyBanned(replyRow.authorIsBanned, replyRow.authorBannedUntil)
    : false;
  const replyPreview = row.replyToId
    ? {
        id: row.replyToId,
        authorName:
          !replyRow || replyRow.isDeleted || replyAuthorBanned
            ? '已撤回'
            : replyRow.authorName || '用户',
        content:
          !replyRow || replyRow.isDeleted || replyAuthorBanned
            ? '原消息已撤回'
            : String(replyRow.content || '').slice(0, 80),
      }
    : null;

  return {
    id: row.id,
    /* 用行数据而非常量：当前只有单房间，但写死会让将来加房间时静默串房间 */
    roomId: (row.roomId || DEFAULT_CHAT_ROOM_ID) as ChatRoomId,
    authorId: row.authorId,
    authorName: row.authorName || '用户',
    authorNameColor: color,
    authorAvatarUrl: row.authorAvatarUrl ?? null,
    authorBadge: row.authorBadge || null,
    authorRole: row.authorRole || 'user',
    authorLevel: titleInfo.level,
    authorLevelTitle: titleInfo.levelTitle,
    authorSpecialTitle: titleInfo.specialTitle,
    authorTitles: titleInfo.titles,
    authorCustomTitles: [...customTitles],
    authorIsVerified: Boolean(row.authorIsVerified),
    content: row.content,
    replyToId: row.replyToId,
    replyPreview,
    moderationStatus: row.moderationStatus,
    isDeleted: row.isDeleted,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
    ...(includeUsername ? { authorUsername: row.authorUsername || '' } : {}),
  };
}

export function createChatRoutes(deps: AppDeps) {
  const { db, kv, moderation } = deps;

  async function loadReplyPreviewMap(replyIds: string[]): Promise<Map<string, ReplyPreviewInfo>> {
    const unique = [...new Set(replyIds.filter(Boolean))];
    const map = new Map<string, ReplyPreviewInfo>();
    if (unique.length === 0) return map;

    const rows = await db
      .select({
        id: chatMessages.id,
        content: chatMessages.content,
        isDeleted: chatMessages.isDeleted,
        authorName: users.name,
        authorIsBanned: users.isBanned,
        authorBannedUntil: users.bannedUntil,
      })
      .from(chatMessages)
      .leftJoin(users, eq(users.id, chatMessages.authorId))
      .where(and(inArray(chatMessages.id, unique), eq(chatMessages.isDeleted, false), eq(chatMessages.moderationStatus, 'approved')));

    for (const r of rows) {
      map.set(r.id, r);
    }
    return map;
  }

  return new Hono<AppHonoEnv>()
    .get('/rooms', async (c) => {
      const nowMs = deps.now ? deps.now() : Date.now();
      const statsCacheKey = 'chat:rooms:stats:v1';

      const loadStats = async (): Promise<{ recent: number; active: number }> => {
        try {
          const cached = await kv.get(statsCacheKey);
          if (cached) {
            const p = JSON.parse(cached) as { recent?: number; active?: number };
            if (typeof p.recent === 'number' && typeof p.active === 'number') {
              return { recent: p.recent, active: p.active };
            }
          }
        } catch {
          /* ignore */
        }
        const since = new Date(nowMs - 10 * 60_000);
        const nowDate = new Date(nowMs);
        const statsRows = await db
          .select({
            recentCount: sql<number>`COUNT(*)::int`,
            activeUsers: sql<number>`COUNT(DISTINCT ${chatMessages.authorId})::int`,
          })
          .from(chatMessages)
          .leftJoin(users, eq(users.id, chatMessages.authorId))
          .where(
            and(
              eq(chatMessages.roomId, DEFAULT_CHAT_ROOM_ID),
              eq(chatMessages.isDeleted, false),
              eq(chatMessages.moderationStatus, 'approved'),
              gte(chatMessages.createdAt, since),
              isNotEffectivelyBannedOrNullSql(nowDate)
            )
          );
        const res = {
          recent: Number(statsRows[0]?.recentCount ?? 0),
          active: Number(statsRows[0]?.activeUsers ?? 0),
        };
        await kv.put(statsCacheKey, JSON.stringify(res), { expirationTtl: 15 }).catch(() => {});
        return res;
      };

      const [stats, { config }] = await Promise.all([
        loadStats(),
        getCachedSiteConfigRow(db, kv),
      ]);

      const { recent, active } = stats;
      const roomName = config.chatRoomName;

      return ok(c, {
        rooms: CHAT_ROOMS.map((room) => ({
          id: room.id,
          name: roomName,
          recentCount: recent,
          activeUsers: active,
          activeCount: active,
          messageCount: recent,
        })),
      });
    })

    .get('/messages', async (c) => {
      const user = c.get('user');
      const parsed = parseQuery(c, getChatMessagesQuerySchema);
      if (!parsed.ok) return parsed.response;

      const room: ChatRoomId = DEFAULT_CHAT_ROOM_ID;
      let limit = parsed.data.limit ?? 50;
      const { after, afterId, before, beforeId, recallAfter } = parsed.data;

      if (!user) {
        const { initialized, config } = await getCachedSiteConfigRow(db, kv);
        if (initialized && config.loginWall === 'soft') {
          if (before || beforeId || after || afterId || recallAfter) {
            return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录后再查看历史聊天记录', 401);
          }
          limit = Math.min(limit, 30);
        }
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const nowDate = new Date(nowMs);
      const conds: SQL[] = [
        eq(chatMessages.roomId, room),
        eq(chatMessages.isDeleted, false),
        isNotEffectivelyBannedOrNullSql(nowDate),
      ];

      let isAsc = false;
      if (after) {
        const afterDate = new Date(after);
        if (!Number.isFinite(afterDate.getTime())) {
          return fail(c, ERROR_CODES.VALIDATION_ERROR, 'after 参数时间格式无效', 400);
        }
        isAsc = true;
        if (afterId) {
          conds.push(
            or(
              gt(chatMessages.createdAt, afterDate),
              and(eq(chatMessages.createdAt, afterDate), gt(chatMessages.id, afterId))
            )!
          );
        } else {
          conds.push(gt(chatMessages.createdAt, afterDate));
        }
      } else if (before) {
        const beforeDate = new Date(before);
        if (!Number.isFinite(beforeDate.getTime())) {
          return fail(c, ERROR_CODES.VALIDATION_ERROR, 'before 参数时间格式无效', 400);
        }
        if (beforeId) {
          conds.push(
            or(
              lt(chatMessages.createdAt, beforeDate),
              and(eq(chatMessages.createdAt, beforeDate), lt(chatMessages.id, beforeId))
            )!
          );
        } else {
          conds.push(lt(chatMessages.createdAt, beforeDate));
        }
      }

      const rawRows = await db
        .select({
          id: chatMessages.id,
          roomId: chatMessages.roomId,
          authorId: chatMessages.authorId,
          replyToId: chatMessages.replyToId,
          content: chatMessages.content,
          moderationStatus: chatMessages.moderationStatus,
          isDeleted: chatMessages.isDeleted,
          createdAt: chatMessages.createdAt,
          authorName: users.name,
          authorUsername: users.username,
          authorColor: users.nameColor,
          authorAvatarUrl: users.avatarUrl,
          authorBadge: users.badge,
          authorRole: users.role,
          authorLevel: users.level,
          authorSpecialTitle: users.specialTitle,
          authorIsVerified: users.isVerified,
          authorIsBanned: users.isBanned,
          authorBannedUntil: users.bannedUntil,
        })
        .from(chatMessages)
        .leftJoin(users, eq(users.id, chatMessages.authorId))
        .where(and(...conds, eq(chatMessages.isDeleted, false), eq(chatMessages.moderationStatus, 'approved')))
        .orderBy(
          ...(isAsc
            ? [asc(chatMessages.createdAt), asc(chatMessages.id)]
            : [desc(chatMessages.createdAt), desc(chatMessages.id)])
        )
        .limit(limit + 1);

      const hasMore = rawRows.length > limit;
      const sliced = rawRows.slice(0, limit);
      const ordered = isAsc ? sliced : sliced.reverse();

      const activeSince = new Date(nowMs - 5 * 60_000);
      const minRecallMs = nowMs - 24 * 3600_000;
      const parsedRecallMs = recallAfter ? Date.parse(recallAfter) : Number.NaN;
      const clampedRecallMs = Number.isFinite(parsedRecallMs)
        ? Math.max(minRecallMs, Math.min(nowMs, parsedRecallMs))
        : minRecallMs;
      const recallSince = new Date(clampedRecallMs);

      const onlineCacheKey = `chat:online:${room}:v1`;
      const loadOnlineCount = async (): Promise<number> => {
        try {
          const cached = await kv.get(onlineCacheKey);
          if (cached !== null) {
            const n = Number(cached);
            if (Number.isFinite(n) && n >= 0) return n;
          }
        } catch {
          /* ignore */
        }
        const activeRows = await db
          .select({ cnt: sql<number>`COUNT(DISTINCT ${chatMessages.authorId})::int` })
          .from(chatMessages)
          .leftJoin(users, eq(users.id, chatMessages.authorId))
          .where(
            and(
              eq(chatMessages.roomId, room),
              eq(chatMessages.isDeleted, false),
              eq(chatMessages.moderationStatus, 'approved'),
              gte(chatMessages.createdAt, activeSince),
              isNotEffectivelyBannedOrNullSql(nowDate)
            )
          );
        const cnt = Number(activeRows[0]?.cnt ?? 0);
        await kv.put(onlineCacheKey, String(cnt), { expirationTtl: 15 }).catch(() => {});
        return cnt;
      };

      const [replyMap, onlineCount, deletedRows, customTitleMap] = await Promise.all([
        loadReplyPreviewMap(ordered.map((r) => r.replyToId || '')),
        loadOnlineCount(),
        db
          .select({
            id: chatMessages.id,
            authorId: chatMessages.authorId,
            createdAt: chatMessages.createdAt,
            recalledAt: chatMessages.recalledAt,
            authorName: users.name,
          })
          .from(chatMessages)
          .leftJoin(users, eq(users.id, chatMessages.authorId))
          .where(
            and(
              eq(chatMessages.roomId, room),
              eq(chatMessages.isDeleted, true),
              sql`COALESCE(${chatMessages.recalledAt}, ${chatMessages.createdAt}) >= CAST(${recallSince.toISOString()} AS TIMESTAMPTZ)`,
              isNotEffectivelyBannedOrNullSql(nowDate)
            )
          )
          .orderBy(desc(sql`COALESCE(${chatMessages.recalledAt}, ${chatMessages.createdAt})`))
          .limit(50),
        loadCustomTitlesForUsers(
          db,
          ordered.map((r) => r.authorId),
        ),
      ]);

      const canManageUsers = Boolean(
        user &&
          hasPerm(user.permissions, PERM.ACCESS_ADMIN) &&
          hasPerm(user.permissions, PERM.MANAGE_USER)
      );

      const messages = ordered.map((r) =>
        serializeChatMessage(
          r,
          replyMap,
          canManageUsers || Boolean(user && r.authorId === user.id),
          customTitleMap.get(r.authorId) ?? [],
        )
      );

      const deletedIds = deletedRows.map((r) => r.id);
      /* 游客仅收撤回消息 ID，不下发已撤回消息作者身份 */
      const recalledMessages = user
        ? deletedRows.map((r) => ({
            id: r.id,
            authorId: r.authorId,
            authorName: r.authorName || '用户',
            createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
          }))
        : deletedRows.map((r) => ({
            id: r.id,
            createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
          }));

      return ok(c, {
        room,
        items: messages,
        deletedIds,
        recalledMessages,
        hasMore,
        onlineCount,
      });
    })

    .post('/messages', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录后再发言', 401);
      if (!hasPerm(user.permissions, PERM.CREATE_COMMENT)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '当前账号无发言权限', 403);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'chat_send', user.id, 20, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '发言过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, sendChatMessageSchema);
      if (!parsed.ok) return parsed.response;

      const room: ChatRoomId = DEFAULT_CHAT_ROOM_ID;

      const rawContent = sanitizeTextInput(parsed.data.content).replace(/\n{3,}/g, '\n\n');
      if (!rawContent || rawContent.length > CHAT_MAX_MESSAGE_LENGTH) {
        return fail(c, ERROR_CODES.INVALID_INPUT, `单条消息需为 1–${CHAT_MAX_MESSAGE_LENGTH} 字`, 400);
      }

      const now = new Date(nowMs);
      const rules = await loadEnabledForbiddenWords(db, kv);

      /* 第 1 层同步毫秒级本地防线（skipLayer2: true，确保实时聊天低延迟） */
      const modResult = await moderation.moderateContent({
        targetType: 'chat',
        content: rawContent,
        userId: user.id,
        forbiddenWords: rules,
        skipLayer2: true,
        now,
      });

      if (modResult.decision === 'block' || modResult.decision === 'review') {
        await writeAuditSafe(
          db,
          { id: user.id, name: user.name },
          'block_forbidden_chat',
          'chat_message',
          null,
          {
            message: `聊天室(${room})消息触发安全拦截`,
            reasonSummary: modResult.internalDetail.reasonSummary,
            riskTags: modResult.internalDetail.riskTags,
          },
          now
        );
        return fail(
          c,
          ERROR_CODES.CONTENT_BLOCKED,
          modResult.userMessage || '消息疑似包含不当信息，暂无法发送',
          400
        );
      }

      const finalContent = modResult.sanitizedContent.trim();
      if (!finalContent) {
        return fail(c, ERROR_CODES.INVALID_INPUT, '消息内容不能为空', 400);
      }

      let replyToId: string | null = parsed.data.replyToId ? parsed.data.replyToId.trim() : null;
      if (replyToId) {
        const targets = await db
          .select({
            id: chatMessages.id,
            roomId: chatMessages.roomId,
            isDeleted: chatMessages.isDeleted,
            moderationStatus: chatMessages.moderationStatus,
          })
          .from(chatMessages)
          .where(eq(chatMessages.id, replyToId))
          .limit(1);
        const t = targets[0];
        if (!t || t.isDeleted || t.moderationStatus !== 'approved' || t.roomId !== room) {
          replyToId = null;
        }
      }

      const id = randomId('chat');
      await db.insert(chatMessages).values({
        id,
        roomId: room,
        authorId: user.id,
        replyToId,
        content: finalContent,
        moderationStatus: 'approved',
        isDeleted: false,
        createdAt: now,
      });

      const [createdRows, replyMap] = await Promise.all([
        db
          .select({
            id: chatMessages.id,
            roomId: chatMessages.roomId,
            authorId: chatMessages.authorId,
            replyToId: chatMessages.replyToId,
            content: chatMessages.content,
            moderationStatus: chatMessages.moderationStatus,
            isDeleted: chatMessages.isDeleted,
            createdAt: chatMessages.createdAt,
            authorName: users.name,
            authorUsername: users.username,
            authorColor: users.nameColor,
            authorAvatarUrl: users.avatarUrl,
            authorBadge: users.badge,
            authorRole: users.role,
            authorLevel: users.level,
            authorSpecialTitle: users.specialTitle,
            authorIsVerified: users.isVerified,
            authorIsBanned: users.isBanned,
            authorBannedUntil: users.bannedUntil,
          })
          .from(chatMessages)
          .leftJoin(users, eq(users.id, chatMessages.authorId))
          .where(eq(chatMessages.id, id))
          .limit(1),
        loadReplyPreviewMap(replyToId ? [replyToId] : []),
      ]);

      const created = createdRows[0];
      if (!created) return fail(c, ERROR_CODES.INTERNAL_ERROR, '消息发送后读取失败', 500);

      const authorCustomTitles = user.customTitles ?? [];
      const serialized = serializeChatMessage(
        created,
        replyMap,
        true,
        authorCustomTitles,
      );

      /* 广播至 Supabase Realtime（后台异步派发，不阻塞聊天发送响应） */
      const broadcastTask = broadcastChatEvent(deps, room, 'new_message', {
        message: serializeChatMessage(
          created,
          replyMap,
          false,
          authorCustomTitles,
        ),
      });

      /* 第 2 层异步机审复核：高危内容自动撤回、广播 recall 事件并按需触发管理员告警（绝不阻塞 HTTP 响应） */
      const reviewTask = (async () => {
        try {
          const asyncMod = await moderation.moderateChatAsync({
            content: finalContent,
            userId: user.id,
          });
          if (asyncMod.shouldRecall) {
            const recalledAt = new Date();
            const updatedRows = await db
              .update(chatMessages)
              .set({ isDeleted: true, moderationStatus: 'recalled', recalledAt })
              .where(and(eq(chatMessages.id, id), eq(chatMessages.isDeleted, false)))
              .returning({ id: chatMessages.id });
            if (updatedRows.length > 0) {
              const stage =
                asyncMod.llmResult && !asyncMod.llmResult.skipped
                  ? 'llm'
                  : asyncMod.aliyunTextResult && !asyncMod.aliyunTextResult.skipped
                    ? 'aliyun_text'
                    : 'tms';
              await db.insert(moderationLogs).values({
                id: randomId('mod'),
                targetType: 'chat_message',
                targetId: id,
                stage,
                decision: 'block',
                riskTags: asyncMod.riskTags,
                rawSnapshot: finalContent.slice(0, 500),
                detail: {
                  tms: asyncMod.tmsResult,
                  aliyun: asyncMod.aliyunTextResult,
                  llm: asyncMod.llmResult,
                },
                operatorId: null,
                createdAt: recalledAt,
              });
              await broadcastChatEvent(deps, room, 'recall_message', { id, roomId: room });
            }
          }
          if (asyncMod.shouldAlertAdmin && typeof moderation.notifyChatHighRisk === 'function') {
            await moderation.notifyChatHighRisk({
              result: asyncMod,
              messageId: id,
              roomId: room,
              adminUrl: resolveAdminUrl(deps.env, '/admin/review'),
            });
          }
        } catch (err) {
          console.error('[Chat moderation error]', { messageId: id, error: String(err) });
        }
      })();
      scheduleBackground(c, deps, Promise.allSettled([broadcastTask, reviewTask]));

      return ok(c, { message: serialized });
    })

    .delete('/messages', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'chat_delete', user.id, 30, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      let rawId = (c.req.query('id') || '').trim();
      if (!rawId) {
        const body = await readSafeJsonBody(c);
        if (body) rawId = String(body.id || '').trim();
      }
      const parsed = deleteChatMessageSchema.safeParse({ id: rawId });
      if (!parsed.success) {
        return fail(c, ERROR_CODES.INVALID_INPUT, '缺少或无效的消息 ID', 400);
      }
      const id = parsed.data.id;

      const existingRows = await db
        .select({
          id: chatMessages.id,
          roomId: chatMessages.roomId,
          authorId: chatMessages.authorId,
          isDeleted: chatMessages.isDeleted,
        })
        .from(chatMessages)
        .where(eq(chatMessages.id, id))
        .limit(1);

      const existing = existingRows[0];
      if (!existing || existing.isDeleted) {
        return fail(c, ERROR_CODES.NOT_FOUND, '消息不存在或已撤回', 404);
      }

      const isOwner = existing.authorId === user.id;
      const isMod = hasPerm(user.permissions, PERM.MODERATE_POST);
      if (!isOwner && !isMod) {
        return fail(c, ERROR_CODES.FORBIDDEN, '仅可撤回自己的消息或由管理员删除', 403);
      }

      const recallNow = new Date(nowMs);
      const updated = await db
        .update(chatMessages)
        .set({ isDeleted: true, moderationStatus: 'recalled', recalledAt: recallNow })
        .where(and(eq(chatMessages.id, id), eq(chatMessages.isDeleted, false)))
        .returning({ id: chatMessages.id });

      if (updated.length === 0) {
        return fail(c, ERROR_CODES.NOT_FOUND, '消息不存在或已撤回', 404);
      }

      const targetRoomId = existing.roomId || DEFAULT_CHAT_ROOM_ID;
      if (!isOwner && isMod) {
        await writeAuditSafe(
          db,
          { id: user.id, name: user.name },
          'chat_delete',
          'chat_message',
          id,
          { message: '撤回/删除公共聊天室消息', roomId: targetRoomId },
          recallNow
        );
      }

      await broadcastChatEvent(deps, targetRoomId, 'recall_message', {
        id,
        roomId: targetRoomId,
      });

      return ok(c, { deleted: true, recalled: true, id });
    });
}
