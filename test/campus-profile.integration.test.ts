import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb } from '@server/db/client';
import { saveSiteConfig } from '@server/db/queries/config';
import { blockMembers, blocks, bookmarks, posts, postTags, postVisibilityAllow, sessions, tags, users } from '@server/db/schema';
import { hashSessionToken } from '@server/middleware/auth';
import { MemoryKvStore } from '@server/services/cache-kv';

const origin = 'https://forum.example.test';
const empty = { grade: '', cohort: '', department: '', motto: '' };

it('keeps campus cards private and respects post, reply, board and bookmark visibility', async () => {
  const handle = await createPgliteDb({ applySchema: true });
  const pending: Promise<unknown>[] = [];
  try {
    const { db } = handle;
    const kv = new MemoryKvStore();
    const app = createApp({
      db, kv, waitUntil: task => pending.push(task),
      env: { NODE_ENV: 'test', SITE_ORIGIN: origin },
    });
    await saveSiteConfig(db, { plugins: { levels: true }, loginWall: 'none' }, true, kv);
    for (const id of ['owner', 'peer']) {
      await db.insert(users).values({ id, username: id, name: id, passwordHash: '-' });
      await db.insert(sessions).values({
        id, userId: id, tokenHash: hashSessionToken('campus_session_' + id), expiresAt: new Date(Date.now() + 86_400_000),
      });
    }
    const request = async (actor: string, body?: unknown, query = '') => {
      const response = await app.request(origin + '/api/gxsc/campus-profile' + query, {
        method: body ? 'POST' : 'GET',
        headers: {
          Origin: origin, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin',
          ...(actor && { Cookie: 'cardien_session=campus_session_' + actor }),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, result: await response.json() };
    };

    expect((await request('')).status).toBe(401);
    expect((await request('', empty)).status).toBe(401);
    expect((await request('peer', { ...empty, userId: 'owner' })).status).toBe(400);
    expect((await request('owner', { ...empty, motto: '字'.repeat(81) })).status).toBe(400);
    const card = { grade: '初二', cohort: '2028 届', department: '学部', motto: '怀抱理想' };
    const saved = await request('owner', { ...card, motto: '  怀抱理想  ' });
    expect(saved.result.data).toEqual({ card });
    expect((await request('peer', undefined, '?userId=owner')).result.data.card).toEqual(empty);

    await db.insert(blocks).values({ id: 'board', slug: 'hidden', name: '失物招领', isPrivate: true });
    await db.insert(posts).values([
      { id: 'found', content: '捡到一支笔', authorId: 'owner' },
      { id: 'lost', content: '丢了课本', authorId: 'peer' },
      { id: 'gone', content: '已删除', authorId: 'peer', isDeleted: true },
      { id: 'selected', content: '限定', authorId: 'peer', visibility: 'selected' },
      { id: 'private', content: '私有', authorId: 'peer', blockId: 'board' },
    ]);
    await db.insert(posts).values([
      { id: 'reply', parentId: 'lost', authorId: 'owner', content: '在教室' },
      { id: 'anonymous', parentId: 'lost', authorId: 'owner', isAnonymous: true, content: '匿名回复' },
      { id: 'hidden', parentId: 'private', authorId: 'owner', content: '不公开' },
    ]);
    await db.insert(tags).values({ id: 'lost-tag', name: '失物招领', slug: 'lost' });
    await db.insert(postTags).values(['found', 'lost'].map(postId => ({ postId, tagId: 'lost-tag' })));
    await db.insert(bookmarks).values(['lost', 'gone', 'selected', 'private'].map(postId => ({ postId, userId: 'owner' })));
    expect((await request('owner')).result.data).toEqual({ card, saved: 1, lost: 2 });

    await db.insert(posts).values([
      { id: 'thread', parentId: 'lost', authorId: 'peer', content: '有线索吗' },
      { id: 'nested', parentId: 'lost', authorId: 'owner', content: '在三楼', replyToId: 'thread' },
    ]);
    expect((await request('owner')).result.data.lost).toBe(3);
    await db.update(posts).set({ isDeleted: true }).where(eq(posts.id, 'thread'));
    expect((await request('owner')).result.data.lost).toBe(2);

    await db.insert(blockMembers).values({ userId: 'owner', blockId: 'board' });
    await db.insert(postVisibilityAllow).values({ userId: 'owner', postId: 'selected' });
    expect((await request('owner')).result.data).toEqual({ card, saved: 3, lost: 2 });
    expect((await request('owner', empty)).status).toBe(200);
    expect((await request('owner')).result.data.card).toEqual(empty);

    await saveSiteConfig(db, { plugins: { levels: false } }, true, kv);
    expect((await request('owner')).status).toBe(404);
    expect((await request('owner', card)).status).toBe(404);
  } finally {
    await Promise.all(pending);
    await handle.close();
  }
});
