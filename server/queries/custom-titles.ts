/* ==========================================================================
   DB Queries · 自定义称号库读取（批量预加载，避免 N+1）
   ========================================================================== */

import { asc, eq, inArray, sql } from 'drizzle-orm';
import type { CustomTitleBadge } from '@shared/levels';
import type { DbExecutor } from '../../../server/db/client.js';
import { customTitles, siteConfig, userCustomTitles, users } from '../../../server/db/schema.js';
import { FRAME_IDS, INVITE_FRAMES, type InviteCampaign, type InviteFrameId } from '../../shared/invite-campaign';

const IN_CHUNK = 80;

// The site_config primary key is only 64 characters. Keep extension rows separate
// from the core settings row, even for imported users with a 64-character ID.
export function inviteFrameKey(userId: string | typeof users.id) {
  return sql<string>`'gxsc:frames:' || encode(sha256(convert_to(${userId}, 'UTF8')), 'base64')`;
}

export function readInviteFrames(value?: Record<string, unknown> | null): Pick<InviteCampaign, 'frames' | 'equippedFrame'> {
  const saved = value?.frames;
  const frames = FRAME_IDS.filter(id => Array.isArray(saved) && saved.includes(id));
  return { frames, equippedFrame: frames.find(id => id === value?.equippedFrame) ?? null };
}

/**
 * 批量读取若干用户持有的自定义称号。
 * 返回 Map<userId, CustomTitleBadge[]>（按授予时间升序）。
 */
export async function loadCustomTitlesForUsers(
  db: DbExecutor,
  userIds: readonly (string | null | undefined)[],
  includeFrameOnly = false,
): Promise<Map<string, CustomTitleBadge[]>> {
  const map = new Map<string, CustomTitleBadge[]>();
  const unique = [...new Set(userIds.filter((id): id is string => Boolean(id)))];
  if (unique.length === 0) return map;

  for (let i = 0; i < unique.length; i += IN_CHUNK) {
    const chunk = unique.slice(i, i + IN_CHUNK);
    const rows = await db
      .select({
        userId: users.id,
        id: customTitles.id,
        name: customTitles.name,
        color: customTitles.color,
        frameState: siteConfig.value,
      })
      .from(users)
      .leftJoin(userCustomTitles, eq(users.id, userCustomTitles.userId))
      .leftJoin(customTitles, eq(customTitles.id, userCustomTitles.titleId))
      .leftJoin(siteConfig, eq(siteConfig.key, inviteFrameKey(users.id)))
      .where(inArray(users.id, chunk))
      .orderBy(asc(userCustomTitles.grantedAt), asc(customTitles.name));

    for (const r of rows) {
      const list = map.get(r.userId) ?? [];
      const frame = !list.length && r.frameState ? readInviteFrames(r.frameState).equippedFrame : null;
      if (r.id && r.name && r.color) {
        const badge: CustomTitleBadge & { gxscFrame?: InviteFrameId } = { id: r.id, name: r.name, color: r.color };
        if (frame) badge.gxscFrame = frame;
        list.push(badge);
      } else if (includeFrameOnly && frame) {
        // The session has no independent frame field. Never send this marker
        // to bulk consumers (notably the admin grant counter and revoke UI).
        list.push({ id: `gxsc-frame:${frame}`, ...INVITE_FRAMES[frame] });
      }
      if (list.length) map.set(r.userId, list);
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
  const map = await loadCustomTitlesForUsers(db, [userId], true);
  return map.get(userId) ?? [];
}
