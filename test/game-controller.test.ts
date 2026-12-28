// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { canvasPoint, LevelDevilController } from '../web/views/game/levelDevilController';

function loadRealEngine() {
  const sfxStub = new Proxy({}, { get: () => () => {} });
  const win: { LevelDevil: Record<string, unknown> } = { LevelDevil: { sfx: sfxStub } };
  const ctx = vm.createContext({ window: win, Math, console });
  const src = readFileSync(resolve(__dirname, '../public/game/js/engine.js'), 'utf8');
  vm.runInContext(src, ctx);
  const versus = JSON.parse(readFileSync(resolve(__dirname, '../public/game/data/versus.json'), 'utf8')) as Array<{
    fid: string;
    objects: Array<{ props?: { OBJECT?: { sprite?: string } } }>;
  }>;
  return {
    ld: win.LevelDevil as {
      GameEngine: new (opts: Record<string, unknown>) => {
        players: Array<{ id: number; initX: number; initY: number; x: number; y: number; vx: number; vy: number; dead: boolean; enabled: boolean; spawnTimer: number; respawnDelay: number }>;
        countdownActive: boolean;
        roundEnded: boolean;
        winPlayerIdx: number;
        setTwoPlayer: (enabled: boolean) => void;
        setOnlineConfig: (cfg: { localSlot: 0 | 1 | null; seed?: number | null }) => void;
        loadLevel: (def: unknown, idx: number, reset?: boolean) => void;
        setInputState: (action: string, pressed: boolean, idx?: number) => void;
        update: (dt: number) => void;
        nextRandom: () => number;
        killPlayer: (p: unknown) => void;
        winLevel: (door: unknown, p: unknown) => void;
      };
    },
    raceLevels: versus.filter((l) => !l.objects.some((o) => o.props?.OBJECT?.sprite === '2p-trophy')),
  };
}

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

it('keeps P2 anchored to its own spawn, syncs deterministic RNG, and ignores remote kill/win authority', () => {
  const { ld, raceLevels } = loadRealEngine();
  const level = raceLevels[0]!; // 0-1-1: P1 at x=96, P2 at x=416
  const seed = 123456789;
  const wins0: number[] = [];
  const wins1: number[] = [];
  const e0 = new ld.GameEngine({ onWin: (_idx: number, w: number) => wins0.push(w) });
  const e1 = new ld.GameEngine({ onWin: (_idx: number, w: number) => wins1.push(w) });

  e0.setTwoPlayer(true);
  e0.setOnlineConfig({ localSlot: 0, seed });
  e0.loadLevel(level, 0, true);

  e1.setTwoPlayer(true);
  e1.setOnlineConfig({ localSlot: 1, seed });
  e1.loadLevel(level, 0, true);

  // Both views agree on spawn coordinates and deterministic PRNG sequence.
  expect(e0.players[0]!.initX).toBe(e1.players[0]!.initX);
  expect(e0.players[1]!.initX).toBe(e1.players[1]!.initX);
  expect(e0.players[0]!.initX).not.toBe(e0.players[1]!.initX);
  expect([e0.nextRandom(), e0.nextRandom(), e0.nextRandom()]).toEqual([e1.nextRandom(), e1.nextRandom(), e1.nextRandom()]);

  // Finish countdown on P2's engine and move left -> only P2 moves, P1 stays put.
  const p1Start = e1.players[0]!.x;
  const p2Start = e1.players[1]!.x;
  e1.countdownActive = false;
  for (const p of e1.players) { p.spawnTimer = 0; p.enabled = true; }
  e1.setInputState('left', true, 1);
  for (let i = 0; i < 20; i += 1) e1.update(1 / 60);
  expect(e1.players[1]!.x).toBeLessThan(p2Start - 10);
  expect(e1.players[0]!.x).toBe(p1Start);

  // Remote player reaching a trap or door on P2's view must NOT kill/end P2's simulation.
  const fakeDoor = { x: 0, y: 0, w: 16, h: 16 };
  e1.killPlayer(e1.players[0]!);
  expect(e1.players[0]!.dead).toBe(false);
  e1.winLevel(fakeDoor, e1.players[0]!);
  expect(e1.roundEnded).toBe(false);

  // Local player (P2) reaching the door ends the local simulation with winnerIdx=1.
  e1.winLevel(fakeDoor, e1.players[1]!);
  expect(e1.roundEnded).toBe(true);
  expect(e1.winPlayerIdx).toBe(1);
  for (let i = 0; i < 40; i += 1) e1.update(1 / 60);
  expect(wins1).toEqual([1]);
  expect(wins0).toEqual([]);
});

it('suppresses stale emits during round transition curtain and never drops replaced round loads', async () => {
  const { ld, raceLevels } = loadRealEngine();
  let frameCb: ((now: number) => void) | undefined;
  vi.stubGlobal('requestAnimationFrame', (cb: (now: number) => void) => { frameCb = cb; return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('requestIdleCallback', () => 0);

  const emitted: Array<{ round: number; x: number; y: number }> = [];
  const runtime = {
    CANVAS_W: 854, CANVAS_H: 480, GAME_OFF_X: 0, GAME_SCALE: 1,
    LEVEL_COUNT: 254, LEVELS: [], WORLDS: [], VERSUS_LEVELS: raceLevels,
    UI_RECTS: {},
    sfx: { setMuted() {}, ensureContext() {}, playMusic() {}, transition() {}, uiClick() {}, key() {}, levelLoad() {}, step() {}, jump() {}, death() {}, doorEnter() {}, doorClose() {}, spring() {}, playTrapSfx() {} },
    Renderer: class { tick() {} renderGame() {} renderCurtain() {} renderMapScreen() {} },
    GameEngine: ld.GameEngine,
  } as unknown as ConstructorParameters<typeof LevelDevilController>[0];

  const ctrl = new LevelDevilController(runtime, document.createElement('canvas'), {
    onOnlineStateEmit: (pkt) => emitted.push({ round: pkt.round, x: pkt.x, y: pkt.y }),
  }, 'p2');

  await ctrl.startOnlineMatch({ matchId: 'm1', mySlot: 1, round: 1, levelIdx: 0, seed: 42, scores: { p1: 0, p2: 0 } });
  // P2 touch control must drive slot 1 (P2), never slot 0 (P1).
  ctrl.setTouchInput(1, 'left', 0, true);
  expect(emitted.length).toBe(1);
  expect(emitted[0]!.round).toBe(1);
  const p2Round1X = emitted[0]!.x;
  expect(p2Round1X).toBeGreaterThan(300);

  // Advance round 2 then immediately round 3 while curtain is closing -> no stale emits, round 3 wins.
  emitted.length = 0;
  ctrl.advanceOnlineRound(2, 1, { p1: 1, p2: 0 }, 99);
  ctrl.advanceOnlineRound(3, 4, { p1: 1, p2: 1 }, 123);
  ctrl.setTouchInput(2, 'right', 0, true);
  expect(emitted).toEqual([]); // blocked until curtain midpoint loads round 3

  // Step frame past curtain duration (0.24s) to trigger midpoint load of round 3 (level 0-1-5: P2 at x=416).
  let t = performance.now();
  for (let i = 0; i < 8; i += 1) {
    t += 50;
    const cb = frameCb as ((now: number) => void) | undefined;
    if (cb) cb(t);
  }
  ctrl.setTouchInput(3, 'right', 0, true);
  expect(emitted.length).toBeGreaterThan(0);
  expect(emitted[emitted.length - 1]!.round).toBe(3);
  expect(emitted[emitted.length - 1]!.x).toBeGreaterThan(300);

  ctrl.destroy();
});

it('releases local countdown on active peer state, smooths remote movement, drops stale seq, and syncs death/respawn', async () => {
  const { ld, raceLevels } = loadRealEngine();
  let frameCb: ((now: number) => void) | undefined;
  vi.stubGlobal('requestAnimationFrame', (cb: (now: number) => void) => { frameCb = cb; return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('requestIdleCallback', () => 0);
  const runtime = {
    CANVAS_W: 854, CANVAS_H: 480, GAME_OFF_X: 0, GAME_SCALE: 1,
    LEVEL_COUNT: 254, LEVELS: [], WORLDS: [], VERSUS_LEVELS: raceLevels,
    UI_RECTS: {},
    sfx: { setMuted() {}, ensureContext() {}, playMusic() {}, transition() {}, uiClick() {}, key() {}, levelLoad() {}, step() {}, jump() {}, death() {}, doorEnter() {}, doorClose() {}, spring() {}, playTrapSfx() {} },
    Renderer: class { tick() {} renderGame() {} renderCurtain() {} renderMapScreen() {} },
    GameEngine: ld.GameEngine,
  } as unknown as ConstructorParameters<typeof LevelDevilController>[0];

  const ctrl = new LevelDevilController(runtime, document.createElement('canvas'), {}, 'p2');
  await ctrl.startOnlineMatch({ matchId: 'm2', mySlot: 1, round: 1, levelIdx: 0, seed: 7, scores: { p1: 0, p2: 0 } });
  const eng = (ctrl as unknown as { engine: ReturnType<typeof loadRealEngine>['ld']['GameEngine'] extends new (o: Record<string, unknown>) => infer R ? R : never }).engine;
  expect(eng.countdownActive).toBe(true);

  ctrl.applyRemotePeerState({
    matchId: 'm2', round: 1, slot: 0, seq: 10, x: 140, y: 144, vx: 60, vy: 0, facing: 1,
    dead: false, respawnDelay: 0, inputs: { left: false, right: true, jump: false, down: false },
  });
  expect(eng.countdownActive).toBe(false);
  expect(eng.players[1]!.enabled).toBe(true);
  // Stale out-of-order packet must be dropped.
  ctrl.applyRemotePeerState({
    matchId: 'm2', round: 1, slot: 0, seq: 9, x: 80, y: 144, vx: -60, vy: 0, facing: -1,
    dead: false, respawnDelay: 0, inputs: { left: true, right: false, jump: false, down: false },
  });
  // Step frames to let exponential smoothing pull P1 toward target x=140 and drive run animation.
  let t = performance.now();
  for (let i = 0; i < 6; i += 1) {
    t += 16;
    const cb = frameCb as ((now: number) => void) | undefined;
    if (cb) cb(t);
  }
  expect(eng.players[0]!.x).toBeGreaterThan(115);
  expect((eng.players[0] as unknown as { grounded: boolean }).grounded).toBe(true);
  expect((eng.players[0] as unknown as { animTime: number }).animTime).toBeGreaterThan(0);

  // When airborne (non-zero vy), remote player must switch out of grounded run animation.
  ctrl.applyRemotePeerState({
    matchId: 'm2', round: 1, slot: 0, seq: 11, x: 142, y: 120, vx: 60, vy: -120, facing: 1,
    dead: false, respawnDelay: 0, inputs: { left: false, right: true, jump: true, down: false },
  });
  // Advance past one FIXED_DT (1/60s = 16.67ms) regardless of accumulator phase.
  t += 20;
  (frameCb as ((now: number) => void) | undefined)?.(t);
  expect((eng.players[0] as unknown as { grounded: boolean }).grounded).toBe(false);

  ctrl.applyRemotePeerState({
    matchId: 'm2', round: 1, slot: 0, seq: 12, x: 140, y: 144, vx: 0, vy: 0, facing: 1,
    dead: true, respawnDelay: 0.25, inputs: { left: false, right: false, jump: false, down: false },
  });
  expect(eng.players[0]!.dead).toBe(true);
  expect(eng.players[0]!.enabled).toBe(false);

  ctrl.applyRemotePeerState({
    matchId: 'm2', round: 1, slot: 0, seq: 13, x: 99, y: 144, vx: 0, vy: 0, facing: 1,
    dead: false, respawnDelay: 0, inputs: { left: false, right: false, jump: false, down: false },
  });
  expect(eng.players[0]!.dead).toBe(false);
  expect(eng.players[0]!.enabled).toBe(true);
  expect(eng.players[0]!.x).toBe(99);
  ctrl.destroy();
});
