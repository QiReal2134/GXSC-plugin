// Only touch the host's rendered content. Never reparse markdown or interpolate HTML.
export const mentionSurfaces = [
  '[data-moment-body]', '[data-comment-body]',
  'article .md-prose', '#comments .md-prose', '.post-row .post-body > p',
  '.post-row .post-body h3 > a', '.gxsc-chat-message', 'div.whitespace-pre-wrap[title]',
  '#comments .ds-cv-comment span:last-child', '.profile-main article h3 + p',
].join(',');

const mentionPattern = /(^|[\s，。！？、：；“”「」『』（）【】《》,.!?;:()[\]{}])@([\p{L}\p{N}_][\p{L}\p{M}\p{N}_·-]{0,31})(?![\p{L}\p{M}\p{N}_·-])/gu;

export function highlightMentions(el: Element) {
  const reply = el.matches('#comments .ds-cv-comment span:last-child');
  if (reply && !el.textContent?.startsWith('回复 @')) return;
  if (!el.textContent?.includes('@')) return;
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.nodeValue?.includes('@')) continue;
    const parent = node.parentElement;
    if (!parent || parent.closest('pre,code,kbd,button,textarea,svg,math,.gxsc-mention,[contenteditable]')) continue;
    if (parent.closest('a') && !el.matches('.post-body h3 > a')) continue;
    nodes.push(node as Text);
  }
  for (const node of nodes) {
    const source = node.data;
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    for (const hit of source.matchAll(mentionPattern)) {
      const start = hit.index + hit[1]!.length;
      const name = hit[2]!;
      fragment.append(source.slice(cursor, start));
      // Do not nest controls inside the post's own link or resolve anonymous reply labels.
      const chip = document.createElement(el.closest('a, .profile-main') || reply ? 'span' : 'button');
      if (chip instanceof HTMLButtonElement) {
        chip.type = 'button';
        chip.dataset.mention = name;
        chip.setAttribute('aria-label', '查看 @' + name + ' 的资料');
      }
      chip.className = 'gxsc-mention';
      chip.textContent = '@' + name;
      fragment.append(chip);
      cursor = start + 1 + name.length;
    }
    if (cursor) {
      fragment.append(source.slice(cursor));
      node.replaceWith(fragment);
    }
  }
}
