// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createPinia } from 'pinia';
import { createApp, h, nextTick, type App } from 'vue';
import * as client from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import siteLogo from '/logo.svg';
import CustomTitleBadges from '../web/components/CustomTitleBadges.vue';

const user: client.SessionUser = {
  id: '448', name: '小语', role: 'user', permissions: '31', level: 3, exp: 250, isVerified: true,
  createdAt: '2026-10-31T16:00:00Z',
  customTitles: [
    { name: '澄海潮汐', id: 'gxsc-frame:tide', color: '#2484c6' },
    { name: '话题领航者', id: 'award', color: '#dc9538' },
  ],
};
const card = { grade: '初二', cohort: '2028 届', department: '学部', motto: '保留好奇心' };
const payload = { card, lost: 1, saved: 7 };
let app: App | undefined;

async function mount() {
  // Keep cold Vite transforms outside the DOM assertion timeout.
  await import('../web/components/CampusProfile.vue');
  const pinia = createPinia();
  const auth = useAuthStore(pinia);
  auth.applySessionUser(user);
  const site = useSiteStore(pinia);
  site.config.plugins.levels = true;
  vi.spyOn(client.api, 'getUserProfile').mockResolvedValue({ user, stats: { posts: 20, likes: 103 } });
  app = createApp({
    render: () => h('section', { class: 'profile-summary' }, [h('div', h(CustomTitleBadges))]),
  }).use(pinia);
  app.mount(document.body.appendChild(document.createElement('div')));
  await vi.waitFor(() => expect(document.querySelector('.profile-summary > .gxsc-campus')?.textContent).toContain(card.motto));
  return auth;
}
afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

it('mounts the campus card in the personal summary, reflects session data and edits a motto once', async () => {
  const updated = { ...card, motto: '求知' };
  const api = vi.spyOn(client, 'apiRequest').mockResolvedValueOnce(structuredClone(payload)).mockResolvedValueOnce({ card: updated });
  await mount();
  expect(document.querySelector('.pass-head > img')?.getAttribute('src')).toBe(siteLogo);
  expect(document.querySelector('.pass-member [data-gxsc-frame=tide]')).not.toBeNull();
  expect(document.querySelector('.pass-foot')?.textContent).toContain('话题领航者');
  expect(document.querySelector('.meta')?.textContent).toContain('2026/11/01');
  expect(document.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe('50');
  expect(Array.from(document.querySelectorAll('.campus-stats dd'), el => el.textContent)).toEqual(['20', '103', '1', '7']);
  document.querySelector<HTMLButtonElement>('[data-edit=motto]')!.click();
  await nextTick();
  const input = document.querySelector<HTMLInputElement>('input[name=motto]')!;
  input.value = updated.motto;
  input.dispatchEvent(new Event('input'));
  input.form!.requestSubmit();
  input.form!.requestSubmit();
  await vi.waitFor(() => expect(document.querySelector('.motto p')?.textContent).toContain(updated.motto));
  expect(api).toHaveBeenCalledTimes(2);
  expect(api).toHaveBeenLastCalledWith('/api/gxsc/campus-profile', { method: 'POST', body: updated });
});

it('discards a private card and any late saves when the account changes', async () => {
  let finish!: (value: unknown) => void;
  vi.spyOn(client, 'apiRequest')
    .mockResolvedValueOnce(structuredClone(payload))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ ...payload, card: { ...card, motto: '新账号' } });
  const auth = await mount();
  document.querySelector<HTMLButtonElement>('[data-edit=card]')!.click();
  await nextTick();
  document.querySelector('form')!.requestSubmit();
  auth.applySessionUser({ ...user, id: '999', name: '同学', level: 6, exp: 1500, isVerified: false });
  await vi.waitFor(() => expect(document.body.textContent).toContain('新账号'));
  finish({ card });
  await nextTick();
  expect(document.body.textContent).not.toContain(card.motto);
  expect(document.body.textContent).not.toContain('已通过站内身份认证');
  expect(document.body.textContent).toContain('已满级');
  auth.applySessionUser(null);
  await nextTick();
  expect(document.querySelector('.gxsc-campus')).toBeNull();
});
