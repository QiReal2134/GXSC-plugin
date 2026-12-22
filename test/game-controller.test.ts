// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { canvasPoint, LevelDevilController } from '../web/views/game/levelDevilController';

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('isolates local progress across A → guest → B → A and keeps unclaimed saves separate', () => {
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('requestIdleCallback', () => 0);
  const runtime = {
    LEVEL_COUNT: 254, LEVELS: [], Renderer: class {},
    GameEngine: class { clearAllInputs() {} },
    sfx: { setMuted() {} },
  } as unknown as ConstructorParameters<typeof LevelDevilController>[0];
  const player = (uid: string | null) => new LevelDevilController(runtime, document.createElement('canvas'), {}, uid);
  localStorage.setItem('level_devil_poki_exact_v3', JSON.stringify({ completed: [3] }));
  const a = player('a');
  a.mergeCloudSave({ completed: [0, 1], keys: [], totalDeaths: 4, playSeconds: 300 });
  a.destroy();
  for (const uid of [null, 'b']) {
    const other = player(uid);
    expect(other.getSaveSnapshot()).toMatchObject({ completed: [], totalDeaths: 0, playSeconds: 0 });
    other.destroy();
  }
  const again = player('a');
  expect(again.getSaveSnapshot()).toMatchObject({ completed: [0, 1], totalDeaths: 4, playSeconds: 300 });
  expect(again.importLegacySave().completed).toEqual([0, 1, 3]);
  expect(again.hasLegacySave()).toBe(false);
  again.destroy();
});

it.each([[390, 844], [800, 600], [1800, 480]])('maps a centered contain canvas at %dx%d', (width, height) => {
  const rect = { left: 10, top: 20, width, height };
  const scale = Math.min(width / 854, height / 480);
  const left = rect.left + (width - 854 * scale) / 2;
  const top = rect.top + (height - 480 * scale) / 2;
  for (const x of [0.1, 853.9]) for (const y of [0.1, 479.9]) {
    const p = canvasPoint(rect, 854, 480, left + x * scale, top + y * scale);
    expect(p?.x).toBeCloseTo(x);
    expect(p?.y).toBeCloseTo(y);
  }
  expect(canvasPoint(rect, 854, 480, rect.left + 1, rect.top + 1)).toBeNull();
});
