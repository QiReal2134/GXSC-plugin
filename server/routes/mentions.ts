import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { users } from '../../../server/db/schema';
import { isNotEffectivelyBannedSql } from '../../../server/routes/ban-filter';
import { checkRouteRateLimit } from '../../../server/middleware/rate-limit';
import { fail, ok, parseJsonBody, type AppDeps, type AppHonoEnv } from '../../../server/routes/context';
import { ERROR_CODES } from '../../../shared/constants';

const mention = z.object({ name: z.string().trim().min(1).max(32) });

export function createMentionRoutes(deps: AppDeps) {
  return new Hono<AppHonoEnv>().post('/mention', async c => {
    const user = c.get('user');
    if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
    const now = deps.now?.() ?? Date.now();
    const limit = await checkRouteRateLimit(deps.kv, 'gxsc_mention', user.id, 40, 60_000, now);
    if (!limit.allowed) return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
    const parsed = await parseJsonBody(c, mention);
    if (!parsed.ok) return parsed.response;
    // Resolve only a public display name, never a phone number or private login.
    const matches = await deps.db.select({ id: users.id }).from(users)
      .where(and(eq(users.name, parsed.data.name), isNotEffectivelyBannedSql(new Date(now))))
      .limit(2);
    return ok(c, { userId: matches.length === 1 ? matches[0]!.id : null, ambiguous: matches.length > 1 });
  });
}
