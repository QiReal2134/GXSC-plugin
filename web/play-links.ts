import { isPluginEnabled, type PluginFlags, type PluginId } from '@shared/plugins';

export interface PlayLinkItem {
  id: Extract<PluginId, 'game' | 'toys'>;
  label: string;
  to: string;
  icon: 'gamepad' | 'sparkles';
  match: (path: string) => boolean;
}

export const playLinks: readonly PlayLinkItem[] = [
  { id: 'game', label: '游戏', to: '/game', icon: 'gamepad', match: (path: string) => path === '/game' },
  { id: 'toys', label: '小工具', to: '/toys', icon: 'sparkles', match: (path: string) => path === '/toys' || path.startsWith('/toys/') },
];

export function getVisiblePlayLinks(config: { plugins?: Partial<PluginFlags> }): PlayLinkItem[] {
  return playLinks.filter((link) => isPluginEnabled(config, link.id));
}

let gamePrefetched = false;
export function preloadGameAssets() {
  if (gamePrefetched || typeof document === 'undefined') return;
  gamePrefetched = true;
  for (const href of [
    '/game/js/audio.js',
    '/game/js/worlds.js',
    '/game/js/sprites-inline.js',
    '/game/js/engine.js',
    '/game/js/renderer.js',
  ]) {
    if (document.querySelector(`link[rel="preload"][href="${href}"]`)) continue;
    const link = document.createElement('link');
    link.rel = 'preload';
    link.as = 'script';
    link.href = href;
    document.head.appendChild(link);
  }
}
