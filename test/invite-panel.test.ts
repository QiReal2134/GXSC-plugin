// @vitest-environment jsdom
import { createPinia } from 'pinia';
import { createApp, nextTick } from 'vue';
import { expect, it, vi } from 'vitest';
import { api } from '@web/api/client';
import { resolveConfirm } from '@web/composables/useConfirm';
import { useSiteStore } from '@web/stores/site';
import InviteCodesPanel from '../web/components/InviteCodesPanel.vue';

const activeInvite = {
  id: 'demo', code: 'DEMO2345', usedCount: 1, maxUses: 3,
  note: null, createdAt: '2026-01-01T00:00:00Z', expiresAt: null, isRevoked: false,
};
const page = {
  codes: [activeInvite], activeCount: 1, usedCount: 4, quota: 6, remaining: 2, allocatable: 0,
};

it('uses the same private link for copying and QR and reports registered vs allocated invitations', async () => {
  const list = vi.spyOn(api, 'listInvites').mockResolvedValue(page);
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'));
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const link = `https://campus.example/#invite=${activeInvite.code}`;
  const makeLink = (code: string) => `https://campus.example/#invite=${code}`;
  const qrSource = vi.fn(() => 'data:image/gif;base64,R0lGODlh');
  const app = createApp(InviteCodesPanel, { embedded: false, makeLink, qrSource }).use(createPinia());
  const root = document.createElement('div');
  try {
    app.mount(root);
    await Promise.resolve();
    await nextTick();
    expect(root.querySelector('h1')?.textContent).toBe('邀请同学');
    const stats = root.querySelector('[role=status]')!.textContent;
    expect(stats).toContain('已成功邀请 4 人');
    expect(stats).toContain('剩余 2 / 6 个名额');
    expect(stats).toContain('可分配 0 个');
    expect(root.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(true);
    const buttons = Array.from(root.querySelectorAll('button'));
    const copy = buttons.find(btn => btn.textContent?.trim() === '复制链接')!;
    copy.click();
    expect(writeText).toHaveBeenCalledWith(link);
    expect(qrSource).not.toHaveBeenCalled();
    const qr = buttons.find(btn => btn.textContent?.trim() === '二维码')!;
    qr.click();
    await nextTick();
    expect(qr.getAttribute('aria-expanded')).toBe('true');
    expect(qrSource).toHaveBeenCalledWith(link);
    expect(root.querySelector('img')?.getAttribute('src')).toMatch(/^data:image\/gif/);
    expect(root.querySelector('figcaption')?.textContent).toContain('还可邀请 2 人');
    qr.click();
    copy.click();
    await Promise.resolve();
    await nextTick();
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector<HTMLInputElement>('input[readonly]')?.value).toBe(link);
  } finally {
    app.unmount();
    list.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('removes an expired QR, refreshes released quota and never shares exhausted or revoked codes', async () => {
  vi.useFakeTimers();
  const before = {
    ...page,
    codes: [
      { ...activeInvite, expiresAt: new Date(Date.now() + 5000).toISOString() },
      { ...activeInvite, id: 'disabled', isRevoked: true },
      { ...activeInvite, id: 'used', usedCount: 3 },
    ],
  };
  const after = { ...before, activeCount: 0, allocatable: 2 };
  const list = vi.spyOn(api, 'listInvites').mockResolvedValueOnce(before).mockResolvedValue(after);
  const app = createApp(InviteCodesPanel, { qrSource: () => 'data:image/gif;base64,R0lGODlh' }).use(createPinia());
  const root = document.createElement('div');
  try {
    app.mount(root);
    await Promise.resolve();
    await nextTick();
    const create = root.querySelector<HTMLButtonElement>('button[type=submit]')!;
    expect(create.disabled).toBe(true);
    expect(root.querySelectorAll('[aria-expanded]')).toHaveLength(1);
    root.querySelector<HTMLButtonElement>('[aria-expanded]')!.click();
    await nextTick();
    expect(root.querySelector('img')).toBeTruthy();
    await vi.advanceTimersByTimeAsync(5100);
    expect(root.querySelector('img')).toBeNull();
    expect(root.textContent).toContain('已过期');
    expect(root.textContent).not.toContain('复制链接');
    expect(list).toHaveBeenCalledTimes(2);
    expect(create.disabled).toBe(false);
    expect(root.querySelector<HTMLInputElement>('#inv-max-uses')?.max).toBe('2');
  } finally {
    app.unmount();
    list.mockRestore();
    vi.useRealTimers();
  }
});

it('caps QR seats by the account quota and stops sharing when the quota runs out', async () => {
  const list = vi.spyOn(api, 'listInvites')
    .mockResolvedValueOnce({ ...page, quota: 5, remaining: 1 })
    .mockResolvedValueOnce({ ...page, quota: 5, usedCount: 5, remaining: 0 });
  const app = createApp(InviteCodesPanel, { qrSource: () => 'data:image/gif;base64,R0lGODlh' }).use(createPinia());
  const root = document.createElement('div');
  try {
    app.mount(root);
    await Promise.resolve();
    await nextTick();
    root.querySelector<HTMLButtonElement>('[aria-expanded]')!.click();
    await nextTick();
    expect(root.querySelector('figcaption')?.textContent).toContain('还可邀请 1 人');
    root.querySelector<HTMLButtonElement>('button[type=button]')!.click();
    await Promise.resolve();
    await nextTick();
    expect(root.querySelector('img')).toBeNull();
    expect(root.textContent).not.toContain('复制链接');
    expect(root.textContent).toContain('名额已用完');
    expect(root.textContent).toContain('作废');
  } finally {
    app.unmount();
    list.mockRestore();
  }
});

it('keeps legacy query links and embedded headings without host-provided QR support', async () => {
  const list = vi.spyOn(api, 'listInvites').mockResolvedValue(page);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const app = createApp(InviteCodesPanel).use(createPinia());
  const root = document.createElement('div');
  try {
    app.mount(root);
    await Promise.resolve();
    await nextTick();
    expect(root.querySelector('h2')?.textContent).toBe('我的邀请码');
    expect(root.textContent).not.toContain('二维码');
    Array.from(root.querySelectorAll('button')).find(btn => btn.textContent?.trim() === '复制链接')!.click();
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/?invite=${activeInvite.code}`);
  } finally {
    app.unmount();
    list.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('refreshes available seats after the account quota changes while creating a code', async () => {
  const invite = { ...activeInvite, usedCount: 0, maxUses: 1 };
  const list = vi.spyOn(api, 'listInvites')
    .mockResolvedValueOnce({ codes: [], quota: null, remaining: null, usedCount: 0 })
    .mockResolvedValueOnce({ codes: [invite], quota: 3, remaining: 3, usedCount: 0 });
  const create = vi.spyOn(api, 'createInvite').mockResolvedValue({ invite, quota: 3, remaining: 3, usedCount: 0 });
  const app = createApp(InviteCodesPanel).use(createPinia());
  const root = document.createElement('div');
  try {
    app.mount(root);
    await Promise.resolve();
    await nextTick();
    root.querySelector('form')!.dispatchEvent(new Event('submit'));
    await vi.waitFor(() => expect(root.querySelector<HTMLInputElement>('#inv-max-uses')!.max).toBe('2'));
    expect(root.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(false);
    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    app.unmount();
    list.mockRestore();
    create.mockRestore();
  }
});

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

it('derives activeCount and allocatable from active codes against legacy cores (PLG-FE-4)', async () => {
  // Legacy core omits activeCount and allocatable
  const list = vi.spyOn(api, 'listInvites').mockResolvedValue({
    codes: [
      activeInvite, // 2 seats still allocated (maxUses=3, usedCount=1)
      { ...activeInvite, id: 'revoked', isRevoked: true, maxUses: 5, usedCount: 0 },
      { ...activeInvite, id: 'expired', expiresAt: '2020-01-01T00:00:00Z', maxUses: 5, usedCount: 0 },
    ],
    usedCount: 4,
    quota: 6,
    remaining: 2,
  });
  const app = createApp(InviteCodesPanel).use(createPinia());
  const root = document.createElement('div');
  try {
    app.mount(root);
    await Promise.resolve();
    await nextTick();
    // 2 remaining - 2 allocated in activeInvite = 0 allocatable -> submit must be disabled
    expect(root.querySelector('[role=status]')?.textContent).toContain('可分配 0 个');
    expect(root.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(true);
  } finally {
    app.unmount();
    list.mockRestore();
  }
});

it('ignores out-of-order listInvites responses and suppresses success toast when revoke refresh fails (PLG-FE-4)', async () => {
  vi.useFakeTimers();
  let resolveSlow!: (value: typeof page) => void;
  const expiringSoon = {
    ...activeInvite,
    id: 'exp-soon',
    code: 'EXP12345',
    expiresAt: new Date(Date.now() + 5000).toISOString(),
  };
  const list = vi.spyOn(api, 'listInvites')
    .mockResolvedValueOnce({ ...page, codes: [expiringSoon] })
    .mockImplementationOnce(() => new Promise(done => { resolveSlow = done; }))
    .mockResolvedValueOnce({ ...page, codes: [{ ...activeInvite, id: 'newer', code: 'NEWER123' }] })
    .mockRejectedValueOnce(new Error('network lost'));
  const revoke = vi.spyOn(api, 'revokeInvite').mockResolvedValue({ revoked: true, id: 'newer' });
  const pinia = createPinia();
  const app = createApp(InviteCodesPanel).use(pinia);
  const root = document.createElement('div');
  try {
    app.mount(root);
    await Promise.resolve();
    await nextTick();
    await nextTick();
    expect(root.textContent).toContain('EXP12345');

    // Open revoke confirm dialog while expiry timer triggers background loadInvites (slow #2)
    const findBtn = (label: string) =>
      Array.from(root.querySelectorAll('button')).find(b => b.textContent?.trim() === label)!;
    findBtn('作废').click();
    await nextTick();
    await vi.advanceTimersByTimeAsync(5100);
    // Slow #2 is now in flight; confirm revoke -> revoke succeeds & triggers loadInvites #3 (newer)
    resolveConfirm(true);
    await Promise.resolve();
    await Promise.resolve();
    await nextTick();
    await Promise.resolve();
    await nextTick();
    await nextTick();
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(root.textContent).toContain('NEWER123');

    // Now stale slow #2 resolves AFTER #3 -> loadSeq must ignore it!
    resolveSlow({ ...page, codes: [{ ...activeInvite, id: 'stale', code: 'STALE999' }] });
    await Promise.resolve();
    await nextTick();
    expect(root.textContent).toContain('NEWER123');
    expect(root.textContent).not.toContain('STALE999');

    // Revoke NEWER123 where follow-up loadInvites #4 fails -> must NOT fire '邀请码已作废' toast
    const site = useSiteStore(pinia);
    site.toasts = [];
    findBtn('作废').click();
    await nextTick();
    resolveConfirm(true);
    await Promise.resolve();
    await Promise.resolve();
    await nextTick();
    await Promise.resolve();
    await nextTick();
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(root.textContent).toContain('加载邀请码失败');
    expect(site.toasts.some(t => t.message.includes('邀请码已作废'))).toBe(false);
  } finally {
    app.unmount();
    list.mockRestore();
    revoke.mockRestore();
    vi.useRealTimers();
  }
});
