import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { saveSiteConfig } from '@server/db/queries/config';
import { loadCustomTitlesForUser, loadCustomTitlesForUsers } from '@server/db/queries/custom-titles';
import { customTitles, forbiddenWords, sessions, users, voteRecords, votes } from '@server/db/schema';
import { hashSessionToken } from '@server/middleware/auth';
import { MemoryKvStore } from '@server/services/cache-kv';
import { ALL_PERMISSIONS, DEFAULT_USER_PERMISSIONS, PERM } from '@shared/permissions';

const ORIGIN = 'https://forum.example.test';
const CAMPAIGN = '/auth/invites/campaign';
let handle: PgliteDbHandle | undefined;
const pending: Promise<unknown>[] = [];

afterEach(async () => {
  await Promise.all(pending.splice(0));
  await handle?.close();
  handle = undefined;
});

async function setup() {
  handle = await createPgliteDb({ applySchema: true });
  const { db } = handle;
  const now = Date.UTC(2027, 0, 1);
  const app = createApp({ db, kv: new MemoryKvStore({ now: () => now }), now: () => now,
    waitUntil: job => pending.push(job), env: { NODE_ENV: 'test', SITE_ORIGIN: ORIGIN, IP_RATE_LIMIT: 500 } });
  await saveSiteConfig(db, { loginWall: 'none', registrationMode: 'account',
    plugins: { invites: true, levels: true, polls: true } });
  for (const id of ['owner', 'alice', 'bob']) {
    await db.insert(users).values({ id, username: id, name: id, passwordHash: '-', level: 4, exp: 400,
      role: id === 'owner' ? 'super_admin' : 'user',
      permissions: id === 'owner' ? ALL_PERMISSIONS : DEFAULT_USER_PERMISSIONS });
    await db.insert(sessions).values({ id, userId: id, tokenHash: hashSessionToken('test_session_' + id),
      expiresAt: new Date(now + 86400000) });
  }
  async function api(actor: string, path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
    const response = await app.request(ORIGIN + '/api' + path, {
      method, headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin',
        'EO-Connecting-IP': '203.0.113.24', ...(actor && { Cookie: 'cardien_session=test_session_' + actor }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, ...await response.json() };
  }
  const campaign = (actor = 'alice', path = '', body?: unknown) => api(actor, CAMPAIGN + path, body);
  const configure = (plugins: Record<string, boolean>) => api('owner', '/admin/config', { plugins }, 'PUT');
  const setCount = (inviteUsedCount: number) => db.update(users).set({ inviteUsedCount }).where(eq(users.id, 'alice'));
  return { db, api, campaign, configure, setCount };
}

describe('invitation campaign', () => {
  it('unlocks a managed title on the tenth successful registration and only spends each frame milestone once', async () => {
    const { db, api, campaign, setCount } = await setup();
    expect((await campaign('')).status).toBe(401);
    await setCount(9);
    const title = (title: string) => campaign('alice', '/title', { title });
    const frame = (frame: string, action = 'claim') => campaign('alice', '/frame', { frame, action });
    const invite = (await api('alice', '/auth/invites', { maxUses: 1 })).data.invite;
    expect((await api('', '/auth/invites/check', { code: invite.code })).data.valid).toBe(true);
    expect((await campaign()).data).toMatchObject({ count: 9, title: null, equippedFrame: null, frames: [] });
    expect((await title('超新星')).status).toBe(403);
    expect((await api('', '/auth/register', { username: 'accepted', nickname: 'accepted',
      password: 'SamplePass123!', inviteCode: invite.code })).status).toBe(200);
    expect((await campaign()).data.count).toBe(10);
    expect((await title('Ａdmin')).status).toBe(400);
    await db.insert(customTitles).values({ id: 'existing', name: '题名录' });
    expect((await title('题名录')).status).toBe(409);
    expect((await title('超新星')).status).toBe(200);
    expect((await title('话题领航者')).status).toBe(200);
    expect((await campaign()).data.title).toBe('话题领航者');
    expect((await frame('tide')).status).toBe(403);
    await setCount(14);
    expect((await frame('tide')).status).toBe(403);
    await setCount(15);
    expect((await frame('invalid')).status).toBe(400);
    expect((await frame('orbit', 'equip')).status).toBe(403);
    const attempts = await Promise.all([frame('tide'), frame('orbit')]);
    expect(attempts.map(a => a.status).sort()).toEqual([200, 403]);
    const first = (await campaign()).data.equippedFrame;
    const other = first === 'tide' ? 'orbit' : 'tide';
    expect((await frame(first)).status).toBe(200);
    expect((await campaign()).data.frames).toEqual([first]);
    expect((await loadCustomTitlesForUsers(db, ['alice'])).get('alice')).toEqual([
      expect.objectContaining({ name: '话题领航者', gxscFrame: first }),
    ]);
    await setCount(20);
    expect((await frame(other)).status).toBe(200);
    expect((await frame(first, 'equip')).status).toBe(200);
    expect((await campaign()).data).toMatchObject({ frames: ['tide', 'orbit'], equippedFrame: first });
    expect((await title('')).status).toBe(200);
    expect((await loadCustomTitlesForUsers(db, ['alice'])).has('alice')).toBe(false);
    expect(await loadCustomTitlesForUser(db, 'alice')).toEqual([expect.objectContaining({ id: 'gxsc-frame:' + first })]);
    expect((await frame(first, 'unequip')).status).toBe(200);
    expect(await loadCustomTitlesForUser(db, 'alice')).toEqual([]);
    expect((await campaign('bob')).data).toMatchObject({ count: 0, frames: [], equippedFrame: null, title: null });
  });

  it('keeps ideas separate from existing polls and records an idempotent vote per participating account', async () => {
    const { db, api, campaign } = await setup();
    await db.insert(votes).values({ id: 'regular', authorId: 'bob', title: '站内投票', optionsJson: ['A', 'B'] });
    const idea = { name: '枫叶信笺', description: '用落叶描边，点缀红色邮戳' };
    expect((await campaign('alice', '/ideas', idea)).status).toBe(200);
    expect((await campaign('alice', '/ideas', idea)).status).toBe(409);
    const listing = (await campaign()).data.ideas;
    expect(listing).toEqual([expect.objectContaining({ ...idea, mine: true, canRemove: true, votes: 0, voted: false })]);
    const { id } = listing[0];
    const pin = (targetId: string) => api('owner', '/recommend/pin', { targetType: 'vote', targetId });
    expect((await pin('regular')).status).toBe(200);
    expect((await pin(id)).status).toBe(404);
    expect((await campaign('alice', '/vote', { id, voted: true })).status).toBe(403);
    expect((await campaign('bob', '/remove', { id })).status).toBe(404);
    expect((await campaign('owner', '/remove', { id: 'regular' })).status).toBe(400);
    const vote = (voted: boolean) => campaign('bob', '/vote', { id, voted });
    expect((await vote(true)).status).toBe(200);
    expect((await vote(true)).status).toBe(200);
    expect((await campaign('bob')).data.ideas[0]).toEqual({ id, ...idea, mine: false, canRemove: false, votes: 1, voted: true });
    expect((await campaign()).data.ideas[0]).toMatchObject({ votes: 1, voted: false });
    expect((await vote(false)).status).toBe(200);
    expect((await campaign()).data.ideas[0].votes).toBe(0);
    expect((await vote(true)).status).toBe(200);
    expect((await campaign('owner', '/remove', { id })).status).toBe(200);
    expect((await vote(true)).status).toBe(404);
    expect(await db.select().from(voteRecords)).toHaveLength(0);
    expect(await db.select().from(votes)).toEqual([expect.objectContaining({ id: 'regular' })]);
  });

  it('respects moderation, account permissions and the three feature switches', async () => {
    const { db, campaign, configure, setCount } = await setup();
    await setCount(15);
    await db.insert(forbiddenWords).values({ id: 'block', word: '拦截测试', action: 'block' });
    const idea = { name: '流光映月', description: '月光勾勒剪影' };
    expect((await campaign('alice', '/ideas', { ...idea, name: '拦截测试' })).status).toBe(400);
    expect((await campaign('alice', '/title', { title: '拦截测试' })).status).toBe(400);
    await db.update(users).set({ permissions: PERM.ENTER_SITE }).where(eq(users.id, 'bob'));
    expect((await campaign('bob', '/ideas', idea)).status).toBe(403);
    expect((await campaign('alice', '/ideas', idea)).status).toBe(200);
    const id = (await campaign()).data.ideas[0].id;
    expect((await campaign('bob', '/vote', { id, voted: true })).status).toBe(403);
    expect((await configure({ levels: false, polls: false })).status).toBe(200);
    expect((await campaign()).data).toMatchObject({ levelsEnabled: false, pollsEnabled: false, ideas: [] });
    expect((await campaign('alice', '/ideas', idea)).status).toBe(404);
    expect((await campaign('alice', '/frame', { action: 'claim', frame: 'tide' })).status).toBe(404);
    expect((await campaign('alice', '/title', { title: '可爱猫猫' })).status).toBe(404);
    expect((await configure({ levels: true, polls: true })).status).toBe(200);
    expect((await campaign('alice', '/remove', { id })).status).toBe(200);
    expect((await configure({ invites: false })).status).toBe(200);
    expect((await campaign()).status).toBe(404);
  });
});
