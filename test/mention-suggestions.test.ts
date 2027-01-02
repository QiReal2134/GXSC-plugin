// @vitest-environment jsdom
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import { expect, it, vi } from 'vitest';
import { api } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { suggestMentions } from '../web/mention-suggestions';

it('offers public participants from the active inline discussion only', async () => {
  setActivePinia(createPinia());
  useAuthStore().applySessionUser({ id: 'u', name: '小文', role: 'user', level: 1, permissions: '31', exp: 0 });
  const follows = vi.spyOn(api, 'getFollows').mockResolvedValue({
    following: [], followingCount: 0, followers: [], followerCount: 0,
  });
  const root = document.body.appendChild(document.createElement('div'));
  root.innerHTML = '<article class="post-row"><strong data-comment-author>其他讨论</strong></article>' +
    '<article class="post-row"><button class="post-author"><span class="byline-name"><span>小文</span></span></button>' +
    '<section class="inline-thread"><strong data-comment-author>小雨</strong><strong>匿名用户</strong><textarea></textarea></section></article>';
  const field = root.querySelector('textarea')!;
  const controls = suggestMentions(root);
  try {
    field.focus();
    field.value = '@';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(Array.from(document.querySelectorAll('[role=option]'), el => el.textContent))
      .toEqual(['@小文', '@小雨']));
  } finally {
    controls.stop();
    root.remove();
    follows.mockRestore();
  }
});

it('inserts names at the caret, keeps email addresses alone and closes on logout', async () => {
  setActivePinia(createPinia());
  const auth = useAuthStore();
  auth.applySessionUser({ id: 'u', name: '小文', role: 'user', level: 1, permissions: '31', exp: 0 });
  const getFollows = vi.spyOn(api, 'getFollows').mockResolvedValue({
    following: [{ id: 'f', name: '小雨' }], followingCount: 1, followers: [], followerCount: 0,
  });
  const root = document.body.appendChild(document.createElement('div'));
  const field = root.appendChild(document.createElement('textarea'));
  field.className = 'compose-body';
  const controls = suggestMentions(root);
  function type(value: string) {
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }
  try {
    field.focus();
    type('hello@');
    expect(getFollows).not.toHaveBeenCalled();
    type('谢谢 @小');
    await vi.waitFor(() => expect(document.querySelector('[role=option]')?.textContent).toBe('@小雨'));
    expect(getFollows).toHaveBeenCalledWith();
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(field.value).toBe('谢谢 @小雨 ');
    expect(document.querySelector('[role=listbox]')).toBeNull();
    type('@');
    await vi.waitFor(() => expect(document.querySelector('[role=listbox]')).not.toBeNull());
    auth.applySessionUser(null);
    await nextTick();
    expect(document.querySelector('[role=listbox]')).toBeNull();
  } finally {
    controls.stop();
    root.remove();
    getFollows.mockRestore();
  }
});
