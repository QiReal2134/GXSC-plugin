// @vitest-environment jsdom
import { createPinia } from 'pinia';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, nextTick, type App } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import * as client from '@web/api/client';
import { resolveConfirm } from '@web/composables/useConfirm';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import InviteCampaignBanner from '../web/components/InviteCampaignBanner.vue';
import type { InviteCampaign } from '../shared/invite-campaign';

const url = '/api/auth/invites/campaign';
const user: client.SessionUser = { id: 'alice', name: '小语', role: 'user', permissions: '31', level: 1, exp: 0 };
const page: InviteCampaign = {
  count: 15, frames: [], equippedFrame: null, title: null, levelsEnabled: true, pollsEnabled: true,
  ideas: [{ id: 'idea', name: '星空', description: '蓝与紫', votes: 3, voted: false, mine: false, canRemove: false }],
  hasMore: false,
};

let app: App | undefined;
async function mount(guest = false) {
  const pinia = createPinia();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/invites', component: { render: () => null } }],
  });
  await router.push('/invites');
  app = createApp(InviteCampaignBanner).use(pinia).use(router);
  const auth = useAuthStore(pinia);
  const site = useSiteStore(pinia);
  Object.assign(site.config.plugins, { invites: true, levels: true, polls: true });
  auth.applySessionUser(guest ? null : { ...user });
  app.mount(document.body.appendChild(document.createElement('div')));
  return { auth, site };
}
function button(text: string) {
  const root = document.querySelector('[role=dialog]') ?? document;
  const result = Array.from(root.querySelectorAll('button')).find(b => b.textContent?.includes(text));
  expect(result, text).toBeDefined();
  return result!;
}
function type(label: string, value: string) {
  const input = document.querySelector<HTMLInputElement>('[aria-label="' + label + '"]')!;
  input.value = value;
  input.dispatchEvent(new Event('input'));
}
async function ready(text: string) {
  // The campaign dialog is imported on the first click, before it requests rewards.
  await vi.dynamicImportSettled();
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain(text);
    expect(document.querySelector('[aria-busy=true]')).toBeNull();
  });
}
afterEach(() => {
  resolveConfirm(false);
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

it('loads only on demand, gates the banner and never requests guest rewards', async () => {
  const api = vi.spyOn(client, 'apiRequest');
  const { auth, site } = await mount(true);
  button('查看详情').click();
  expect(auth.authModalOpen).toBe(true);
  expect(api).not.toHaveBeenCalled();
  site.config.plugins.levels = false;
  await nextTick();
  expect(document.body.textContent).not.toContain('自定义称号');
  site.config.plugins.invites = false;
  await nextTick();
  expect(document.querySelector('button')).toBeNull();
});

it('shows remaining registrations and does not offer a premature title or frame', async () => {
  vi.spyOn(client, 'apiRequest').mockResolvedValue({ ...page, count: 9 });
  await mount();
  button('查看详情').click();
  await ready('再邀请 1 人解锁自定义称号');
  expect(document.querySelector('input')).toBeNull();
  expect(button('澄海潮汐').disabled).toBe(true);
  expect(document.querySelectorAll('[data-gxsc-frame]')).toHaveLength(6);
});

it('confirms milestone spending, synchronizes the active badge and preserves a title draft', async () => {
  const badge = { id: 'gxsc-frame:tide', name: '澄海潮汐', color: '#2484C6' };
  const api = vi.spyOn(client, 'apiRequest')
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ user: { ...user, customTitles: [badge] } })
    .mockResolvedValueOnce({ ...page, frames: ['tide'], equippedFrame: 'tide' });
  const { auth } = await mount();
  button('查看详情').click();
  await ready('可领取 1 个');
  type('自定义称号', '云游者');
  button('澄海潮汐').click();
  expect(api).toHaveBeenCalledTimes(1);
  resolveConfirm(true);
  await ready('已佩戴 · 卸下');
  expect(api).toHaveBeenCalledWith(url + '/frame', { method: 'POST', body: { action: 'claim', frame: 'tide' } });
  expect(auth.user?.customTitles).toEqual([badge]);
  expect(document.querySelector('input')?.value).toBe('云游者');
  expect(button('星环漫游').disabled).toBe(true);
});

it('submits and votes once, shows owned posts and dismisses drafts on account switch', async () => {
  const idea = { ...page.ideas[0], id: 'new', name: '晚霞', description: '红色', mine: true, canRemove: true, votes: 0 };
  const api = vi.spyOn(client, 'apiRequest')
    .mockResolvedValueOnce(structuredClone(page))
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ ...page, ideas: [idea] });
  const { auth } = await mount();
  button('查看详情').click();
  await ready('可领取 1 个');
  button('装扮共创').click();
  await nextTick();
  const vote = button('3 票');
  vote.click();
  vote.click();
  await ready('4 票');
  expect(api).toHaveBeenCalledTimes(2);
  expect(api).toHaveBeenCalledWith(url + '/vote', { method: 'POST', body: { id: 'idea', voted: true } });
  button('我要投稿').click();
  await nextTick();
  type('头像框名称', idea.name);
  type('创意说明', idea.description);
  await nextTick();
  button('提交创意').click();
  await ready('我的投稿 1 / 3');
  expect(api).toHaveBeenCalledWith(url + '/ideas', { method: 'POST', body: { name: '晚霞', description: '红色' } });
  expect(document.querySelector('article button')?.textContent).toBe('删除');
  auth.applySessionUser({ ...user, id: 'bob' });
  await nextTick();
  expect(document.querySelector('[role=dialog]')).toBeNull();
  expect(document.body.textContent).not.toContain('晚霞');
});

it('never copies a late title refresh into another account', async () => {
  let finish!: (value: unknown) => void;
  const api = vi.spyOn(client, 'apiRequest')
    .mockResolvedValueOnce({ ...page, count: 10 })
    .mockResolvedValueOnce({ ok: true })
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ ...page, count: 10, title: '云游者' });
  const { auth } = await mount();
  button('查看详情').click();
  await ready('再邀请 5 人');
  type('自定义称号', '云游者');
  await nextTick();
  button('保存').click();
  await vi.waitFor(() => expect(typeof finish).toBe('function'));
  expect(api).toHaveBeenCalledWith(url + '/title', { method: 'POST', body: { title: '云游者' } });
  auth.applySessionUser({ ...user, id: 'bob' });
  finish({ user: { ...user, customTitles: [{ id: 'x', name: '云游者', color: '#000000' }] } });
  await nextTick();
  expect(auth.user?.customTitles).toBeUndefined();
});
