import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { cleanupExpiredTransfers } from '../server';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { forbiddenWords, toyQuizAttempts, toyQuizzes, toyTransfers, users } from '@server/db/schema';
import { hashPassword } from '@server/services/password';
import { MemoryKvStore } from '@server/services/cache-kv';
import { MemoryStorageService } from '@server/services/storage-r2';
import { DEFAULT_USER_PERMISSIONS, PERM } from '@shared/permissions';

const ORIGIN = 'https://wall.school.test';
const SETUP_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';

interface Envelope<T = Record<string, unknown>> {
  success: boolean;
  data?: T;
  error?: { code: string; message: string };
}

function extractSessionCookie(res: Response): string {
  const match = /cardien_session=([^;]+)/.exec(res.headers.get('set-cookie') || '');
  if (!match) throw new Error('Missing session cookie');
  return `cardien_session=${match[1]}`;
}

async function createHarness() {
  const dbHandle: PgliteDbHandle = await createPgliteDb({ applySchema: true });
  let clockMs = Date.now();
  const kv = new MemoryKvStore({ now: () => clockMs });
  const app = createApp({
    db: dbHandle.db,
    kv,
    storage: new MemoryStorageService(),
    smsSender: {
      send: async () => ({}),
    },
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
    opts: { method?: string; body?: unknown; cookie?: string; ip?: string; headers?: Record<string, string> } = {}
  ): Promise<Response> {
    const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
    const headers: Record<string, string> = { 'EO-Connecting-IP': opts.ip ?? '203.0.113.20' };
    if (method !== 'GET') {
      headers.Origin = ORIGIN;
      headers['Sec-Fetch-Site'] = 'same-origin';
      if (!(opts.body instanceof FormData)) {
        headers['Content-Type'] = 'application/json';
      }
    }
    if (opts.cookie) headers.Cookie = opts.cookie;
    Object.assign(headers, opts.headers ?? {});
    return app.request(`${ORIGIN}${path}`, {
      method,
      headers,
      body:
        opts.body === undefined
          ? undefined
          : opts.body instanceof FormData
            ? opts.body
            : JSON.stringify(opts.body),
    });
  }

  async function initSite() {
    const res = await req('/api/setup/initialize', {
      body: {
        siteName: '三初校园墙',
        adminName: '站长',
        preset: 'legacy',
        adminUsername: 'admin01',
        adminPassword: 'Password123!',
        loginWall: 'none',
      },
      headers: { 'x-setup-token': SETUP_TOKEN },
    });
    expect(res.status).toBe(200);
    const loginRes = await req('/api/auth/login', {
      body: { account: 'admin01', password: 'Password123!' },
    });
    expect(loginRes.status).toBe(200);
    return extractSessionCookie(loginRes);
  }

  return {
    dbHandle,
    kv,
    req,
    initSite,
    setTime: (ms: number) => { clockMs = ms; },
    advanceMs: (ms: number) => {
      clockMs += ms;
    },
  };
}

describe('Toys Section Integration Suite (Quick Transfer / Quiz / Truth Challenge)', () => {
  let h: Awaited<ReturnType<typeof createHarness>>;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.dbHandle.close();
  });

  it('refunds the IP reservation if the account quota service fails', async () => {
    const cookie = await h.initSite();
    const origIncr = h.kv.incrWithTtl.bind(h.kv);
    const origPut = h.kv.put.bind(h.kv);
    let ipKey = '';
    const incrSpy = vi.spyOn(h.kv, 'incrWithTtl').mockImplementation(async (key, ttlSec, delta = 1) => {
      if (key.startsWith('toy_transfer_ip_bytes:')) ipKey = key;
      if (key.startsWith('toy_transfer_user_bytes:')) throw new Error('quota unavailable');
      return origIncr(key, ttlSec, delta);
    });
    const putSpy = vi.spyOn(h.kv, 'put').mockImplementation(async (key, value, opts) => {
      if (key.startsWith('toy_transfer_ip_bytes:')) ipKey = key;
      if (key.startsWith('toy_transfer_user_bytes:')) throw new Error('quota unavailable');
      return origPut(key, value, opts);
    });
    try {
      const body = new FormData();
      body.append('file', new File(['demo'], 'a.txt'));
      const res = await h.req('/api/toys/transfer/file', { body, cookie });
      expect(res.status).toBe(500);
      expect(ipKey).toBeTruthy();
      const raw = (await h.kv.get(ipKey))!;
      const count = Number.isFinite(Number(raw)) ? Number(raw) : (JSON.parse(raw) as { count: number }).count;
      expect(count).toBe(0);
      expect(await h.dbHandle.db.select().from(toyTransfers)).toHaveLength(0);
    } finally {
      incrSpy.mockRestore();
      putSpy.mockRestore();
    }
  });

  it('cleans up expired transfers without another upload and retains active files', async () => {
    const now = new Date();
    await h.dbHandle.db.insert(toyTransfers).values([0, 1, 2].map(n => ({
      id: 'test' + n, code: '12345' + n, expiresAt: new Date(now.getTime() + n - 1),
      fileData: Buffer.from('file'), fileSize: 4, fileName: 'test.txt',
    })));
    await cleanupExpiredTransfers(h.dbHandle.db, now);
    expect((await h.dbHandle.db.select().from(toyTransfers)).map(item => item.id)).toEqual(['test2']);
  });

  it('圣诞树：账号隔离、撤回、重复提交、北京时间解锁和往年归档', async () => {
    h.setTime(Date.UTC(2026, 11, 23, 12));
    const owner = await h.initSite();
    await h.dbHandle.db.insert(users).values({
      id: 'friend', username: 'friend', name: '小鹿', passwordHash: await hashPassword('Password123!'),
    });
    const friend = extractSessionCookie(await h.req('/api/auth/login', {
      body: { account: 'friend', password: 'Password123!' },
    }));
    const base = '/api/toys/christmas';
    const create = async () => (await (await h.req(base, { cookie: owner, body: {} })).json()).data.code;
    const code = await create();
    expect(code).toMatch(/^[a-f0-9]{24}$/);
    expect(await create()).toBe(code);
    const read = async (cookie?: string) => (await (await h.req(base + '?code=' + code, { cookie })).json()).data;
    const send = (cookie?: string, icon = 2) => h.req(base + '/wish', { cookie, body: { code, icon, body: '冬日秘密' } });
    const remove = (cookie: string, id: string) => h.req(base + '/wish?id=' + id, { cookie, method: 'DELETE', body: {} });
    for (const response of [
      await h.req(base + '?code=' + code),
      await h.req(base + '/mine'),
      await h.req(base, { body: {} }),
      await h.req(base + '/decor', { body: { code } }),
      await send(),
      await h.req(base + '/wish?id=unknown', { method: 'DELETE', body: {} }),
    ]) expect(response.status).toBe(401);
    expect((await read(owner)).wishes).toEqual([]);
    const decor = { color: 'mint', topper: 'star', snow: true, lights: false };
    const decorate = (cookie: string) => h.req(base + '/decor', { cookie, body: { code, ...decor } });
    expect((await decorate(friend)).status).toBe(403);
    expect((await decorate(owner)).status).toBe(200);
    expect((await read(friend)).decor).toEqual(decor);
    expect((await h.req(base + '/wish', { cookie: friend, body: { code, icon: 0, body: '你好', avatar: 'bad' } })).status).toBe(400);
    expect((await send(owner)).status).toBe(403);
    expect((await send(friend, 99)).status).toBe(400);
    expect((await send(friend)).status).toBe(201);
    expect((await send(friend)).status).toBe(409);
    const tree = await read(owner);
    expect(tree.wishes[0]).toMatchObject({ name: '小鹿', body: null, mine: false });
    expect((await read(friend)).wishes[0].mine).toBe(true);
    expect((await remove(friend, tree.wishes[0].id)).status).toBe(200);
    expect((await send(friend)).status).toBe(201);
    h.advanceMs(tree.unlock - tree.now - 1);
    expect((await read(owner)).wishes[0].body).toBeNull();
    h.advanceMs(1);
    const opened = (await read(owner)).wishes[0];
    expect(opened.body).toBe('冬日秘密');
    expect((await read(friend)).wishes[0].body).toBeNull();
    expect((await h.req(base + '?code=' + code)).status).toBe(401);
    expect((await remove(friend, opened.id)).status).toBe(403);
    h.advanceMs(10 * 86400000);
    expect((await read(owner)).archived).toBe(true);
    expect(await create()).not.toBe(code);
    expect((await remove(owner, opened.id)).status).toBe(200);
    expect((await send(friend)).status).toBe(409);
  });


  it('1. 机房极速快传：免登录 6 位取件码支持文字、课件文件上传下载与过期清理', async () => {
    await h.initSite();

    // 游客发送文字/代码
    const textRes = await h.req('/api/toys/transfer', {
      body: { textContent: 'console.log("hello lab");', ttlMinutes: 10 },
    });
    expect(textRes.status).toBe(201);
    const textEnv = (await textRes.json()) as Envelope<{ code: string; hasText: boolean }>;
    expect(textEnv.success).toBe(true);
    expect(textEnv.data!.code).toMatch(/^\d{6}$/);

    const getRes = await h.req(`/api/toys/transfer?code=${textEnv.data!.code}`);
    expect(getRes.status).toBe(200);
    const getEnv = (await getRes.json()) as Envelope<{ textContent: string; fileName: string | null }>;
    expect(getEnv.data!.textContent).toBe('console.log("hello lab");');
    expect(getEnv.data!.fileName).toBeNull();

    // 游客上传课件文件
    const fd = new FormData();
    const fileBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]);
    fd.append('file', new File([fileBytes], '高一数学课件.pptx', { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }));
    fd.append('textContent', '第三章讲义');
    fd.append('ttlMinutes', '60');

    const fileRes = await h.req('/api/toys/transfer/file', { body: fd });
    expect(fileRes.status).toBe(201);
    const fileEnv = (await fileRes.json()) as Envelope<{ code: string; fileName: string; fileSize: number }>;
    expect(fileEnv.data!.code).toMatch(/^\d{6}$/);
    expect(fileEnv.data!.fileName).toBe('高一数学课件.pptx');
    expect(fileEnv.data!.fileSize).toBe(8);

    const dlRes = await h.req(`/api/toys/transfer/download?code=${fileEnv.data!.code}`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('content-type')).toBe('application/octet-stream');
    expect(dlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(dlRes.headers.get('content-disposition')).toContain('attachment');
    const dlBuf = new Uint8Array(await dlRes.arrayBuffer());
    expect(Array.from(dlBuf)).toEqual(Array.from(fileBytes));

    // 过期后无法提取
    h.advanceMs(11 * 60_000);
    const expiredRes = await h.req(`/api/toys/transfer?code=${textEnv.data!.code}`);
    expect(expiredRes.status).toBe(404);
  });

  it('2. 发起默契考验：编制 10 题、隐藏答案防作弊、自动评分与全校排行榜', async () => {
    const adminCookie = await h.initSite();

    // 未登录不能创建
    const unauthRes = await h.req('/api/toys/quiz', {
      body: {
        title: '测试',
        questions: Array.from({ length: 10 }, (_, i) => ({
          prompt: `Q${i + 1}`,
          options: ['A', 'B'],
          correctIndex: 0,
        })),
      },
    });
    expect(unauthRes.status).toBe(401);

    // 登录后创建 10 题
    const questions = Array.from({ length: 10 }, (_, i) => ({
      prompt: `关于我的第 ${i + 1} 题`,
      options: i === 0 ? ['选项A', '选项B'] : ['选项A', '选项B', '选项C', '选项D'],
      correctIndex: i % 4,
    }));
    const createRes = await h.req('/api/toys/quiz', {
      cookie: adminCookie,
      body: { title: '站长的默契考验', questions },
    });
    expect(createRes.status).toBe(201);
    const createEnv = (await createRes.json()) as Envelope<{ code: string }>;
    const code = createEnv.data!.code;

    // 获取题目时不泄露 correctIndex
    const getRes = await h.req(`/api/toys/quiz?code=${code}`);
    expect(getRes.status).toBe(200);
    const getEnv = (await getRes.json()) as Envelope<{
      quiz: { questions: Array<{ prompt: string; options: string[]; correctIndex?: number }> };
    }>;
    expect(getEnv.data!.quiz.questions).toHaveLength(10);
    expect(getEnv.data!.quiz.questions[0]!.correctIndex).toBeUndefined();

    // An invalid option must not consume the first leaderboard attempt.
    const invalid = await h.req('/api/toys/quiz/submit', {
      body: { code, takerName: '小明', answers: [2, ...questions.slice(1).map(q => q.correctIndex)] },
    });
    expect(invalid.status).toBe(400);

    // 游客提交答卷（故意答对 8 题，错 2 题）
    const answers = questions.map((q, i) => (i < 8 ? q.correctIndex : (q.correctIndex + 1) % 4));
    const submitRes = await h.req('/api/toys/quiz/submit', {
      body: { code, takerName: '小明', answers },
    });
    expect(submitRes.status).toBe(200);
    const submitEnv = (await submitRes.json()) as Envelope<{ score: number; correctCount: number }>;
    expect(submitEnv.data!.correctCount).toBe(8);
    expect(submitEnv.data!.score).toBe(80);

    // 游客请求 /api/toys/quizzes：不返回他人考验列表，全校排行榜不泄露 quizCode
    const listRes = await h.req('/api/toys/quizzes');
    expect(listRes.status).toBe(200);
    const listEnv = (await listRes.json()) as Envelope<{
      quizzes: Array<{ code: string; attemptCount: number }>;
      leaderboard: Array<{ takerName: string; score: number; quizCode?: string }>;
    }>;
    expect(listEnv.data!.quizzes).toEqual([]);
    expect(listEnv.data!.leaderboard[0]).toMatchObject({
      takerName: '小明',
      score: 80,
    });
    expect(listEnv.data!.leaderboard[0]!.quizCode).toBeUndefined();

    // 创建者本人请求 /api/toys/quizzes：可管理自己创建的考验
    const ownerListRes = await h.req('/api/toys/quizzes', { cookie: adminCookie });
    expect(ownerListRes.status).toBe(200);
    const ownerListEnv = (await ownerListRes.json()) as Envelope<{
      quizzes: Array<{ code: string; attemptCount: number }>;
    }>;
    expect(ownerListEnv.data!.quizzes[0]!.code).toBe(code);
    expect(ownerListEnv.data!.quizzes[0]!.attemptCount).toBe(1);
  });

  it('3. 发起真心话挑战：设立专页、全校匿名发问、仅发起人可见待答并回复公开', async () => {
    const ownerCookie = await h.initSite();

    // 创建第二个普通用户用于权限校验
    await h.dbHandle.db.insert(users).values({
      id: 'user-stu002',
      username: 'stu002',
      name: '同学B',
      passwordHash: await hashPassword('Password123!'),
      role: 'user',
    });
    const login2 = await h.req('/api/auth/login', {
      body: { account: 'stu002', password: 'Password123!' },
    });
    expect(login2.status).toBe(200);
    const otherCookie = extractSessionCookie(login2);

    // 发起人设立专页
    const createRes = await h.req('/api/toys/ama', {
      cookie: ownerCookie,
      body: { theme: '高三生活真心话', description: '欢迎匿名提问' },
    });
    expect(createRes.status).toBe(201);
    const createEnv = (await createRes.json()) as Envelope<{ code: string }>;
    const code = createEnv.data!.code;

    // 全校匿名发问
    const askRes = await h.req('/api/toys/ama/ask', {
      body: { code, content: '每天几点睡？' },
    });
    expect(askRes.status).toBe(201);
    const askEnv = (await askRes.json()) as Envelope<{ id: string }>;
    const questionId = askEnv.data!.id;

    // 游客/非发起人看不到未回答问题
    const guestView = await h.req(`/api/toys/ama?code=${code}`);
    const guestEnv = (await guestView.json()) as Envelope<{
      isOwner: boolean;
      answeredQuestions: unknown[];
      pendingQuestions: unknown[];
    }>;
    expect(guestEnv.data!.isOwner).toBe(false);
    expect(guestEnv.data!.answeredQuestions).toHaveLength(0);
    expect(guestEnv.data!.pendingQuestions).toHaveLength(0);

    // 非发起人不能回答
    const forbiddenAns = await h.req('/api/toys/ama/answer', {
      cookie: otherCookie,
      body: { questionId, answer: '越权回答' },
    });
    expect(forbiddenAns.status).toBe(403);

    // 发起人看到待回答并回复
    const ownerView = await h.req(`/api/toys/ama?code=${code}`, { cookie: ownerCookie });
    const ownerEnv = (await ownerView.json()) as Envelope<{
      isOwner: boolean;
      pendingQuestions: Array<{ id: string; content: string }>;
    }>;
    expect(ownerEnv.data!.isOwner).toBe(true);
    expect(ownerEnv.data!.pendingQuestions).toHaveLength(1);

    const ansRes = await h.req('/api/toys/ama/answer', {
      cookie: ownerCookie,
      body: { questionId, answer: '十一点半准时睡' },
    });
    expect(ansRes.status).toBe(200);

    // 公开墙现在展示该问答
    const publicAfter = await h.req(`/api/toys/ama?code=${code}`);
    const publicEnv = (await publicAfter.json()) as Envelope<{
      answeredQuestions: Array<{ content: string; answer: string }>;
    }>;
    expect(publicEnv.data!.answeredQuestions).toHaveLength(1);
    expect(publicEnv.data!.answeredQuestions[0]).toMatchObject({
      content: '每天几点睡？',
      answer: '十一点半准时睡',
    });

    // 发起人删除问题
    const delRes = await h.req(`/api/toys/ama/question?id=${questionId}`, {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    expect(delRes.status).toBe(200);
  });

  it('4. 玩具板块安全加固：快传文本审核与未登录 IP 容量上限、review/replace 规则与封禁作者校验', async () => {
    const ownerCookie = await h.initSite();

    await h.dbHandle.db.insert(forbiddenWords).values([
      { id: 'fw_rev', word: '敏感待审词', action: 'review', category: 'spam', isEnabled: true },
      { id: 'fw_rep', word: '脏话词', action: 'replace', category: 'abuse', isEnabled: true },
    ]);

    // 1) POST /transfer/file runs checkTextAllowed on rawText (blocks 'review' and sanitizes 'replace')
    const revForm = new FormData();
    revForm.set('textContent', '包含敏感待审词的说明');
    const revRes = await h.req('/api/toys/transfer/file', { body: revForm });
    expect(revRes.status).toBe(400);

    const repForm = new FormData();
    repForm.set('textContent', '这里有脏话词请注意');
    const repRes = await h.req('/api/toys/transfer/file', { body: repForm });
    expect(repRes.status).toBe(201);
    const repEnv = (await repRes.json()) as Envelope<{ code: string }>;
    const getRep = await h.req(`/api/toys/transfer?code=${repEnv.data!.code}`);
    const getRepEnv = (await getRep.json()) as Envelope<{ textContent: string }>;
    expect(getRepEnv.data!.textContent).toBe('这里有***请注意');

    // 2) Unauthenticated /transfer/file enforces per-IP (50 MB) and global (200 MB) bytea caps
    const threeMb = new Uint8Array(3 * 1024 * 1024);
    await h.kv.incrWithTtl('toy_transfer_ip_bytes:203.0.113.10', 86_400, 48 * 1024 * 1024);
    const overIpCapFd = new FormData();
    overIpCapFd.set('file', new File([threeMb], 'over-ip.bin', { type: 'application/octet-stream' }));
    const overIpCapRes = await h.req('/api/toys/transfer/file', { body: overIpCapFd, ip: '203.0.113.10' });
    expect(overIpCapRes.status).toBe(429);

    await h.dbHandle.db.insert(toyTransfers).values({
      id: 'tt_global_fill',
      code: '999888',
      creatorId: null,
      fileName: 'fill.bin',
      fileMime: 'application/octet-stream',
      fileSize: 198 * 1024 * 1024,
      expiresAt: new Date(Date.now() + 600_000),
      createdAt: new Date(),
    });
    const overGlobalCapFd = new FormData();
    overGlobalCapFd.set('file', new File([threeMb], 'over-global.bin', { type: 'application/octet-stream' }));
    const overGlobalCapRes = await h.req('/api/toys/transfer/file', { body: overGlobalCapFd, ip: '203.0.113.11' });
    expect(overGlobalCapRes.status).toBe(429);

    // 3) Create quiz & AMA, then ban author -> quiz/submit and ama/ask return 404
    const quizCreate = await h.req('/api/toys/quiz', {
      cookie: ownerCookie,
      body: {
        title: '封禁测试考验',
        questions: Array.from({ length: 10 }, (_, idx) => ({
          prompt: `Q${idx + 1}?`,
          options: ['A', 'B'],
          correctIndex: 1,
        })),
      },
    });
    expect(quizCreate.status).toBe(201);
    const quizCode = ((await quizCreate.json()) as Envelope<{ code: string }>).data!.code;

    const amaCreate = await h.req('/api/toys/ama', {
      cookie: ownerCookie,
      body: { theme: '封禁测试专页', description: '' },
    });
    expect(amaCreate.status).toBe(201);
    const amaCode = ((await amaCreate.json()) as Envelope<{ code: string }>).data!.code;

    await h.dbHandle.db.update(users).set({ isBanned: true }).where(eq(users.username, 'admin01'));

    const bannedQuizSubmit = await h.req('/api/toys/quiz/submit', {
      body: { code: quizCode, takerName: '路人', answers: Array.from({ length: 10 }, () => 1) },
    });
    expect(bannedQuizSubmit.status).toBe(404);

    const bannedAmaAsk = await h.req('/api/toys/ama/ask', {
      body: { code: amaCode, content: '还能提问吗？' },
    });
    expect(bannedAmaAsk.status).toBe(404);
  });

  it('5. PLG-BE-4: 纯文本快传计入 actor(50MB) 与 global(200MB) UTF-8 字节配额，且清理分批删除超 100 条过期记录', async () => {
    await h.initSite();

    // 1) POST /transfer (JSON text-only) counts UTF-8 bytes against 50 MB actor cap
    const textIp = '203.0.113.71';
    const bigText = '汉'.repeat(50_000); // 150,000 UTF-8 bytes (within 256 KB JSON body cap)
    await h.kv.incrWithTtl(`toy_transfer_ip_bytes:${textIp}`, 86_400, 50 * 1024 * 1024 - 50_000);
    const overTextActor = await h.req('/api/toys/transfer', {
      ip: textIp,
      body: { textContent: bigText, ttlMinutes: 60 },
    });
    expect(overTextActor.status).toBe(429);

    // 2) POST /transfer/file with textContent only also checks actor & global caps
    const fdOnlyText = new FormData();
    fdOnlyText.set('textContent', bigText);
    const overFileTextActor = await h.req('/api/toys/transfer/file', {
      ip: textIp,
      body: fdOnlyText,
    });
    expect(overFileTextActor.status).toBe(429);

    // 3) Global 200 MB cap includes SQL octet_length(text_content) + file_size
    await h.dbHandle.db.insert(toyTransfers).values({
      id: 'tt_global_text_fill',
      code: '777666',
      creatorId: null,
      textContent: 'x'.repeat(100_000),
      fileSize: 200 * 1024 * 1024 - 150_000,
      expiresAt: new Date(Date.now() + 600_000),
      createdAt: new Date(),
    });
    const overGlobalText = await h.req('/api/toys/transfer', {
      ip: '203.0.113.72',
      body: { textContent: bigText, ttlMinutes: 60 },
    });
    expect(overGlobalText.status).toBe(429);

    // 4) cleanupExpiredTransfers loops bounded batches (> 100 expired rows cleaned in one run)
    const now = new Date();
    const expiredBatch = Array.from({ length: 230 }, (_, i) => ({
      id: `exp_${i}`,
      code: String(100000 + i),
      expiresAt: new Date(now.getTime() - 1000 - i),
      textContent: 'old',
    }));
    await h.dbHandle.db.insert(toyTransfers).values([
      ...expiredBatch,
      { id: 'still_active', code: '888999', expiresAt: new Date(now.getTime() + 60_000), textContent: 'keep' },
    ]);
    await cleanupExpiredTransfers(h.dbHandle.db, now);
    const remainingIds = (await h.dbHandle.db.select({ id: toyTransfers.id }).from(toyTransfers)).map(r => r.id);
    expect(remainingIds).not.toContain('exp_0');
    expect(remainingIds).not.toContain('exp_229');
    expect(remainingIds).toContain('still_active');
  });

  it('6. PLG-BE-5: 禁言用户禁止 /quiz/submit 与 /ama/ask，且游客并发提交 /quiz/submit 仅入库一次', async () => {
    const ownerCookie = await h.initSite();

    // Create muted user (lacks PERM.CREATE_COMMENT)
    const mutedPerms = DEFAULT_USER_PERMISSIONS & ~PERM.CREATE_COMMENT;
    await h.dbHandle.db.insert(users).values({
      id: 'u_muted_toy',
      username: 'muted_toy',
      name: '禁言用户',
      passwordHash: await hashPassword('Password123!'),
      role: 'user',
      permissions: mutedPerms,
    });
    const mutedLogin = await h.req('/api/auth/login', {
      body: { account: 'muted_toy', password: 'Password123!' },
    });
    expect(mutedLogin.status).toBe(200);
    const mutedCookie = extractSessionCookie(mutedLogin);

    const quizRes = await h.req('/api/toys/quiz', {
      cookie: ownerCookie,
      body: {
        title: '去重与禁言测试',
        questions: Array.from({ length: 10 }, (_, idx) => ({
          prompt: `Q${idx + 1}`,
          options: ['A', 'B'],
          correctIndex: 0,
        })),
      },
    });
    const quizCode = ((await quizRes.json()) as Envelope<{ code: string }>).data!.code;

    const amaRes = await h.req('/api/toys/ama', {
      cookie: ownerCookie,
      body: { theme: '禁言测试AMA', description: '' },
    });
    const amaCode = ((await amaRes.json()) as Envelope<{ code: string }>).data!.code;

    // Muted logged-in user gets 403 on both /quiz/submit and /ama/ask
    const mutedQuizRes = await h.req('/api/toys/quiz/submit', {
      cookie: mutedCookie,
      body: { code: quizCode, answers: Array.from({ length: 10 }, () => 0) },
    });
    expect(mutedQuizRes.status).toBe(403);

    const mutedAmaRes = await h.req('/api/toys/ama/ask', {
      cookie: mutedCookie,
      body: { code: amaCode, content: '禁言提问尝试' },
    });
    expect(mutedAmaRes.status).toBe(403);

    // Concurrent guest submissions from the same IP only record 1 attempt row and attemptCount = 1
    const guestIp = '203.0.113.88';
    const [r1, r2, r3] = await Promise.all([
      h.req('/api/toys/quiz/submit', { ip: guestIp, body: { code: quizCode, takerName: '游客1', answers: Array.from({ length: 10 }, () => 0) } }),
      h.req('/api/toys/quiz/submit', { ip: guestIp, body: { code: quizCode, takerName: '游客2', answers: Array.from({ length: 10 }, () => 0) } }),
      h.req('/api/toys/quiz/submit', { ip: guestIp, body: { code: quizCode, takerName: '游客3', answers: Array.from({ length: 10 }, () => 0) } }),
    ]);
    expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 200]);

    const [quizRow] = await h.dbHandle.db.select().from(toyQuizzes).where(eq(toyQuizzes.code, quizCode));
    expect(quizRow!.attemptCount).toBe(1);
    const attempts = await h.dbHandle.db
      .select()
      .from(toyQuizAttempts)
      .where(eq(toyQuizAttempts.quizId, quizRow!.id));
    expect(attempts).toHaveLength(1);
  });
});
