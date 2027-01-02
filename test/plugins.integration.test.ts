import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { normalizeConfig, SITE_CONFIG_KEY } from '@server/db/queries/config';
import { siteConfig, users } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { hashPassword } from '@server/services/password';
import { MemoryStorageService } from '@server/services/storage-r2';
import { DEFAULT_SITE_CONFIG, ERROR_CODES, type SiteConfig } from '@shared/constants';
import { ALL_PERMISSIONS } from '@shared/permissions';
import {
  GAME_INSTALLED,
  FORUM_PLUGINS,
  LEGACY_PLUGINS,
  isPluginEnabled,
  matchPluginForApiPath,
  normalizePluginFlags,
} from '@shared/plugins';

const ORIGIN = 'https://forum.example.test';
const SETUP_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';

interface Envelope<T = Record<string, unknown>> {
  success: boolean;
  data?: T;
  error?: { code: string; message: string };
}

function extractSessionCookie(res: Response): string {
  const match = /cardien_session=([^;]+)/.exec(res.headers.get('set-cookie') || '');
  if (!match) throw new Error('Missing cardien_session cookie');
  return `cardien_session=${match[1]}`;
}

async function createHarness() {
  const dbHandle: PgliteDbHandle = await createPgliteDb({ applySchema: true });
  let clockMs = Date.UTC(2026, 6, 1, 4, 0, 0);
  const kv = new MemoryKvStore({ now: () => clockMs });
  const storage = new MemoryStorageService();

  const app = createApp({
    db: dbHandle.db,
    kv,
    storage,
    smsSender: { send: async () => ({}) },
    now: () => clockMs,
    env: {
      NODE_ENV: 'production',
      SETUP_TOKEN,
      SITE_ORIGIN: ORIGIN,
      IP_RATE_LIMIT: 500,
    },
  });

  async function req(
    path: string,
    opts: {
      method?: string;
      body?: unknown;
      cookie?: string;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
    const headers: Record<string, string> = { 'EO-Connecting-IP': '203.0.113.55' };
    if (method !== 'GET' && method !== 'HEAD') {
      headers.Origin = ORIGIN;
      headers['Sec-Fetch-Site'] = 'same-origin';
      headers['Content-Type'] = 'application/json';
    }
    if (opts.cookie) headers.Cookie = opts.cookie;
    Object.assign(headers, opts.headers ?? {});
    return app.request(`${ORIGIN}${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  }

  async function json<T = Record<string, unknown>>(
    path: string,
    opts?: Parameters<typeof req>[1],
  ): Promise<{ status: number; res: Response; body: Envelope<T> }> {
    const res = await req(path, opts);
    return { status: res.status, res, body: (await res.json()) as Envelope<T> };
  }

  async function initSite(extraBody: Record<string, unknown> = {}) {
    const initRes = await json<{ initialized: boolean; config: SiteConfig }>('/api/setup/initialize', {
      method: 'POST',
      headers: { 'x-setup-token': SETUP_TOKEN },
      body: {
        adminUsername: 'owner01',
        adminPassword: 'OwnerPass123!',
        ...extraBody,
      },
    });
    expect(initRes.status).toBe(200);
    const loginRes = await json('/api/auth/login', {
      method: 'POST',
      body: { account: 'owner01', password: 'OwnerPass123!' },
    });
    expect(loginRes.status).toBe(200);
    return {
      initConfig: initRes.body.data!.config,
      adminCookie: extractSessionCookie(loginRes.res),
    };
  }

  return {
    dbHandle,
    kv,
    app,
    req,
    json,
    initSite,
    close: () => dbHandle.close(),
  };
}

describe('Plugin registry, config normalization & server endpoint gating', () => {
  const handles: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.close().catch(() => {});
    }
  });

  it('normalizes legacy, forum, partial and malformed configs robustly', () => {
    expect(matchPluginForApiPath('/api/game/leaderboard')).toBe(GAME_INSTALLED ? 'game' : null);
    expect(matchPluginForApiPath('/api/game/')).toBe(GAME_INSTALLED ? 'game' : null);
    expect(matchPluginForApiPath('/api//toys/quiz')).toBe('toys');
    expect(matchPluginForApiPath('/api/chat/rooms')).toBe('chat');
    expect(matchPluginForApiPath('/api/checkin')).toBe('checkin');
    expect(matchPluginForApiPath('/api/checkin/status')).toBe('checkin');
    expect(matchPluginForApiPath('/api/admin/titles/user')).toBe('levels');
    expect(matchPluginForApiPath('/api/auth/invites')).toBe('invites');
    expect(matchPluginForApiPath('/api/vote/cast')).toBe('polls');
    expect(matchPluginForApiPath('/api/recommend/')).toBe('recommend');
    expect(matchPluginForApiPath('/api/recommend/pin')).toBeNull();
    expect(matchPluginForApiPath('/api/post/pin')).toBeNull();
    expect(matchPluginForApiPath('/api/messages/unread')).toBeNull();
    expect(matchPluginForApiPath('/api/chatting')).toBeNull();
    expect(matchPluginForApiPath('/api/bootstrap')).toBeNull();

    // Missing plugins field -> legacy all-on
    expect(normalizePluginFlags(undefined)).toEqual(LEGACY_PLUGINS);
    expect(isPluginEnabled({}, 'game')).toBe(GAME_INSTALLED);
    expect(isPluginEnabled({}, 'checkin')).toBe(true);

    // Missing optional modules remain off; previously core features default on.
    expect(normalizePluginFlags({ chat: true })).toEqual({
      ...FORUM_PLUGINS,
      game: false,
      toys: false,
      chat: true,
      checkin: false,
    });
    expect(isPluginEnabled({ plugins: { chat: true } }, 'chat')).toBe(true);
    expect(isPluginEnabled({ plugins: { chat: true } }, 'game')).toBe(false);
    const oldFlags = { game: true, toys: false, chat: false, checkin: true };
    for (const id of ['levels', 'invites', 'polls', 'recommend'] as const) {
      expect(normalizePluginFlags(oldFlags)[id]).toBe(true);
      expect(isPluginEnabled({ plugins: oldFlags }, id)).toBe(true);
      expect(normalizePluginFlags({ ...oldFlags, [id]: false })[id]).toBe(false);
      expect(isPluginEnabled({ plugins: { ...oldFlags, [id]: false } }, id)).toBe(false);
      expect(normalizePluginFlags({ ...oldFlags, [id]: 'true' })[id]).toBe(false);
    }

    // Malformed non-boolean values -> false
    expect(
      normalizePluginFlags({ game: 'true', toys: 1, chat: null, checkin: true }),
    ).toEqual({ ...FORUM_PLUGINS, game: false, toys: false, chat: false, checkin: true });

    // DEFAULT_SITE_CONFIG normalizes to clean forum defaults
    const forumCfg = normalizeConfig(DEFAULT_SITE_CONFIG);
    expect(forumCfg.siteName).toBe('Cardien');
    expect(forumCfg.siteIntro).toBe(DEFAULT_SITE_CONFIG.siteIntro);
    expect(forumCfg.loginWall).toBe('none');
    expect(forumCfg.allowAnonymous).toBe(false);
    expect(forumCfg.posterEnabled).toBe(false);
    expect(forumCfg.posterSlides).toEqual([]);
    expect(forumCfg.registrationMode).toBe('account');
    expect(forumCfg.plugins).toEqual(FORUM_PLUGINS);

    // Empty legacy row preserves legacy defaults
    const legacyCfg = normalizeConfig({});
    expect(legacyCfg.registrationMode).toBe('sms');
    expect(legacyCfg.plugins).toEqual(LEGACY_PLUGINS);
    expect(legacyCfg.allowAnonymous).toBe(true);
    expect(legacyCfg.posterEnabled).toBe(true);
    expect(legacyCfg.posterSlides).toEqual([{ url: '/poster-default.png', link: '' }]);
    expect(legacyCfg.loginWall).toBe('hard');
  });

  it('defaults new setup to forum preset, exposes plugin flags in bootstrap/config, and gates disabled endpoints with 404', async () => {
    const h = await createHarness();
    handles.push(h);

    // Rejects invalid preset
    const badPreset = await h.json('/api/setup/initialize', {
      method: 'POST',
      headers: { 'x-setup-token': SETUP_TOKEN },
      body: {
        adminUsername: 'owner01',
        adminPassword: 'OwnerPass123!',
        preset: 'invalid_preset',
      },
    });
    expect(badPreset.status).toBe(400);
    expect(badPreset.body.error?.code).toBe(ERROR_CODES.VALIDATION_ERROR);

    // Default forum preset
    const { initConfig, adminCookie } = await h.initSite();
    expect(initConfig.siteName).toBe('Cardien');
    expect(initConfig.siteIntro).toBe(DEFAULT_SITE_CONFIG.siteIntro);
    expect(initConfig.loginWall).toBe('none');
    expect(initConfig.allowAnonymous).toBe(false);
    expect(initConfig.posterEnabled).toBe(false);
    expect(initConfig.posterSlides).toEqual([]);
    expect(initConfig.registrationMode).toBe('account');
    expect(initConfig.plugins).toEqual(FORUM_PLUGINS);

    // Public /api/bootstrap and /api/config expose all plugin flags & registrationMode
    const bootRes = await h.req('/api/bootstrap');
    expect(bootRes.status).toBe(200);
    const boot = (await bootRes.json()) as { config: SiteConfig };
    expect(boot.config.plugins).toEqual(FORUM_PLUGINS);
    expect(boot.config.registrationMode).toBe('account');

    const cfgRes = await h.json<SiteConfig>('/api/config');
    expect(cfgRes.status).toBe(200);
    expect(cfgRes.body.data?.plugins).toEqual(FORUM_PLUGINS);
    expect(cfgRes.body.data?.registrationMode).toBe('account');

    // All 4 plugin modules (including subpaths & aliases) return 404 when disabled
    const disabledChecks: Array<{ path: string; method?: string; body?: unknown }> = [
      { path: '/api/game/leaderboard' },
      { path: '/api/game/lobby' },
      { path: '/api/game/progress' },
      { path: '/api/game/progress', method: 'POST', body: { completed: [0], keys: [], totalDeaths: 1, playSeconds: 10 } },
      { path: '/api/game/match/stream' },
      { path: '/api/game/match/queue', method: 'POST', body: {} },
      { path: '/api/game/match/room', method: 'POST', body: {} },
      { path: '/api/game/' },
      { path: '/api/toys/christmas?code=example' },
      { path: '/api/toys/christmas/mine' },
      { path: '/api/toys/christmas/decor', method: 'POST', body: {} },
      { path: '/api/toys/christmas', method: 'POST', body: {} },
      { path: '/api/toys/christmas/wish', method: 'POST', body: {} },
      { path: '/api/toys/quizzes' },
      { path: '/api/toys/amas' },
      { path: '/api/toys/transfer?code=123456' },
      { path: '/api/toys/transfer', method: 'POST', body: { textContent: 'hello', ttlMinutes: 10 } },
      { path: '/api/toys/' },
      { path: '/api/chat/rooms' },
      { path: '/api/chat/messages' },
      { path: '/api/chat/messages', method: 'POST', body: { content: 'hi' } },
      { path: '/api/chat/messages?id=chat_1', method: 'DELETE' },
      { path: '/api/chat/' },
      { path: '/api/checkin/status' },
      { path: '/api/checkin', method: 'POST', body: {} },
      { path: '/api/checkin/' },
    ];

    for (const check of disabledChecks) {
      const res = await h.json(check.path, {
        method: check.method,
        body: check.body,
        cookie: adminCookie,
      });
      expect(res.status, `${check.method ?? 'GET'} ${check.path}`).toBe(404);
      expect(res.body.error?.code).toBe(ERROR_CODES.NOT_FOUND);
    }

    // Core non-plugin endpoints remain accessible
    expect((await h.json('/api/health')).status).toBe(200);
    expect((await h.json('/api/messages/unread', { cookie: adminCookie })).status).toBe(200);
    expect((await h.json('/api/admin/overview', { cookie: adminCookie })).status).toBe(200);
  });

  it('supports partial admin updates, validates input, invalidates cache, and preserves data across disable/re-enable', async () => {
    const h = await createHarness();
    handles.push(h);
    const { adminCookie } = await h.initSite();

    // Validation errors on bad plugin / registrationMode payloads
    const badKey = await h.json('/api/admin/config', {
      method: 'PUT',
      cookie: adminCookie,
      body: { plugins: { unknown_module: true } },
    });
    expect(badKey.status).toBe(400);
    expect(badKey.body.error?.code).toBe(ERROR_CODES.VALIDATION_ERROR);

    const badType = await h.json('/api/admin/config', {
      method: 'PUT',
      cookie: adminCookie,
      body: { plugins: { game: 'yes' } },
    });
    expect(badType.status).toBe(400);

    const badRegMode = await h.json('/api/admin/config', {
      method: 'PUT',
      cookie: adminCookie,
      body: { registrationMode: 'invalid_reg_mode' },
    });
    expect(badRegMode.status).toBe(400);

    // Populate cache while disabled
    expect((await h.json('/api/chat/rooms', { cookie: adminCookie })).status).toBe(404);

    // Partial update via PUT enables only chat
    const enableChat = await h.json<{ config: SiteConfig }>('/api/admin/config', {
      method: 'PUT',
      cookie: adminCookie,
      body: { plugins: { chat: true } },
    });
    expect(enableChat.status).toBe(200);
    expect(enableChat.body.data?.config.plugins).toEqual({
      ...FORUM_PLUGINS,
      game: false,
      toys: false,
      chat: true,
      checkin: false,
    });

    // Immediate cache invalidation: chat now works while others stay 404
    expect((await h.json('/api/chat/rooms', { cookie: adminCookie })).status).toBe(200);
    expect((await h.json('/api/checkin/status', { cookie: adminCookie })).status).toBe(404);
    expect((await h.json('/api/game/lobby', { cookie: adminCookie })).status).toBe(404);
    expect((await h.json('/api/toys/quizzes', { cookie: adminCookie })).status).toBe(404);

    // Partial update via POST alias enables checkin without clobbering chat
    const enableCheckin = await h.json<{ config: SiteConfig }>('/api/admin/config', {
      method: 'POST',
      cookie: adminCookie,
      body: { plugins: { checkin: true } },
    });
    expect(enableCheckin.status).toBe(200);
    expect(enableCheckin.body.data?.config.plugins).toEqual({
      ...FORUM_PLUGINS,
      game: false,
      toys: false,
      chat: true,
      checkin: true,
    });

    // Unrelated partial update preserves plugins & updates registrationMode
    const updateSiteName = await h.json<{ config: SiteConfig }>('/api/admin/config', {
      method: 'PUT',
      cookie: adminCookie,
      body: { siteName: 'Cardien Community', registrationMode: 'sms' },
    });
    expect(updateSiteName.status).toBe(200);
    expect(updateSiteName.body.data?.config.siteName).toBe('Cardien Community');
    expect(updateSiteName.body.data?.config.registrationMode).toBe('sms');
    expect(updateSiteName.body.data?.config.plugins).toEqual({
      ...FORUM_PLUGINS,
      game: false,
      toys: false,
      chat: true,
      checkin: true,
    });

    // Enable game and toys too so we can create data across all 4 plugins
    const enableAll = await h.json<{ config: SiteConfig }>('/api/admin/config', {
      method: 'PUT',
      cookie: adminCookie,
      body: { plugins: { ...(GAME_INSTALLED ? { game: true } : {}), toys: true } },
    });
    expect(enableAll.status).toBe(200);
    expect(enableAll.body.data?.config.plugins).toEqual(LEGACY_PLUGINS);

    // 1) Create chat data
    const chatSend = await h.json<{ message: { id: string; content: string } }>('/api/chat/messages', {
      method: 'POST',
      cookie: adminCookie,
      body: { content: 'keep this chat message' },
    });
    expect(chatSend.status).toBe(200);
    const chatMsgId = chatSend.body.data!.message.id;

    // 2) Create checkin data
    const chkDo = await h.json<{ checkedInToday: boolean; streak: number }>('/api/checkin', {
      method: 'POST',
      cookie: adminCookie,
      body: {},
    });
    expect(chkDo.status).toBe(200);
    expect(chkDo.body.data?.checkedInToday).toBe(true);

    // 3) Create toys transfer data
    const toyCreate = await h.json<{ code: string }>('/api/toys/transfer', {
      method: 'POST',
      cookie: adminCookie,
      body: { textContent: 'preserved transfer payload', ttlMinutes: 60 },
    });
    expect(toyCreate.status).toBe(201);
    const transferCode = toyCreate.body.data!.code;

    // 4) Create game progress data
    const gameSync = await h.json<{ completed: number[] }>('/api/game/progress', {
      method: 'POST',
      cookie: adminCookie,
      body: { completed: [0, 1], keys: ['1-1-4'], totalDeaths: 3, playSeconds: 45 },
    });
    expect(gameSync.status).toBe(GAME_INSTALLED ? 200 : 404);
    if (GAME_INSTALLED) expect(gameSync.body.data?.completed).toEqual([0, 1]);

    // Disable all 4 plugins -> all return 404
    const disableAll = await h.json<{ config: SiteConfig }>('/api/admin/config', {
      method: 'PUT',
      cookie: adminCookie,
      body: { plugins: { ...(GAME_INSTALLED ? { game: false } : {}), toys: false, chat: false, checkin: false } },
    });
    expect(disableAll.status).toBe(200);
    expect(disableAll.body.data?.config.plugins).toEqual(FORUM_PLUGINS);

    expect((await h.json('/api/chat/messages', { cookie: adminCookie })).status).toBe(404);
    expect((await h.json('/api/checkin/status', { cookie: adminCookie })).status).toBe(404);
    expect((await h.json(`/api/toys/transfer?code=${transferCode}`, { cookie: adminCookie })).status).toBe(404);
    expect((await h.json('/api/game/progress', { cookie: adminCookie })).status).toBe(404);

    // Re-enable all 4 plugins -> all data still intact (no data deletion)
    const reenableAll = await h.json<{ config: SiteConfig }>('/api/admin/config', {
      method: 'PUT',
      cookie: adminCookie,
      body: { plugins: { ...(GAME_INSTALLED ? { game: true } : {}), toys: true, chat: true, checkin: true } },
    });
    expect(reenableAll.status).toBe(200);

    const chatAfter = await h.json<{ items: Array<{ id: string; content: string }> }>('/api/chat/messages', {
      cookie: adminCookie,
    });
    expect(chatAfter.status).toBe(200);
    expect(chatAfter.body.data?.items.some((m) => m.id === chatMsgId && m.content === 'keep this chat message')).toBe(true);

    const chkAfter = await h.json<{ checkedInToday: boolean; streak: number; totalCheckins: number }>(
      '/api/checkin/status',
      { cookie: adminCookie },
    );
    expect(chkAfter.status).toBe(200);
    expect(chkAfter.body.data?.checkedInToday).toBe(true);
    expect(chkAfter.body.data?.streak).toBe(1);
    expect(chkAfter.body.data?.totalCheckins).toBe(1);

    const toyAfter = await h.json<{ textContent: string }>(`/api/toys/transfer?code=${transferCode}`, {
      cookie: adminCookie,
    });
    expect(toyAfter.status).toBe(200);
    expect(toyAfter.body.data?.textContent).toBe('preserved transfer payload');

    const gameAfter = await h.json<{ completed: number[]; keys: string[]; totalDeaths: number }>(
      '/api/game/progress',
      { cookie: adminCookie },
    );
    expect(gameAfter.status).toBe(GAME_INSTALLED ? 200 : 404);
    if (!GAME_INSTALLED) return;
    expect(gameAfter.body.data?.completed).toEqual([0, 1]);
    expect(gameAfter.body.data?.keys).toEqual(['1-1-4']);
    expect(gameAfter.body.data?.totalDeaths).toBe(3);
  });

  it('supports optional legacy setup preset preserving old defaults', async () => {
    const h = await createHarness();
    handles.push(h);

    const { initConfig, adminCookie } = await h.initSite({ preset: 'legacy' });
    expect(initConfig.siteName).toBe('Cardien');
    expect(initConfig.plugins).toEqual(LEGACY_PLUGINS);
    expect(initConfig.registrationMode).toBe('sms');
    expect(initConfig.allowAnonymous).toBe(true);
    expect(initConfig.posterEnabled).toBe(true);
    expect(initConfig.posterSlides).toEqual([{ url: '/poster-default.png', link: '' }]);
    expect(initConfig.loginWall).toBe('none');

    // All 4 plugin modules work out of the box under legacy preset
    expect((await h.json('/api/game/lobby', { cookie: adminCookie })).status).toBe(GAME_INSTALLED ? 200 : 404);
    expect((await h.json('/api/toys/quizzes', { cookie: adminCookie })).status).toBe(200);
    expect((await h.json('/api/chat/rooms', { cookie: adminCookie })).status).toBe(200);
    expect((await h.json('/api/checkin/status', { cookie: adminCookie })).status).toBe(200);
  });

  it('preserves SMS registrationMode and all plugins ON for existing sites lacking new fields', async () => {
    const h = await createHarness();
    handles.push(h);

    // Simulate an existing pre-registry DB row lacking plugins & registrationMode
    await h.dbHandle.db.insert(siteConfig).values({
      key: SITE_CONFIG_KEY,
      initialized: true,
      value: {
        siteName: '老站点',
        siteIntro: '旧简介',
        siteTheme: 'light',
        loginWall: 'none',
        allowAnonymous: true,
        perPage: 20,
        posterEnabled: true,
        posterSlides: [{ url: '/poster-default.png', link: '' }],
        archiveDays: 365,
        moderationMode: 'strict_anon',
        nightGuardWindow: '23:00-07:00',
        chatRoomName: '公共聊天室',
      },
      updatedAt: new Date(),
    });

    const passwordHash = await hashPassword('LegacyAdmin123!');
    await h.dbHandle.db.insert(users).values({
      id: 'u_legacy_owner',
      username: 'legacy_owner',
      name: '站长',
      passwordHash,
      role: 'super_admin',
      permissions: ALL_PERMISSIONS,
    });

    const loginRes = await h.json('/api/auth/login', {
      method: 'POST',
      body: { account: 'legacy_owner', password: 'LegacyAdmin123!' },
    });
    expect(loginRes.status).toBe(200);
    const adminCookie = extractSessionCookie(loginRes.res);

    // Bootstrap & config report SMS + all plugins ON
    const bootRes = await h.req('/api/bootstrap', { cookie: adminCookie });
    expect(bootRes.status).toBe(200);
    const boot = (await bootRes.json()) as { config: SiteConfig };
    expect(boot.config.registrationMode).toBe('sms');
    expect(boot.config.plugins).toEqual(LEGACY_PLUGINS);

    // All 4 plugins are accessible
    expect((await h.json('/api/game/lobby', { cookie: adminCookie })).status).toBe(GAME_INSTALLED ? 200 : 404);
    expect((await h.json('/api/toys/quizzes', { cookie: adminCookie })).status).toBe(200);
    expect((await h.json('/api/chat/rooms', { cookie: adminCookie })).status).toBe(200);
    expect((await h.json('/api/checkin/status', { cookie: adminCookie })).status).toBe(200);

    // Partial update to unrelated field preserves SMS & all plugins ON
    const rename = await h.json<{ config: SiteConfig }>('/api/admin/config', {
      method: 'PUT',
      cookie: adminCookie,
      body: { siteName: '升级后站点' },
    });
    expect(rename.status).toBe(200);
    expect(rename.body.data?.config.registrationMode).toBe('sms');
    expect(rename.body.data?.config.plugins).toEqual(LEGACY_PLUGINS);

    // Partial plugin disable turns off only game while keeping others ON
    const disableGame = await h.json<{ config: SiteConfig }>('/api/admin/config', {
      method: 'PUT',
      cookie: adminCookie,
      body: { plugins: { game: false } },
    });
    expect(disableGame.status).toBe(GAME_INSTALLED ? 200 : 400);
    if (!GAME_INSTALLED) {
      expect((await h.json('/api/game/lobby', { cookie: adminCookie })).status).toBe(404);
      return;
    }
    expect(disableGame.body.data?.config.plugins).toEqual({
      ...LEGACY_PLUGINS,
      game: false,
      toys: true,
      chat: true,
      checkin: true,
    });
    expect((await h.json('/api/game/lobby', { cookie: adminCookie })).status).toBe(404);
    expect((await h.json('/api/toys/quizzes', { cookie: adminCookie })).status).toBe(200);
    expect((await h.json('/api/chat/rooms', { cookie: adminCookie })).status).toBe(200);
    expect((await h.json('/api/checkin/status', { cookie: adminCookie })).status).toBe(200);
  });
});
