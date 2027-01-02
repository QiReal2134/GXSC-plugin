import { h, render, watch } from 'vue';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import IconSvg from '@web/components/IconSvg.vue';
import { equippedFrame } from './frames';
import { openSkins } from './festivals/skin';
import { suggestMentions } from './mention-suggestions';
import { highlightMentions, mentionSurfaces } from './mentions';

const menuSelector = '#topbar-more-menu';
const avatarSelector = '.site-header a[href="/me"] .av';
const targets = [menuSelector, avatarSelector, mentionSurfaces].join(',');

function addSkinMenu(menu: Element) {
  if (menu.querySelector('.gxsc-festival-button')) return;
  const button = document.createElement('button');
  button.className = 'gxsc-festival-button';
  button.type = 'button';
  button.setAttribute('role', 'menuitem');
  button.setAttribute('aria-haspopup', 'dialog');
  const icon = document.createElement('span');
  render(h(IconSvg, { name: 'sparkles', size: 18 }), icon);
  button.append(icon, '节日皮肤');
  button.onclick = () => {
    const trigger = document.querySelector<HTMLButtonElement>('[aria-controls="topbar-more-menu"]');
    trigger?.click();
    trigger?.focus({ preventScroll: true });
    void openSkins();
  };
  menu.insertBefore(button, menu.lastElementChild);
}

// Cardien API 1 has no content-render or topbar slots. Observe only newly
// inserted subtrees, with a single listener for mention buttons, including SPA updates.
export function enhance(root: HTMLElement) {
  const auth = useAuthStore();
  const site = useSiteStore();
  const frame = () => auth.isLoggedIn && site.isPluginEnabled('levels')
    ? equippedFrame(auth.user?.customTitles) : undefined;
  function decorate(el: Element) {
    if (el.matches(menuSelector)) addSkinMenu(el);
    else if (el.matches(avatarSelector)) {
      const wrapper = el.parentElement;
      if (!wrapper) return;
      const id = frame();
      if (id) wrapper.dataset.gxscFrame = id;
      else delete wrapper.dataset.gxscFrame;
    } else highlightMentions(el);
  }
  function visit(node: Node) {
    if (node instanceof Element) {
      if (node.matches(targets)) decorate(node);
      node.querySelectorAll(targets).forEach(decorate);
    }
  }
  function clicked(event: MouseEvent) {
    const button = event.target instanceof Element && event.target.closest<HTMLButtonElement>('button.gxsc-mention');
    if (button && !button.hasAttribute('aria-busy')) {
      void import('./mention-profile').then(m => m.openMention(button));
    }
  }
  const suggestions = suggestMentions(root);
  const stop = watch(frame, () => root.querySelectorAll(avatarSelector).forEach(decorate));
  const observer = new MutationObserver(records => {
    suggestions.checkFocus();
    for (const record of records) {
      if (record.target instanceof Element && record.target.matches(mentionSurfaces)) {
        if (Array.from(record.addedNodes).some(n => n.textContent?.includes('@') &&
          !(n instanceof Element && n.matches('.gxsc-mention')))) highlightMentions(record.target);
      }
      record.addedNodes.forEach(visit);
    }
  });
  visit(root);
  observer.observe(root, { subtree: true, childList: true });
  root.addEventListener('click', clicked);
  return () => {
    stop();
    suggestions.stop();
    observer.disconnect();
    root.removeEventListener('click', clicked);
  };
}
