import type { PluginDefinition, PluginFlags } from '../../shared/plugins';

export const GXSC_INSTALLED = true;
export const PLUGIN_DEFINITIONS: readonly PluginDefinition[] = [
  { id: 'game', label: '游戏', apiPrefixes: ['/api/game'] },
  { id: 'toys', label: '小工具', apiPrefixes: ['/api/toys'] },
  { id: 'chat', label: '公共聊天室', apiPrefixes: ['/api/chat'] },
  { id: 'checkin', label: '每日签到', apiPrefixes: ['/api/checkin'] },
  { id: 'levels', label: '等级称号', apiPrefixes: ['/api/admin/titles'] },
  { id: 'invites', label: '邀请码', apiPrefixes: ['/api/auth/invites'] },
  { id: 'polls', label: '投票', apiPrefixes: ['/api/vote'] },
  // /api/recommend/pin is shared with ordinary post pinning.
  { id: 'recommend', label: '个性化推荐', apiPrefixes: [], apiPaths: ['/api/recommend'] },
];

export const FORUM_PLUGINS: Readonly<PluginFlags> = {
  game: false, toys: false, chat: false, checkin: false,
  levels: true, invites: true, polls: true, recommend: true,
};
export const LEGACY_PLUGINS: Readonly<PluginFlags> = {
  game: true, toys: true, chat: true, checkin: true,
  levels: true, invites: true, polls: true, recommend: true,
};
