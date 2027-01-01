/* ==========================================================================
   Toys Routes · 玩具板块（机房极速快传 / 默契考验 / 真心话挑战）
   ========================================================================== */

import { randomBytes, randomInt } from 'node:crypto';
import { Hono } from 'hono';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ERROR_CODES } from '../../../shared/constants';
import { isEffectivelyBanned } from '../../../shared/ban';
import { PERM, hasPerm } from '../../../shared/permissions';
import {
  answerChallengeQuestionSchema,
  createChallengeQuestionSchema,
  createChallengeSchema,
  createQuizSchema,
  createTransferTextSchema,
  submitQuizSchema,
  updateQuizTitleSchema,
  TOY_TRANSFER_MAX_FILE_BYTES,
  TOY_TRANSFER_MAX_TEXT_LEN,
} from '../../../shared/schemas/toys';
import {
  toyTrees,
  toyWishes,
  toyChallengeQuestions,
  toyChallenges,
  toyQuizAttempts,
  toyQuizzes,
  toyTransfers,
  users,
} from '../../../server/db/schema';
import { isPgUniqueViolation, type DbClient } from '../../../server/db/client';
import { checkRouteRateLimit } from '../../../server/middleware/rate-limit';
import { sanitizeTextInput } from '../../../server/middleware/security';
import { evaluateForbiddenWords } from '../../../server/services/moderation';
import { randomId } from '../../../server/services/password';
import {
  fail,
  loadEnabledForbiddenWords,
  ok,
  parseJsonBody,
  type AppDeps,
  type AppHonoEnv,
} from '../../../server/routes/context';
import { isNotEffectivelyBannedSql } from '../../../server/routes/ban-filter';

import { avatarSchema } from './tree-profile';

const decorSchema = z.object({
  code: z.string().regex(/^[a-f0-9]{24}$/),
  color: z.enum(['pink', 'mint', 'ice', 'violet']),
  topper: z.enum(['bow', 'star', 'angel', 'bell']),
  snow: z.boolean(),
  lights: z.boolean(),
}).strict();

const wishSchema = z.object({
  code: z.string().regex(/^[a-f0-9]{24}$/),
  icon: z.number().int().min(0).max(8),
  body: z.string().trim().min(1).max(160),
  nickname: z.string().trim().max(16).optional(),
  avatar: avatarSchema.optional(),
}).strict();
const season = (ms: number) => new Date(ms + 8 * 3600_000).getUTCFullYear();
const opensAt = (year: number) => Date.UTC(year, 11, 24, 12);

const SHORT_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TOY_TRANSFER_GLOBAL_STORAGE_CAP_BYTES = 200 * 1024 * 1024; // 200 MB
const TOY_TRANSFER_ACTOR_STORAGE_CAP_BYTES = 50 * 1024 * 1024; // 50 MB / 24h per IP or user

class ToyTransferQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToyTransferQuotaError';
  }
}

async function readKvCounterValue(kv: AppDeps['kv'], key: string, nowMs: number): Promise<number> {
  const raw = await kv.get(key);
  if (!raw) return 0;
  const num = Number(raw);
  if (Number.isFinite(num)) return Math.max(0, num);
  try {
    const parsed = JSON.parse(raw) as { __kvCounter?: number; count?: number; expiresAt?: number };
    if (
      parsed &&
      parsed.__kvCounter === 1 &&
      typeof parsed.count === 'number' &&
      Number.isFinite(parsed.count) &&
      (typeof parsed.expiresAt !== 'number' || parsed.expiresAt > nowMs)
    ) {
      return Math.max(0, parsed.count);
    }
  } catch {
    /* ignore malformed envelope */
  }
  return 0;
}

function generateNumericCode(length = 6): string {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += String(randomInt(0, 10));
  }
  return out;
}

function generateShortCode(length = 8): string {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += SHORT_CODE_ALPHABET[randomInt(0, SHORT_CODE_ALPHABET.length)];
  }
  return out;
}

function sanitizeFileName(raw: string): string {
  const base = raw.split(/[/\\]/).pop() || 'file';
  const cleaned = base.replace(/[\x00-\x1F\x7F<>:"|?*]/g, '_').trim();
  return (cleaned || 'file').slice(0, 180);
}

async function checkTextAllowed(
  deps: AppDeps,
  text: string
): Promise<{ allowed: boolean; sanitizedText: string; reason?: string }> {
  const cleaned = sanitizeTextInput(text);
  const rules = await loadEnabledForbiddenWords(deps.db, deps.kv);
  if (rules.length === 0) return { allowed: true, sanitizedText: cleaned };
  const result = evaluateForbiddenWords(rules, { content: cleaned });
  if (result.decision === 'block' || result.decision === 'review') {
    return {
      allowed: false,
      sanitizedText: result.sanitizedContent,
      reason: '内容包含敏感或违禁词，请修改后重试',
    };
  }
  return { allowed: true, sanitizedText: result.sanitizedContent };
}

const quizSubmitBodySchema = submitQuizSchema.extend({
  code: z.string().trim().min(1, '缺少考验码').max(24),
});

const amaAskBodySchema = createChallengeQuestionSchema.extend({
  code: z.string().trim().min(1, '缺少挑战码').max(24),
});

const amaAnswerBodySchema = answerChallengeQuestionSchema.extend({
  questionId: z.string().trim().min(1, '缺少问题 ID').max(64),
});

// The host scheduler invokes this even while the toys routes are disabled.
const CLEANUP_TRANSFER_BATCH_SIZE = 100;
const CLEANUP_TRANSFER_MAX_BATCHES = 20;

export async function cleanupExpiredTransfers(db: DbClient, now = new Date()): Promise<void> {
  const expired = lte(toyTransfers.expiresAt, now);
  for (let i = 0; i < CLEANUP_TRANSFER_MAX_BATCHES; i += 1) {
    const batch = await db.select({ id: toyTransfers.id }).from(toyTransfers)
      .where(expired).orderBy(asc(toyTransfers.expiresAt)).limit(CLEANUP_TRANSFER_BATCH_SIZE + 1);
    if (!batch.length) return;
    await db.delete(toyTransfers).where(
      and(expired, inArray(toyTransfers.id, batch.slice(0, CLEANUP_TRANSFER_BATCH_SIZE).map(r => r.id)))
    );
    if (batch.length <= CLEANUP_TRANSFER_BATCH_SIZE) return;
  }
  console.warn('[toys] 快传过期记录仍有积压，下一批继续清理');
}

export function createToysRoutes(deps: AppDeps) {
  const { db, kv } = deps;

  const getNowMs = () => (deps.now ? deps.now() : Date.now());

  async function findTree(code: string, now: number) {
    const [tree] = await db.select({ ownerId: users.id, name: users.name, avatar: users.avatarUrl, decor: toyTrees.decor, year: toyTrees.year })
      .from(toyTrees).innerJoin(users, eq(users.id, toyTrees.ownerId))
      .where(and(eq(toyTrees.code, code), isNotEffectivelyBannedSql(new Date(now))));
    return tree;
  }

  async function allocateTransferCode(nowDate: Date): Promise<string> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const code = generateNumericCode(6);
      const existing = await db
        .select({ id: toyTransfers.id })
        .from(toyTransfers)
        .where(and(eq(toyTransfers.code, code), gt(toyTransfers.expiresAt, nowDate)))
        .limit(1);
      if (existing.length === 0) {
        await db.delete(toyTransfers).where(and(eq(toyTransfers.code, code), lte(toyTransfers.expiresAt, nowDate)));
        return code;
      }
    }
    throw new Error('无法生成取件码，请稍后再试');
  }

  async function insertTransferWithQuota(params: {
    nowMs: number;
    clientIp: string;
    user: { id: string } | null | undefined;
    textContent: string | null;
    fileName: string | null;
    fileMime: string | null;
    fileSize: number | null;
    fileData: Buffer | null;
    expiresAt: Date;
  }): Promise<string> {
    const { nowMs, clientIp, user, textContent, fileName, fileMime, fileSize, fileData, expiresAt } = params;
    const nowDate = new Date(nowMs);
    const payloadBytes = (fileSize ?? 0) + (textContent ? Buffer.byteLength(textContent, 'utf8') : 0);
    // Always enforce IP quota so toggling login state cannot double the 50 MB cap.
    const ipQuotaKey = `toy_transfer_ip_bytes:${clientIp}`;
    const userQuotaKey = user ? `toy_transfer_user_bytes:${user.id}` : null;

    let code = '';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      code = await allocateTransferCode(nowDate);
      const reservedKeys: string[] = [];
      try {
        await db.transaction(async (tx) => {
          if (payloadBytes > 0) {
            await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'toy-transfer-global'}))`);
            await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`toy-transfer-ip:${clientIp}`}))`);
            if (user) {
              await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`toy-transfer-user:${user.id}`}))`);
            }

            const currentIpBytes = await readKvCounterValue(kv, ipQuotaKey, nowMs);
            if (currentIpBytes + payloadBytes > TOY_TRANSFER_ACTOR_STORAGE_CAP_BYTES) {
              throw new ToyTransferQuotaError('当前网络临时传输容量已达上限，请稍后再试');
            }
            if (user && userQuotaKey) {
              const currentUserBytes = await readKvCounterValue(kv, userQuotaKey, nowMs);
              if (currentUserBytes + payloadBytes > TOY_TRANSFER_ACTOR_STORAGE_CAP_BYTES) {
                throw new ToyTransferQuotaError('当前账号临时传输容量已达上限，请稍后再试');
              }
              const dbUserRows = await tx
                .select({
                  totalBytes: sql<string>`COALESCE(SUM(COALESCE(${toyTransfers.fileSize}, 0) + COALESCE(octet_length(${toyTransfers.textContent}), 0)), 0)::text`,
                })
                .from(toyTransfers)
                .where(
                  and(
                    eq(toyTransfers.creatorId, user.id),
                    gt(toyTransfers.expiresAt, nowDate)
                  )
                );
              if (Number(dbUserRows[0]?.totalBytes ?? 0) + payloadBytes > TOY_TRANSFER_ACTOR_STORAGE_CAP_BYTES) {
                throw new ToyTransferQuotaError('当前账号临时传输容量已达上限，请稍后再试');
              }
            }

            const globalUsageRows = await tx
              .select({
                totalBytes: sql<string>`COALESCE(SUM(COALESCE(${toyTransfers.fileSize}, 0) + COALESCE(octet_length(${toyTransfers.textContent}), 0)), 0)::text`,
              })
              .from(toyTransfers)
              .where(gt(toyTransfers.expiresAt, nowDate));
            const currentGlobalBytes = Number(globalUsageRows[0]?.totalBytes ?? 0);
            if (currentGlobalBytes + payloadBytes > TOY_TRANSFER_GLOBAL_STORAGE_CAP_BYTES) {
              throw new ToyTransferQuotaError('全站临时传输存储空间已满，请稍后再试');
            }
          }

          await tx.insert(toyTransfers).values({
            id: randomId(),
            code,
            creatorId: user?.id ?? null,
            textContent,
            fileName,
            fileMime,
            fileSize,
            fileData,
            expiresAt,
            createdAt: nowDate,
          });

          if (payloadBytes > 0) {
            for (const key of userQuotaKey ? [ipQuotaKey, userQuotaKey] : [ipQuotaKey]) {
              await kv.incrWithTtl(key, 86_400, payloadBytes);
              reservedKeys.push(key);
            }
          }
        });
        return code;
      } catch (err) {
        // A failed second reservation or SQL commit must not spend the first quota.
        for (const key of reservedKeys) {
          await kv.incrWithTtl(key, 86_400, -payloadBytes).catch(error => {
            console.error('[toys] 快传配额回退失败', error);
          });
        }
        if (err instanceof ToyTransferQuotaError) throw err;
        if (!isPgUniqueViolation(err) || attempt === 4) throw err;
      }
    }
    throw new Error('无法生成取件码，请稍后再试');
  }

  return (
    new Hono<AppHonoEnv>()
      .use('/christmas/*', async (c, next) => {
        c.header('Cache-Control', 'private, no-store');
        await next();
      })
      .post('/christmas/decor', async c => {
        const user = c.get('user');
        if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
        const now = getNowMs();
        const limit = await checkRouteRateLimit(kv, 'toy_christmas_decor', user.id, 30, 60_000, now);
        if (!limit.allowed) {
          c.header('Retry-After', String(limit.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁', 429);
        }
        const parsed = await parseJsonBody(c, decorSchema);
        if (!parsed.ok) return parsed.response;
        const { code, ...decor } = parsed.data;
        const [updated] = await db.update(toyTrees).set({ decor }).where(and(
          eq(toyTrees.code, code), eq(toyTrees.ownerId, user.id), eq(toyTrees.year, season(now)),
        )).returning({ code: toyTrees.code });
        if (!updated) return fail(c, ERROR_CODES.FORBIDDEN, '只能装扮自己今年的树', 403);
        return ok(c, { decor });
      })
      .get('/christmas/mine', async c => {
        const user = c.get('user');
        if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
        const now = getNowMs();
        const limit = await checkRouteRateLimit(kv, 'toy_christmas_read', user.id, 60, 60_000, now);
        if (!limit.allowed) {
          c.header('Retry-After', String(limit.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '查询过于频繁', 429);
        }
        const trees = await db.select({ code: toyTrees.code, year: toyTrees.year })
          .from(toyTrees).where(eq(toyTrees.ownerId, user.id)).orderBy(desc(toyTrees.year));
        return ok(c, { trees, year: season(now) });
      })
      .post('/christmas', async c => {
        const user = c.get('user');
        if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
        if (!hasPerm(user.permissions, PERM.CREATE_POST)) return fail(c, ERROR_CODES.FORBIDDEN, '暂无创建权限', 403);
        const now = getNowMs();
        const limit = await checkRouteRateLimit(kv, 'toy_christmas_create', user.id, 10, 60_000, now);
        if (!limit.allowed) {
          c.header('Retry-After', String(limit.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁', 429);
        }
        const year = season(now);
        await db.insert(toyTrees).values({ code: randomBytes(12).toString('hex'), ownerId: user.id, year })
          .onConflictDoNothing({ target: [toyTrees.ownerId, toyTrees.year] });
        const [tree] = await db.select({ code: toyTrees.code }).from(toyTrees)
          .where(and(eq(toyTrees.ownerId, user.id), eq(toyTrees.year, year)));
        return ok(c, tree);
      })
      .get('/christmas', async c => {
        c.header('Cache-Control', 'private, no-store');
        const code = (c.req.query('code') ?? '').trim();
        const now = getNowMs();
        const user = c.get('user');
        if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
        const limit = await checkRouteRateLimit(kv, 'toy_christmas_read', user.id, 60, 60_000, now);
        if (!limit.allowed) {
          c.header('Retry-After', String(limit.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '查询过于频繁', 429);
        }
        if (!/^[a-f0-9]{24}$/.test(code)) return fail(c, ERROR_CODES.INVALID_INPUT, '圣诞树代码格式无效', 400);
        const viewer = user.id;
        const tree = await findTree(code, now);
        if (!tree) return fail(c, ERROR_CODES.NOT_FOUND, '圣诞树不存在', 404);
        const owner = tree.ownerId === viewer;
        const unlock = opensAt(tree.year);
        const wishes = await db.select({
          id: toyWishes.id, icon: toyWishes.icon,
          name: sql<string>`coalesce(${toyWishes.nickname}, ${users.name}, '访客')`,
          avatar: sql<string | null>`coalesce(${toyWishes.avatar}, ${users.avatarUrl})`,
          mine: sql<boolean>`coalesce(${toyWishes.senderId} = ${viewer}, false)`,
          body: owner && now >= unlock ? toyWishes.body : sql<null>`null`,
        }).from(toyWishes).leftJoin(users, eq(users.id, toyWishes.senderId))
          .where(and(eq(toyWishes.code, code), or(isNull(toyWishes.senderId), isNotEffectivelyBannedSql(new Date(now)))))
          .orderBy(toyWishes.createdAt, toyWishes.id);
        return ok(c, { code, name: tree.name, avatar: tree.avatar, year: tree.year, owner,
          decor: tree.decor, unlock, now, archived: tree.year !== season(now), wishes });
      })
      .post('/christmas/wish', async c => {
        const user = c.get('user');
        if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
        if (!hasPerm(user.permissions, PERM.CREATE_COMMENT)) return fail(c, ERROR_CODES.FORBIDDEN, '暂无留言权限', 403);
        const now = getNowMs();
        const limit = await checkRouteRateLimit(kv, 'toy_wish', user.id, 10, 60_000, now);
        if (!limit.allowed) return fail(c, ERROR_CODES.RATE_LIMITED, '发送过于频繁', 429);
        const parsed = await parseJsonBody(c, wishSchema);
        if (!parsed.ok) return parsed.response;
        const { code, icon, body } = parsed.data;
        const tree = await findTree(code, now);
        if (!tree) return fail(c, ERROR_CODES.NOT_FOUND, '圣诞树不存在', 404);
        if (tree.year !== season(now)) return fail(c, ERROR_CODES.CONFLICT, '圣诞树已归档', 409);
        if (tree.ownerId === user.id) return fail(c, ERROR_CODES.FORBIDDEN, '不能给自己留言', 403);
        const mod = await checkTextAllowed(deps, body);
        if (!mod.allowed || !mod.sanitizedText.trim()) return fail(c, ERROR_CODES.INVALID_INPUT, mod.reason || '祝福不能为空', 400);
        const name = parsed.data.nickname || null;
        const checked = name ? await checkTextAllowed(deps, name) : null;
        if (checked && (!checked.allowed || !checked.sanitizedText.trim() || checked.sanitizedText.length > 16)) {
          return fail(c, ERROR_CODES.INVALID_INPUT, '请修改昵称', 400);
        }
        const [wish] = await db.insert(toyWishes).values({
          id: randomId(), code, icon, senderId: user.id,
          nickname: checked?.sanitizedText ?? null, avatar: parsed.data.avatar ?? null, body: mod.sanitizedText, createdAt: new Date(now),
        }).onConflictDoNothing().returning({ id: toyWishes.id });
        if (!wish) return fail(c, ERROR_CODES.CONFLICT, '你已挂过祝福', 409);
        return ok(c, wish, 201);
      })
      .delete('/christmas/wish', async c => {
        const user = c.get('user');
        if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
        const now = getNowMs();
        const limit = await checkRouteRateLimit(kv, 'toy_wish_delete', user.id, 30, 60_000, now);
        if (!limit.allowed) {
          c.header('Retry-After', String(limit.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁', 429);
        }
        const id = c.req.query('id') ?? '';
        const [wish] = await db.select({ sender: toyWishes.senderId, owner: toyTrees.ownerId, year: toyTrees.year })
          .from(toyWishes).innerJoin(toyTrees, eq(toyTrees.code, toyWishes.code)).where(eq(toyWishes.id, id));
        if (!wish) return fail(c, ERROR_CODES.NOT_FOUND, '祝福不存在', 404);
        const mine = user.id === wish.sender;
        if (user.id !== wish.owner && !(mine && now < opensAt(wish.year))) {
          return fail(c, ERROR_CODES.FORBIDDEN, '无法移除这条祝福', 403);
        }
        await db.delete(toyWishes).where(eq(toyWishes.id, id));
        return ok(c, { deleted: true });
      })

      /* --------------------------------------------------------------------
         1. 机房极速快传 (免登录 6 位取件码)
         -------------------------------------------------------------------- */
      .post('/transfer', async (c) => {
        const nowMs = getNowMs();
        const clientIp = c.get('clientIp') || 'unknown';
        const user = c.get('user');
        if (user && !hasPerm(user.permissions, PERM.CREATE_POST)) {
          return fail(c, ERROR_CODES.FORBIDDEN, '当前账号暂无使用快传权限', 403);
        }
        const rl = await checkRouteRateLimit(kv, 'toy_transfer_create', clientIp, 20, 60_000, nowMs);
        if (!rl.allowed) {
          c.header('Retry-After', String(rl.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '发送过于频繁，请稍后再试', 429);
        }

        const parsed = await parseJsonBody(c, createTransferTextSchema);
        if (!parsed.ok) return parsed.response;

        const mod = await checkTextAllowed(deps, parsed.data.textContent);
        if (!mod.allowed) {
          return fail(c, ERROR_CODES.INVALID_INPUT, mod.reason || '内容包含违禁词，请修改后重试', 400);
        }

        const expiresAt = new Date(nowMs + parsed.data.ttlMinutes * 60_000);
        let code = '';
        try {
          code = await insertTransferWithQuota({
            nowMs,
            clientIp,
            user,
            textContent: mod.sanitizedText,
            fileName: null,
            fileMime: null,
            fileSize: null,
            fileData: null,
            expiresAt,
          });
        } catch (err) {
          if (err instanceof ToyTransferQuotaError) {
            return fail(c, ERROR_CODES.RATE_LIMITED, err.message, 429);
          }
          throw err;
        }

        return ok(
          c,
          {
            code,
            expiresAt: expiresAt.toISOString(),
            hasText: true,
            hasFile: false,
          },
          201
        );
      })

      .post('/transfer/file', async (c) => {
        const nowMs = getNowMs();
        const clientIp = c.get('clientIp') || 'unknown';
        const user = c.get('user');
        if (user && !hasPerm(user.permissions, PERM.CREATE_POST)) {
          return fail(c, ERROR_CODES.FORBIDDEN, '当前账号暂无上传文件权限', 403);
        }
        const rl = await checkRouteRateLimit(kv, 'toy_transfer_create', clientIp, 20, 60_000, nowMs);
        if (!rl.allowed) {
          c.header('Retry-After', String(rl.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '上传过于频繁，请稍后再试', 429);
        }

        let body: Record<string, string | File | (string | File)[]>;
        try {
          body = await c.req.parseBody();
        } catch {
          return fail(c, ERROR_CODES.INVALID_INPUT, '文件表单解析失败', 400);
        }

        const rawFile = body.file;
        const file = Array.isArray(rawFile) ? rawFile[0] : rawFile;
        const rawText = typeof body.textContent === 'string' ? body.textContent.trim() : '';
        let ttlMinutes: 10 | 60 | 1440 = 1440;
        if (body.ttlMinutes !== undefined && body.ttlMinutes !== '') {
          const parsedTtl = typeof body.ttlMinutes === 'string' ? Number(body.ttlMinutes) : Number.NaN;
          if (parsedTtl !== 10 && parsedTtl !== 60 && parsedTtl !== 1440) {
            return fail(c, ERROR_CODES.VALIDATION_ERROR, '有效期无效', 400);
          }
          ttlMinutes = parsedTtl;
        }

        if (!(file instanceof File) && !rawText) {
          return fail(c, ERROR_CODES.INVALID_INPUT, '请至少上传一个文件或输入文字内容', 400);
        }

        if (rawText.length > TOY_TRANSFER_MAX_TEXT_LEN) {
          return fail(c, ERROR_CODES.INVALID_INPUT, '文本内容不能超过 200,000 字', 400);
        }

        let finalText: string | null = null;
        if (rawText) {
          const mod = await checkTextAllowed(deps, rawText);
          if (!mod.allowed) {
            return fail(c, ERROR_CODES.INVALID_INPUT, mod.reason || '内容包含违禁词，请修改后重试', 400);
          }
          finalText = mod.sanitizedText || null;
        }

        let fileName: string | null = null;
        let fileMime: string | null = null;
        let fileSize: number | null = null;
        let fileData: Buffer | null = null;

        if (file instanceof File) {
          if (file.size <= 0) {
            return fail(c, ERROR_CODES.INVALID_INPUT, '不能上传空文件', 400);
          }
          if (file.size > TOY_TRANSFER_MAX_FILE_BYTES) {
            return fail(c, ERROR_CODES.PAYLOAD_TOO_LARGE, '文件大小不能超过 10 MB', 413);
          }
          fileName = sanitizeFileName(file.name);
          fileMime = (file.type || 'application/octet-stream').slice(0, 128);
          fileSize = file.size;
          fileData = Buffer.from(await file.arrayBuffer());
        }

        const expiresAt = new Date(nowMs + ttlMinutes * 60_000);
        let code = '';
        try {
          code = await insertTransferWithQuota({
            nowMs,
            clientIp,
            user,
            textContent: finalText,
            fileName,
            fileMime,
            fileSize,
            fileData,
            expiresAt,
          });
        } catch (err) {
          if (err instanceof ToyTransferQuotaError) {
            return fail(c, ERROR_CODES.RATE_LIMITED, err.message, 429);
          }
          throw err;
        }

        return ok(
          c,
          {
            code,
            expiresAt: expiresAt.toISOString(),
            hasText: Boolean(finalText),
            hasFile: Boolean(fileData),
            fileName,
            fileSize,
          },
          201
        );
      })

      .get('/transfer', async (c) => {
        const nowMs = getNowMs();
        const clientIp = c.get('clientIp') || 'unknown';
        const rl = await checkRouteRateLimit(kv, 'toy_transfer_read', clientIp, 60, 60_000, nowMs);
        if (!rl.allowed) {
          c.header('Retry-After', String(rl.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '查询过于频繁，请稍后再试', 429);
        }

        const code = (c.req.query('code') || '').trim();
        if (!/^\d{6}$/.test(code)) {
          return fail(c, ERROR_CODES.INVALID_INPUT, '请输入 6 位数字取件码', 400);
        }

        const nowDate = new Date(nowMs);
        const rows = await db
          .select({
            code: toyTransfers.code,
            textContent: toyTransfers.textContent,
            fileName: toyTransfers.fileName,
            fileMime: toyTransfers.fileMime,
            fileSize: toyTransfers.fileSize,
            expiresAt: toyTransfers.expiresAt,
            createdAt: toyTransfers.createdAt,
          })
          .from(toyTransfers)
          .where(and(eq(toyTransfers.code, code), gt(toyTransfers.expiresAt, nowDate)))
          .limit(1);

        const row = rows[0];
        if (!row) {
          return fail(c, ERROR_CODES.NOT_FOUND, '取件码不存在或已过期', 404);
        }

        return ok(c, {
          code: row.code,
          textContent: row.textContent,
          fileName: row.fileName,
          fileMime: row.fileMime,
          fileSize: row.fileSize,
          expiresAt: row.expiresAt.toISOString(),
          createdAt: row.createdAt.toISOString(),
        });
      })

      .get('/transfer/download', async (c) => {
        const nowMs = getNowMs();
        const clientIp = c.get('clientIp') || 'unknown';
        const rl = await checkRouteRateLimit(kv, 'toy_transfer_download', clientIp, 30, 60_000, nowMs);
        if (!rl.allowed) {
          c.header('Retry-After', String(rl.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '下载过于频繁，请稍后再试', 429);
        }

        const code = (c.req.query('code') || '').trim();
        if (!/^\d{6}$/.test(code)) {
          return fail(c, ERROR_CODES.INVALID_INPUT, '请输入 6 位数字取件码', 400);
        }

        const nowDate = new Date(nowMs);
        const rows = await db
          .select({
            fileName: toyTransfers.fileName,
            fileData: toyTransfers.fileData,
          })
          .from(toyTransfers)
          .where(and(eq(toyTransfers.code, code), gt(toyTransfers.expiresAt, nowDate)))
          .limit(1);

        const row = rows[0];
        if (!row || !row.fileData || !row.fileName) {
          return fail(c, ERROR_CODES.NOT_FOUND, '文件不存在或已过期', 404);
        }

        const encodedName = encodeURIComponent(row.fileName);
        return new Response(row.fileData as unknown as BodyInit, {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`,
            'Content-Length': String(row.fileData.byteLength),
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, no-store',
          },
        });
      })

      /* --------------------------------------------------------------------
         2. 发起默契考验 (自拟 10 题 + 专属网页 + 全校排行榜；仅支持邀请码进入)
         -------------------------------------------------------------------- */
      .get('/quizzes', async (c) => {
        const user = c.get('user');
        const nowMs = getNowMs();
        const clientIp = c.get('clientIp') || 'unknown';
        const rl = await checkRouteRateLimit(kv, 'toy_quiz_list', user?.id ?? clientIp, 60, 60_000, nowMs);
        if (!rl.allowed) {
          c.header('Retry-After', String(rl.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '查询过于频繁，请稍后再试', 429);
        }
        const nowDate = new Date(nowMs);
        const rawLimit = Number(c.req.query('limit') || 20);
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50) : 20;

        /* 仅向创建者本人返回其创建的考验列表（含邀请码），防止未受邀用户从列表绕过邀请码 */
        const quizRows = user
          ? await db
              .select({
                id: toyQuizzes.id,
                code: toyQuizzes.code,
                title: toyQuizzes.title,
                attemptCount: toyQuizzes.attemptCount,
                createdAt: toyQuizzes.createdAt,
                authorId: users.id,
                authorName: users.name,
                authorAvatarUrl: users.avatarUrl,
              })
              .from(toyQuizzes)
              .innerJoin(users, eq(toyQuizzes.authorId, users.id))
              .where(and(eq(toyQuizzes.authorId, user.id), isNotEffectivelyBannedSql(nowDate)))
              .orderBy(desc(toyQuizzes.createdAt))
              .limit(limit)
          : [];

        const topAttempts = await db
          .select({
            id: toyQuizAttempts.id,
            takerName: toyQuizAttempts.takerName,
            score: toyQuizAttempts.score,
            correctCount: toyQuizAttempts.correctCount,
            createdAt: toyQuizAttempts.createdAt,
            quizAuthorId: toyQuizzes.authorId,
            quizTitle: toyQuizzes.title,
            authorName: users.name,
          })
          .from(toyQuizAttempts)
          .innerJoin(toyQuizzes, eq(toyQuizAttempts.quizId, toyQuizzes.id))
          .innerJoin(users, eq(toyQuizzes.authorId, users.id))
          .where(isNotEffectivelyBannedSql(nowDate))
          .orderBy(desc(toyQuizAttempts.score), desc(toyQuizAttempts.createdAt))
          .limit(20);

        return ok(c, {
          quizzes: quizRows.map((q) => ({
            ...q,
            createdAt: q.createdAt.toISOString(),
          })),
          leaderboard: topAttempts.map((a) => {
            const isQuizOwner = Boolean(user && a.quizAuthorId === user.id);
            return {
              id: a.id,
              takerName: a.takerName,
              score: a.score,
              correctCount: a.correctCount,
              quizTitle: isQuizOwner ? a.quizTitle : '默契考验',
              authorName: isQuizOwner ? a.authorName : '匿名',
              createdAt: a.createdAt.toISOString(),
            };
          }),
        });
      })

      .post('/quiz', async (c) => {
        const user = c.get('user');
        if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录后再创建默契考验', 401);
        if (!hasPerm(user.permissions, PERM.CREATE_POST)) {
          return fail(c, ERROR_CODES.FORBIDDEN, '当前账号暂无创建默契考验权限', 403);
        }

        const nowMs = getNowMs();
        const rl = await checkRouteRateLimit(kv, 'toy_quiz_create', user.id, 10, 60_000, nowMs);
        if (!rl.allowed) {
          c.header('Retry-After', String(rl.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '创建过于频繁，请稍后再试', 429);
        }

        const parsed = await parseJsonBody(c, createQuizSchema);
        if (!parsed.ok) return parsed.response;

        const titleMod = await checkTextAllowed(deps, parsed.data.title);
        if (!titleMod.allowed) {
          return fail(c, ERROR_CODES.INVALID_INPUT, titleMod.reason || '内容包含违禁词', 400);
        }
        const finalTitle = titleMod.sanitizedText;
        if (!finalTitle) {
          return fail(c, ERROR_CODES.INVALID_INPUT, '请填写考验标题', 400);
        }

        const sanitizedQuestions: typeof parsed.data.questions = [];
        for (const q of parsed.data.questions) {
          const promptMod = await checkTextAllowed(deps, q.prompt);
          if (!promptMod.allowed) {
            return fail(c, ERROR_CODES.INVALID_INPUT, promptMod.reason || '内容包含违禁词', 400);
          }
          const sanitizedOptions: string[] = [];
          for (const opt of q.options) {
            const optMod = await checkTextAllowed(deps, opt);
            if (!optMod.allowed) {
              return fail(c, ERROR_CODES.INVALID_INPUT, optMod.reason || '内容包含违禁词', 400);
            }
            sanitizedOptions.push(optMod.sanitizedText);
          }
          sanitizedQuestions.push({
            prompt: promptMod.sanitizedText,
            options: sanitizedOptions,
            correctIndex: q.correctIndex,
          });
        }

        const id = randomId();
        let code = '';
        const nowDate = new Date(nowMs);

        for (let attempt = 0; attempt < 5; attempt += 1) {
          code = generateShortCode(8);
          try {
            await db.insert(toyQuizzes).values({
              id,
              code,
              authorId: user.id,
              title: finalTitle,
              questionsJson: sanitizedQuestions,
              attemptCount: 0,
              createdAt: nowDate,
            });
            break;
          } catch (err) {
            if (!isPgUniqueViolation(err) || attempt === 4) throw err;
          }
        }

        return ok(
          c,
          {
            id,
            code,
            title: finalTitle,
            createdAt: nowDate.toISOString(),
          },
          201
        );
      })

      .get('/quiz', async (c) => {
        const nowMs = getNowMs();
        const clientIp = c.get('clientIp') || 'unknown';
        const user = c.get('user');
        const rl = await checkRouteRateLimit(kv, 'toy_quiz_read', user?.id ?? clientIp, 60, 60_000, nowMs);
        if (!rl.allowed) {
          c.header('Retry-After', String(rl.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '查询过于频繁，请稍后再试', 429);
        }
        const code = (c.req.query('code') || '').trim().toUpperCase();
        if (!/^[A-Z0-9]{4,24}$/.test(code)) {
          return fail(c, ERROR_CODES.INVALID_INPUT, '考验码格式无效', 400);
        }
        const nowDate = new Date(nowMs);

        const rows = await db
          .select({
            id: toyQuizzes.id,
            code: toyQuizzes.code,
            title: toyQuizzes.title,
            questionsJson: toyQuizzes.questionsJson,
            attemptCount: toyQuizzes.attemptCount,
            createdAt: toyQuizzes.createdAt,
            authorId: users.id,
            authorName: users.name,
            authorAvatarUrl: users.avatarUrl,
          })
          .from(toyQuizzes)
          .innerJoin(users, eq(toyQuizzes.authorId, users.id))
          .where(and(eq(toyQuizzes.code, code), isNotEffectivelyBannedSql(nowDate)))
          .limit(1);

        const quiz = rows[0];
        if (!quiz) {
          return fail(c, ERROR_CODES.NOT_FOUND, '默契考验不存在', 404);
        }

        const leaderboard = await db
          .select({
            id: toyQuizAttempts.id,
            takerName: toyQuizAttempts.takerName,
            score: toyQuizAttempts.score,
            correctCount: toyQuizAttempts.correctCount,
            createdAt: toyQuizAttempts.createdAt,
          })
          .from(toyQuizAttempts)
          .where(eq(toyQuizAttempts.quizId, quiz.id))
          .orderBy(desc(toyQuizAttempts.score), toyQuizAttempts.createdAt)
          .limit(50);

        const isOwner = Boolean(user && user.id === quiz.authorId);

        return ok(c, {
          quiz: {
            id: quiz.id,
            code: quiz.code,
            title: quiz.title,
            authorId: quiz.authorId,
            authorName: quiz.authorName,
            authorAvatarUrl: quiz.authorAvatarUrl,
            attemptCount: quiz.attemptCount,
            createdAt: quiz.createdAt.toISOString(),
            questions: quiz.questionsJson.map((q) => ({
              prompt: q.prompt,
              options: q.options,
            })),
          },
          isOwner,
          leaderboard: leaderboard.map((item) => ({
            ...item,
            createdAt: item.createdAt.toISOString(),
          })),
        });
      })

      .patch('/quiz/:id', async (c) => {
        const user = c.get('user');
        if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
        if (!hasPerm(user.permissions, PERM.CREATE_POST)) {
          return fail(c, ERROR_CODES.FORBIDDEN, '当前账号暂无修改默契考验权限', 403);
        }

        const nowMs = getNowMs();
        const rl = await checkRouteRateLimit(kv, 'toy_quiz_update', user.id, 20, 60_000, nowMs);
        if (!rl.allowed) {
          c.header('Retry-After', String(rl.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
        }

        const quizId = (c.req.param('id') || '').trim();
        if (!quizId || quizId.length > 64) {
          return fail(c, ERROR_CODES.INVALID_ID, '无效的考验 ID', 400);
        }

        const parsed = await parseJsonBody(c, updateQuizTitleSchema);
        if (!parsed.ok) return parsed.response;

        const cleanTitle = sanitizeTextInput(parsed.data.title, { singleLine: true }).slice(0, 60);
        if (!cleanTitle) {
          return fail(c, ERROR_CODES.INVALID_INPUT, '请填写考验标题', 400);
        }

        const mod = await checkTextAllowed(deps, cleanTitle);
        if (!mod.allowed) {
          return fail(c, ERROR_CODES.INVALID_INPUT, mod.reason || '标题包含违禁词', 400);
        }

        const rows = await db
          .select({ id: toyQuizzes.id, code: toyQuizzes.code, authorId: toyQuizzes.authorId })
          .from(toyQuizzes)
          .where(eq(toyQuizzes.id, quizId))
          .limit(1);

        const existing = rows[0];
        if (!existing) {
          return fail(c, ERROR_CODES.NOT_FOUND, '默契考验不存在', 404);
        }
        if (existing.authorId !== user.id) {
          return fail(c, ERROR_CODES.FORBIDDEN, '只有考验创建者可以修改标题', 403);
        }

        const finalTitle = mod.sanitizedText;

        await db
          .update(toyQuizzes)
          .set({ title: finalTitle })
          .where(and(eq(toyQuizzes.id, quizId), eq(toyQuizzes.authorId, user.id)));

        return ok(c, {
          id: existing.id,
          code: existing.code,
          title: finalTitle,
        });
      })

      .post('/quiz/submit', async (c) => {
        const nowMs = getNowMs();
        const clientIp = c.get('clientIp') || 'unknown';
        const user = c.get('user');
        if (user && !hasPerm(user.permissions, PERM.CREATE_COMMENT)) {
          return fail(c, ERROR_CODES.FORBIDDEN, '当前账号已被禁言，暂无法提交答卷', 403);
        }
        const rl = await checkRouteRateLimit(kv, 'toy_quiz_submit', clientIp, 30, 60_000, nowMs);
        if (!rl.allowed) {
          c.header('Retry-After', String(rl.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '提交过于频繁，请稍后再试', 429);
        }

        const parsed = await parseJsonBody(c, quizSubmitBodySchema);
        if (!parsed.ok) return parsed.response;

        const code = parsed.data.code.toUpperCase();
        const rows = await db
          .select({
            id: toyQuizzes.id,
            questionsJson: toyQuizzes.questionsJson,
            authorIsBanned: users.isBanned,
            authorBannedUntil: users.bannedUntil,
          })
          .from(toyQuizzes)
          .innerJoin(users, eq(toyQuizzes.authorId, users.id))
          .where(eq(toyQuizzes.code, code))
          .limit(1);

        const quiz = rows[0];
        if (!quiz || isEffectivelyBanned(quiz.authorIsBanned, quiz.authorBannedUntil, nowMs)) {
          return fail(c, ERROR_CODES.NOT_FOUND, '默契考验不存在', 404);
        }

        // The shared schema allows up to four choices, but each question can have fewer.
        if (parsed.data.answers.length !== quiz.questionsJson.length ||
          quiz.questionsJson.some((q, idx) => parsed.data.answers[idx]! >= q.options.length)) {
          return fail(c, ERROR_CODES.INVALID_OPTION, '答卷包含无效选项', 400);
        }

        const takerName = (user?.name || parsed.data.takerName || '').trim();
        if (!takerName) {
          return fail(c, ERROR_CODES.INVALID_INPUT, '请填写你的昵称', 400);
        }

        const mod = await checkTextAllowed(deps, takerName);
        if (!mod.allowed) {
          return fail(c, ERROR_CODES.INVALID_INPUT, mod.reason || '昵称包含违禁词', 400);
        }
        const finalTakerName = mod.sanitizedText;

        let correctCount = 0;
        const results = quiz.questionsJson.map((q, idx) => {
          const chosenIndex = parsed.data.answers[idx] ?? -1;
          const isCorrect = chosenIndex === q.correctIndex;
          if (isCorrect) correctCount += 1;
          return {
            prompt: q.prompt,
            options: q.options,
            chosenIndex,
            correctIndex: q.correctIndex,
            isCorrect,
          };
        });

        const score = correctCount * 10;
        const nowDate = new Date(nowMs);
        const attemptActorKey = user ? `user:${user.id}` : `ip:${clientIp}`;
        const existingAttemptRows = user
          ? await db
              .select({ id: toyQuizAttempts.id })
              .from(toyQuizAttempts)
              .where(and(eq(toyQuizAttempts.quizId, quiz.id), eq(toyQuizAttempts.userId, user.id)))
              .limit(1)
          : [];
        const attemptLock = `toy-quiz-attempt:${quiz.id}:${attemptActorKey}`;
        const alreadySubmitted = existingAttemptRows.length > 0;

        const seenKey = `toy_quiz_attempted:${quiz.id}:${attemptActorKey}`;
        let markedGuest = false;
        try {
          await db.transaction(async (tx) => {
            await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${attemptLock}))`);
            const seenGuest = !user && (await kv.get(seenKey)) !== null;
            // Only record the first attempt per user/IP on the leaderboard to prevent score farming.
            if (alreadySubmitted || seenGuest) return;
            if (user) {
              const dup = await tx
                .select({ id: toyQuizAttempts.id })
                .from(toyQuizAttempts)
                .where(and(eq(toyQuizAttempts.quizId, quiz.id), eq(toyQuizAttempts.userId, user.id)))
                .limit(1);
              if (dup.length > 0) return;
            }

            await tx.insert(toyQuizAttempts).values({
              id: randomId(),
              quizId: quiz.id,
              userId: user?.id ?? null,
              takerName: finalTakerName,
              answersJson: parsed.data.answers,
              correctCount,
              score,
              createdAt: nowDate,
            });

            await tx
              .update(toyQuizzes)
              .set({ attemptCount: sql`${toyQuizzes.attemptCount} + 1` })
              .where(eq(toyQuizzes.id, quiz.id));

            // Write guest dedup marker inside the advisory-locked transaction before commit
            // so concurrent guest submissions from the same IP cannot double-insert.
            if (!user) {
              await kv.put(seenKey, '1', { expirationTtl: 86_400 });
              markedGuest = true;
            }
          });
        } catch (err) {
          if (markedGuest) {
            await kv.delete(seenKey).catch(() => {});
          }
          throw err;
        }

        return ok(c, {
          score,
          correctCount,
          total: quiz.questionsJson.length,
          takerName: finalTakerName,
          results: results.map(({ prompt, options, chosenIndex, isCorrect }) => ({
            prompt,
            options,
            chosenIndex,
            isCorrect,
          })),
        });
      })

      /* --------------------------------------------------------------------
         3. 发起真心话挑战 (专属挑战专页 + 匿名发问 + 敢问你就敢答)
         -------------------------------------------------------------------- */
      .get('/amas', async (c) => {
        const nowMs = getNowMs();
        const clientIp = c.get('clientIp') || 'unknown';
        const user = c.get('user');
        const rl = await checkRouteRateLimit(kv, 'toy_ama_list', user?.id ?? clientIp, 60, 60_000, nowMs);
        if (!rl.allowed) {
          c.header('Retry-After', String(rl.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '查询过于频繁，请稍后再试', 429);
        }
        const nowDate = new Date(nowMs);
        const rawLimit = Number(c.req.query('limit') || 24);
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50) : 24;

        const rows = await db
          .select({
            id: toyChallenges.id,
            code: toyChallenges.code,
            theme: toyChallenges.theme,
            description: toyChallenges.description,
            questionCount: toyChallenges.questionCount,
            answeredCount: toyChallenges.answeredCount,
            createdAt: toyChallenges.createdAt,
            authorId: users.id,
            authorName: users.name,
            authorAvatarUrl: users.avatarUrl,
          })
          .from(toyChallenges)
          .innerJoin(users, eq(toyChallenges.authorId, users.id))
          .where(isNotEffectivelyBannedSql(nowDate))
          .orderBy(desc(toyChallenges.createdAt))
          .limit(limit);

        return ok(c, {
          items: rows.map((item) => ({
            ...item,
            createdAt: item.createdAt.toISOString(),
          })),
        });
      })

      .post('/ama', async (c) => {
        const user = c.get('user');
        if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录后再设立真心话挑战专页', 401);
        if (!hasPerm(user.permissions, PERM.CREATE_POST)) {
          return fail(c, ERROR_CODES.FORBIDDEN, '当前账号暂无发起真心话挑战权限', 403);
        }

        const nowMs = getNowMs();
        const rl = await checkRouteRateLimit(kv, 'toy_ama_create', user.id, 10, 60_000, nowMs);
        if (!rl.allowed) {
          c.header('Retry-After', String(rl.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '创建过于频繁，请稍后再试', 429);
        }

        const parsed = await parseJsonBody(c, createChallengeSchema);
        if (!parsed.ok) return parsed.response;

        const themeMod = await checkTextAllowed(deps, parsed.data.theme);
        if (!themeMod.allowed) {
          return fail(c, ERROR_CODES.INVALID_INPUT, themeMod.reason || '内容包含违禁词', 400);
        }
        const descMod = parsed.data.description
          ? await checkTextAllowed(deps, parsed.data.description)
          : { allowed: true, sanitizedText: '' };
        if (!descMod.allowed) {
          return fail(c, ERROR_CODES.INVALID_INPUT, descMod.reason || '内容包含违禁词', 400);
        }
        const finalTheme = themeMod.sanitizedText;
        const finalDescription = descMod.sanitizedText;

        const id = randomId();
        let code = '';
        const nowDate = new Date(nowMs);

        for (let attempt = 0; attempt < 5; attempt += 1) {
          code = generateShortCode(8);
          try {
            await db.insert(toyChallenges).values({
              id,
              code,
              authorId: user.id,
              theme: finalTheme,
              description: finalDescription,
              questionCount: 0,
              answeredCount: 0,
              createdAt: nowDate,
            });
            break;
          } catch (err) {
            if (!isPgUniqueViolation(err) || attempt === 4) throw err;
          }
        }

        return ok(
          c,
          {
            id,
            code,
            theme: finalTheme,
            description: finalDescription,
            createdAt: nowDate.toISOString(),
          },
          201
        );
      })

      .get('/ama', async (c) => {
        const nowMs = getNowMs();
        const clientIp = c.get('clientIp') || 'unknown';
        const user = c.get('user');
        const rl = await checkRouteRateLimit(kv, 'toy_ama_read', user?.id ?? clientIp, 60, 60_000, nowMs);
        if (!rl.allowed) {
          c.header('Retry-After', String(rl.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '查询过于频繁，请稍后再试', 429);
        }
        const code = (c.req.query('code') || '').trim().toUpperCase();
        if (!/^[A-Z0-9]{4,24}$/.test(code)) {
          return fail(c, ERROR_CODES.INVALID_INPUT, '挑战码格式无效', 400);
        }
        const nowDate = new Date(nowMs);

        const rows = await db
          .select({
            id: toyChallenges.id,
            code: toyChallenges.code,
            theme: toyChallenges.theme,
            description: toyChallenges.description,
            questionCount: toyChallenges.questionCount,
            answeredCount: toyChallenges.answeredCount,
            createdAt: toyChallenges.createdAt,
            authorId: users.id,
            authorName: users.name,
            authorAvatarUrl: users.avatarUrl,
          })
          .from(toyChallenges)
          .innerJoin(users, eq(toyChallenges.authorId, users.id))
          .where(and(eq(toyChallenges.code, code), isNotEffectivelyBannedSql(nowDate)))
          .limit(1);

        const challenge = rows[0];
        if (!challenge) {
          return fail(c, ERROR_CODES.NOT_FOUND, '真心话挑战专页不存在', 404);
        }

        const isOwner = Boolean(user && user.id === challenge.authorId);

        const answeredRows = await db
          .select()
          .from(toyChallengeQuestions)
          .where(
            and(
              eq(toyChallengeQuestions.challengeId, challenge.id),
              isNotNull(toyChallengeQuestions.answer)
            )
          )
          .orderBy(desc(toyChallengeQuestions.answeredAt), desc(toyChallengeQuestions.createdAt))
          .limit(100);

        const pendingRows = isOwner
          ? await db
              .select()
              .from(toyChallengeQuestions)
              .where(
                and(
                  eq(toyChallengeQuestions.challengeId, challenge.id),
                  isNull(toyChallengeQuestions.answer)
                )
              )
              .orderBy(desc(toyChallengeQuestions.createdAt))
              .limit(100)
          : [];

        return ok(c, {
          challenge: {
            ...challenge,
            createdAt: challenge.createdAt.toISOString(),
          },
          isOwner,
          answeredQuestions: answeredRows.map((q) => ({
            id: q.id,
            content: q.content,
            answer: q.answer,
            answeredAt: q.answeredAt?.toISOString() ?? null,
            createdAt: q.createdAt.toISOString(),
          })),
          pendingQuestions: pendingRows.map((q) => ({
            id: q.id,
            content: q.content,
            createdAt: q.createdAt.toISOString(),
          })),
        });
      })

      .post('/ama/ask', async (c) => {
        const nowMs = getNowMs();
        const clientIp = c.get('clientIp') || 'unknown';
        const user = c.get('user');
        if (user && !hasPerm(user.permissions, PERM.CREATE_COMMENT)) {
          return fail(c, ERROR_CODES.FORBIDDEN, '当前账号已被禁言，暂无法匿名提问', 403);
        }
        const rl = await checkRouteRateLimit(kv, 'toy_ama_ask', clientIp, 30, 60_000, nowMs);
        if (!rl.allowed) {
          c.header('Retry-After', String(rl.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '提问过于频繁，请稍后再试', 429);
        }

        const parsed = await parseJsonBody(c, amaAskBodySchema);
        if (!parsed.ok) return parsed.response;

        const code = parsed.data.code.toUpperCase();
        const challengeRows = await db
          .select({
            id: toyChallenges.id,
            authorIsBanned: users.isBanned,
            authorBannedUntil: users.bannedUntil,
          })
          .from(toyChallenges)
          .innerJoin(users, eq(toyChallenges.authorId, users.id))
          .where(eq(toyChallenges.code, code))
          .limit(1);

        const challenge = challengeRows[0];
        if (!challenge || isEffectivelyBanned(challenge.authorIsBanned, challenge.authorBannedUntil, nowMs)) {
          return fail(c, ERROR_CODES.NOT_FOUND, '真心话挑战专页不存在', 404);
        }

        const mod = await checkTextAllowed(deps, parsed.data.content);
        if (!mod.allowed) {
          return fail(c, ERROR_CODES.INVALID_INPUT, mod.reason || '提问包含违禁词', 400);
        }

        const id = randomId();
        const nowDate = new Date(nowMs);

        await db.transaction(async (tx) => {
          await tx.insert(toyChallengeQuestions).values({
            id,
            challengeId: challenge.id,
            content: mod.sanitizedText,
            createdAt: nowDate,
          });

          await tx
            .update(toyChallenges)
            .set({ questionCount: sql`${toyChallenges.questionCount} + 1` })
            .where(eq(toyChallenges.id, challenge.id));
        });

        return ok(c, { id, createdAt: nowDate.toISOString() }, 201);
      })

      .post('/ama/answer', async (c) => {
        const user = c.get('user');
        if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
        if (!hasPerm(user.permissions, PERM.CREATE_COMMENT)) {
          return fail(c, ERROR_CODES.FORBIDDEN, '当前账号已被禁言，暂无法回答提问', 403);
        }

        const nowMs = getNowMs();
        const rl = await checkRouteRateLimit(kv, 'toy_ama_answer', user.id, 30, 60_000, nowMs);
        if (!rl.allowed) {
          c.header('Retry-After', String(rl.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
        }

        const parsed = await parseJsonBody(c, amaAnswerBodySchema);
        if (!parsed.ok) return parsed.response;

        const mod = await checkTextAllowed(deps, parsed.data.answer);
        if (!mod.allowed) {
          return fail(c, ERROR_CODES.INVALID_INPUT, mod.reason || '回答包含违禁词', 400);
        }

        const nowDate = new Date(nowMs);
        const outcome = await db.transaction(async (tx) => {
          const rows = await tx
            .select({
              id: toyChallengeQuestions.id,
              challengeId: toyChallengeQuestions.challengeId,
              answer: toyChallengeQuestions.answer,
              authorId: toyChallenges.authorId,
            })
            .from(toyChallengeQuestions)
            .innerJoin(toyChallenges, eq(toyChallengeQuestions.challengeId, toyChallenges.id))
            .where(eq(toyChallengeQuestions.id, parsed.data.questionId))
            .for('update', { of: toyChallengeQuestions })
            .limit(1);

          const q = rows[0];
          if (!q) return { kind: 'not_found' as const };
          if (q.authorId !== user.id) return { kind: 'forbidden' as const };

          const wasUnanswered = q.answer === null;
          await tx
            .update(toyChallengeQuestions)
            .set({
              answer: mod.sanitizedText,
              answeredAt: nowDate,
            })
            .where(eq(toyChallengeQuestions.id, q.id));

          if (wasUnanswered) {
            await tx
              .update(toyChallenges)
              .set({ answeredCount: sql`${toyChallenges.answeredCount} + 1` })
              .where(eq(toyChallenges.id, q.challengeId));
          }

          return { kind: 'ok' as const, id: q.id };
        });

        if (outcome.kind === 'not_found') {
          return fail(c, ERROR_CODES.NOT_FOUND, '提问不存在', 404);
        }
        if (outcome.kind === 'forbidden') {
          return fail(c, ERROR_CODES.FORBIDDEN, '只有挑战发起人可以回答', 403);
        }

        return ok(c, {
          id: outcome.id,
          answer: mod.sanitizedText,
          answeredAt: nowDate.toISOString(),
        });
      })

      .delete('/ama/question', async (c) => {
        const user = c.get('user');
        if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);

        const nowMs = getNowMs();
        const rl = await checkRouteRateLimit(kv, 'toy_ama_delete', user.id, 30, 60_000, nowMs);
        if (!rl.allowed) {
          c.header('Retry-After', String(rl.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
        }

        const questionId = (c.req.query('id') || '').trim();
        if (!questionId) {
          return fail(c, ERROR_CODES.INVALID_INPUT, '缺少问题 ID', 400);
        }

        const outcome = await db.transaction(async (tx) => {
          const rows = await tx
            .select({
              id: toyChallengeQuestions.id,
              challengeId: toyChallengeQuestions.challengeId,
              answer: toyChallengeQuestions.answer,
              authorId: toyChallenges.authorId,
            })
            .from(toyChallengeQuestions)
            .innerJoin(toyChallenges, eq(toyChallengeQuestions.challengeId, toyChallenges.id))
            .where(eq(toyChallengeQuestions.id, questionId))
            .for('update', { of: toyChallengeQuestions })
            .limit(1);

          const q = rows[0];
          if (!q) return { kind: 'not_found' as const };
          if (q.authorId !== user.id) return { kind: 'forbidden' as const };

          const deleted = await tx
            .delete(toyChallengeQuestions)
            .where(eq(toyChallengeQuestions.id, q.id))
            .returning({ id: toyChallengeQuestions.id });

          if (deleted.length === 0) return { kind: 'not_found' as const };

          await tx
            .update(toyChallenges)
            .set({
              questionCount: sql`GREATEST(0, ${toyChallenges.questionCount} - 1)`,
              ...(q.answer !== null
                ? { answeredCount: sql`GREATEST(0, ${toyChallenges.answeredCount} - 1)` }
                : {}),
            })
            .where(eq(toyChallenges.id, q.challengeId));

          return { kind: 'ok' as const };
        });

        if (outcome.kind === 'not_found') {
          return fail(c, ERROR_CODES.NOT_FOUND, '提问不存在', 404);
        }
        if (outcome.kind === 'forbidden') {
          return fail(c, ERROR_CODES.FORBIDDEN, '只有挑战发起人可以删除', 403);
        }

        return ok(c, { deleted: true });
      })
  );
}
