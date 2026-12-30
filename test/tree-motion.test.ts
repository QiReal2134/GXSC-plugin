// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { compileStyle } from 'vue/compiler-sfc';
import { afterEach, expect, it } from 'vitest';

afterEach(() => {
  document.documentElement.removeAttribute('data-motion');
  document.body.replaceChildren();
});

it('keeps lights static and hides snow when motion is reduced at runtime', () => {
  const filename = resolve(__dirname, '../web/christmas/tree.css');
  const { code, errors } = compileStyle({
    source: readFileSync(filename, 'utf8'), filename, id: 'data-v-tree', scoped: true,
  });
  expect(errors).toEqual([]);
  const style = document.createElement('style');
  style.textContent = code;
  const spark = document.createElement('i');
  spark.className = 'spark';
  spark.setAttribute('data-v-tree', '');
  const flake = document.createElement('i');
  flake.className = 'flake';
  flake.setAttribute('data-v-tree', '');
  flake.style.animationDuration = '8s';
  document.body.append(style, spark, flake);
  for (const motion of ['reduce', 'reduced']) {
    document.documentElement.dataset.motion = motion;
    expect(getComputedStyle(spark).animation).toBe('none');
    expect(getComputedStyle(spark).display).not.toBe('none');
    expect(getComputedStyle(flake).display).toBe('none');
    document.documentElement.removeAttribute('data-motion');
    expect(getComputedStyle(spark).animation).toContain('shine');
    expect(getComputedStyle(flake).display).not.toBe('none');
  }
});
