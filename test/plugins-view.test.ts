// @vitest-environment jsdom
import { createPinia, setActivePinia } from 'pinia';
import { createApp, h, nextTick } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SITE_CONFIG, type SiteConfig } from '@shared/constants';
import { GAME_INSTALLED, PLUGIN_DEFINITIONS, type PluginFlags } from '@shared/plugins';
import { api, ApiError } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';
import PluginsView from '../web/views/admin/PluginsView.vue';
import ConfigView from '@web/views/admin/ConfigView.vue';

function mountPluginsView(initialPlugins: Partial<PluginFlags>, requireInviteCode = false) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const site = useSiteStore();
  site.applyConfig({ plugins: initialPlugins, requireInviteCode });

  const app = createApp(PluginsView).use(pinia);
  if (requireInviteCode) app.use(createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }],
  }));
  const root = document.createElement('div');
  app.mount(root);

  return { app, root, site };
}

describe('PluginsView', () => {
  it('saves partial plugin toggle, disables controls while saving, and updates store on success', async () => {
    const { app, root, site } = mountPluginsView({
      game: false,
      toys: true,
      chat: false,
      checkin: false,
    });

    let resolveSave!: (value: { config: SiteConfig }) => void;
    const updateSpy = vi.spyOn(api, 'adminUpdateConfig').mockImplementation(
      () =>
        new Promise<{ config: SiteConfig }>((resolve) => {
          resolveSave = resolve;
        })
    );

    try {
      for (const def of PLUGIN_DEFINITIONS) {
        expect(root.textContent).toContain(def.label);
      }
      expect(root.textContent).toContain(`已启用 5/${PLUGIN_DEFINITIONS.length}`);

      const switches = Array.from(root.querySelectorAll<HTMLButtonElement>('button[role=switch]'));
      expect(switches).toHaveLength(PLUGIN_DEFINITIONS.length);

      const id = GAME_INSTALLED ? 'game' : 'chat';
      const label = GAME_INSTALLED ? '游戏' : '公共聊天室';
      root.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click();
      await nextTick();

      expect(updateSpy).toHaveBeenCalledWith({ plugins: { [id]: true } });
      expect(switches.every((btn) => btn.disabled)).toBe(true);
      expect(site.isPluginEnabled(id)).toBe(false);

      resolveSave({
        config: {
          ...site.config,
          plugins: { ...site.config.plugins, [id]: true },
        },
      });
      await Promise.resolve();
      await nextTick();

      expect(site.isPluginEnabled(id)).toBe(true);
      expect(switches.every((btn) => !btn.disabled)).toBe(true);
      expect(root.textContent).toContain(`已启用 6/${PLUGIN_DEFINITIONS.length}`);
      expect(site.toasts.some((t) => t.type === 'success')).toBe(true);
    } finally {
      app.unmount();
      updateSpy.mockRestore();
    }
  });

  it('keeps previous state and notifies on save failure', async () => {
    const { app, root, site } = mountPluginsView({
      game: false,
      toys: true,
      chat: false,
      checkin: false,
    });

    const updateSpy = vi
      .spyOn(api, 'adminUpdateConfig')
      .mockRejectedValueOnce(new ApiError('保存失败', { status: 500 }));

    try {
      const toysSwitch = root.querySelector<HTMLButtonElement>('button[aria-label="小工具"]')!;
      expect(toysSwitch.getAttribute('aria-checked')).toBe('true');

      toysSwitch.click();
      await Promise.resolve();
      await nextTick();

      expect(updateSpy).toHaveBeenCalledWith({ plugins: { toys: false } });
      expect(site.isPluginEnabled('toys')).toBe(true);
      expect(toysSwitch.getAttribute('aria-checked')).toBe('true');
      expect(toysSwitch.disabled).toBe(false);
      expect(root.textContent).toContain(`已启用 5/${PLUGIN_DEFINITIONS.length}`);
      expect(site.toasts.some((t) => t.type === 'error' && t.message === '保存失败')).toBe(true);
    } finally {
      app.unmount();
      updateSpy.mockRestore();
    }
  });

  it('locks the invite switch when codes are mandatory without changing registration policy', async () => {
    const { app, site, root } = mountPluginsView({ invites: true }, true);
    const update = vi.spyOn(api, 'adminUpdateConfig');
    try {
      const toggle = root.querySelector<HTMLButtonElement>('button[aria-label="邀请码"]')!;
      expect(toggle.disabled).toBe(true);
      expect(root.querySelector('a[href="/admin/config"]')?.textContent).toContain('注册需邀请码');
      toggle.click();
      expect(update).not.toHaveBeenCalled();
      expect(site.config.requireInviteCode).toBe(true);
      site.applyConfig({ requireInviteCode: false });
      await nextTick();
      expect(toggle.disabled).toBe(false);
      expect(root.querySelector('a[href="/admin/config"]')).toBeNull();
    } finally {
      app.unmount();
      update.mockRestore();
    }
  });
});

it('uses server plugin flags in site settings and never sends hidden or unrelated fields', async () => {
  const pinia = createPinia();
  const site = useSiteStore(pinia);
  site.applyConfig({ plugins: { invites: false } });
  const get = vi.spyOn(api, 'getConfig').mockResolvedValue({ ...DEFAULT_SITE_CONFIG });
  const update = vi.spyOn(api, 'adminUpdateConfig').mockResolvedValue({ config: {
    ...DEFAULT_SITE_CONFIG, allowAnonymous: true, siteName: '另一个管理员的新站名',
    plugins: { ...DEFAULT_SITE_CONFIG.plugins, invites: false },
  } });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/admin/config', component: ConfigView }, { path: '/admin/plugins', component: PluginsView }],
  });
  await router.push('/admin/config');
  const app = createApp(RouterView).use(pinia).use(router);
  for (const name of ['TCard', 'TAlert', 'TButton', 'TInput', 'TRadio', 'TRadioButton', 'TRadioGroup', 'TTag', 'TTextarea']) {
    app.component(name, (_, { slots }) => h(name === 'TButton' ? 'button' : 'div', slots.default?.()));
  }
  const root = document.createElement('div');
  try {
    app.mount(root);
    await Promise.resolve();
    await nextTick();
    expect(site.isPluginEnabled('invites')).toBe(true);
    root.querySelector<HTMLButtonElement>('button[aria-label="注册需邀请码"]')!.click();
    site.applyConfig({ plugins: { invites: false } });
    await nextTick();
    expect(root.querySelector('[aria-label="注册需邀请码"]')).toBeNull();
    root.querySelector<HTMLButtonElement>('button[aria-label="允许匿名"]')!.click();
    await nextTick();
    Array.from(root.querySelectorAll('button')).find((b) => b.textContent?.trim() === '保存')!.click();
    await Promise.resolve();
    await nextTick();
    expect(update).toHaveBeenCalledWith({ allowAnonymous: true });
    expect(site.config.siteName).toBe('另一个管理员的新站名');
    expect(site.config.requireInviteCode).toBe(false);
  } finally {
    app.unmount();
    get.mockRestore();
    update.mockRestore();
  }
});
