import { isPluginEnabled, type PluginFlags } from '@shared/plugins';

export interface PlayLinkItem {
  id: 'toys';
  label: string;
  to: string;
  icon: 'sparkles';
  match: (path: string) => boolean;
}

export const playLinks: readonly PlayLinkItem[] = [
  { id: 'toys', label: '小工具', to: '/toys', icon: 'sparkles', match: (path: string) => path === '/toys' || path.startsWith('/toys/') },
];

export function getVisiblePlayLinks(config: { plugins?: Partial<PluginFlags> }): PlayLinkItem[] {
  return playLinks.filter((link) => isPluginEnabled(config, link.id));
}
