import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { MemoryKvStore } from '@server/services/cache-kv';
import { MemoryStorageService } from '@server/services/storage-r2';

const ORIGIN = 'https://wall.school.test';
const SETUP_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';

function extractSessionCookie(res: Response): string {
  const match = /cardien_session=([^;]+)/.exec(res.headers.get('set-cookie') || '');
  if (!match) throw new Error('Missing session cookie');
  return `cardien_session=${match[1]}`;
}

describe('GET /api/checkin/status & POST /api/checkin', () => {
  const handles: PgliteDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.close().catch(() => {});
    }
  });

  it('requires authentication and reflects pre/post check-in status accurately', async () => {
    const dbHandle = await createPgliteDb({ applySchema: true });
    handles.push(dbHandle);
    const kv = new MemoryKvStore();
    const storage = new MemoryStorageService();
    const nowMs = Date.UTC(2026, 5, 15, 2, 0, 0);

    const app = createApp({
      db: dbHandle.db,
      kv,
      storage,
      now: () => nowMs,
      env: {
        NODE_ENV: 'production',
        SETUP_TOKEN,
        SITE_ORIGIN: ORIGIN,
        IP_RATE_LIMIT: 500,
      },
    });

    async function json(
      path: string,
      opts: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {},
    ) {
      const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
      const headers: Record<string, string> = { 'EO-Connecting-IP': '203.0.113.88' };
      if (method !== 'GET') {
        headers.Origin = ORIGIN;
        headers['Sec-Fetch-Site'] = 'same-origin';
        headers['Content-Type'] = 'application/json';
      }
      if (opts.cookie) headers.Cookie = opts.cookie;
      Object.assign(headers, opts.headers ?? {});
      const res = await app.request(`${ORIGIN}${path}`, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      return { status: res.status, res, body: (await res.json()) as { success: boolean; data?: Record<string, unknown> } };
    }

    // Plugin disabled before setup
    const beforeSetup = await json('/api/checkin/status');
    expect(beforeSetup.status).toBe(404);

    // Setup admin
    const init = await json('/api/setup/initialize', {
      method: 'POST',
      headers: { 'x-setup-token': SETUP_TOKEN },
      body: {
        preset: 'legacy',
        adminUsername: 'checkin_user',
        adminNickname: '签到同学',
        adminPassword: 'CheckinPass123!',
      },
    });
    expect(init.status).toBe(200);

    // Unauthenticated rejected
    const unauth = await json('/api/checkin/status');
    expect(unauth.status).toBe(401);

    const login = await json('/api/auth/login', {
      method: 'POST',
      body: { account: 'checkin_user', password: 'CheckinPass123!' },
    });
    expect(login.status).toBe(200);
    const cookie = extractSessionCookie(login.res);

    // Before check-in
    const before = await json('/api/checkin/status', { cookie });
    expect(before.status).toBe(200);
    expect(before.body.data?.checkedInToday).toBe(false);
    expect(before.body.data?.streak).toBe(0);
    expect(before.body.data?.todayRecord).toBeNull();
    expect(typeof before.body.data?.nextRewardExp).toBe('number');
    expect(before.body.data).toHaveProperty('dailyQuote');

    // Perform check-in
    const checkin = await json('/api/checkin', { method: 'POST', cookie, body: {} });
    expect(checkin.status).toBe(200);
    expect(checkin.body.data?.checkedInToday).toBe(true);
    expect(checkin.body.data?.streak).toBe(1);

    // After check-in
    const after = await json('/api/checkin/status', { cookie });
    expect(after.status).toBe(200);
    expect(after.body.data?.checkedInToday).toBe(true);
    expect(after.body.data?.streak).toBe(1);
    expect(after.body.data?.todayRecord).not.toBeNull();
    expect(Array.isArray(after.body.data?.recent)).toBe(true);
    expect((after.body.data?.recent as unknown[]).length).toBe(1);
  });
});
