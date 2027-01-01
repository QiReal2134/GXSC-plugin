import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { posts, users, votes } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { MemoryStorageService } from '@server/services/storage-r2';
import { POST_EXP_REWARD, COMMENT_EXP_REWARD } from '@shared/levels';
import type { PluginFlags } from '@shared/plugins';

const origin = 'https://content.test';
const setupToken = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';
const block = 'content-tests';

describe('内容插件：停用、普通帖子与数据恢复', () => {
  let handle: PgliteDbHandle;
  let app: ReturnType<typeof createApp>;
  let cookie = '';
  let owner: string;

  function request(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
    return app.request(origin + path, {
      method,
      headers: {
        Cookie: cookie, Origin: origin, 'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json', 'EO-Connecting-IP': '203.0.113.42',
        ...(path === '/api/setup/initialize' ? { 'x-setup-token': setupToken } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function read(path: string, body?: unknown, method?: string) {
    const res = await request(path, body, method);
    const json = await res.json();
    expect(res.status, JSON.stringify(json)).toBe(200);
    return json.data ?? json; // bootstrap does not use the API envelope
  }

  async function flags(plugins: Partial<PluginFlags>) {
    await read('/api/admin/config', { plugins }, 'PUT');
  }

  function writePost(title: string, extra = {}) {
    return read('/api/post', { title, block, content: title + '正文', ...extra });
  }

  async function exp() {
    const [u] = await handle.db.select({ exp: users.exp }).from(users).where(eq(users.id, owner));
    return u!.exp;
  }

  beforeAll(async () => {
    handle = await createPgliteDb({ applySchema: true });
    app = createApp({
      db: handle.db, kv: new MemoryKvStore(), storage: new MemoryStorageService(),
      smsSender: { send: async () => ({}) },
      env: { NODE_ENV: 'production', SETUP_TOKEN: setupToken, SITE_ORIGIN: origin, IP_RATE_LIMIT: 500 },
    });
    await read('/api/setup/initialize', { adminUsername: 'owner01', adminPassword: 'OwnerPass123!' });
    const login = await request('/api/auth/login', { account: 'owner01', password: 'OwnerPass123!' });
    expect(login.status).toBe(200);
    cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    owner = (await handle.db.select({ id: users.id }).from(users))[0]!.id;
    await read('/api/admin/config', { moderationMode: 'normal' }, 'PUT');
    await read('/api/admin/blocks', { slug: block, name: '讨论', isAnonymous: false, isPrivate: false });
  });

  afterAll(async () => { await handle?.close(); });

  it('隐藏投票和已选项但保留正文、已投票与独立置顶；混合写接口不能绕过开关', async () => {
    const title = '食堂菜品选择';
    const { id } = await writePost(title, { pollOptions: ['茄子', '豆角'] });
    await read('/api/vote/cast', { postId: id, optionIndex: 1 });
    await read('/api/post/pin', { id });
    const vote = { targetType: 'vote', targetId: 'vote_lunch' };
    await handle.db.insert(votes).values({
      id: vote.targetId, authorId: owner, title: '独立投票', optionsJson: ['甲', '乙'],
    });
    await read('/api/recommend/pin', vote);
    const [original] = await handle.db.select({ poll: posts.pollJson }).from(posts).where(eq(posts.id, id));
    expect(original.poll?.totalVotes).toBe(1);

    await flags({ polls: false });
    const hidden = { id, poll: null, hasVoted: false, votedIndex: null };
    const detail = await read('/api/post?id=' + id);
    expect(detail.post).toMatchObject({ ...hidden, content: title + '正文' });
    expect(detail.votedIndices).toEqual([]);
    for (const items of [
      (await read('/api/post')).items,
      (await read('/api/search?q=' + encodeURIComponent(title))).items,
      (await read('/api/user/profile?id=' + owner)).recentPosts,
      (await read('/api/recommend?includePinned=0')).items,
      (await read('/api/recommend')).pinned,
      (await read('/api/bootstrap')).pinned,
    ]) {
      expect(items).toContainEqual(expect.objectContaining(hidden));
      expect(items).not.toContainEqual(expect.objectContaining({ type: 'vote' }));
    }
    expect((await request('/api/post', { block, title: '新调查', content: '请投票', pollOptions: ['甲', '乙'] })).status).toBe(404);
    expect((await request('/api/vote/cast', { postId: id, optionIndex: 0 })).status).toBe(404);
    expect((await request('/api/recommend/pin', vote)).status).toBe(404);
    expect((await request('/api/recommend/pin', vote, 'DELETE')).status).toBe(404);
    expect((await read('/api/search?q=' + encodeURIComponent('新调查'))).total).toBe(0);
    expect((await writePost('普通交流帖')).post.poll).toBeNull();
    const [stillStored] = await handle.db.select({ poll: posts.pollJson }).from(posts).where(eq(posts.id, id));
    expect(stillStored).toEqual(original);

    await flags({ polls: true });
    expect(await read('/api/post?id=' + id)).toMatchObject({
      hasVoted: true, votedIndices: [1], post: { poll: { totalVotes: 1 } },
    });
    expect((await read('/api/bootstrap')).pinned).toContainEqual(expect.objectContaining(vote));
    expect((await request('/api/vote/cast', { postId: id, optionIndex: 0 })).status).toBe(409);
  });

  it('推荐关闭后仍可按时间浏览、搜索和管理帖子置顶', async () => {
    await flags({ recommend: false });
    expect((await request('/api/recommend?includePinned=0')).status).toBe(404);
    const { id } = await writePost('图书馆开放时间');
    expect((await read('/api/post?sort=latest')).items).toContainEqual(expect.objectContaining({ id }));
    expect((await read('/api/search?q=' + encodeURIComponent('图书馆'))).items).toContainEqual(expect.objectContaining({ id }));
    await read('/api/post/pin', { id });
    expect((await read('/api/bootstrap')).pinned).toContainEqual(expect.objectContaining({ id }));
    await read('/api/recommend/pin', { targetType: 'post', targetId: id }, 'DELETE');
    expect((await read('/api/post?id=' + id)).post.isPinned).toBe(false);
    await flags({ recommend: true });
    expect((await read('/api/recommend')).items).toContainEqual(expect.objectContaining({ id }));
  });

  it('等级关闭期间发表和回复不加分；重启后恢复奖励且不会扣回未发的分', async () => {
    const initial = await exp();
    await flags({ levels: false });
    const { id, expAwarded } = await writePost('经验暂停期间');
    expect(expAwarded).toBe(0);
    await read('/api/post/comments', { postId: id, content: '正常回复第一条' });
    expect((await read('/api/post?id=' + id)).post.commentCount).toBe(1);
    expect(await exp()).toBe(initial);
    await flags({ levels: true });
    expect((await writePost('经验恢复期间')).expAwarded).toBe(POST_EXP_REWARD);
    await read('/api/post/comments', { postId: id, content: '正常回复第二条' });
    await read('/api/post', { id }, 'DELETE');
    expect(await exp()).toBe(initial + POST_EXP_REWARD + COMMENT_EXP_REWARD);
  });

  it('PLG-BE-6: 推荐流归一化 legacy poll 并返回 v2.25 专栏字段与 tags', async () => {
    const created = await writePost('推荐流元数据契约验证', {
      slug: 'recommend-meta-check',
      seriesName: '工程实践',
      tocEnabled: false,
      customSeo: { metaTitle: 'SEO 标题', metaDescription: 'SEO 描述' },
      tags: ['TypeScript', '后端'],
    });
    const postId = created.id as string;
    // Write a legacy raw pollJson shape (options as strings) directly to test normalizePollObject
    await handle.db
      .update(posts)
      .set({ pollJson: { question: '旧版投票', options: ['方案A', '方案B'] } as unknown as typeof posts.$inferInsert.pollJson })
      .where(eq(posts.id, postId));

    const rec = await read('/api/recommend?includePinned=0');
    const found = (rec.items as Array<Record<string, unknown>>).find((it) => it.id === postId);
    expect(found).toBeDefined();
    expect(found).toMatchObject({
      slug: 'recommend-meta-check',
      seriesName: '工程实践',
      tocEnabled: false,
      customSeo: { metaTitle: 'SEO 标题', metaDescription: 'SEO 描述' },
      scheduledAt: null,
      poll: {
        question: '旧版投票',
        totalVotes: 0,
        options: [
          { index: 0, label: '方案A', text: '方案A', votes: 0, count: 0 },
          { index: 1, label: '方案B', text: '方案B', votes: 0, count: 0 },
        ],
      },
    });
    expect((found!.tags as Array<{ name: string }>).map((t) => t.name).sort()).toEqual(['TypeScript', '后端']);
  });
});
