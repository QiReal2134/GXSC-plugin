// @vitest-environment jsdom
import { GAME_INSTALLED } from '@shared/plugins';
import { recommendQuerySchema } from '@shared/schemas/post';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, h, type App } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import CommunityLayout from '@web/components/CommunityLayout.vue';
import { extensionRoutes } from '@web/installed';
import { version as coreVersion } from '../../package.json';
import PlayLinks from '../web/components/PlayLinks.vue';
import { startSkins } from '../web/festivals/skin';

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
      .map(name => ({
        name: name.replace('/', '-'),
        path: name === 'feed' ? '/' : '/' + name + (name.startsWith('toys/') ? '/:code?' : ''),
        component: { render: () => null },
      })),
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

it('keeps tools shortcuts and sidebar behavior consistent across nested routes', async () => {
  const router = await mount('/toys');
  // The expanded layout was introduced with post kinds in Cardien 2.28.
  const expanded = 'postKind' in recommendQuerySchema.shape;
  function checkSidebar() {
    if (expanded) expect(document.querySelector('aside')).toBeNull();
    else expect(document.querySelector('aside')?.textContent).toContain('打卡');
  }
  const current = () => Array.from(document.querySelectorAll('.nav-shortcuts [aria-current="page"]'), a => a.getAttribute('href'));
  expect(current()).toEqual(['/toys']);
  expect(document.querySelector('aside')?.textContent).toContain('打卡');
  for (const path of ['/toys/transfer/123456', '/toys/quiz?create=1', '/toys/ama']) {
    await router.push(path);
    expect(current()).toEqual(expanded ? ['/toys'] : []);
    checkSidebar();
  }
  await router.push('/messages');
  expect(current()).toEqual([]);
  checkSidebar();
  if (GAME_INSTALLED) {
    await router.push('/game');
    expect(current()).toEqual(['/game']);
    checkSidebar();
  }
  await router.push('/');
  expect(current()).toEqual([]);
  expect(document.querySelector('aside')?.textContent).toContain('打卡');
});

it('updates Christmas visibility at Beijing midnight and preserves regular desktop tools', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-26T23:59:59.500+08:00'));
  const stop = startSkins();
  try {
    await mount('/boards');
    expect(document.querySelector('nav[aria-label="板块"]')).toBeNull();
    const links = () => Array.from(document.querySelectorAll('aside a'), a => a.getAttribute('href'));
    const regular = ['/toys', ...(GAME_INSTALLED ? ['/game'] : []), '/toys/transfer', '/toys/quiz', '/toys/ama'];
    const christmas = extensionRoutes.find(route => route.name === 'toys-christmas')!;
    expect(christmas.meta?.showInTools).toBe(true);
    expect(links()).toEqual([...regular, '/toys/christmas']);
    await vi.advanceTimersByTimeAsync(550);
    expect(christmas.meta?.showInTools).toBe(false);
    // During a plugin-first upgrade, the 2.28.0 sidebar still lists every registered toy.
    expect(links()).toEqual(coreVersion === '2.28.0' ? [...regular, '/toys/christmas'] : regular);
  } finally {
    stop();
    vi.useRealTimers();
  }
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
