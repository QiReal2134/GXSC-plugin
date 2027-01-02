// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { festivalDay, parseChoice } from '../web/festivals/calendar';
import { selectSkin, skinTitle, startSkins } from '../web/festivals/skin';
import { highlightMentions, mentionSurfaces } from '../web/mentions';

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

it('switches at midnight in Shanghai and rolls the New Year label forward on December 31', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-30T15:59:59.500Z'));
  const stop = startSkins();
  try {
    const html = document.documentElement;
    expect(html.dataset.gxscFestival).toBeUndefined();
    await vi.advanceTimersByTimeAsync(550);
    expect(skinTitle.value).toBe('岁启新章 · 2027 新年限定');
    expect(html.dataset.gxscFestival).toBe('newyear');
    selectSkin('winter');
    await vi.advanceTimersByTimeAsync(4 * 86400_000);
    expect(html.dataset.gxscFestival).toBe('winter');
    selectSkin('off');
    await nextTick();
    expect(html.dataset.gxscFestival).toBeUndefined();
    selectSkin('auto');
    expect(skinTitle.value).toBe('');
    expect(parseChoice('constructor')).toBe('auto');
  } finally { stop(); }
});

it('handles lunar holidays, including overlapping Mid-Autumn and National Day, without a fixed year', () => {
  const at = (day: string) => festivalDay(Date.parse(day + 'T00:00:00+08:00')).active;
  expect(at('2027-02-04')).toBeNull();
  expect(at('2027-02-05')).toBe('spring');
  expect(at('2027-02-11')).toBe('spring');
  expect(at('2027-02-12')).toBeNull();
  expect(at('2027-06-09')).toBe('dragon');
  expect(at('2028-10-03')).toBe('moon');
  expect(at('2028-10-04')).toBe('national');
  expect(at('2028-12-25')).toBe('winter');
  expect(at('2028-12-27')).toBeNull();
});

it('decorates plain mentions only once without changing links, literal text or code', () => {
  const el = document.createElement('div');
  el.innerHTML = '<p>@伟大的Yuyi，@林同学！ test@school.cn /@path <a href="/link">@link</a> <code>@code</code></p>';
  el.append(' <img onerror="nothing"> @hello_2');
  const original = el.textContent;
  highlightMentions(el);
  highlightMentions(el);
  expect(el.textContent).toBe(original);
  expect(Array.from(el.querySelectorAll('button'), b => b.dataset.mention)).toEqual(['伟大的Yuyi', '林同学', 'hello_2']);
  expect(el.querySelector('img, a button, code button')).toBeNull();
});

it('highlights moment and inline comment text while leaving author labels alone', () => {
  const root = document.createElement('div');
  root.innerHTML = '<article><p data-moment-body>你好 @小雨</p></article>' +
    '<section class="inline-thread"><strong>@作者</strong><span data-comment-body>谢谢 @小林</span></section>';
  root.querySelectorAll(mentionSurfaces).forEach(highlightMentions);
  expect(Array.from(root.querySelectorAll('button'), b => b.dataset.mention)).toEqual(['小雨', '小林']);
});
