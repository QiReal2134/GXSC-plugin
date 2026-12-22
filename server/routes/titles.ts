import { Hono } from 'hono';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { ERROR_CODES, MAX_CUSTOM_TITLES_PER_USER } from '../../../shared/constants';
import { adminTitleCreateSchema, adminTitleDeleteSchema, adminTitleGrantSchema, adminTitleRevokeSchema, adminTitleUpdateSchema } from '../../../shared/schemas/admin';
import { isPgUniqueViolation } from '../../../server/db/client';
import { customTitles, userCustomTitles, users } from '../../../server/db/schema';
import { invalidateUserCustomTitlesCache } from '../../../server/middleware/auth';
import { evaluateForbiddenWords } from '../../../server/services/moderation';
import { randomId } from '../../../server/services/password';
import { fail, loadEnabledForbiddenWords, ok, parseJsonBody, writeAudit, type AppDeps, type AppHonoEnv } from '../../../server/routes/context';
import { canOperateOnRow, requireAdminCap, OP_DENIED_MESSAGE } from '../../../server/routes/admin';

export function createTitleRoutes(deps: AppDeps) {
  const { db } = deps;
  return new Hono<AppHonoEnv>()
    /* 7.1 自定义称号库：先建称号（名称 + 颜色），再批量授予 / 收回
       独立 manageTitles 门禁；所有改动均受 op 等级约束（只能动比自己低的账号） */
    .get('/titles', async (c) => {
      const gate = requireAdminCap(c, 'manageTitles');
      if (!gate.ok) return gate.response;

      const rows = await db
        .select({
          id: customTitles.id,
          name: customTitles.name,
          color: customTitles.color,
          createdAt: customTitles.createdAt,
          holderCount: sql<number>`(
            SELECT COUNT(*)::int FROM ${userCustomTitles} uct
            WHERE uct.title_id = ${customTitles.id}
          )`,
        })
        .from(customTitles)
        .orderBy(asc(customTitles.createdAt));

      return ok(c, {
        items: rows.map((r) => ({
          id: r.id,
          name: r.name,
          color: r.color,
          holderCount: Number(r.holderCount ?? 0),
          createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
        })),
      });
    })

    .post('/titles', async (c) => {
      const gate = requireAdminCap(c, 'manageTitles');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminTitleCreateSchema);
      if (!parsed.ok) return parsed.response;
      const { name, color } = parsed.data;

      const rules = await loadEnabledForbiddenWords(db, deps.kv);
      const nameMod = evaluateForbiddenWords(rules, { content: name });
      if (nameMod.decision !== 'pass') {
        return fail(c, ERROR_CODES.FORBIDDEN_WORD, '称号名称疑似包含不当词汇', 400);
      }

      const id = randomId('ttl');
      const nowMs = deps.now ? deps.now() : Date.now();
      const now = new Date(nowMs);
      try {
        await db.transaction(async (tx) => {
          await tx.insert(customTitles).values({
            id,
            name,
            color: color.toUpperCase(),
            createdBy: user.id,
            createdAt: now,
            updatedAt: now,
          });
          await writeAudit(
            tx,
            { id: user.id, name: user.name },
            'create_title',
            'custom_title',
            id,
            { message: `新建称号「${name}」(${color.toUpperCase()})` },
            now,
          );
        });
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          return fail(c, ERROR_CODES.CONFLICT, '已存在同名称号，请换一个名称', 409);
        }
        throw err;
      }

      return ok(c, { id, name, color: color.toUpperCase(), holderCount: 0 }, 201);
    })

    .patch('/titles', async (c) => {
      const gate = requireAdminCap(c, 'manageTitles');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminTitleUpdateSchema);
      if (!parsed.ok) return parsed.response;
      const { id, name, color } = parsed.data;

      if (name !== undefined) {
        const rules = await loadEnabledForbiddenWords(db, deps.kv);
        const nameMod = evaluateForbiddenWords(rules, { content: name });
        if (nameMod.decision !== 'pass') {
          return fail(c, ERROR_CODES.FORBIDDEN_WORD, '称号名称疑似包含不当词汇', 400);
        }
      }

      try {
        const outcome = await db.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`custom-title:${id}`}))`);
          const existingRows = await tx.select().from(customTitles).where(eq(customTitles.id, id)).limit(1);
          const existing = existingRows[0];
          if (!existing) return { kind: 'not_found' as const };

          /* 称号改动会影响全部持有者：只要有持有者 op 不低于自己即拒绝 */
          const holders = await tx
            .select({ id: users.id, role: users.role, permissions: users.permissions })
            .from(userCustomTitles)
            .innerJoin(users, eq(users.id, userCustomTitles.userId))
            .where(eq(userCustomTitles.titleId, id));
          if (holders.some((h) => !canOperateOnRow(user, h))) {
            return { kind: 'forbidden' as const };
          }

          const next = {
            name: name ?? existing.name,
            color: (color ?? existing.color).toUpperCase(),
            updatedAt: new Date(),
          };
          await tx.update(customTitles).set(next).where(eq(customTitles.id, id));
          await writeAudit(
            tx,
            { id: user.id, name: user.name },
            'update_title',
            'custom_title',
            id,
            { message: `更新称号「${next.name}」(${next.color})` },
            next.updatedAt,
          );
          return { kind: 'ok' as const, next };
        });
        if (outcome.kind === 'not_found') {
          return fail(c, ERROR_CODES.NOT_FOUND, '称号不存在', 404);
        }
        if (outcome.kind === 'forbidden') {
          return fail(c, ERROR_CODES.FORBIDDEN, '该称号被权限等级不低于你的账号持有，无法修改', 403);
        }
        invalidateUserCustomTitlesCache(db);
        return ok(c, { id, name: outcome.next.name, color: outcome.next.color, updated: true });
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          return fail(c, ERROR_CODES.CONFLICT, '已存在同名称号，请换一个名称', 409);
        }
        throw err;
      }
    })

    .delete('/titles', async (c) => {
      const gate = requireAdminCap(c, 'manageTitles');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminTitleDeleteSchema);
      if (!parsed.ok) return parsed.response;
      const { id } = parsed.data;

      const outcome = await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`custom-title:${id}`}))`);
        /* 删除会连带剥夺全部持有者：只要有持有者 op 不低于自己即拒绝 */
        const holders = await tx
          .select({ id: users.id, role: users.role, permissions: users.permissions })
          .from(userCustomTitles)
          .innerJoin(users, eq(users.id, userCustomTitles.userId))
          .where(eq(userCustomTitles.titleId, id));
        if (holders.some((h) => !canOperateOnRow(user, h))) {
          return { kind: 'forbidden' as const };
        }

        const [deleted] = await tx
          .delete(customTitles)
          .where(eq(customTitles.id, id))
          .returning({ id: customTitles.id, name: customTitles.name });

        if (!deleted) return { kind: 'not_found' as const };

        await writeAudit(
          tx,
          { id: user.id, name: user.name },
          'delete_title',
          'custom_title',
          id,
          { message: `删除称号「${deleted.name}」及其全部授予记录` },
          new Date(),
        );
        return { kind: 'ok' as const };
      });

      if (outcome.kind === 'forbidden') {
        return fail(c, ERROR_CODES.FORBIDDEN, '该称号被权限等级不低于你的账号持有，无法删除', 403);
      }
      if (outcome.kind === 'not_found') {
        return fail(c, ERROR_CODES.NOT_FOUND, '称号不存在', 404);
      }

      invalidateUserCustomTitlesCache(db);
      return ok(c, { id, deleted: true });
    })

    .post('/titles/grant', async (c) => {
      const gate = requireAdminCap(c, 'manageTitles');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminTitleGrantSchema);
      if (!parsed.ok) return parsed.response;
      const { titleId, userIds } = parsed.data;

      const uniqueIds = [...new Set(userIds)];

      /* 单人持有上限校验 + 目标用户权限校验 + 授予必须在同一事务内完成。
         先锁称号本身（与 PATCH/DELETE 对齐锁顺序），再按 id 升序锁每个目标用户，
         避免事务外 TOCTOU、并发删称号触发 FK 500 或低权限绕过 OP 校验。 */
      const nowMs = deps.now ? deps.now() : Date.now();
      const now = new Date(nowMs);
      const txResult = await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`custom-title:${titleId}`}))`);
        const [title] = await tx.select().from(customTitles).where(eq(customTitles.id, titleId)).limit(1);
        if (!title) return { kind: 'title_not_found' as const };

        for (const uid of [...uniqueIds].sort()) {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`title-grant-user:${uid}`}))`);
        }

        const targets = await tx
          .select({ id: users.id, role: users.role, permissions: users.permissions })
          .from(users)
          .where(inArray(users.id, uniqueIds));
        if (targets.length === 0) {
          return { kind: 'not_found' as const };
        }

        /* op 校验：只能授予 op 严格低于自己的账号 */
        const blocked = targets.find((t) => !canOperateOnRow(user, t));
        if (blocked) {
          return { kind: 'forbidden' as const };
        }

        const held = await tx
          .select({ userId: userCustomTitles.userId, cnt: sql<number>`COUNT(*)::int` })
          .from(userCustomTitles)
          .where(inArray(userCustomTitles.userId, uniqueIds))
          .groupBy(userCustomTitles.userId);
        const heldMap = new Map(held.map((r) => [r.userId, Number(r.cnt ?? 0)]));

        const existing = await tx
          .select({ userId: userCustomTitles.userId })
          .from(userCustomTitles)
          .where(
            and(
              eq(userCustomTitles.titleId, titleId),
              inArray(userCustomTitles.userId, uniqueIds),
            ),
          );
        const alreadyHas = new Set(existing.map((r) => r.userId));

        const grantIds = targets
          .map((t) => t.id)
          .filter((id) => !alreadyHas.has(id) && (heldMap.get(id) ?? 0) < MAX_CUSTOM_TITLES_PER_USER);

        if (grantIds.length > 0) {
          await tx
            .insert(userCustomTitles)
            .values(
              grantIds.map((uid) => ({
                userId: uid,
                titleId,
                grantedBy: user.id,
                grantedAt: now,
              })),
            )
            .onConflictDoNothing();
          await writeAudit(
            tx,
            { id: user.id, name: user.name },
            'grant_title',
            'custom_title',
            titleId,
            {
              message: `授予称号「${title.name}」给 ${grantIds.length} 位用户`,
              userIds: grantIds,
            },
            now,
          );
        }

        return {
          kind: 'ok' as const,
          toGrant: grantIds,
          skipped: uniqueIds.filter((id) => !grantIds.includes(id)),
        };
      });

      if (txResult.kind === 'title_not_found') return fail(c, ERROR_CODES.NOT_FOUND, '称号不存在', 404);
      if (txResult.kind === 'not_found') return fail(c, ERROR_CODES.NOT_FOUND, '未找到目标用户', 404);
      if (txResult.kind === 'forbidden') return fail(c, ERROR_CODES.FORBIDDEN, OP_DENIED_MESSAGE, 403);
      const { toGrant, skipped } = txResult;

      for (const uid of toGrant) {
        invalidateUserCustomTitlesCache(db, uid);
      }
      return ok(c, { granted: toGrant.length, skipped, titleId });
    })

    .post('/titles/revoke', async (c) => {
      const gate = requireAdminCap(c, 'manageTitles');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminTitleRevokeSchema);
      if (!parsed.ok) return parsed.response;
      const { titleId, userIds } = parsed.data;

      const uniqueIds = [...new Set(userIds)];
      const nowMs = deps.now ? deps.now() : Date.now();
      const now = new Date(nowMs);
      const txResult = await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`custom-title:${titleId}`}))`);
        const [title] = await tx.select().from(customTitles).where(eq(customTitles.id, titleId)).limit(1);
        if (!title) return { kind: 'title_not_found' as const };

        for (const uid of [...uniqueIds].sort()) {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`title-grant-user:${uid}`}))`);
        }

        /* op 校验必须在事务与锁内执行，防止并发提权 TOCTOU */
        const targets = await tx
          .select({ id: users.id, role: users.role, permissions: users.permissions })
          .from(users)
          .where(inArray(users.id, uniqueIds));
        const blocked = targets.find((t) => !canOperateOnRow(user, t));
        if (blocked) {
          return { kind: 'forbidden' as const };
        }

        const removed = await tx
          .delete(userCustomTitles)
          .where(
            and(
              eq(userCustomTitles.titleId, titleId),
              inArray(userCustomTitles.userId, uniqueIds),
            ),
          )
          .returning({ userId: userCustomTitles.userId });
        await writeAudit(
          tx,
          { id: user.id, name: user.name },
          'revoke_title',
          'custom_title',
          titleId,
          { message: `收回称号「${title.name}」，影响 ${removed.length} 位用户`, userIds: uniqueIds },
          now,
        );
        return { kind: 'ok' as const, revoked: removed.length };
      });

      if (txResult.kind === 'title_not_found') return fail(c, ERROR_CODES.NOT_FOUND, '称号不存在', 404);
      if (txResult.kind === 'forbidden') return fail(c, ERROR_CODES.FORBIDDEN, OP_DENIED_MESSAGE, 403);

      for (const uid of uniqueIds) {
        invalidateUserCustomTitlesCache(db, uid);
      }
      return ok(c, { revoked: txResult.revoked, titleId });
    });
}
