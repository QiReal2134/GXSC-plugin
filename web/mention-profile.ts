import { createApp, watch } from 'vue';
import { routerKey } from 'vue-router';
import { apiRequest } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import router from '@web/router';
import UserProfileModal from '@web/components/UserProfileModal.vue';

let current = 0;

export async function openMention(button: HTMLButtonElement) {
  const auth = useAuthStore();
  const site = useSiteStore();
  const uid = auth.currentUid;
  if (!auth.isLoggedIn || !uid) return auth.openAuthModal('login', '请先登录后查看资料');
  const seq = ++current;
  button.setAttribute('aria-busy', 'true');
  try {
    const result = await apiRequest<{ userId: string | null; ambiguous: boolean }>('/api/gxsc/mention', {
      method: 'POST', body: { name: button.dataset.mention },
    });
    if (seq !== current || !button.isConnected || !auth.isLoggedIn || uid !== auth.currentUid) return;
    if (!result.userId) {
      site.notify(result.ambiguous ? '有多位同名用户，无法确定提及的是谁' : '没有找到这位用户', 'info');
      return;
    }
    // Use the same profile, follow and DM controls as an ordinary author click.
    const host = document.createElement('div');
    const app = createApp(UserProfileModal, { open: true, userId: result.userId, onClose: close });
    const unwatch = watch([() => auth.currentUid, () => auth.isLoggedIn, router.currentRoute], close);
    function close() {
      unwatch();
      app.unmount();
      host.remove();
    }
    app.provide(routerKey, router).mount(document.body.appendChild(host));
  } catch {
    if (seq === current && uid === auth.currentUid) site.notify('暂时无法查看资料，请稍后再试', 'error');
  } finally {
    button.removeAttribute('aria-busy');
  }
}
