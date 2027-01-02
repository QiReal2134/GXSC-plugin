import { expect, it } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb } from '@server/db/client';
import { SITE_CONFIG_KEY } from '@server/db/queries/config';
import { posts, siteConfig, users } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';

it.skipIf(!('postKind' in posts))('filters recommendations by format before selecting pins and cursor pages', async () => {
  const h = await createPgliteDb({ applySchema: true });
  const { db } = h;
  const origin = 'https://recommend.example.test';
  const app = createApp({ db, kv: new MemoryKvStore(), env: { NODE_ENV: 'test', SITE_ORIGIN: origin } });
  async function get(query: string) {
    const res = await app.request(origin + '/api/recommend?' + query);
    expect(res.status).toBe(200);
    return (await res.json()).data;
  }
  try {
    await db.insert(siteConfig).values({
      key: SITE_CONFIG_KEY, initialized: true, value: { loginWall: 'none', plugins: { recommend: true } },
    });
    await db.insert(users).values({ id: 'writer', name: '同学', username: 'writer', passwordHash: 'unused' });
    const base = { authorId: 'writer', content: '校园活动', title: '操场', postKind: 'moment' as const };
    const article = { ...base, postKind: 'article' as const };
    await db.insert(posts).values([
      { ...base, id: '1', isPinned: true, isAnonymous: true },
      { ...base, id: '2' },
      { ...article, id: '3', isPinned: true },
      { ...base, id: '4', visibility: 'private' },
      { ...base, id: '5', status: 'draft' },
    ]);
    const first = await get('postKind=moment&limit=1');
    expect(first).toMatchObject({
      pinned: [], items: [{ id: '1', postKind: 'moment', authorId: null }], hasMore: true,
    });
    const second = await get('postKind=moment&limit=1&cursor=' + encodeURIComponent(first.nextCursor));
    expect(second).toMatchObject({ items: [{ id: '2', postKind: 'moment' }], hasMore: false });
    expect(await get('postKind=article&includePinned=0')).toMatchObject({ items: [{ id: '3', postKind: 'article' }] });
    const mixed = await get('limit=10');
    expect(mixed.pinned).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: '1', postKind: 'moment' }),
      expect.objectContaining({ id: '3', postKind: 'article' }),
    ]));
  } finally { await h.close(); }
});
