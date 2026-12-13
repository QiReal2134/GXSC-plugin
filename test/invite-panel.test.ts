// @vitest-environment jsdom
import { createPinia } from 'pinia';
import { createApp, nextTick } from 'vue';
import { expect, it, vi } from 'vitest';
import { api } from '@web/api/client';
import InviteCodesPanel from '../web/components/InviteCodesPanel.vue';

it('distinguishes an unavailable invitation list from an empty list and allows a refresh', async () => {
  const list = vi.spyOn(api, 'listInvites')
    .mockResolvedValueOnce({} as Awaited<ReturnType<typeof api.listInvites>>)
    .mockResolvedValueOnce({ codes: [], usedCount: 0, remaining: 1, quota: 1 });
  const app = createApp(InviteCodesPanel).use(createPinia());
  const root = document.createElement('div');
  try {
    app.mount(root);
    await Promise.resolve();
    await nextTick();
    const submit = root.querySelector<HTMLButtonElement>('button[type=submit]')!;
    expect(submit.disabled).toBe(true);
    expect(root.textContent).toContain('加载邀请码失败');
    expect(root.textContent).not.toContain('暂未生成邀请码');
    root.querySelector<HTMLButtonElement>('button[type=button]')!.click();
    await Promise.resolve();
    await nextTick();
    expect(list).toHaveBeenCalledTimes(2);
    expect(submit.disabled).toBe(false);
    // Vue waits for the outgoing list transition before inserting the empty state.
    await vi.waitFor(() => {
      expect(root.textContent).toContain('暂未生成邀请码');
      expect(root.querySelector('[role=alert]')).toBeNull();
    });
  } finally {
    app.unmount();
    list.mockRestore();
  }
});
