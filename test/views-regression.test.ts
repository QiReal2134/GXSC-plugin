// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, nextTick, type App, type Component } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { createPinia } from 'pinia';
import { api, ApiError } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { confirmState, resolveConfirm } from '@web/composables/useConfirm';
import { usePrefsStore } from '@web/stores/prefs';
import AppRoot from '@web/App.vue';
import ComposeView from '@web/views/compose/ComposeView.vue';
import PostDetail from '@web/views/post/PostDetailView.vue';
import Messages from '@web/views/messages/MessagesView.vue';
import { DEFAULT_CHAT_ROOM_ID } from '@shared/constants';
import { recommendQuerySchema } from '@shared/schemas/post';
import { getShanghaiDateKey } from '@shared/levels';
import Checkin from '../web/components/CheckinHeroWidget.vue';
import { formatRelativeTime } from '@web/utils/format';
import TruthChallenge from '../web/views/toys/TruthChallengeView.vue';
import QuickTransfer from '../web/views/toys/QuickTransferView.vue';
import ChatRoom from '../web/components/ChatRoomPanel.vue';
import ReviewQueue from '@web/views/admin/ReviewQueueView.vue';
import Articles from '@web/views/articles/ArticlesView.vue';
import Feed from '@web/views/feed/FeedView.vue';
import Me from '@web/views/me/MeView.vue';
import AuthModal from '@web/components/AuthModal.vue';
import type { PluginFlags } from '@shared/plugins';

vi.mock('@web/layouts/AppShell.vue', () => ({ default: { template: '<slot />' } }));

let app: App | undefined;
const post = { id: '12', content: 'body', title: 'original', blockId: 'general', createdAt: new Date().toISOString() };

async function flush() {
  await nextTick();
  await vi.advanceTimersByTimeAsync(100);
  await vi.dynamicImportSettled();
  await nextTick();
}

async function mount(view: Component, path: string, flags: Partial<PluginFlags> = {}) {
  vi.useFakeTimers();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/toys/ama/:code', component: view },
      { path: '/compose', name: 'compose', component: ComposeView },
      { path: '/post/:id', component: view === ComposeView ? { render: () => null } : view },
      { path: '/:pathMatch(.*)*', component: view },
    ],
  });
  await router.push(path);
  const pinia = createPinia();
  app = createApp(view === ComposeView ? AppRoot : RouterView);
  app.use(pinia).use(router);
  if (view === ReviewQueue) {
    app.component('t-input', {
      props: ['modelValue'],
      emits: ['update:modelValue'],
      template: `<input :value="modelValue" @input="$emit('update:modelValue', $event.target.value)" />`,
    });
    for (const tag of ['t-button', 't-card', 't-radio-button', 't-radio-group', 't-tag']) {
      app.component(tag, { template: '<div><slot /></div>' });
    }
  }
  useAuthStore(pinia).applySessionUser({ id: 'me', name: 'Me', permissions: '31', role: 'user', level: 1, exp: 0 });
  const site = useSiteStore(pinia);
  Object.assign(site.config.plugins, { chat: true }, flags);
  site.bootstrapped = true;
  site.blocks = [{ id: 'general', slug: 'general', name: 'General' }];
  vi.spyOn(site, 'refreshUnread').mockResolvedValue(undefined);
  app.mount(document.body.appendChild(document.createElement('div')));
  await flush();
  return router;
}

function button(text: string) {
  const btn = Array.from(document.querySelectorAll('button')).find(el => el.textContent?.trim() === text);
  expect(btn, text).toBeDefined();
  return btn!;
}

afterEach(() => {
  resolveConfirm(false);
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.innerHTML = '';
  localStorage.clear();
});

function fill(selector: string, value: string) {
  const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  el.value = value;
  el.dispatchEvent(new Event('input'));
  return el;
}

it('focuses each invalid composer field and links the inline error', async () => {
  await mount(ComposeView, '/compose?postKind=article');
  for (const id of ['compose-title', 'compose-body']) {
    button('发布').click();
    await flush();
    const control = document.activeElement!;
    expect(control.id).toBe(id);
    expect(control.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(control.getAttribute('aria-describedby')!)?.textContent).toBeTruthy();
    fill('#' + id, 'draft');
    await flush();
    expect(control.hasAttribute('aria-invalid')).toBe(false);
  }
});

it('keeps the anonymous comment independent of replies and preserves typing during send', async () => {
  const root = { id: 'root', postId: post.id, content: 'comment', createdAt: post.createdAt };
  vi.spyOn(api, 'getPost').mockResolvedValue({ post });
  vi.spyOn(api, 'getComments').mockResolvedValue({ items: [root] });
  const send = vi.spyOn(api, 'createComment').mockResolvedValue({ comment: root, status: 'pending' });
  await mount(PostDetail, '/post/12');
  useSiteStore().config.allowAnonymous = true;
  await flush();
  const anon = document.querySelector<HTMLInputElement>('#comments input[type=checkbox]')!;
  anon.click();
  button('回复').click();
  await flush();
  const reply = fill('textarea[data-reply]', 'my reply');
  expect(reply.form!.querySelector<HTMLInputElement>('input[type=checkbox]')!.checked).toBe(false);
  button('回复').click();
  await flush();
  expect(reply.value).toBe('my reply');
  button('取消').click();
  await flush();
  expect(anon.checked).toBe(true);
  const input = fill('[aria-label="评论内容"]', 'first');
  input.form!.dispatchEvent(new Event('submit'));
  fill('[aria-label="评论内容"]', 'next');
  await flush();
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ content: 'first', isAnonymous: true }));
  expect(input.value).toBe('next');
});

it('requires a separate send after selecting a DM recipient', async () => {
  vi.spyOn(api, 'listConversations').mockResolvedValue({ items: [] });
  const send = vi.spyOn(api, 'sendDirectMessage').mockRejectedValue(new ApiError('duplicate', {
    status: 409, details: { candidates: [{ id: 'one', name: 'Alex', username: 'alex1' }] },
  }));
  await mount(Messages, '/messages');
  button('新私信').click();
  await flush();
  fill('[aria-label="对方用户名或昵称"], [aria-label="对方手机号或昵称"]', 'Alex');
  const input = fill('[aria-label="新私信内容"]', 'hello');
  input.form!.dispatchEvent(new Event('submit'));
  await flush();
  button('Alex · @alex1').click();
  await flush();
  expect(send).toHaveBeenCalledTimes(1);
  input.form!.dispatchEvent(new Event('submit'));
  await flush();
  expect(send).toHaveBeenLastCalledWith({ toUserId: 'one', content: 'hello' });
});

it('keeps review notes per item and ignores repeated and composing actions', async () => {
  vi.spyOn(api, 'adminReviewQueue').mockResolvedValue({
    items: [post, { ...post, id: '13' }].map(item => ({ ...item, status: 'pending' as const })),
  });
  const act = vi.spyOn(api, 'adminPostStatus').mockResolvedValue({ updated: true });
  await mount(ReviewQueue, '/admin/review');
  const note = '[aria-label="审核备注"]';
  fill(note, 'only first');
  const row = () => document.querySelector<HTMLButtonElement>('.review-row[aria-current="true"]')!;
  const keydown = (key: string, options: KeyboardEventInit = {}) =>
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...options }));
  const outside = ['button', 'a', 'input', 'textarea', 'select'].map(tag => {
    const el = document.createElement(tag);
    el.tabIndex = 0;
    document.body.append(el);
    return el;
  });
  for (const el of [document.body, ...outside]) {
    el.focus();
    for (const key of ['a', 'r']) {
      keydown(key);
      keydown(key, { altKey: true });
    }
  }
  row().focus();
  for (const key of ['a', 'r']) keydown(key);
  const modal = document.createElement('div');
  modal.setAttribute('aria-modal', 'true');
  document.body.append(modal);
  for (const key of ['a', 'r']) keydown(key, { altKey: true });
  modal.remove();
  expect(act).not.toHaveBeenCalled();
  keydown('j');
  await flush();
  expect(document.querySelector<HTMLInputElement>(note)!.value).toBe('');
  expect(document.activeElement).toBe(row());
  keydown('r', { altKey: true });
  await flush();
  expect(act).toHaveBeenCalledWith(expect.objectContaining({ postId: '13', reason: undefined }));
  expect(document.querySelector<HTMLInputElement>(note)!.value).toBe('only first');
  row().focus();
  keydown('r', { altKey: true, repeat: true });
  keydown('r', { altKey: true, isComposing: true });
  await flush();
  expect(act).toHaveBeenCalledTimes(1);
});

it('retains unpreviewed media in original order when removing a file and hides the immutable anonymous setting', async () => {
  vi.spyOn(api, 'getPost').mockResolvedValue({ isOwner: true, post: {
    ...post, mediaIds: ['pending', 'file', 'ready'], media: [
      { id: 'ready', url: '/ready.jpg' },
      { id: 'file', mediaKind: 'file', url: '/file.txt' },
    ],
  } });
  const update = vi.spyOn(api, 'updatePost').mockResolvedValue({ post });
  await mount(ComposeView, '/compose?edit=12');
  expect(document.body.textContent).toContain('待人工审');
  expect(document.body.textContent).not.toContain('匿名发布');
  button('移除').click();
  await flush();
  button('保存修改').click();
  await flush();
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ mediaIds: ['pending', 'ready'] }));
  expect(update.mock.calls[0]?.[0]).not.toHaveProperty('status');
});

it('remounts a clean composer and restores poll settings rather than copying the edited post', async () => {
  vi.spyOn(api, 'getPost').mockResolvedValue({ isOwner: true, post });
  const router = await mount(ComposeView, '/compose?edit=12');
  usePrefsStore().saveComposeDraft('me', {
    title: 'draft', content: 'text', blockId: 'general', visibility: 'public',
    isAnonymous: false, allowedUserIdsText: '', pollEnabled: true, pollOptions: ['one', 'two'],
    pollMultiple: true, pollExpiresHours: 168,
  });
  await router.push('/compose');
  await flush();
  expect(document.querySelector<HTMLInputElement>('#compose-title')?.value).toBe('draft');
  expect(document.querySelector<HTMLSelectElement>('[aria-label="投票有效期"]')?.value).toBe('168');
  expect(document.querySelectorAll('input[type=checkbox]:checked')).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(600);
  expect(usePrefsStore().readComposeDraft('me')).toMatchObject({ pollMultiple: true, pollExpiresHours: 168 });
});

it('disables sending while switching peers, isolates drafts and polls past a local receipt', async () => {
  const row = (n: number) => ({
    id: String(n), content: 'message' + n, createdAt: new Date(1000 * n).toISOString(),
    senderId: 'a', recipientId: 'me', isRead: true,
  });
  const page = (id: string) => ({
    peer: { id, name: id, level: 1, nameColor: null }, items: [row(1)], hasMore: false, remainingUnread: 0,
  });
  vi.spyOn(api, 'listConversations').mockResolvedValue({ items: [] });
  const get = vi.spyOn(api, 'getConversationMessages').mockImplementation(async (id, query) => {
    if (id === 'b') return new Promise<never>(() => {});
    return query?.after ? { ...page(id), items: [row(2), row(3)] } : page(id);
  });
  const send = vi.spyOn(api, 'sendDirectMessage').mockResolvedValue({ message: row(3), peerId: 'a' });
  const router = await mount(Messages, '/messages?peer=a');
  const input = document.querySelector<HTMLInputElement>('[aria-label="私信内容"]')!;
  input.value = 'draft-a';
  input.dispatchEvent(new Event('input'));
  await router.push('/messages?peer=b');
  await flush();
  expect(input.disabled).toBe(true);
  expect(input.value).toBe('');
  input.form!.dispatchEvent(new Event('submit'));
  expect(send).not.toHaveBeenCalled();
  await router.push('/messages?peer=a');
  await flush();
  expect(input.value).toBe('draft-a');
  input.form!.dispatchEvent(new Event('submit'));
  await vi.advanceTimersByTimeAsync(8300);
  expect(get).toHaveBeenLastCalledWith('a', expect.objectContaining({ afterId: '1' }));
  expect(document.body.textContent).toMatch(/message1.*message2.*message3/s);
});

it('loads the previous DM page with the oldest displayed tuple', async () => {
  const peer = { id: 'a', name: 'A', level: 1, nameColor: null };
  const newer = { id: 'b', content: 'recent', senderId: 'a', recipientId: 'me', isRead: true, createdAt: post.createdAt };
  vi.spyOn(api, 'listConversations').mockResolvedValue({ items: [] });
  const get = vi.spyOn(api, 'getConversationMessages')
    .mockResolvedValueOnce({ peer, items: [newer], hasMore: true, remainingUnread: 1 })
    .mockResolvedValueOnce({ peer, items: [{ ...newer, id: 'a', content: 'earlier' }], hasMore: false, remainingUnread: 0 });
  await mount(Messages, '/messages?peer=a');
  button('更早消息').click();
  await flush();
  expect(get).toHaveBeenLastCalledWith('a', { before: post.createdAt, beforeId: 'b' });
  expect(document.body.textContent).toMatch(/earlier.*recent/s);
  expect(document.body.textContent).not.toContain('更早消息');
});

function chatRow(n: number) {
  return { id: String(n), roomId: DEFAULT_CHAT_ROOM_ID, content: 'room-' + n, createdAt: new Date(n * 1000).toISOString() };
}

it('allows cancellation before deleting a pending question and prevents double submission', async () => {
  const createdAt = new Date().toISOString();
  vi.spyOn(api, 'getChallenge').mockResolvedValue({
    challenge: { id: '1', code: 'ABC', theme: '主题', description: '', questionCount: 1,
      answeredCount: 0, createdAt, authorId: 'me', authorName: 'Me', authorAvatarUrl: null },
    isOwner: true, answeredQuestions: [], pendingQuestions: [{ id: 'q', content: '待回答的问题', createdAt }],
  });
  const remove = vi.spyOn(api, 'deleteChallengeQuestion').mockResolvedValue({ deleted: true });
  await mount(TruthChallenge, '/toys/ama/ABC', { toys: true });
  button('删除').click();
  await flush();
  expect(confirmState.message).toContain('待回答的问题');
  resolveConfirm(false);
  await flush();
  expect(remove).not.toHaveBeenCalled();
  button('删除').click();
  button('删除').click();
  resolveConfirm(true);
  await flush();
  expect(remove).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledWith('q');
});

it('keeps replacement text and file selected while uploading another transfer', async () => {
  let finish!: (value: Awaited<ReturnType<typeof api.uploadTransferFile>>) => void;
  vi.spyOn(api, 'uploadTransferFile').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await mount(QuickTransfer, '/toys/transfer', { toys: true });
  const file = document.querySelector<HTMLInputElement>('input[type=file]')!;
  const select = (name: string) => {
    Object.defineProperty(file, 'files', { configurable: true, value: [new File(['data'], name)] });
    file.dispatchEvent(new Event('change'));
  };
  fill('#transfer-text', 'first');
  select('first.txt');
  button('生成取件码').click();
  fill('#transfer-text', 'second');
  select('second.txt');
  finish({ code: '123456', hasFile: true, hasText: true, expiresAt: new Date().toISOString() });
  await flush();
  button('继续发送').click();
  await flush();
  expect(document.querySelector<HTMLTextAreaElement>('#transfer-text')?.value).toBe('second');
  expect(document.body.textContent).toContain('second.txt');
});

it('does not reopen quick transfer when a lookup completes after navigation', async () => {
  let finish!: (value: Awaited<ReturnType<typeof api.getTransfer>>) => void;
  vi.spyOn(api, 'getTransfer').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const router = await mount(QuickTransfer, '/toys/transfer', { toys: true });
  fill('[aria-label="6 位数字取件码"]', '123456');
  button('提取').click();
  await router.push('/compose');
  await flush();
  const time = new Date().toISOString();
  finish({ code: '123456', textContent: 'hello', fileName: null, fileMime: null, fileSize: null,
    createdAt: time, expiresAt: time });
  await flush();
  expect(router.currentRoute.value.path).toBe('/compose');
});

it('reconciles chat replies and missed messages when returning to the foreground', async () => {
  vi.spyOn(api, 'getChatMessages').mockResolvedValueOnce({ items: [chatRow(1),
    { ...chatRow(2), replyPreview: { id: '1', authorName: 'A', content: 'old text' } }] })
    .mockResolvedValue({ items: [chatRow(3)], deletedIds: ['1'] });
  await mount(ChatRoom, '/chat');
  expect(document.body.textContent).toContain('old text');
  document.dispatchEvent(new Event('visibilitychange'));
  await flush();
  expect(document.body.textContent).not.toContain('old text');
  expect(document.body.textContent).toContain('原消息已撤回');
  expect(document.body.textContent).toContain('room-3');
});

it('applies recalls to messages and quotes on initial load and while paging through history', async () => {
  vi.spyOn(api, 'getChatMessages').mockResolvedValueOnce({
    items: [chatRow(2), { ...chatRow(3), replyPreview: { id: '1', authorName: 'A', content: 'stale preview' } }],
    deletedIds: ['1'], hasMore: true,
  }).mockResolvedValueOnce({ items: [chatRow(1)], deletedIds: ['2'] });
  await mount(ChatRoom, '/chat');
  expect(document.body.textContent).not.toContain('stale preview');
  expect(document.body.textContent).toContain('原消息已撤回');
  button('更早消息').click();
  await flush();
  expect(document.body.textContent).not.toContain('room-1');
  expect(document.body.textContent).not.toContain('room-2');
  expect(document.body.textContent).toContain('room-3');
});

it('isolates pending sends and drafts when switching chat accounts', async () => {
  vi.spyOn(api, 'getChatMessages').mockResolvedValue({ items: [] });
  let finish!: (value: Awaited<ReturnType<typeof api.sendChatMessage>>) => void;
  vi.spyOn(api, 'sendChatMessage').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await mount(ChatRoom, '/chat');
  const input = fill('[aria-label="聊天消息"]', 'my draft');
  useAuthStore().markSessionExpired();
  await flush();
  useAuthStore().applySessionUser({ id: 'me', name: 'Me', permissions: '31', role: 'user', level: 1, exp: 0 });
  await flush();
  expect(input.value).toBe('my draft');
  input.form!.dispatchEvent(new Event('submit'));
  useAuthStore().applySessionUser({ id: 'other', name: 'Other', permissions: '31', role: 'user', level: 1, exp: 0 });
  await flush();
  expect(input.value).toBe('');
  fill('[aria-label="聊天消息"]', 'my draft');
  await nextTick();
  expect(button('发送').disabled).toBe(false);
  finish({ message: chatRow(123) });
  await flush();
  expect(document.body.textContent).not.toContain('room-123');
  expect(input.value).toBe('my draft');
});

it('does not let a chat send receipt advance the server cursor', async () => {
  const get = vi.spyOn(api, 'getChatMessages')
    .mockResolvedValueOnce({ items: [chatRow(1)] })
    .mockResolvedValue({ items: [chatRow(2), chatRow(3)] });
  vi.spyOn(api, 'sendChatMessage').mockResolvedValue({ message: chatRow(3) });
  await mount(ChatRoom, '/chat');
  const input = document.querySelector<HTMLInputElement>('[aria-label="聊天消息"]')!;
  input.value = 'reply';
  input.dispatchEvent(new Event('input'));
  input.form!.dispatchEvent(new Event('submit'));
  fill('[aria-label="聊天消息"]', 'next message');
  await vi.advanceTimersByTimeAsync(5300);
  expect(input.value).toBe('next message');
  expect(get).toHaveBeenLastCalledWith(expect.objectContaining({ afterId: '1' }));
  const rows = document.querySelectorAll('[data-chat-row]');
  expect(rows).toHaveLength(3);
  expect(rows[1].textContent).toContain('room-2');
});

it('keeps a chat receipt that arrived before the initial history page', async () => {
  let finish!: (value: Awaited<ReturnType<typeof api.getChatMessages>>) => void;
  vi.spyOn(api, 'getChatMessages').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  vi.spyOn(api, 'sendChatMessage').mockResolvedValue({ message: chatRow(2) });
  await mount(ChatRoom, '/chat');
  const input = fill('[aria-label="聊天消息"]', 'room-2');
  input.form!.dispatchEvent(new Event('submit'));
  await flush();
  finish({ items: [chatRow(1)] });
  await flush();
  const rows = document.querySelectorAll('[data-chat-row]');
  expect(rows).toHaveLength(2);
  expect(rows[0].textContent).toContain('room-1');
  expect(rows[1].textContent).toContain('room-2');
});

it('loads history beyond 300 rows and pages back to live chat', async () => {
  const rows = Array.from({ length: 330 }, (_, i) => chatRow(i + 1));
  vi.spyOn(api, 'getChatMessages').mockImplementation(async (q = {}) => {
    const limit = q.limit ?? 50;
    if (q.afterId) {
      const after = Number(q.afterId);
      return { items: rows.slice(after, after + limit), hasMore: after + limit < rows.length };
    }
    const end = q.beforeId ? Number(q.beforeId) - 1 : rows.length;
    return { items: rows.slice(Math.max(0, end - limit), end), hasMore: end > limit };
  });
  await mount(ChatRoom, '/chat');
  for (let i = 0; i < 7; i++) {
    button('更早消息').click();
    await flush();
  }
  expect(document.querySelectorAll('[data-chat-row]')).toHaveLength(300);
  expect(document.querySelector('[data-chat-row]')?.textContent).toContain('room-1');
  button('较新消息').click();
  await flush();
  expect(document.querySelectorAll('[data-chat-row]')[299].textContent).toContain('room-330');
  expect(document.body.textContent).not.toContain('较新消息');
});

it('refills a drained review page instead of reporting a false empty state', async () => {
  const queue = vi.spyOn(api, 'adminReviewQueue')
    .mockResolvedValueOnce({ items: [{ ...post, status: 'pending' }], hasMore: true, nextCursor: 'more' })
    .mockResolvedValueOnce({ items: [{ ...post, id: '13', title: 'second page', status: 'pending' }] });
  vi.spyOn(api, 'adminPostStatus').mockResolvedValue({ updated: true });
  await mount(ReviewQueue, '/admin/review');
  const selected = document.querySelector<HTMLButtonElement>('.review-row[aria-current="true"]')!;
  selected.focus();
  selected.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', altKey: true, bubbles: true }));
  await flush();
  expect(queue).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'more' }));
  expect(document.body.textContent).toContain('second page');
});

it('changes the displayed poll state at its deadline', async () => {
  vi.spyOn(api, 'getPost').mockResolvedValue({ post: {
    ...post, poll: { options: [{ label: 'one' }, { label: 'two' }], expiresAt: new Date(Date.now() + 5000).toISOString() },
  } });
  vi.spyOn(api, 'getComments').mockResolvedValue({ items: [] });
  await mount(PostDetail, '/post/12');
  expect(document.body.textContent).not.toContain('已截止');
  await vi.advanceTimersByTimeAsync(5100);
  expect(document.body.textContent).toContain('已截止');
});

it('continues a thread independently of root comment pagination', async () => {
  vi.spyOn(api, 'getPost').mockResolvedValue({ post });
  const root = { id: 'root', postId: post.id, content: 'root comment', createdAt: post.createdAt };
  const a = { ...root, id: 'a', content: 'first reply', replyToId: root.id };
  const b = { ...a, id: 'b', content: 'second reply' };
  const get = vi.spyOn(api, 'getComments')
    .mockResolvedValueOnce({ items: [{ ...root, replies: [a], nextReplyOffset: 1 }], hasMore: false })
    .mockResolvedValueOnce({ items: [{ ...root, replies: [b], nextReplyOffset: null }] });
  await mount(PostDetail, '/post/12');
  button('加载更多回复').click();
  await flush();
  expect(get).toHaveBeenLastCalledWith('12', { rootId: 'root', replyOffset: 1 });
  expect(document.body.textContent).toMatch(/first reply.*second reply/s);
  expect(document.body.textContent).not.toContain('加载更多回复');
});

it.each([['/', Feed], ['/articles', Articles]] as const)(
  'uses the latest feed at %s?sort=hot without requesting recommendations when disabled',
  async (path, view) => {
    const recommend = vi.spyOn(api, 'getRecommend').mockResolvedValue({ items: [] });
    const list = vi.spyOn(api, 'listPosts').mockResolvedValue({ items: [post] });
    await mount(view, path + '?sort=hot', { recommend: false });
    expect(document.body.textContent).not.toContain('热门');
    if ('postKind' in recommendQuerySchema.shape) {
      expect(document.querySelector('.wall-kinds [aria-current="page"]')?.textContent?.trim()).toBe('全部');
    } else {
      expect(document.querySelector('[role=tab][aria-selected=true], .feed-heading h2')?.textContent?.trim()).toBe('最新');
    }
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ sort: 'latest' }));
    expect(document.body.textContent).toContain('original');
    expect(list).toHaveBeenCalledOnce();
    expect(recommend).not.toHaveBeenCalled();
  }
);

it('publishes an ordinary post when polls are switched off with a poll draft open', async () => {
  const create = vi.spyOn(api, 'createPost').mockResolvedValue({ post, status: 'published', expAwarded: 10 });
  await mount(ComposeView, '/compose?postKind=article', { levels: false });
  fill('#compose-title', 'hello');
  fill('#compose-body', 'body');
  const toggle = Array.from(document.querySelectorAll('label')).find(el => el.textContent?.includes('添加投票'))!;
  toggle.querySelector('input')!.click();
  await flush();
  expect(document.querySelector('[aria-label="投票有效期"]')).not.toBeNull();
  const site = useSiteStore();
  site.config.plugins.polls = false;
  await flush();
  expect(document.body.textContent).not.toContain('添加投票');
  expect(document.querySelector('[aria-label="投票有效期"]')).toBeNull();
  button('发布').click();
  await flush();
  expect(create).toHaveBeenCalledOnce();
  expect(Object.keys(create.mock.calls[0]![0]).filter(k => k.startsWith('poll'))).toEqual([]);
  expect(site.toasts.some(t => t.message.includes('EXP'))).toBe(false);
});

it('hides legacy polls but keeps the post body and author identity', async () => {
  vi.spyOn(api, 'getPost').mockResolvedValue({ post: {
    ...post, authorRole: 'admin', authorIsVerified: true, poll: { options: [{ label: 'poll-one' }, { label: 'poll-two' }] },
  } });
  vi.spyOn(api, 'getComments').mockResolvedValue({ items: [] });
  await mount(PostDetail, '/post/12', { levels: false, polls: false });
  const article = document.querySelector('article')!;
  expect(article.textContent).toContain('body');
  expect(article.textContent).not.toContain('poll-one');
  expect(article.querySelector('[aria-label="用户认证"]')).not.toBeNull();
  expect(article.querySelector('[aria-label="管理员 (Admin)"]')).not.toBeNull();
});

it('keeps check-in and verification in the profile without levels, and avoids invite requests when disabled', async () => {
  vi.spyOn(api, 'listPosts').mockResolvedValue({ items: [] });
  vi.spyOn(api, 'getUserProfile').mockResolvedValue({ user: { id: 'me', name: 'Me', role: 'user', permissions: '31', level: 2, exp: 30 } });
  const invites = vi.spyOn(api, 'listInvites').mockResolvedValue({ codes: [], quota: 2, usedCount: 0, remaining: 2 });
  await mount(Me, '/me', { levels: false, invites: false, checkin: true });
  Object.assign(useAuthStore().user!, { isVerified: true, customTitles: [{ id: 't', name: '历史称号', color: '#112233' }] });
  button('设置').click();
  await flush();
  expect(document.querySelector('[aria-label="用户认证"]')).not.toBeNull();
  expect(document.body.textContent).toContain('累计打卡');
  expect(document.body.textContent).not.toMatch(/历史称号|Lv\d|EXP|邀请码/);
  expect(invites).not.toHaveBeenCalled();
});

it('registers without the stale invite field when invites are switched off', async () => {
  await mount(AuthModal, '/');
  const site = useSiteStore();
  const auth = useAuthStore();
  site.config.requireInviteCode = true;
  site.config.registrationMode = 'account';
  vi.spyOn(site, 'loadBootstrap').mockResolvedValue(undefined);
  const register = vi.spyOn(auth, 'register').mockResolvedValue(auth.user!);
  auth.openAuthModal('register');
  await flush();
  fill('#auth-nickname', 'New');
  fill('#auth-password', 'valid-pass');
  fill('#auth-invite', 'stale-invite');
  site.config.plugins.invites = false;
  await flush();
  expect(document.querySelector('#auth-invite')).toBeNull();
  document.querySelector<HTMLInputElement>('#auth-agree')!.click();
  document.querySelector('form')!.dispatchEvent(new Event('submit'));
  await flush();
  expect(register).toHaveBeenCalledWith({ name: 'New', password: 'valid-pass' });
});

it('appends the next search page using the server offset', async () => {
  const search = vi.spyOn(api, 'search')
    .mockResolvedValueOnce({ items: [post], hasMore: true, nextOffset: 30 })
    .mockResolvedValueOnce({ items: [{ ...post, id: '13', title: 'extra' }], hasMore: false, nextOffset: null });
  await mount(Articles, '/articles?q=example');
  button('加载更多').click();
  await flush();
  expect(search).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 30 }));
  expect(document.body.textContent).toContain('extra');
  expect(document.body.textContent).toContain('已显示全部');
});


it('does not claim that a private draft is saved or discard it on cancelled navigation', async () => {
  const router = await mount(ComposeView, '/compose?postKind=article');
  const title = document.querySelector<HTMLInputElement>('#compose-title')!;
  title.value = 'unfinished';
  title.dispatchEvent(new Event('input'));
  await vi.advanceTimersByTimeAsync(600);
  expect(usePrefsStore().readComposeDraft('me')?.title).toBe('unfinished');
  document.querySelector<HTMLInputElement>('input[value="private"]')!.click();
  await flush();
  expect(document.body.textContent).not.toContain('已自动保存');
  expect(document.body.textContent).toContain('仅本次保留');
  expect(usePrefsStore().readComposeDraft('me')).toBeNull();
  const unload = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(true);
  const leaving = router.push('/post/12');
  await flush();
  expect(confirmState.open).toBe(true);
  resolveConfirm(false);
  await leaving;
  expect(router.currentRoute.value.path).toBe('/compose');
  expect(title.value).toBe('unfinished');
});

it('waits for an identity before accepting edits and reports failed storage writes', async () => {
  await mount(ComposeView, '/compose?postKind=article');
  const auth = useAuthStore();
  auth.applySessionUser(null);
  await flush();
  expect(document.querySelector('#compose-title')).toBeNull();
  auth.applySessionUser({ id: 'new', name: 'New', permissions: '31', role: 'user', level: 1, exp: 0 });
  await flush();
  vi.spyOn(usePrefsStore(), 'saveComposeDraft').mockReturnValue(null);
  const title = document.querySelector<HTMLInputElement>('#compose-title')!;
  title.value = 'new draft';
  title.dispatchEvent(new Event('input'));
  await vi.advanceTimersByTimeAsync(600);
  expect(title.value).toBe('new draft');
  expect(document.body.textContent).toContain('保存失败');
});

it('keeps loaded articles when the next page fails and retries that offset', async () => {
  const list = vi.spyOn(api, 'listPosts')
    .mockResolvedValueOnce({ items: [post], hasMore: true, nextOffset: 20 })
    .mockRejectedValueOnce(new Error('failed'))
    .mockResolvedValueOnce({ items: [{ ...post, id: '13', title: 'extra' }], hasMore: false, nextOffset: null });
  await mount(Articles, '/articles');
  button('加载更多').click();
  await flush();
  expect(document.querySelectorAll('article')).toHaveLength(1);
  expect(document.body.textContent).not.toContain('加载更多');
  button('重试').click();
  await flush();
  expect(list.mock.calls.map(args => args[0]?.offset)).toEqual([0, 20, 20]);
  expect(document.querySelectorAll('article')).toHaveLength(2);
});

it('renders the article before comments resolve and retries only the failed comments', async () => {
  const load = vi.spyOn(api, 'getPost').mockResolvedValue({ post });
  let rejectComments!: (error: Error) => void;
  const comments = vi.spyOn(api, 'getComments')
    .mockImplementationOnce(() => new Promise((_, reject) => { rejectComments = reject; }))
    .mockResolvedValueOnce({ items: [] });
  await mount(PostDetail, '/post/12');
  expect(document.querySelector('article')?.textContent).toContain('original');
  expect(document.querySelector('#comments')?.textContent).toContain('加载中');
  rejectComments(new Error('failed'));
  await flush();
  expect(document.body.textContent).not.toContain('暂无评论');
  button('重试').click();
  await flush();
  expect(comments).toHaveBeenCalledTimes(2);
  expect(load).toHaveBeenCalledTimes(1);
  expect(document.querySelector('#comments')?.textContent).toContain('暂无评论');
});

it('returns to the mobile inbox when the room parameter disappears', async () => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  vi.spyOn(api, 'listConversations').mockResolvedValue({ items: [] });
  vi.spyOn(api, 'getChatMessages').mockResolvedValue({ items: [] });
  const router = await mount(Messages, '/messages?room=1');
  expect(document.body.textContent).toContain('同步中');
  await router.push('/messages');
  await flush();
  expect(document.body.textContent).not.toContain('同步中');
  expect(document.body.textContent).toContain('新私信');
});

it.each([
  ['射人先射马，擒贼先擒王。 —— 前出塞·其六', '射人先射马，擒贼先擒王。', '—— 前出塞·其六'],
  ['山高水长', '山高水长', undefined],
])('keeps the full check-in quote and separates its source when present: %s', async (dailyQuote, text, source) => {
  vi.spyOn(api, 'getCheckinStatus').mockResolvedValue({
    checkedInToday: true, streak: 8, totalCheckins: 8,
    todayRecord: { checkinDate: getShanghaiDateKey(), luckTier: '平', dailyQuote },
  });
  await mount(Checkin, '/', { checkin: true });
  const widget = document.querySelector('[aria-label="每日打卡"]')!;
  expect(widget.textContent).toContain(text);
  expect(widget.querySelector('cite')?.textContent).toBe(source);
});

it('rolls yesterday’s check-in over at Shanghai midnight even when refresh fails', async () => {
  const status = vi.spyOn(api, 'getCheckinStatus')
    .mockResolvedValueOnce({ checkedInToday: true, streak: 3, totalCheckins: 3 })
    .mockRejectedValueOnce(new Error('offline'));
  await mount(Checkin, '/', { checkin: true });
  expect(document.body.textContent).toContain('已打卡');
  vi.setSystemTime(Date.now() + 86_400_000);
  document.dispatchEvent(new Event('visibilitychange'));
  await flush();
  expect(status).toHaveBeenCalledTimes(2);
  expect(button('打卡').disabled).toBe(false);
  expect(useAuthStore().user?.checkedInToday).toBe(false);
});

it('does not count a late check-in receipt for yesterday as a check-in for today', async () => {
  const status = vi.spyOn(api, 'getCheckinStatus')
    .mockResolvedValueOnce({ checkedInToday: false, streak: 0, totalCheckins: 0 })
    .mockResolvedValue({ checkedInToday: false, streak: 1, totalCheckins: 1 });
  let finish!: (value: Awaited<ReturnType<typeof api.doCheckin>>) => void;
  vi.spyOn(api, 'doCheckin').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await mount(Checkin, '/', { checkin: true });
  const yesterday = getShanghaiDateKey();
  button('打卡').click();
  vi.setSystemTime(Date.now() + 86_400_000);
  document.dispatchEvent(new Event('visibilitychange'));
  await flush();
  finish({ lastCheckinDate: yesterday, streak: 1, totalCheckins: 1, expAwarded: 1,
    luckValue: 10, luckTier: 'old', dailyQuote: 'yesterday' });
  await flush();
  expect(status).toHaveBeenLastCalledWith({ fresh: true });
  expect(useAuthStore().user?.checkedInToday).toBe(false);
  expect(button('打卡').disabled).toBe(false);
  expect(document.body.textContent).toContain('连续打卡 1 天');
  expect(document.body.textContent).not.toContain('yesterday');
});

it('revalidates a stale check-in when the widget is enabled on a later day', async () => {
  const status = vi.spyOn(api, 'getCheckinStatus')
    .mockResolvedValue({ checkedInToday: false, streak: 0, totalCheckins: 1 });
  await mount(Checkin, '/', { checkin: false });
  useAuthStore().updateLocalExpLevel({ checkedInToday: true, lastCheckinDate: '2020-01-01' });
  useSiteStore().config.plugins.checkin = true;
  await flush();
  expect(status).toHaveBeenCalledWith({ fresh: true });
  expect(button('打卡').disabled).toBe(false);
});

it('does not display a zero-minute relative timestamp', () => {
  vi.useFakeTimers();
  expect(formatRelativeTime(Date.now() - 59_999)).toBe('刚刚');
  expect(formatRelativeTime(Date.now() - 60_000)).toBe('1 分钟前');
});

it.each([false, true])('refreshes duplicate poll submissions without reusing the cached post (multiple=%s)', async multiple => {
  const poll = { multiple, options: [{ label: 'one' }, { label: 'two' }], totalVotes: 0 };
  const read = vi.spyOn(api, 'getPost').mockResolvedValueOnce({ post: { ...post, poll } })
    .mockResolvedValue({ post: { ...post, poll: { ...poll, totalVotes: 1 } }, hasVoted: true, votedIndices: [0] });
  vi.spyOn(api, 'getComments').mockResolvedValue({ items: [] });
  vi.spyOn(api, 'castVote').mockRejectedValue(new ApiError('已投票', { status: 409, code: 'ALREADY_VOTED' }));
  await mount(PostDetail, '/post/12');
  button('one').click();
  await flush();
  if (multiple) {
    expect(button('one').getAttribute('aria-pressed')).toBe('true');
    expect(button('two').getAttribute('aria-pressed')).toBe('false');
    button('投票').click();
    await flush();
  }
  expect(read).toHaveBeenLastCalledWith('12', { fresh: true });
  expect(document.body.textContent).toContain('1 票');
});

it('reopens the visibility editor with the submitted recipients when PATCH returns only a count', async () => {
  vi.spyOn(api, 'getPost').mockResolvedValue({
    post: { ...post, visibility: 'selected', allowedUserIds: ['old'] }, isOwner: true,
  });
  vi.spyOn(api, 'getComments').mockResolvedValue({ items: [] });
  vi.spyOn(api, 'updatePostVisibility').mockResolvedValue({ id: '12', visibility: 'selected', allowedCount: 1 });
  await mount(PostDetail, '/post/12');
  const open = async () => {
    document.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.click();
    await flush();
    button('可见范围').click();
    await flush();
  };
  await open();
  fill('[aria-label="指定可见用户"]', 'new-name');
  button('保存').click();
  await flush();
  await open();
  expect(document.querySelector<HTMLInputElement>('[aria-label="指定可见用户"]')?.value).toBe('new-name');
});
