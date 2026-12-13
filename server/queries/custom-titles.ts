/* ==========================================================================
   DB Queries · 自定义称号库读取（批量预加载，避免 N+1）
   ========================================================================== */

import { asc, eq, inArray } from 'drizzle-orm';
import type { CustomTitleBadge } from '@shared/levels';
import type { DbExecutor } from '../../../server/db/client.js';
import { customTitles, userCustomTitles } from '../../../server/db/schema.js';

const IN_CHUNK = 80;

/**
 * 批量读取若干用户持有的自定义称号。
 * 返回 Map<userId, CustomTitleBadge[]>（按授予时间升序）。
 */
export async function loadCustomTitlesForUsers(
  db: DbExecutor,
  userIds: readonly (string | null | undefined)[],
): Promise<Map<string, CustomTitleBadge[]>> {
  const map = new Map<string, CustomTitleBadge[]>();
  const unique = [...new Set(userIds.filter((id): id is string => Boolean(id)))];
  if (unique.length === 0) return map;

  for (let i = 0; i < unique.length; i += IN_CHUNK) {
    const chunk = unique.slice(i, i + IN_CHUNK);
    const rows = await db
      .select({
        userId: userCustomTitles.userId,
        id: customTitles.id,
        name: customTitles.name,
        color: customTitles.color,
      })
      .from(userCustomTitles)
      .innerJoin(customTitles, eq(customTitles.id, userCustomTitles.titleId))
      .where(inArray(userCustomTitles.userId, chunk))
      .orderBy(asc(userCustomTitles.grantedAt), asc(customTitles.name));

    for (const r of rows) {
      const list = map.get(r.userId);
      const badge: CustomTitleBadge = { id: r.id, name: r.name, color: r.color };
      if (list) list.push(badge);
      else map.set(r.userId, [badge]);
    }
  }

  return map;
}

/** 读取单个用户持有的自定义称号 */
export async function loadCustomTitlesForUser(
  db: DbExecutor,
  userId: string | null | undefined,
): Promise<CustomTitleBadge[]> {
  if (!userId) return [];
  const map = await loadCustomTitlesForUsers(db, [userId]);
  return map.get(userId) ?? [];
}
