import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { saveSiteConfig } from '@server/db/queries/config';
import { customTitles, inviteCodes, moderationLogs, posts, publicationOutbox, sessions, userCustomTitles, users } from '@server/db/schema';
import { hashSessionToken } from '@server/middleware/auth';
import { MemoryKvStore } from '@server/services/cache-kv';
import { computeCheckinExp, POST_EXP_REWARD } from '@shared/levels';
import { ALL_PERMISSIONS, DEFAULT_USER_PERMISSIONS } from '@shared/permissions';

const ORIGIN = 'https://forum.example.test';
let handle: PgliteDbHandle | undefined;
const pending: Promise<unknown>[] = [];
afterEach(async () => {
  await Promise.all(pending.splice(0));
  await handle?.close();
  handle = undefined;
});

async function harness() {
  handle = await createPgliteDb({ applySchema: true });
  const { db } = handle;
  let now = Date.UTC(2026, 6, 1, 4);
  const kv = new MemoryKvStore({ now: () => now });
  const app = createApp({ db, kv, waitUntil: job => pending.push(job), now: () => now, env: { NODE_ENV: 'test', SITE_ORIGIN: ORIGIN, IP_RATE_LIMIT: 500 } });
  await saveSiteConfig(db, { loginWall: 'none', registrationMode: 'account', plugins: { checkin: true } });
  for (const id of ['owner', 'member']) {
    const owner = id === 'owner';
    await db.insert(users).values({ id, username: id, name: id, passwordHash: '-', role: owner ? 'super_admin' : 'user',
      permissions: owner ? ALL_PERMISSIONS : DEFAULT_USER_PERMISSIONS, level: 3, exp: 200 });
    await db.insert(sessions).values({ id, userId: id, tokenHash: hashSessionToken('test_session_' + id),
      expiresAt: new Date(now + 10 * 86400000) });
  }

  async function api(path: string, method = 'GET', body?: unknown, actor = 'owner') {
    const res = await app.request(ORIGIN + '/api/' + path, { method,
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin',
        'EO-Connecting-IP': '203.0.113.24',
        ...(actor && { Cookie: 'cardien_session=test_session_' + actor }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }
  const configure = (patch: unknown, method = 'PUT') => api('admin/config', method, patch);
  const member = () => db.select().from(users).where(eq(users.id, 'member')).then(rows => rows[0]!);
  const register = (username: string, inviteCode?: string) => api('auth/register', 'POST', {
    username, nickname: username, password: 'SamplePass123!', inviteCode,
  }, '');
  return { db, api, configure, member, register, nextDay: () => { now += 86400000; } };
}

describe('member plugin dependencies', () => {
  it('checks invitations for guests without disclosing the sender or consuming a seat', async () => {
    const h = await harness();
    expect((await h.configure({ loginWall: 'hard', requireInviteCode: true })).status).toBe(200);
    const check = (code: string) => h.api('auth/invites/check', 'POST', { code }, '');
    const issue = async () => (await h.api('auth/invites', 'POST',
      { maxUses: 1, expiresInDays: 1 }, 'member')).body.data.invite;
    const invite = await issue();
    expect((await check('  ')).status).toBe(400);
    expect((await check('x'.repeat(129))).status).toBe(400);
    expect((await check('missing')).body.data).toEqual({ valid: false });
    expect((await check(invite.code.toLowerCase())).body.data).toEqual({ valid: true });
    expect((await check(invite.code)).body.data).toEqual({ valid: true });
    expect((await h.member()).inviteUsedCount).toBe(0);
    expect((await h.register('accepted', invite.code)).status).toBe(200);
    expect((await check(invite.code)).body.data).toEqual({ valid: false });
    expect((await h.member()).inviteUsedCount).toBe(1);
    const revoked = await issue();
    expect((await h.api(`auth/invites/${revoked.id}`, 'DELETE', undefined, 'member')).status).toBe(200);
    expect((await check(revoked.code)).body.data).toEqual({ valid: false });
    const expired = await issue();
    h.nextDay();
    expect((await check(expired.code)).body.data).toEqual({ valid: false });
    expect((await h.member()).inviteUsedCount).toBe(1);
    for (let n = 1; n < 30; n++) expect((await check('other')).status).toBe(200);
    expect((await check('other')).status).toBe(429);
  });

  it('keeps old active invites visible, computes reservations, and pages history without duplicates', async () => {
    const h = await harness();
    await h.db.insert(inviteCodes).values({ id: 'old', code: 'OLDACTIVE', creatorId: 'member',
      maxUses: 5, createdAt: new Date(0) });
    await h.db.insert(inviteCodes).values(Array.from({ length: 100 }, (_, n) => ({
      id: 'expired' + n, code: 'REVOKED' + n, creatorId: 'member', isRevoked: true,
    })));
    const first = (await h.api('auth/invites', 'GET', undefined, 'member')).body.data;
    expect(first).toMatchObject({ activeCount: 1, allocatable: 10, remaining: 15 });
    expect(first.codes[0].id).toBe('old');
    const second = (await h.api('auth/invites?historyBefore=' + first.historyCursor, 'GET', undefined, 'member')).body.data;
    expect(second.historyCursor).toBeNull();
    expect(new Set([...first.codes, ...second.codes].map(item => item.id)).size).toBe(101);
  });
  it('freezes growth and titles without disabling verification, review or check-ins; resumes without backfill', async () => {
    const h = await harness();
    await h.db.insert(customTitles).values({ id: 'old', name: '常客' });
    await h.db.insert(userCustomTitles).values({ titleId: 'old', userId: 'member' });
    for (const id of ['101', '102']) {
      await h.db.insert(posts).values({ id, authorId: 'member', content: '待审核帖子', status: 'pending' });
    }
    expect((await h.configure({ plugins: { levels: false } })).status).toBe(200);
    expect((await h.api('admin/titles')).status).toBe(404);
    expect((await h.api('admin/titles/revoke', 'POST', { titleId: 'old', userIds: ['member'] })).status).toBe(404);
    for (const patch of [{ level: 6 }, { exp: 999 }, { specialTitle: 'dev' }]) {
      expect((await h.api('admin/users', 'PATCH', { id: 'member', ...patch })).status).toBe(400);
    }
    expect((await h.api('admin/users', 'PATCH', { id: 'member', isVerified: true })).status).toBe(200);
    expect((await h.api('admin/post-status', 'POST', { id: '101', action: 'approve' })).status).toBe(200);
    const [review] = await h.db.select().from(moderationLogs).where(eq(moderationLogs.targetId, '101'));
    expect(review?.detail).toMatchObject({ expAwarded: false });
    expect((await h.api('checkin/status', 'GET', undefined, 'member')).body.data.nextRewardExp).toBe(0);
    const off = await h.api('checkin', 'POST', {}, 'member');
    expect(off.body.data).toMatchObject({ expAwarded: 0, nextRewardExp: 0, streak: 1, checkedInToday: true });
    expect((await h.api('checkin', 'POST', {}, 'member')).status).toBe(409);
    expect(await h.member()).toMatchObject({ exp: 200, level: 3, role: 'user', permissions: DEFAULT_USER_PERMISSIONS, isVerified: true });
    expect((await h.configure({ plugins: { levels: true } })).status).toBe(200);
    expect((await h.api('admin/titles')).body.data.items).toContainEqual(expect.objectContaining({ id: 'old', holderCount: 1 }));
    h.nextDay();
    const on = await h.api('checkin', 'POST', {}, 'member');
    expect(on.body.data).toMatchObject({ expAwarded: computeCheckinExp(2), streak: 2, totalCheckins: 2 });
    expect((await h.api('admin/post-status', 'POST', { id: '102', action: 'approve' })).status).toBe(200);
    await Promise.all(pending.splice(0));
    const jobs = await h.db.select().from(publicationOutbox);
    expect(jobs).toHaveLength(2);
    expect(jobs.every(job => job.completedAt !== null)).toBe(true);
    expect((await h.member()).exp).toBe(200 + computeCheckinExp(2) + POST_EXP_REWARD);
  });

  it('keeps invite-only registration closed across both config endpoints; disabled codes are not consumed', async () => {
    const h = await harness();
    const created = await h.api('auth/invites', 'POST', { maxUses: 2 }, 'member');
    const { code, id } = created.body.data.invite;
    expect((await h.configure({ requireInviteCode: true })).status).toBe(200);
    for (const method of ['PUT', 'POST']) {
      const denied = await h.configure({ plugins: { invites: false } }, method);
      expect(denied.status).toBe(409);
      expect(denied.body.error.message).toContain('先关闭强制邀请码');
    }
    expect((await h.api('bootstrap')).body.inviteRequired).toBe(true);
    expect((await h.register('nocode')).status).toBe(403);
    expect((await h.configure({ requireInviteCode: false })).status).toBe(200);
    expect((await h.configure({ plugins: { invites: false } })).status).toBe(200);
    for (const method of ['POST', 'PUT']) {
      expect((await h.configure({ requireInviteCode: true }, method)).status).toBe(409);
    }
    expect((await h.api('bootstrap')).body.inviteRequired).toBe(false);
    expect((await h.api('auth/invites', 'GET', undefined, 'member')).status).toBe(404);
    expect((await h.api('auth/invites', 'POST', {}, 'member')).status).toBe(404);
    expect((await h.api('auth/invites/check', 'POST', { code }, '')).status).toBe(404);
    expect((await h.api('auth/invites/' + id, 'DELETE', undefined, 'member')).status).toBe(404);
    expect((await h.register('unused', code)).status).toBe(403);
    expect((await h.register('ordinary')).status).toBe(200);
    expect((await h.db.select().from(users).where(eq(users.username, 'ordinary')))[0]?.invitedBy).toBeNull();
    expect((await h.member()).inviteUsedCount).toBe(0);
    expect((await h.db.select().from(inviteCodes).where(eq(inviteCodes.id, id)))[0]).toMatchObject({ isRevoked: false, usedCount: 0 });
    expect((await h.configure({ plugins: { invites: true } })).status).toBe(200);
    expect((await h.register('redeemed', code)).status).toBe(200);
    expect((await h.db.select().from(users).where(eq(users.username, 'redeemed')))[0]?.invitedBy).toBe('member');
    expect((await h.member()).inviteUsedCount).toBe(1);
  });

  it('uses the same base invite quota for issuance and redemption when levels are off', async () => {
    const h = await harness();
    const res = await h.api('auth/invites', 'POST', { maxUses: 3 }, 'member');
    const code = res.body.data.invite.code;
    expect((await h.register('usedonce', code)).status).toBe(200);
    expect((await h.configure({ plugins: { levels: false } })).status).toBe(200);
    expect((await h.api('auth/invites', 'GET', undefined, 'member')).body.data).toMatchObject({ quota: 2, usedCount: 1, remaining: 1 });
    expect((await h.api('auth/invites', 'GET')).body.data.quota).toBeNull();
    expect((await h.api('auth/invites', 'POST', {}, 'member')).status).toBe(400); // existing code reserves the remaining slot
    expect((await h.register('usedtwice', code)).status).toBe(200);
    expect((await h.register('overquota', code)).body.error.code).toBe('INVITE_QUOTA_EXCEEDED');
    expect((await h.api('auth/invites', 'POST', {}, 'member')).status).toBe(403);
    expect((await h.configure({ plugins: { levels: true } })).status).toBe(200);
    expect((await h.api('auth/invites', 'GET', undefined, 'member')).body.data).toMatchObject({ quota: 15, usedCount: 2, remaining: 13 });
    expect((await h.register('lastuse', code)).status).toBe(200);
  });

  it('enforces per-user route rate limits on GET /api/auth/invites (60/min) and DELETE /api/auth/invites/:id (30/min) (PLG-BE-7)', async () => {
    const h = await harness();
    for (let i = 0; i < 60; i += 1) {
      expect((await h.api('auth/invites', 'GET', undefined, 'member')).status).toBe(200);
    }
    expect((await h.api('auth/invites', 'GET', undefined, 'member')).status).toBe(429);

    for (let i = 0; i < 30; i += 1) {
      expect((await h.api(`auth/invites/nonexistent_${i}`, 'DELETE', undefined, 'member')).status).toBe(404);
    }
    expect((await h.api('auth/invites/nonexistent_over', 'DELETE', undefined, 'member')).status).toBe(429);
  });
});
