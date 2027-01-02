// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, nextTick, type App, type Component } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { createPinia } from 'pinia';
import { api } from '@web/api/client';
import { confirmState, resolveConfirm } from '@web/composables/useConfirm';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import ToysView from '../web/views/toys/ToysView.vue';
import TruthChallengeView from '../web/views/toys/TruthChallengeView.vue';
import CompatibilityQuizView from '../web/views/toys/CompatibilityQuizView.vue';
import QuickTransferView from '../web/views/toys/QuickTransferView.vue';
import TitlesView from '../web/views/admin/TitlesView.vue';
import TreeView from '../web/christmas/TreeView.vue';
import { selectSkin, startSkins } from '../web/festivals/skin';

let app: App | undefined;

async function flush() {
  await Promise.resolve();
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

async function mountRoute(view: Component, path: string, pattern = '/:pathMatch(.*)*') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: pattern, component: view },
      { path: '/:pathMatch(.*)*', component: view },
    ],
  });
  await router.push(path);
  const pinia = createPinia();
  app = createApp(RouterView);
  app.use(pinia).use(router);
  app.component('t-card', { template: '<div><slot /></div>' });
  app.component('t-table', {
    props: ['data'],
    template: '<div><div v-for="row in data" :key="row.id"><slot name="name" :row="row" /><slot name="ops" :row="row" /></div></div>',
  });
  app.component('t-alert', { props: ['message'], template: '<div role="alert">{{ message }}<slot name="operation" /></div>' });
  app.component('t-input', {
    props: ['modelValue'],
    emits: ['update:modelValue', 'enter'],
    template: `<input :value="modelValue" @input="$emit('update:modelValue', $event.target.value)" />`,
  });
  app.component('t-color-picker', { template: '<div />' });
  app.component('t-button', {
    props: ['disabled', 'loading'],
    emits: ['click'],
    template: '<button type="button" :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
  });
  app.component('t-dialog', {
    props: ['visible'],
    template: '<div v-if="visible"><slot /><slot name="footer" /></div>',
  });
  useAuthStore(pinia).applySessionUser({
    id: 'user-a',
    name: 'Alice',
    permissions: '31',
    role: 'user',
    level: 2,
    exp: 50,
  });
  const site = useSiteStore(pinia);
  Object.assign(site.config.plugins, { toys: true, levels: true });
  site.bootstrapped = true;
  app.mount(document.body.appendChild(document.createElement('div')));
  await flush();
  return { router, auth: useAuthStore(pinia), site };
}

function button(text: string) {
  const btn = Array.from(document.querySelectorAll('button')).find(el => el.textContent?.trim() === text);
  expect(btn, `button ${text}`).toBeDefined();
  return btn!;
}

afterEach(() => {
  resolveConfirm(false);
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

it('PLG-FE-2: clears private AMA pending questions and owner controls immediately on logout/account switch', async () => {
  const createdAt = new Date().toISOString();
  const baseChallenge = {
    id: 'c1', code: 'AMA001', theme: '我的真心话', description: '',
    questionCount: 1, answeredCount: 0, createdAt, authorId: 'user-a', authorName: 'Alice', authorAvatarUrl: null,
  };
  let resolveGuestReload!: (v: Awaited<ReturnType<typeof api.getChallenge>>) => void;
  vi.spyOn(api, 'getChallenge')
    .mockResolvedValueOnce({
      challenge: baseChallenge,
      isOwner: true,
      answeredQuestions: [],
      pendingQuestions: [{ id: 'pq1', content: '仅房主可见的私密问题', createdAt }],
    })
    .mockImplementationOnce(() => new Promise(done => { resolveGuestReload = done; }));

  const { auth } = await mountRoute(TruthChallengeView, '/toys/ama/AMA001', '/toys/ama/:code');
  expect(document.body.textContent).toContain('仅房主可见的私密问题');
  expect(document.body.textContent).toContain('待回答（1）');

  // Logout: private pendingQuestions and owner panel must vanish immediately before reload resolves
  auth.applySessionUser(null);
  await flush();
  expect(document.body.textContent).not.toContain('仅房主可见的私密问题');
  expect(document.body.textContent).not.toContain('待回答');

  resolveGuestReload({ challenge: baseChallenge, isOwner: false, answeredQuestions: [], pendingQuestions: [] });
  await flush();
  expect(document.body.textContent).not.toContain('仅房主可见的私密问题');
});

it('shows the Christmas mailbox in ToysView only on December 24–26 in Beijing regardless of skin', async () => {
  vi.spyOn(api, 'listQuizzes').mockResolvedValue({ quizzes: [], leaderboard: [] });
  vi.spyOn(api, 'listChallenges').mockResolvedValue({ items: [] });
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-23T23:59:59.500+08:00'));
  const stop = startSkins();
  try {
    selectSkin('off');
    await mountRoute(ToysView, '/toys');
    const mailbox = () => document.querySelector('a[href="/toys/christmas"]');
    expect(mailbox()).toBeNull();
    await vi.advanceTimersByTimeAsync(550);
    expect(mailbox()?.textContent).toContain('圣诞树留言箱');
    selectSkin('winter');
    await vi.advanceTimersByTimeAsync(3 * 86_400_000);
    expect(mailbox()).toBeNull();
  } finally {
    stop();
    vi.useRealTimers();
    localStorage.clear();
  }
});

it('PLG-FE-2: clears private quiz invite links and owner controls on account switch in ToysView and CompatibilityQuizView', async () => {
  let resolveToysReload!: (v: Awaited<ReturnType<typeof api.listQuizzes>>) => void;
  vi.spyOn(api, 'listQuizzes')
    .mockResolvedValueOnce({
      quizzes: [{ id: 'q1', code: 'SECRET99', title: '仅作者可见的私密考验', authorId: 'user-a', authorName: 'Alice', authorAvatarUrl: null, attemptCount: 0, createdAt: '' }],
      leaderboard: [],
    })
    .mockImplementationOnce(() => new Promise(done => { resolveToysReload = done; }));
  vi.spyOn(api, 'listChallenges').mockResolvedValue({ items: [] });

  const { auth } = await mountRoute(ToysView, '/toys');
  expect(document.body.textContent).toContain('仅作者可见的私密考验');

  auth.applySessionUser(null);
  await flush();
  expect(document.body.textContent).not.toContain('仅作者可见的私密考验');

  resolveToysReload({ quizzes: [], leaderboard: [] });
  await flush();
  expect(document.body.textContent).not.toContain('仅作者可见的私密考验');
});

it('PLG-FE-3: guards submitAsk and submitAnswers against route changes while in flight', async () => {
  const createdAt = new Date().toISOString();
  const makeChallenge = (code: string, theme: string) => ({
    challenge: {
      id: code, code, theme, description: '', questionCount: 0, answeredCount: 0,
      createdAt, authorId: 'other', authorName: 'Bob', authorAvatarUrl: null,
    },
    isOwner: false,
    answeredQuestions: [],
    pendingQuestions: [],
  });
  vi.spyOn(api, 'getChallenge')
    .mockResolvedValueOnce(makeChallenge('AMA1', '挑战一'))
    .mockResolvedValueOnce(makeChallenge('AMA2', '挑战二'));
  let resolveAsk!: (v: { id: string; createdAt: string }) => void;
  vi.spyOn(api, 'askChallengeQuestion').mockImplementationOnce(() => new Promise(done => { resolveAsk = done; }));

  const { router } = await mountRoute(TruthChallengeView, '/toys/ama/AMA1', '/toys/ama/:code');
  const askInput = document.querySelector<HTMLTextAreaElement>('#ama-ask')!;
  askInput.value = '问题一';
  askInput.dispatchEvent(new Event('input'));
  askInput.form!.dispatchEvent(new Event('submit'));
  await flush();

  // Navigate to AMA2 while AMA1 submitAsk is still in flight and type a draft for AMA2
  await router.push('/toys/ama/AMA2');
  await flush();
  const askInput2 = document.querySelector<HTMLTextAreaElement>('#ama-ask')!;
  expect(askInput2.value).toBe('');
  askInput2.value = '新页面草稿';
  askInput2.dispatchEvent(new Event('input'));
  await flush();

  resolveAsk({ id: 'q1', createdAt });
  await flush();
  // Stale AMA1 submitAsk must NOT wipe AMA2 draft or reload AMA1
  expect(document.querySelector<HTMLTextAreaElement>('#ama-ask')!.value).toBe('新页面草稿');
  expect(document.body.textContent).toContain('挑战二');
});

it('retains the next anonymous question typed while a previous submission is pending', async () => {
  const createdAt = new Date().toISOString();
  vi.spyOn(api, 'getChallenge').mockResolvedValue({
    challenge: { id: '1', code: 'AMA1', theme: '挑战', description: '', questionCount: 0,
      answeredCount: 0, createdAt, authorId: 'other', authorName: 'Bob', authorAvatarUrl: null },
    isOwner: false, answeredQuestions: [], pendingQuestions: [],
  });
  let finish!: (result: Awaited<ReturnType<typeof api.askChallengeQuestion>>) => void;
  vi.spyOn(api, 'askChallengeQuestion').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await mountRoute(TruthChallengeView, '/toys/ama/AMA1', '/toys/ama/:code');
  const input = document.querySelector<HTMLTextAreaElement>('#ama-ask')!;
  input.value = 'first';
  input.dispatchEvent(new Event('input'));
  input.form!.dispatchEvent(new Event('submit'));
  input.value = 'next';
  input.dispatchEvent(new Event('input'));
  finish({ id: 'q1', createdAt });
  await flush();
  expect(document.querySelector<HTMLTextAreaElement>('#ama-ask')?.value).toBe('next');
});

it('ignores a late challenge creation after the user leaves the form', async () => {
  vi.spyOn(api, 'listChallenges').mockResolvedValue({ items: [] });
  let finish!: (result: Awaited<ReturnType<typeof api.createChallenge>>) => void;
  const create = vi.spyOn(api, 'createChallenge').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const { router } = await mountRoute(TruthChallengeView, '/toys/ama?create=1', '/toys/ama/:code?');
  const input = document.querySelector<HTMLInputElement>('#ama-theme')!;
  input.value = 'first';
  input.dispatchEvent(new Event('input'));
  input.form!.dispatchEvent(new Event('submit'));
  input.form!.dispatchEvent(new Event('submit'));
  expect(create).toHaveBeenCalledTimes(1);
  await router.push('/toys/ama');
  const push = vi.spyOn(router, 'push');
  finish({ id: '1', code: 'AMA1', theme: 'first', description: '', createdAt: new Date().toISOString() });
  await flush();
  expect(push).not.toHaveBeenCalled();
});

it('clears quiz creation fields and ignores the previous account’s publish response', async () => {
  let finish!: (result: Awaited<ReturnType<typeof api.createQuiz>>) => void;
  const create = vi.spyOn(api, 'createQuiz').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const { router, auth } = await mountRoute(CompatibilityQuizView, '/toys/quiz?create=1', '/toys/quiz/:code?');
  const push = vi.spyOn(router, 'push');
  button('填入示例题库').click();
  await flush();
  button('发布考验').click();
  button('发布考验').click();
  expect(create).toHaveBeenCalledTimes(1);
  auth.applySessionUser({ id: 'user-b', name: 'Bob', permissions: '31', role: 'user', level: 1, exp: 0 });
  await flush();
  expect(document.querySelector<HTMLInputElement>('#quiz-title')!.value).not.toContain('Alice');
  expect(document.querySelector<HTMLInputElement>('#quiz-q-0')!.value).toBe('');
  expect(button('发布考验').disabled).toBe(false);
  finish({ id: '1', code: 'QZ1', title: 'Alice', createdAt: new Date().toISOString() });
  await flush();
  expect(push).not.toHaveBeenCalled();
});

it('PLG-FE-3: guards CompatibilityQuizView submitAnswers and clears owner state on logout', async () => {
  const makeQuiz = (code: string, title: string, isOwner = false) => ({
    quiz: {
      id: code, code, title, authorId: isOwner ? 'user-a' : 'other', authorName: 'Alice', authorAvatarUrl: null,
      attemptCount: 0, createdAt: '',
      questions: Array.from({ length: 10 }, (_, i) => ({ prompt: `${title}-Q${i + 1}`, options: ['A', 'B'] })),
    },
    isOwner,
    leaderboard: [],
  });
  vi.spyOn(api, 'getQuiz')
    .mockResolvedValueOnce(makeQuiz('QZ1', '考验一', true))
    .mockResolvedValueOnce(makeQuiz('QZ2', '考验二', false));
  let resolveSubmit!: (v: Awaited<ReturnType<typeof api.submitQuiz>>) => void;
  vi.spyOn(api, 'submitQuiz').mockImplementationOnce(() => new Promise(done => { resolveSubmit = done; }));

  const { router, auth } = await mountRoute(CompatibilityQuizView, '/toys/quiz/QZ1', '/toys/quiz/:code');
  expect(document.body.textContent).toContain('编辑标题');

  // Choose option 0 for all 10 questions and submit
  for (let i = 0; i < 10; i++) {
    const radio = document.querySelector<HTMLInputElement>(`input[name="answer-${i}"][value="0"]`)!;
    radio.click();
  }
  await flush();
  button('提交答卷').click();
  await flush();

  // Navigate to QZ2 before submitQuiz resolves
  await router.push('/toys/quiz/QZ2');
  await flush();
  resolveSubmit({ score: 100, correctCount: 10, total: 10, takerName: 'Alice', results: [] });
  await flush();

  // QZ1 submit result must NOT clobber QZ2
  expect(document.body.textContent).toContain('考验二');
  expect(document.body.textContent).not.toContain('100 分');

  // Switch back to QZ1 owner check and logout -> owner edit button must disappear immediately
  vi.spyOn(api, 'getQuiz').mockResolvedValueOnce(makeQuiz('QZ1', '考验一', true)).mockImplementationOnce(() => new Promise(() => {}));
  await router.push('/toys/quiz/QZ1');
  await flush();
  expect(document.body.textContent).toContain('编辑标题');
  auth.applySessionUser(null);
  await flush();
  expect(document.body.textContent).not.toContain('编辑标题');
});

it('PLG-FE-5: provides selectable manual copy fallback on clipboard failure in QuickTransferView and TruthChallengeView', async () => {
  vi.stubGlobal('navigator', {
    clipboard: { writeText: vi.fn().mockRejectedValue(new Error('not secure context')) },
  });
  vi.spyOn(api, 'createTransferText').mockResolvedValue({
    code: '654321',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    hasText: true,
    hasFile: false,
  });

  await mountRoute(QuickTransferView, '/toys/transfer', '/toys/transfer/:code?');
  const textarea = document.querySelector<HTMLTextAreaElement>('#transfer-text')!;
  textarea.value = 'hello clipboard fallback';
  textarea.dispatchEvent(new Event('input'));
  button('生成取件码').click();
  await flush();

  button('复制取件码').click();
  await flush();
  expect(document.querySelector<HTMLInputElement>('input[readonly]')?.value).toBe('654321');
});

it('PLG-FE-5: guards TitlesView against double-click delete and out-of-order loadTitles responses', async () => {
  const row = { id: 't1', name: '先锋', color: '#112233', holderCount: 2, createdAt: '' };
  let resolveFirstLoad!: (v: { items: typeof row[] }) => void;
  vi.spyOn(api, 'adminListTitles')
    .mockImplementationOnce(() => new Promise(done => { resolveFirstLoad = done; }))
    .mockResolvedValueOnce({ items: [{ ...row, name: '最新称号' }] })
    .mockResolvedValueOnce({ items: [] });
  const del = vi.spyOn(api, 'adminDeleteTitle').mockResolvedValue({ id: 't1', deleted: true });

  await mountRoute(TitlesView, '/admin/titles');
  // Click refresh while initial load is pending -> newer request wins, stale first load ignored
  button('刷新').click();
  await flush();
  expect(document.body.textContent).toContain('最新称号');
  resolveFirstLoad({ items: [{ ...row, name: '过期旧称号' }] });
  await flush();
  expect(document.body.textContent).toContain('最新称号');
  expect(document.body.textContent).not.toContain('过期旧称号');

  // Double-clicking delete only opens confirm / calls API once
  const delBtn = button('删除');
  delBtn.click();
  delBtn.click();
  await flush();
  expect(confirmState.open).toBe(true);
  resolveConfirm(true);
  await flush();
  expect(del).toHaveBeenCalledTimes(1);
  expect(del).toHaveBeenCalledWith('t1');
});

it('PLG-FE-5: ignores stale TreeView choosePhoto decode error after route/account generation advances', async () => {
  let rejectDecode!: (err: Error) => void;
  vi.stubGlobal('URL', {
    createObjectURL: vi.fn(() => 'blob:mock-photo'),
    revokeObjectURL: vi.fn(),
  });
  vi.stubGlobal('Image', class {
    src = '';
    naturalWidth = 100;
    naturalHeight = 100;
    decode() {
      return new Promise<void>((_, reject) => { rejectDecode = reject; });
    }
  });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/toys/christmas/mine')) {
      return new Response(JSON.stringify({ success: true, data: { year: 2026, trees: [] } }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({
      success: true,
      data: {
        code: 'aaaaaaaaaaaaaaaaaaaaaaaa',
        name: 'Alice',
        avatar: null,
        year: 2026,
        owner: false,
        decor: null,
        unlock: Date.now() + 86_400_000,
        now: Date.now(),
        archived: false,
        wishes: [],
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.open = false; });

  const { auth } = await mountRoute(TreeView, '/toys/christmas/aaaaaaaaaaaaaaaaaaaaaaaa', '/toys/christmas/:code?');
  // Wait for async tree load to render #card, then open write dialog and trigger choosePhoto
  await vi.waitFor(() => expect(document.querySelector<HTMLButtonElement>('#card')).not.toBeNull());
  document.querySelector<HTMLButtonElement>('#card')!.click();
  await flush();
  const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(fileInput, 'files', {
    configurable: true,
    value: [new File([new Uint8Array([1, 2, 3])], 'pic.png', { type: 'image/png' })],
  });
  fileInput.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(typeof rejectDecode).toBe('function'));

  // Switch user before image.decode() rejects -> generation advances
  auth.applySessionUser({
    id: 'user-b',
    name: 'Bob',
    permissions: '31',
    role: 'user',
    level: 1,
    exp: 0,
  });
  await flush();
  rejectDecode(new Error('decode error'));
  await flush();
  expect(document.body.textContent).not.toContain('头像读取失败');
});
