import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { ERROR_CODES } from '../../../shared/constants';
import { PERM, hasPerm } from '../../../shared/permissions';
import { castVoteSchema } from '../../../shared/schemas/post';
import { postLikes, posts, type PostPollJson } from '../../../server/db/schema';
import { checkRouteRateLimit } from '../../../server/middleware/rate-limit';
import { fail, ok, parseJsonBody, type AppDeps, type AppHonoEnv } from '../../../server/routes/context';
import { findVisiblePublishedPost, normalizePollObject, type NormalizedPollData } from '../../../server/routes/posts';

export function createPollRoutes(deps: AppDeps) {
  const { db, kv } = deps;
  return new Hono<AppHonoEnv>()
    .post('/vote/cast', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录后参与投票', 401);
      if (!hasPerm(user.permissions, PERM.CREATE_VOTE)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '账号暂无投票权限', 403);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'vote', user.id, 60, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '投票过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, castVoteSchema);
      if (!parsed.ok) return parsed.response;
      const { postId, optionIndex, optionIndices } = parsed.data;
      const rawIndices =
        optionIndices && optionIndices.length > 0
          ? optionIndices
          : optionIndex !== undefined
            ? [optionIndex]
            : [];
      const indices = [...new Set(rawIndices)];
      if (indices.length === 0) {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '请选择投票选项', 400);
      }

      const visible = await findVisiblePublishedPost(db, postId, user, new Date(nowMs));
      if (!visible || !visible.pollJson) {
        return fail(c, ERROR_CODES.NOT_FOUND, '投票不存在', 404);
      }

      const now = new Date(nowMs);
      type VoteOutcome =
        | { kind: 'ok'; poll: NormalizedPollData }
        | { kind: 'not_found' }
        | { kind: 'expired' }
        | { kind: 'multi_not_allowed' }
        | { kind: 'invalid_option' }
        | { kind: 'already_voted' };

      const outcome: VoteOutcome = await db.transaction(async (tx) => {
        const locked = await tx
          .select({ pollJson: posts.pollJson })
          .from(posts)
          .where(
            and(
              eq(posts.id, postId),
              eq(posts.isDeleted, false),
              eq(posts.isArchived, false),
              eq(posts.status, 'published')
            )
          )
          .for('update')
          .limit(1);

        const poll = normalizePollObject(locked[0]?.pollJson);
        if (!poll) return { kind: 'not_found' };
        if (poll.expiresAt) {
          const expMs = Date.parse(poll.expiresAt);
          if (Number.isFinite(expMs) && expMs <= nowMs) {
            return { kind: 'expired' };
          }
        }
        if (!poll.multiple && indices.length > 1) {
          return { kind: 'multi_not_allowed' };
        }
        for (const idx of indices) {
          if (idx < 0 || idx >= poll.options.length) {
            return { kind: 'invalid_option' };
          }
        }

        const inserted = await tx
          .insert(postLikes)
          .values({
            userId: user.id,
            targetType: 'poll',
            targetId: postId,
            optionIndex: indices[0]!,
            createdAt: now,
          })
          .onConflictDoNothing()
          .returning({ targetId: postLikes.targetId });

        if (inserted.length === 0) {
          return { kind: 'already_voted' };
        }

        if (poll.multiple) {
          for (const idx of indices) {
            await tx
              .insert(postLikes)
              .values({
                userId: user.id,
                targetType: `poll_opt_${idx}`,
                targetId: postId,
                optionIndex: idx,
                createdAt: now,
              })
              .onConflictDoNothing();
          }
        }

        for (const idx of indices) {
          const targetOpt = poll.options[idx]!;
          targetOpt.votes += 1;
          targetOpt.count = targetOpt.votes;
          poll.totalVotes += 1;
        }

        await tx
          .update(posts)
          .set({ pollJson: poll as unknown as PostPollJson, updatedAt: now })
          .where(eq(posts.id, postId));

        return { kind: 'ok', poll };
      });

      if (outcome.kind === 'not_found') return fail(c, ERROR_CODES.NOT_FOUND, '投票不存在', 404);
      if (outcome.kind === 'expired') return fail(c, ERROR_CODES.INVALID_INPUT, '投票已截止', 400);
      if (outcome.kind === 'multi_not_allowed') {
        return fail(c, ERROR_CODES.INVALID_OPTION, '该投票仅支持单选', 400);
      }
      if (outcome.kind === 'invalid_option') return fail(c, ERROR_CODES.INVALID_OPTION, '选项无效', 400);
      if (outcome.kind === 'already_voted') return fail(c, ERROR_CODES.ALREADY_VOTED, '你已经参与过该投票', 409);

      return ok(c, { poll: outcome.poll, votedIndex: indices[0]!, votedIndices: indices });
    });
}
