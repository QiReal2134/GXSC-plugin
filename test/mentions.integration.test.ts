import { expect, it } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb } from '@server/db/client';
import { saveSiteConfig } from '@server/db/queries/config';
import { sessions, users } from '@server/db/schema';
import { hashSessionToken } from '@server/middleware/auth';

it('only resolves unique, visible nicknames for signed-in readers', async () => {
  const handle = await createPgliteDb({ applySchema: true });
  try {
    const { db } = handle;
    const origin = 'https://forum.example.test';
    const app = createApp({ db, env: { NODE_ENV: 'test', SITE_ORIGIN: origin } });
    await saveSiteConfig(db, { loginWall: 'none' });
    await db.insert(users).values(['小满', '同学', '同学', '已封禁'].map((name, i) => ({
      name, id: 'student' + i, username: 'private' + i, passwordHash: '-', isBanned: i === 3,
    })));
    await db.insert(sessions).values({
      id: 'test', userId: 'student1', tokenHash: hashSessionToken('test_reader_mention'),
      expiresAt: new Date(Date.now() + 60_000),
    });
    const check = async (name: string, login = true) => {
      const res = await app.request(origin + '/api/gxsc/mention', {
        method: 'POST', body: JSON.stringify({ name }),
        headers: { Origin: origin, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin',
          ...(login && { Cookie: 'cardien_session=test_reader_mention' }) },
      });
      return { status: res.status, data: (await res.json()).data };
    };
    expect((await check('小满', false)).status).toBe(401);
    expect((await check('小满')).data).toEqual({ userId: 'student0', ambiguous: false });
    expect((await check('同学')).data).toEqual({ userId: null, ambiguous: true });
    for (const name of ['已封禁', 'private0', 'student0', '小']) {
      expect((await check(name)).data).toEqual({ userId: null, ambiguous: false });
    }
  } finally { await handle.close(); }
});
