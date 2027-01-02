import { watch } from 'vue';
import { api } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';

const editors = 'textarea.compose-body, #comments textarea, .inline-thread textarea, input[aria-label="聊天消息"], input[aria-label="私信内容"], input[aria-label="新私信内容"]';
const participants = 'article button[aria-label="查看作者资料"] ~ div button.font-semibold, #comments button.font-semibold, #comments .font-semibold > button, [data-chat-row] button.truncate';
const inlineParticipants = 'button.post-author .byline-name > span:first-child, [data-comment-author]';
const query = /(?:^|[\s，。！？、：；“”「」『』（）【】《》,.!?;:()[\]{}])@([\p{L}\p{N}_·-]{0,24})$/u;
type Editor = HTMLTextAreaElement | HTMLInputElement;

// Suggestions use public names already in the discussion and the reader's
// following list. Keystrokes and partial names never leave the editor.
export function suggestMentions(root: HTMLElement) {
  const auth = useAuthStore();
  const menu = document.createElement('div');
  menu.className = 'gxsc-people ds-popover';
  menu.id = 'gxsc-people';
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', '提及用户');
  let editor: Editor | undefined;
  let selected = -1;
  let candidates: string[] = [];
  let seq = 0;
  let following: Promise<string[]> | undefined;

  function close() {
    seq++;
    menu.remove();
    editor?.removeAttribute('aria-controls');
    editor?.removeAttribute('aria-activedescendant');
    editor = undefined;
    selected = -1;
  }
  const stopWatching = watch([() => auth.currentUid, () => auth.isLoggedIn], () => {
    close();
    following = undefined;
  });

  function insert(name: string) {
    if (!editor || !menu.isConnected) return;
    const field = editor;
    const end = field.selectionStart!;
    const match = field.value.slice(0, end).match(query);
    close();
    if (!match) return;
    const start = end - match[1]!.length;
    field.setRangeText(name + ' ', start, end, 'end');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }

  async function input(event: Event) {
    const field = event.target;
    if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) || !field.matches(editors)) return;
    close();
    if (!auth.isLoggedIn || (event as InputEvent).isComposing || field.selectionStart !== field.selectionEnd) return;
    const end = field.selectionStart!;
    const match = field.value.slice(Math.max(end - 52, 0), end).match(query);
    if (!match) return;
    const term = match[1]!.toLowerCase();
    const request = seq;
    following ??= api.getFollows().then(result => result.following.map(person => person.name))
      .catch(() => [] as string[]);
    const names = await following;
    if (seq !== request || document.activeElement !== field || end !== field.selectionStart) return;
    const row = field.closest('.post-row');
    const people = row ? row.querySelectorAll(inlineParticipants) : root.querySelectorAll(participants);
    const local = Array.from(people, el => el.textContent?.trim() ?? '');
    candidates = [...new Set([...local, ...names])].filter(name =>
      /^[\p{L}\p{N}_][\p{L}\p{N}_·-]{0,23}$/u.test(name) && name.toLowerCase().includes(term) &&
      (field.maxLength < 0 || field.value.length + name.length + 1 - term.length <= field.maxLength)
    ).slice(0, 4);
    if (!candidates.length) return;
    editor = field;
    editor.setAttribute('aria-controls', menu.id);
    menu.replaceChildren(...candidates.map((name, index) => {
      const option = document.createElement('button');
      option.type = 'button';
      option.id = menu.id + '-' + index;
      option.tabIndex = -1;
      option.setAttribute('role', 'option');
      option.textContent = '@' + name;
      option.onpointerdown = e => e.preventDefault();
      option.onclick = () => insert(name);
      return option;
    }));
    document.body.appendChild(menu);
    const rect = field.getBoundingClientRect();
    const height = menu.offsetHeight;
    const bottom = window.visualViewport?.height ?? window.innerHeight;
    const top = rect.bottom + height + 10 < bottom ? rect.bottom + 6 : Math.min(rect.top - height - 6, bottom - height - 6);
    menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - menu.offsetWidth - 8)) + 'px';
    menu.style.top = Math.max(8, top) + 'px';
  }

  function keydown(event: KeyboardEvent) {
    if (!editor || event.target !== editor || event.isComposing) return;
    const key = event.key;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      const size = candidates.length;
      selected = key === 'ArrowDown' ? (selected + 1) % size : (selected <= 0 ? size - 1 : selected - 1);
      Array.from(menu.children).forEach((el, i) => el.setAttribute('aria-selected', String(i === selected)));
      editor.setAttribute('aria-activedescendant', menu.children[selected]!.id);
    } else if (key === 'Enter' && selected >= 0) insert(candidates[selected]!);
    else if (key === 'Escape') close();
    else {
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', 'Tab'].includes(key)) close();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  function reset() { close(); following = undefined; }
  root.addEventListener('input', input);
  root.addEventListener('keydown', keydown, true);
  root.addEventListener('focusout', reset);
  root.addEventListener('pointerdown', close);
  window.addEventListener('resize', close);
  window.addEventListener('scroll', close);
  return {
    checkFocus() { if (editor && !editor.isConnected) reset(); },
    stop() {
      stopWatching();
      reset();
      root.removeEventListener('input', input);
      root.removeEventListener('keydown', keydown, true);
      root.removeEventListener('focusout', reset);
      root.removeEventListener('pointerdown', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close);
    },
  };
}
