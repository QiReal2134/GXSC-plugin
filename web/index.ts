import './components/invite-frames.css';
import './festivals/skins.css';
import './community.css';
import { isChristmas, startSkins } from './festivals/skin';
import { defineAsyncComponent } from 'vue';
import type { RouteRecordRaw } from 'vue-router';
export { getVisiblePlayLinks } from './play-links';

// Run only in the host page. Wait for Cardien to install Pinia before accessing stores.
if (typeof document !== 'undefined') {
  const root = document.getElementById('app');
  if (root) {
    const stopSkins = startSkins();
    let stopEnhancing: (() => void) | undefined;
    let disposed = false;
    void import('./enhance').then(({ enhance }) => {
      if (!disposed) stopEnhancing = enhance(root);
    });
    import.meta.hot?.dispose(() => {
      disposed = true;
      stopEnhancing?.();
      stopSkins();
    });
  }
}

export const hasGxscPlugin = true;
export const extensionRoutes: RouteRecordRaw[] = [
  {
    path: '/chat',
    name: 'chat',
    component: { render: () => null },
    meta: { layout: 'app', plugin: 'chat', title: '公共聊天室' },
  },
  {
    path: '/toys',
    name: 'toys',
    component: () => import('./views/toys/ToysView.vue'),
    meta: { layout: 'app', plugin: 'toys', title: '小工具' },
  },
  {
    path: '/toys/transfer/:code?',
    name: 'toys-transfer',
    component: () => import('./views/toys/QuickTransferView.vue'),
    meta: { layout: 'app', plugin: 'toys', title: '极速快传' },
  },
  {
    path: '/toys/quiz/:code?',
    name: 'toys-quiz',
    component: () => import('./views/toys/CompatibilityQuizView.vue'),
    meta: { layout: 'app', plugin: 'toys', title: '默契考验' },
  },
  {
    path: '/toys/christmas/:code?',
    name: 'toys-christmas',
    component: () => import('./christmas/TreeView.vue'),
    meta: {
      layout: 'app', plugin: 'toys', title: '圣诞树留言箱',
      get showInTools() { return isChristmas.value; },
    },
  },
  {
    path: '/toys/ama/:code?',
    name: 'toys-ama',
    component: () => import('./views/toys/TruthChallengeView.vue'),
    meta: { layout: 'app', plugin: 'toys', title: '真心话挑战' },
  },
];
export const extensionAdminRoutes: RouteRecordRaw[] = [
  {
    path: 'titles',
    name: 'admin-titles',
    component: () => import('./views/admin/TitlesView.vue'),
    meta: { layout: 'admin', adminCap: 'manageTitles', plugin: 'levels', title: '称号库' },
  },
  {
    path: 'plugins',
    name: 'admin-plugins',
    component: () => import('./views/admin/PluginsView.vue'),
    meta: { layout: 'admin', adminCap: 'manageConfig', title: 'GXSC 扩展' },
  },
];

export const CustomTitleBadges = defineAsyncComponent(() => import('./components/CustomTitleBadges.vue'));
export const InviteCodesPanel = defineAsyncComponent(() => import('./components/InviteCodesPanel.vue'));
export const ChatRoomPanel = defineAsyncComponent(() => import('./components/ChatRoomPanel.vue'));
export { default as PlayLinks } from './components/PlayLinks.vue';
export { default as CheckinHeroWidget } from './components/CheckinHeroWidget.vue';
export const PollPanel = defineAsyncComponent(() => import('./components/PollPanel.vue'));
export const PollEditor = defineAsyncComponent(() => import('./components/PollEditor.vue'));
