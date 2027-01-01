// @vitest-environment jsdom
import { GAME_INSTALLED } from '@shared/plugins';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, h, type App } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import CommunityLayout from '@web/components/CommunityLayout.vue';
import PlayLinks from '../web/components/PlayLinks.vue';

const siteConfig = vi.hoisted(() => ({
  value: { posterEnabled: false } as { posterEnabled: boolean; plugins?: Record<string, boolean> },
}));

vi.mock('@web/stores/site', () => ({
  useSiteStore: () => ({
    blocks: [{ id: '1', name: '校园', slug: 'school' }, { id: '2', name: '社团', slug: 'club' }],
    config: siteConfig.value,
    wallBlocked: false,
  }),
}));
vi.mock('@web/stores/auth', () => ({
  useAuthStore: () => ({ isLoggedIn: false }),
}));
vi.mock('../web/components/CheckinHeroWidget.vue', () => ({ default: { template: '<div>打卡</div>' } }));

let app: App | undefined;
async function mount(path: string, wide = true) {
  vi.stubGlobal('matchMedia', () => ({ matches: wide, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const router = createRouter({
    history: createMemoryHistory(),
    routes: ['feed', 'boards', 'articles', 'saved', 'messages', 'privacy', 'guidelines', 'game', 'toys', 'toys/quiz', 'toys/transfer', 'toys/ama', 'toys/christmas']
      .map(name => ({ name, path: name === 'feed' ? '/' : '/' + name, component: { render: () => null } })),
  });
  await router.push(path);
  app = createApp({ render: () => h(CommunityLayout, null, () => h(PlayLinks)) });
  app.use(router);
  app.mount(document.body.appendChild(document.createElement('div')));
  return router;
}

afterEach(() => {
  app?.unmount();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  siteConfig.value = { posterEnabled: false };
});

it('keeps the current query and marks just the selected board in the rail', async () => {
  const router = await mount('/articles?sort=hot&q=music&block=school');
  const nav = document.querySelector('nav[aria-label="板块"]')!;
  const current = () => Array.from(nav.querySelectorAll('[aria-current="page"]'), el => el.textContent?.trim());
  expect(current()).toEqual(['校园']);
  const club = Array.from(nav.querySelectorAll('a')).find(a => a.textContent?.trim() === '社团')!;
  await router.push(club.getAttribute('href')!);
  expect(router.currentRoute.value.query).toEqual({ sort: 'hot', q: 'music', block: 'club' });
  expect(current()).toEqual(['社团']);
  await router.push(nav.querySelector('a')!.getAttribute('href')!);
  expect(router.currentRoute.value.query).toEqual({ sort: 'hot', q: 'music' });
  expect(current()).toEqual(['全部帖子']);
});

it('keeps primary navigation stable and avoids duplicating the feed on desktop', async () => {
  const router = await mount('/');
  const links = () => Array.from(document.querySelectorAll('nav[aria-label="主要导航"] a'), a => a.getAttribute('href'));
  expect(links()).toEqual(['/', '/messages', '/saved', '/boards']);
  expect(document.querySelector('a[href="/articles"]')).toBeNull();
  await router.push('/articles?block=school');
  expect(links()).toEqual(['/', '/messages', '/saved', '/boards']);
  expect(document.querySelector('a[href="/articles"]')?.textContent).toContain('全部帖子');
});

it('avoids a second directory and keeps direct access to each toy on desktop', async () => {
  await mount('/boards');
  expect(document.querySelector('nav[aria-label="板块"]')).toBeNull();
  expect(Array.from(document.querySelectorAll('aside a'), a => a.getAttribute('href')))
    .toEqual(['/toys', ...(GAME_INSTALLED ? ['/game'] : []), '/toys/transfer', '/toys/quiz', '/toys/ama', '/toys/christmas']);
});

it('retains check-in and the installed mobile links without mounting the desktop tools', async () => {
  const router = await mount('/', false);
  expect(document.querySelector('aside')?.textContent).toContain('打卡');
  expect(document.querySelector('aside nav')).toBeNull();
  expect(Array.from(document.querySelectorAll(GAME_INSTALLED ? 'nav[aria-label="游戏与小工具"] a' : 'nav[aria-label="小工具"] a'), a => a.getAttribute('href')))
    .toEqual(GAME_INSTALLED ? ['/game', '/toys'] : ['/toys']);
  await router.push('/?q=music');
  expect(document.querySelector('aside')).toBeNull();
});

it('hides game, tools, check-in, and the empty aside when all plugins are disabled', async () => {
  siteConfig.value = {
    posterEnabled: false,
    plugins: { game: false, toys: false, chat: false, checkin: false },
  };
  await mount('/', true);
  expect(document.querySelector('aside')).toBeNull();
  expect(document.querySelector('a[href="/game"]')).toBeNull();
  expect(document.querySelector('a[href="/toys"]')).toBeNull();
  expect(document.body.textContent).not.toContain('打卡');
  app?.unmount();
  document.body.replaceChildren();
  await mount('/', false);
  expect(document.querySelector('aside')).toBeNull();
  expect(document.querySelector('nav[aria-label="游戏与小工具"]')).toBeNull();
  expect(document.querySelector('a[href="/game"]')).toBeNull();
  expect(document.querySelector('a[href="/toys"]')).toBeNull();
  expect(document.body.textContent).not.toContain('打卡');
});
