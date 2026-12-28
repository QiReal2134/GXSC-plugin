/* ==========================================================================
   Level Devil Canvas Controller · 并行极速启动 + 章节按需懒加载 + 在线双人同步
   ========================================================================== */

import type { GameMatchState } from '@shared/schemas/game';

export interface LevelDevilSave {
  version: number;
  unlockAll: boolean;
  completed: number[];
  keys: string[];
  totalDeaths: number;
  playSeconds: number;
  muted: boolean;
}

export interface OnlineMatchSession {
  matchId: string;
  mySlot: 0 | 1;
  round: number;
  levelIdx: number;
  seed?: number;
  scores: { p1: number; p2: number };
}

export type PeerStatePacket = GameMatchState & { slot: 0 | 1; seq?: number };

export interface ControllerStateSnapshot {
  screen: 'start' | 'map' | 'playing' | 'victory' | 'versus_victory';
  twoPlayer: boolean;
  onlineMode: boolean;
  paused: boolean;
  muted: boolean;
  gridMode: boolean;
  loadingLevel: boolean;
  versusScore: { p1: number; p2: number };
  completedCount: number;
  totalLevels: number;
  keysCount: number;
  totalDeaths: number;
  playSeconds: number;
}

export interface LevelDevilControllerCallbacks {
  onStateChange?: (state: ControllerStateSnapshot) => void;
  onProgressMilestone?: (save: LevelDevilSave) => void;
  onOnlineStateEmit?: (payload: GameMatchState) => void;
  onOnlineRoundWin?: (matchId: string, round: number) => void;
  onRequestOnlineMatch?: () => void;
}

interface LevelDef {
  fid: string;
  world: number;
  chapter?: number;
  objects: Array<{ props?: { OBJECT?: { collision_effect?: string; sprite?: string } } }>;
}

interface LevelDevilGlobal {
  ASSET_BASE?: string;
  CANVAS_W: number;
  CANVAS_H: number;
  GAME_OFF_X: number;
  GAME_SCALE: number;
  LEVEL_COUNT: number;
  KEY_LEVEL_FIDS: string[];
  CHAPTER_RANGES: Record<string, { start: number; end: number }>;
  LEVELS: Array<LevelDef | undefined>;
  WORLDS: Array<{ id: number; chapter: number; portal: number; startIdx: number; stages: number }>;
  VERSUS_LEVELS: LevelDef[];
  UI_RECTS: Record<string, { x: number; y: number; w: number; h: number }>;
  sfx: {
    ensureContext: () => void;
    setMuted: (muted: boolean) => void;
    playMusic: (key: string) => void;
    stopAll?: () => void;
    transition: () => void;
    uiClick: () => void;
    key: () => void;
  };
  Renderer: new (canvas: HTMLCanvasElement) => {
    tick: (dt: number) => void;
    getChapterPortals: (ch: number) => Array<{ kind: string; x: number; y: number; worldIdx: number; worldObj: unknown }>;
    getChapterButtons: (ch: number) => {
      nextBtn?: { x: number; y: number; w: number; h: number; target: number };
      prevBtn?: { x: number; y: number; w: number; h: number; target: number };
    };
    renderStartScreen: (selected: number) => void;
    renderMapScreen: (opts: Record<string, unknown>) => void;
    renderGame: (engine: unknown, paused: boolean, muted: boolean, versusScore: { p1: number; p2: number }) => void;
    renderVictoryScreen: (deaths: number, timeStr: string) => void;
    renderCurtain: (ratio: number) => void;
  };
  GameEngine: new (opts: {
    keys: string[];
    hasCompleted: (idx: number) => boolean;
    onKey: (fid: string) => void;
    onDeath: () => void;
    onWin: (idx: number, winnerIdx: number) => void;
  }) => {
    paused: boolean;
    winDoor: unknown;
    awaitingRetry: boolean;
    countdownActive?: boolean;
    countdownStep?: number;
    countdownTimer?: number;
    savedKeys: Set<string>;
    player?: { soko?: boolean };
    players: Array<{
      id: number;
      initX?: number;
      initY?: number;
      x: number;
      y: number;
      vx: number;
      vy: number;
      facing: number;
      dead: boolean;
      respawnDelay: number;
      spawnTimer: number;
      enabled: boolean;
      warpAnim?: unknown;
    }>;
    setTwoPlayer: (enabled: boolean) => void;
    setOnlineConfig?: (cfg: { localSlot: 0 | 1 | null; seed?: number | null }) => void;
    clearOnlineConfig?: () => void;
    spawnParticles?: (x: number, y: number, count: number, color: string, speed?: number, bounce?: boolean) => void;
    loadLevel: (def: unknown, idx: number, playSfx: boolean) => void;
    resetRun: () => void;
    setInputState: (action: string, pressed: boolean, playerIdx?: number) => void;
    clearAllInputs: () => void;
    update: (dt: number) => void;
  };
}

const LEGACY_KEY = 'level_devil_poki_exact_v3';
export function gameSaveKey(uid: string | null) {
  return uid ? `${LEGACY_KEY}:user:${uid}` : `${LEGACY_KEY}:guest`;
}

export function canvasPoint(rect: Pick<DOMRect, 'width' | 'height' | 'top' | 'left'>,
  width: number, height: number, clientX: number, clientY: number) {
  const scale = Math.min(rect.width / width, rect.height / height);
  if (!(scale > 0) || !Number.isFinite(scale)) return null;
  const x = (clientX - rect.left - (rect.width - width * scale) / 2) / scale;
  const y = (clientY - rect.top - (rect.height - height * scale) / 2) / scale;
  return x < 0 || y < 0 || x > width || y > height ? null : { x, y };
}
const CORE_SCRIPTS = [
  '/game/js/audio.js',
  '/game/js/worlds.js',
  '/game/js/sprites-inline.js',
  '/game/js/engine.js',
  '/game/js/renderer.js',
];

let runtimePromise: Promise<LevelDevilGlobal> | null = null;
const chapterPromises = new Map<number, Promise<void>>();
let versusPromise: Promise<void> | null = null;

function loadScriptOnce(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[data-ld-src="${src}"]`);
    if (existing?.dataset.ldLoaded === '1') {
      resolve();
      return;
    }
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error(`加载游戏脚本失败：${src}`)), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.dataset.ldSrc = src;
    script.onload = () => {
      script.dataset.ldLoaded = '1';
      resolve();
    };
    script.onerror = () => reject(new Error(`加载游戏脚本失败：${src}`));
    document.head.appendChild(script);
  });
}

export function loadLevelDevilRuntime(): Promise<LevelDevilGlobal> {
  if (runtimePromise) return runtimePromise;
  runtimePromise = (async () => {
    const win = window as unknown as { LevelDevil?: Partial<LevelDevilGlobal> };
    win.LevelDevil = { ...(win.LevelDevil || {}), ASSET_BASE: '/game/' };
    await Promise.all(CORE_SCRIPTS.map((src) => loadScriptOnce(src)));
    return win.LevelDevil as LevelDevilGlobal;
  })().catch((err) => {
    runtimePromise = null;
    throw err;
  });
  return runtimePromise;
}

export function prefetchLevelDevilRuntime(): void {
  if (typeof window === 'undefined') return;
  void loadLevelDevilRuntime().catch(() => {});
}

function chapterForLevelIdx(ld: LevelDevilGlobal, idx: number): number {
  for (const [chKey, range] of Object.entries(ld.CHAPTER_RANGES || {})) {
    if (idx >= range.start && idx <= range.end) return Number(chKey);
  }
  return 1;
}

function ensureChapterLoaded(ld: LevelDevilGlobal, chapter: number): Promise<void> {
  const ch = chapter === 2 || chapter === 3 ? chapter : 1;
  const existing = chapterPromises.get(ch);
  if (existing) return existing;

  const p = (async () => {
    const res = await fetch(`/game/data/ch${ch}.json`, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`加载第 ${ch} 章关卡失败`);
    const levels = (await res.json()) as LevelDef[];
    const range = ld.CHAPTER_RANGES?.[String(ch)];
    const start = range ? range.start : 0;
    for (let i = 0; i < levels.length; i += 1) {
      ld.LEVELS[start + i] = levels[i];
    }
  })().catch((err) => {
    chapterPromises.delete(ch);
    throw err;
  });

  chapterPromises.set(ch, p);
  return p;
}

function ensureVersusLoaded(ld: LevelDevilGlobal): Promise<void> {
  if (versusPromise) return versusPromise;
  versusPromise = (async () => {
    const res = await fetch('/game/data/versus.json', { credentials: 'same-origin' });
    if (!res.ok) throw new Error('加载双人对战关卡失败');
    const levels = (await res.json()) as LevelDef[];
    ld.VERSUS_LEVELS = levels;
  })().catch((err) => {
    versusPromise = null;
    throw err;
  });
  return versusPromise;
}

const KEY_MAP: Record<string, 'left' | 'right' | 'jump' | 'down'> = {
  KeyA: 'left',
  KeyD: 'right',
  KeyW: 'jump',
  Space: 'jump',
  KeyS: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'jump',
  ArrowDown: 'down',
};

function formatTime(sec: number): string {
  const s = Math.floor(sec);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export class LevelDevilController {
  private readonly ld: LevelDevilGlobal;
  private readonly canvas: HTMLCanvasElement;
  private readonly callbacks: LevelDevilControllerCallbacks;
  private readonly renderer: InstanceType<LevelDevilGlobal['Renderer']>;
  private readonly engine: InstanceType<LevelDevilGlobal['GameEngine']>;
  private readonly keyLevels: Set<string>;
  private podiums: LevelDef[] = [];
  private raceLevels: LevelDef[] = [];
  private save: LevelDevilSave;
  private readFailed = false;
  private loadingLevel = false;

  private uiState = {
    screen: 'map' as 'start' | 'map' | 'playing' | 'victory' | 'versus_victory',
    selectedStartCard: 0,
    selectedChapter: 1,
    selectedWorldIdx: 0,
    twoPlayer: false,
    paused: false,
    versusScore: { p1: 0, p2: 0 },
    versusDeck: [] as number[],
    quickPlay: false,
  };

  private onlineSession: OnlineMatchSession | null = null;
  private onlineRoundLoaded = 0;
  private onlineOpSeq = 0;
  private onlineWinReportedRound = 0;
  private lastSyncSentAt = 0;
  private onlineRelayMode = false;
  private remoteSeq = -1;
  private remoteTarget: {
    x: number;
    y: number;
    vx: number;
    vy: number;
    facing: 1 | -1;
    receivedAt: number;
  } | null = null;
  private localInputs = { left: false, right: false, jump: false, down: false };

  private curtain = {
    phase: 'idle' as 'idle' | 'closing' | 'opening',
    elapsed: 0,
    duration: 0.24,
    onMidpoint: null as (() => void) | null,
    ratio: 0,
  };

  private held = new Map<string | number, { action: 'left' | 'right' | 'jump' | 'down'; player: 0 | 1 }>();
  private rafId = 0;
  private lastTime = performance.now();
  private accumulator = 0;
  private destroyed = false;
  private deathsSinceLastSync = 0;
  private lastStateBroadcast = '';

  private readonly storageKey: string;

  constructor(
    ld: LevelDevilGlobal,
    canvas: HTMLCanvasElement,
    callbacks: LevelDevilControllerCallbacks = {},
    uid: string | null = null
  ) {
    this.storageKey = gameSaveKey(uid);
    this.ld = ld;
    this.canvas = canvas;
    this.callbacks = callbacks;

    this.keyLevels = new Set(ld.KEY_LEVEL_FIDS || []);
    if (ld.VERSUS_LEVELS?.length) {
      this.syncVersusPools();
    }

    this.save = this.loadSave();
    this.ld.sfx.setMuted(this.save.muted);

    this.renderer = new ld.Renderer(canvas);
    this.engine = new ld.GameEngine({
      keys: this.save.keys,
      hasCompleted: (idx) => this.save.completed.includes(idx),
      onKey: (fid) => {
        if (this.uiState.quickPlay || this.save.keys.includes(fid)) return;
        this.save.keys.push(fid);
        this.persistSave();
        this.emitProgressMilestone();
      },
      onDeath: () => {
        if (!this.uiState.twoPlayer && !this.uiState.quickPlay) {
          this.save.totalDeaths += 1;
          this.deathsSinceLastSync += 1;
          this.persistSave();
          if (this.deathsSinceLastSync >= 5) {
            this.deathsSinceLastSync = 0;
            this.emitProgressMilestone();
          }
        }
      },
      onWin: (idx, winnerIdx) => this.handleEngineWin(idx, winnerIdx),
    });

    this.bindEvents();
    this.emitState(true);
    this.rafId = window.requestAnimationFrame(this.frame);

    // Background prefetch Chapter 1 (31KB gz) & Versus (12.8KB gz) right after map renders
    const prefetchInitial = () => {
      if (this.destroyed) return;
      void ensureChapterLoaded(this.ld, 1).catch(() => {});
      void ensureVersusLoaded(this.ld)
        .then(() => this.syncVersusPools())
        .catch(() => {});
    };
    const win = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number };
    if (typeof win.requestIdleCallback === 'function') {
      win.requestIdleCallback(prefetchInitial, { timeout: 500 });
    } else {
      window.setTimeout(prefetchInitial, 120);
    }
  }

  private get totalLevels(): number {
    return this.ld.LEVEL_COUNT || this.ld.LEVELS.length || 254;
  }

  private syncVersusPools(): void {
    const all = this.ld.VERSUS_LEVELS || [];
    this.podiums = all.filter((l) => l.objects.some((o) => o.props?.OBJECT?.sprite === '2p-trophy'));
    this.raceLevels = all.filter((l) => !this.podiums.includes(l));
  }

  private loadSave(key = this.storageKey): LevelDevilSave {
    let parsed: Record<string, unknown> = {};
    try {
      const raw = window.localStorage.getItem(key);
      if (raw) {
        const data = JSON.parse(raw);
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid save');
        parsed = data as Record<string, unknown>;
      }
    } catch {
      if (key === LEGACY_KEY) throw new Error('旧存档读取失败');
      this.readFailed = true;
    }
    const clean = <T,>(arr: unknown, valid: (item: unknown) => item is T): T[] =>
      Array.isArray(arr) ? [...new Set(arr.filter(valid))] : [];
    const count = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0);
    const total = this.totalLevels;
    return {
      version: 4,
      unlockAll:
        parsed.unlockAll === true || (!parsed.version && parsed.unlocked === total - 1),
      completed: clean(
        parsed.completed,
        (n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < total
      ),
      keys: clean(
        parsed.keys,
        (fid): fid is string => typeof fid === 'string' && this.keyLevels.has(fid)
      ),
      totalDeaths: Math.floor(count(parsed.totalDeaths)),
      playSeconds: count(parsed.playSeconds),
      muted: Boolean(parsed.muted),
    };
  }

  hasLegacySave(): boolean {
    try { return !this.readFailed && Boolean(window.localStorage.getItem(LEGACY_KEY)); }
    catch { return false; }
  }

  importLegacySave(): LevelDevilSave {
    if (!this.hasLegacySave()) throw new Error('没有可导入的旧存档');
    const merged = this.mergeCloudSave(this.loadSave(LEGACY_KEY));
    // Never remove the old copy if the browser declined to save the merge.
    if (window.localStorage.getItem(this.storageKey) !== JSON.stringify(this.save)) {
      throw new Error('存档保存失败');
    }
    window.localStorage.removeItem(LEGACY_KEY);
    return merged;
  }

  private persistSave(): void {
    if (this.readFailed) return;
    try {
      window.localStorage.setItem(this.storageKey, JSON.stringify(this.save));
    } catch {
      /* ignore quota errors */
    }
  }

  getSaveSnapshot(): LevelDevilSave {
    return {
      ...this.save,
      completed: [...this.save.completed],
      keys: [...this.save.keys],
    };
  }

  mergeCloudSave(cloud: {
    completed: number[];
    keys: string[];
    totalDeaths: number;
    playSeconds: number;
  }): LevelDevilSave {
    const total = this.totalLevels;
    const completedSet = new Set<number>(this.save.completed);
    for (const idx of cloud.completed) {
      if (Number.isInteger(idx) && idx >= 0 && idx < total) {
        completedSet.add(idx);
      }
    }
    const keySet = new Set<string>(this.save.keys);
    for (const k of cloud.keys) {
      if (this.keyLevels.has(k)) keySet.add(k);
    }
    this.save.completed = [...completedSet].sort((a, b) => a - b);
    this.save.keys = [...keySet];
    this.save.totalDeaths = Math.max(this.save.totalDeaths, Math.floor(cloud.totalDeaths || 0));
    this.save.playSeconds = Math.max(this.save.playSeconds, cloud.playSeconds || 0);
    this.engine.savedKeys = new Set(this.save.keys);
    this.persistSave();
    this.emitState(true);
    return this.getSaveSnapshot();
  }

  private emitProgressMilestone(): void {
    this.callbacks.onProgressMilestone?.(this.getSaveSnapshot());
    this.emitState(true);
  }

  private emitState(force = false): void {
    const snap: ControllerStateSnapshot = {
      screen: this.uiState.screen,
      twoPlayer: this.uiState.twoPlayer,
      onlineMode: Boolean(this.onlineSession),
      paused: this.uiState.paused,
      muted: this.save.muted,
      gridMode: this.uiState.screen === 'playing' && Boolean(this.engine.player?.soko),
      loadingLevel: this.loadingLevel,
      versusScore: { ...this.uiState.versusScore },
      completedCount: this.save.completed.length,
      totalLevels: this.totalLevels,
      keysCount: this.save.keys.length,
      totalDeaths: this.save.totalDeaths,
      playSeconds: Math.floor(this.save.playSeconds),
    };
    const key = JSON.stringify(snap);
    if (!force && key === this.lastStateBroadcast) return;
    this.lastStateBroadcast = key;
    this.callbacks.onStateChange?.(snap);
  }

  private runCurtainTransition(onMidpoint: () => void, forceReplace = false): void {
    if (this.curtain.phase === 'closing') {
      if (forceReplace) this.curtain.onMidpoint = onMidpoint;
      return;
    }
    this.curtain.phase = 'closing';
    this.curtain.elapsed = 0;
    this.curtain.onMidpoint = onMidpoint;
    this.ld.sfx.transition();
  }

  private updateCurtain(dt: number): void {
    if (this.curtain.phase === 'idle') {
      this.curtain.ratio = 0;
      return;
    }
    this.curtain.elapsed += dt;
    const t = Math.min(1, this.curtain.elapsed / this.curtain.duration);
    if (this.curtain.phase === 'closing') {
      this.curtain.ratio = t === 0 ? 0 : Math.pow(2, 10 * (t - 1));
      if (t >= 1) {
        this.curtain.ratio = 1;
        const fn = this.curtain.onMidpoint;
        this.curtain.onMidpoint = null;
        fn?.();
        this.curtain.phase = 'opening';
        this.curtain.elapsed = 0;
      }
    } else if (this.curtain.phase === 'opening') {
      this.curtain.ratio = t >= 1 ? 0 : Math.pow(2, -10 * t);
      if (t >= 1) {
        this.curtain.ratio = 0;
        this.curtain.phase = 'idle';
      }
    }
  }

  private nextVersusLevelIdx(): number {
    if (!this.uiState.versusDeck.length) {
      this.uiState.versusDeck = this.raceLevels.map((_, i) => i);
      for (let i = this.uiState.versusDeck.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = this.uiState.versusDeck[i]!;
        this.uiState.versusDeck[i] = this.uiState.versusDeck[j]!;
        this.uiState.versusDeck[j] = tmp;
      }
    }
    return this.uiState.versusDeck.pop() ?? 0;
  }

  private async readyVersus(): Promise<boolean> {
    if (this.raceLevels.length > 0) return true;
    this.loadingLevel = true;
    this.emitState(true);
    try {
      await ensureVersusLoaded(this.ld);
      this.syncVersusPools();
      return this.raceLevels.length > 0;
    } finally {
      this.loadingLevel = false;
      this.emitState(true);
    }
  }

  async startLocalVersus(): Promise<void> {
    if (!(await this.readyVersus()) || this.destroyed) return;
    this.onlineOpSeq += 1;
    this.onlineSession = null;
    this.onlineRoundLoaded = 0;
    this.resetRemoteSmoothing();
    this.engine.clearOnlineConfig?.();
    this.uiState.quickPlay = false;
    this.uiState.twoPlayer = true;
    this.uiState.versusScore = { p1: 0, p2: 0 };
    this.uiState.versusDeck = [];
    this.ld.sfx.ensureContext();
    this.startNextLocalVersusRound();
  }

  private startNextLocalVersusRound(): void {
    const idx = this.nextVersusLevelIdx();
    this.engine.setTwoPlayer(true);
    this.engine.loadLevel(this.raceLevels[idx], idx, true);
    this.clearInputs();
    this.uiState.screen = 'playing';
    this.uiState.paused = false;
    this.engine.paused = false;
    this.ld.sfx.playMusic('gameplay2');
    this.emitState(true);
  }

  private loadOnlineRoundLevel(session: OnlineMatchSession): void {
    if (!this.raceLevels.length || this.destroyed) return;
    const safeIdx = Math.abs(session.levelIdx) % this.raceLevels.length;
    this.engine.setTwoPlayer(true);
    this.engine.setOnlineConfig?.({
      localSlot: session.mySlot,
      seed: session.seed ?? null,
    });
    this.engine.loadLevel(this.raceLevels[safeIdx], safeIdx, true);
    this.clearInputs();
    this.resetRemoteSmoothing();
    this.onlineRoundLoaded = session.round;
    this.uiState.screen = 'playing';
    this.uiState.paused = false;
    this.engine.paused = false;
    this.ld.sfx.playMusic('gameplay2');
    this.emitState(true);
  }

  async startOnlineMatch(session: OnlineMatchSession): Promise<void> {
    const seq = ++this.onlineOpSeq;
    // Register online identity immediately so inputs/round events during async level load
    // never fall back to local slot 0 or get dropped.
    this.onlineSession = { ...session, scores: { ...session.scores } };
    this.onlineRoundLoaded = 0;
    this.onlineWinReportedRound = 0;
    this.uiState.quickPlay = false;
    this.uiState.twoPlayer = true;
    this.uiState.versusScore = { ...session.scores };
    this.engine.setOnlineConfig?.({ localSlot: session.mySlot, seed: session.seed ?? null });
    this.clearInputs();

    if (!(await this.readyVersus()) || this.destroyed) return;
    if (seq !== this.onlineOpSeq || !this.onlineSession) return;

    this.ld.sfx.ensureContext();
    this.loadOnlineRoundLevel(this.onlineSession);
  }

  advanceOnlineRound(
    round: number,
    levelIdx: number,
    scores: { p1: number; p2: number },
    seed?: number
  ): void {
    if (!this.onlineSession) return;
    this.onlineSession.round = round;
    this.onlineSession.levelIdx = levelIdx;
    this.onlineSession.scores = { ...scores };
    if (seed !== undefined) this.onlineSession.seed = seed;
    this.uiState.versusScore = { ...scores };
    this.onlineWinReportedRound = 0;
    // Block state emit/apply until the new round's level is actually loaded.
    this.onlineRoundLoaded = 0;
    this.clearInputs();
    if (!this.raceLevels.length) return;

    const matchId = this.onlineSession.matchId;
    this.runCurtainTransition(() => {
      if (!this.onlineSession || this.onlineSession.matchId !== matchId || this.onlineSession.round !== round) {
        return;
      }
      this.loadOnlineRoundLevel(this.onlineSession);
    }, true);
  }

  finishOnlineMatch(winnerSlot: 0 | 1, scores: { p1: number; p2: number }): void {
    this.onlineOpSeq += 1;
    this.uiState.versusScore = { ...scores };
    this.onlineSession = null;
    this.onlineRoundLoaded = 0;
    this.resetRemoteSmoothing();
    this.engine.clearOnlineConfig?.();
    this.runCurtainTransition(() => {
      this.clearInputs();
      const podium = this.podiums[winnerSlot] ?? this.podiums[0];
      if (podium) {
        this.engine.setTwoPlayer(true);
        this.engine.loadLevel(podium, this.ld.VERSUS_LEVELS.indexOf(podium), true);
      }
      this.uiState.screen = 'versus_victory';
      this.uiState.paused = false;
      this.engine.paused = false;
      this.ld.sfx.playMusic('theme');
      this.emitState(true);
    }, true);
  }

  setOnlineRelayMode(relay: boolean): void {
    if (this.onlineRelayMode !== relay) {
      // Transport switch resets sequence space (HTTP relay seq vs WebRTC DataChannel seq).
      this.remoteSeq = -1;
    }
    this.onlineRelayMode = relay;
  }

  private resetRemoteSmoothing(): void {
    this.remoteTarget = null;
    this.remoteSeq = -1;
  }

  private stepRemotePlayerSmoothing(rawDt: number): void {
    if (!this.onlineSession || !this.remoteTarget) return;
    if (this.onlineRoundLoaded !== this.onlineSession.round) return;
    const remoteSlot = this.onlineSession.mySlot === 0 ? 1 : 0;
    const p = this.engine.players[remoteSlot];
    if (!p || p.dead) return;

    const target = this.remoteTarget;
    const elapsedSec = Math.max(0, (performance.now() - target.receivedAt) / 1000);
    if (!this.onlineRelayMode) {
      // Direct P2P sends at 60Hz over unordered UDP: avoid artificial low-pass lag.
      // Only apply tiny dead-reckoning (<= 24ms) if a single frame is delayed.
      const predSec = Math.min(elapsedSec, 0.024);
      p.x = target.x + target.vx * predSec;
      p.y = target.y + target.vy * predSec;
      p.facing = target.facing;
      if (elapsedSec > 0.12) {
        p.vx *= Math.max(0, 1 - 18 * rawDt);
        if (Math.abs(p.vx) < 2) p.vx = 0;
        p.vy = 0;
      } else {
        p.vx = target.vx;
        p.vy = target.vy;
      }
      return;
    }

    // HTTP relay extrapolates up to 140ms to bridge RTT gaps without rubber-banding.
    const predSec = Math.min(elapsedSec, 0.14);
    const tx = target.x + target.vx * predSec;
    const ty = target.y + target.vy * predSec;
    const dx = tx - p.x;
    const dy = ty - p.y;
    const distSq = dx * dx + dy * dy;
    if (distSq > 72 * 72) {
      p.x = tx;
      p.y = ty;
    } else {
      const alpha = 1 - Math.exp(-16 * rawDt);
      p.x += dx * alpha;
      p.y += dy * alpha;
    }
    p.facing = target.facing;
    if (elapsedSec > 0.18) {
      p.vx *= Math.max(0, 1 - 12 * rawDt);
      if (Math.abs(p.vx) < 2) p.vx = 0;
      p.vy = 0;
    } else {
      p.vx = target.vx;
      p.vy = target.vy;
    }
  }

  applyRemotePeerState(peer: PeerStatePacket): void {
    if (!this.onlineSession || this.onlineRoundLoaded !== this.onlineSession.round) return;
    if (peer.matchId !== this.onlineSession.matchId || peer.round !== this.onlineSession.round) return;
    const remoteSlot = this.onlineSession.mySlot === 0 ? 1 : 0;
    if (peer.slot !== remoteSlot) return;
    if (typeof peer.seq === 'number') {
      if (peer.seq <= this.remoteSeq) return;
      this.remoteSeq = peer.seq;
    }

    const p = this.engine.players[remoteSlot];
    if (!p) return;

    // If the opponent is already moving while our local countdown is still running
    // (due to faster asset loading), release countdown immediately so both peers start together.
    const movedFromSpawn =
      p.initX !== undefined &&
      p.initY !== undefined &&
      Math.hypot(peer.x - p.initX, peer.y - p.initY) > 1.5;
    const hasActiveInput =
      peer.inputs.left || peer.inputs.right || peer.inputs.jump || peer.inputs.down;
    if (this.engine.countdownActive && (movedFromSpawn || hasActiveInput || peer.dead)) {
      this.engine.countdownActive = false;
      this.engine.countdownStep = 3;
      this.engine.countdownTimer = 0.25;
      for (const pl of this.engine.players) {
        pl.spawnTimer = 0;
        pl.enabled = !pl.dead;
      }
    }

    this.engine.setInputState('left', peer.inputs.left, remoteSlot);
    this.engine.setInputState('right', peer.inputs.right, remoteSlot);
    this.engine.setInputState('jump', peer.inputs.jump, remoteSlot);
    this.engine.setInputState('down', peer.inputs.down, remoteSlot);

    if (peer.dead && !p.dead) {
      this.remoteTarget = null;
      p.dead = true;
      p.enabled = false;
      p.spawnTimer = 0;
      p.vx = 0;
      p.vy = 0;
      p.respawnDelay = peer.respawnDelay;
      this.engine.spawnParticles?.(p.x + 5, p.y + 5, 8, remoteSlot === 0 ? '#953e3c' : '#563a2b', 150, true);
      return;
    }
    if (!peer.dead && p.dead) {
      p.dead = false;
      p.respawnDelay = 0;
      p.spawnTimer = 0;
      p.enabled = true;
      p.warpAnim = null;
      p.x = peer.x;
      p.y = peer.y;
      p.vx = peer.vx;
      p.vy = peer.vy;
      p.facing = peer.facing;
      this.remoteTarget = {
        x: peer.x,
        y: peer.y,
        vx: peer.vx,
        vy: peer.vy,
        facing: peer.facing,
        receivedAt: performance.now(),
      };
      return;
    }
    if (peer.dead) return;

    this.remoteTarget = {
      x: peer.x,
      y: peer.y,
      vx: peer.vx,
      vy: peer.vy,
      facing: peer.facing,
      receivedAt: performance.now(),
    };
    const dx = peer.x - p.x;
    const dy = peer.y - p.y;
    // Direct P2P snaps immediately on packet arrival (no waiting for next rAF or low-pass lag).
    if (!this.onlineRelayMode || dx * dx + dy * dy > 72 * 72) {
      p.x = peer.x;
      p.y = peer.y;
    }
    p.vx = peer.vx;
    p.vy = peer.vy;
    p.facing = peer.facing;
  }

  private emitLocalOnlineState(force = false): void {
    if (
      !this.onlineSession ||
      this.uiState.screen !== 'playing' ||
      this.onlineRoundLoaded !== this.onlineSession.round ||
      this.curtain.phase === 'closing' ||
      this.loadingLevel
    ) {
      return;
    }
    const now = performance.now();
    // P2P emits every rendered frame (0ms throttle, ~60Hz over 28B UDP);
    // HTTP relay caps at 12.5Hz (25 req/s for two same-IP peers < 30/s IP window).
    const minIntervalMs = this.onlineRelayMode ? 80 : 0;
    if (!force && now - this.lastSyncSentAt < minIntervalMs) return;
    const me = this.engine.players[this.onlineSession.mySlot];
    if (!me) return;
    this.lastSyncSentAt = now;
    this.callbacks.onOnlineStateEmit?.({
      matchId: this.onlineSession.matchId,
      round: this.onlineSession.round,
      x: Math.round(me.x * 100) / 100,
      y: Math.round(me.y * 100) / 100,
      vx: Math.round(me.vx * 100) / 100,
      vy: Math.round(me.vy * 100) / 100,
      facing: me.facing < 0 ? -1 : 1,
      dead: Boolean(me.dead),
      // The last physics tick can take the respawn countdown below zero.
      respawnDelay: Math.max(0, Math.round((me.respawnDelay || 0) * 100) / 100),
      inputs: { ...this.localInputs },
    });
  }

  private handleEngineWin(idx: number, winnerIdx: number): void {
    if (this.uiState.screen !== 'playing') return;

    if (this.onlineSession) {
      if (winnerIdx === this.onlineSession.mySlot && this.onlineWinReportedRound !== this.onlineSession.round) {
        this.onlineWinReportedRound = this.onlineSession.round;
        this.callbacks.onOnlineRoundWin?.(this.onlineSession.matchId, this.onlineSession.round);
      }
      return;
    }

    if (this.uiState.twoPlayer) {
      if (winnerIdx === 0) this.uiState.versusScore.p1 += 1;
      else this.uiState.versusScore.p2 += 1;

      if (this.uiState.versusScore.p1 >= 5 || this.uiState.versusScore.p2 >= 5) {
        this.runCurtainTransition(() => {
          this.clearInputs();
          const podium = this.podiums[winnerIdx] ?? this.podiums[0];
          if (podium) {
            this.engine.loadLevel(podium, this.ld.VERSUS_LEVELS.indexOf(podium), true);
          }
          this.uiState.screen = 'versus_victory';
          this.uiState.paused = false;
          this.engine.paused = false;
          this.ld.sfx.playMusic('theme');
          this.emitState(true);
        });
      } else {
        this.runCurtainTransition(() => this.startNextLocalVersusRound());
      }
      return;
    }

    if (this.uiState.quickPlay) {
      this.runCurtainTransition(() => this.returnToMap());
      return;
    }

    if (!this.save.completed.includes(idx)) {
      this.save.completed.push(idx);
      this.save.completed.sort((a, b) => a - b);
    }
    this.deathsSinceLastSync = 0;
    this.persistSave();
    this.emitProgressMilestone();

    const curLvl = this.ld.LEVELS[idx];
    const nextIdx = idx + 1;
    if (nextIdx >= this.totalLevels) {
      this.runCurtainTransition(() => {
        this.uiState.screen = 'victory';
        this.uiState.paused = false;
        this.engine.paused = true;
        this.ld.sfx.playMusic('theme');
        this.emitState(true);
      });
      return;
    }

    const nextWorldObj = this.ld.WORLDS.find(
      (w) => nextIdx >= w.startIdx && nextIdx < w.startIdx + w.stages
    );
    if (curLvl && nextWorldObj && nextWorldObj.id === curLvl.world) {
      this.runCurtainTransition(() => {
        void this.startLevel(nextIdx);
      });
    } else if (nextWorldObj) {
      const nextWIdx = this.ld.WORLDS.indexOf(nextWorldObj);
      this.runCurtainTransition(() => {
        this.uiState.selectedWorldIdx = nextWIdx >= 0 ? nextWIdx : 0;
        this.uiState.selectedChapter = nextWorldObj.chapter || 1;
        void ensureChapterLoaded(this.ld, this.uiState.selectedChapter).catch(() => {});
        this.uiState.screen = 'map';
        this.uiState.paused = false;
        this.engine.paused = true;
        this.ld.sfx.playMusic('theme');
        this.emitState(true);
      });
    }
  }

  private isWorldUnlocked = (w: { portal: number; startIdx: number; stages: number } | undefined): boolean => {
    if (!w) return false;
    if (this.save.unlockAll || w.portal === 1) return true;
    return (
      this.save.completed.includes(w.startIdx - 1) ||
      this.save.completed.some((i) => i >= w.startIdx && i < w.startIdx + w.stages)
    );
  };

  returnToMap(): void {
    this.clearInputs();
    this.onlineOpSeq += 1;
    this.onlineSession = null;
    this.onlineRoundLoaded = 0;
    this.resetRemoteSmoothing();
    this.engine.clearOnlineConfig?.();
    this.uiState.paused = false;
    this.uiState.screen = 'map';
    this.uiState.twoPlayer = false;
    this.uiState.quickPlay = false;
    this.engine.paused = true;
    this.persistSave();
    this.ld.sfx.playMusic('theme');
    this.emitState(true);
  }

  private startWorld(worldIdx: number): void {
    const w = this.ld.WORLDS[worldIdx];
    if (!this.isWorldUnlocked(w)) return;
    const base = w.startIdx;
    let target = base;
    for (let s = 0; s < w.stages; s += 1) {
      if (!this.save.completed.includes(base + s)) {
        target = base + s;
        break;
      }
    }
    void this.startLevel(target);
  }

  private async startLevel(idx: number, quickPlay = false): Promise<void> {
    const clamped = Math.max(0, Math.min(this.totalLevels - 1, idx));
    const ch = chapterForLevelIdx(this.ld, clamped);
    if (!this.ld.LEVELS[clamped]) {
      this.loadingLevel = true;
      this.emitState(true);
      try {
        await ensureChapterLoaded(this.ld, ch);
      } finally {
        this.loadingLevel = false;
        this.emitState(true);
      }
    }
    const levelDef = this.ld.LEVELS[clamped];
    if (!levelDef || this.destroyed) return;

    this.onlineOpSeq += 1;
    this.onlineSession = null;
    this.onlineRoundLoaded = 0;
    this.resetRemoteSmoothing();
    this.engine.clearOnlineConfig?.();
    this.uiState.quickPlay = quickPlay;
    this.engine.savedKeys = new Set(this.save.keys);
    this.uiState.twoPlayer = false;
    this.engine.setTwoPlayer(false);
    this.engine.loadLevel(levelDef, clamped, true);
    this.clearInputs();
    this.uiState.screen = 'playing';
    this.uiState.paused = false;
    this.engine.paused = false;
    this.ld.sfx.playMusic('gameplay1');
    this.emitState(true);
  }

  toggleMute(): void {
    this.save.muted = !this.save.muted;
    this.ld.sfx.setMuted(this.save.muted);
    this.persistSave();
    this.emitState(true);
  }

  private blocked(): boolean {
    return (
      this.loadingLevel ||
      this.curtain.phase === 'closing' ||
      (this.uiState.screen === 'playing' && Boolean(this.engine.winDoor))
    );
  }

  private pointInRect(px: number, py: number, r: { x: number; y: number; w: number; h: number }): boolean {
    return px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;
  }

  private getCanvasCoords(e: PointerEvent) {
    const point = canvasPoint(this.canvas.getBoundingClientRect(), this.ld.CANVAS_W, this.ld.CANVAS_H, e.clientX, e.clientY);
    if (!point) return null;
    const { x: cx, y: cy } = point;
    if (this.uiState.screen === 'map') {
      return { x: cx, y: cy };
    }
    return {
      x: (cx - this.ld.GAME_OFF_X) / this.ld.GAME_SCALE,
      y: cy / this.ld.GAME_SCALE,
    };
  }

  private hitTestPortalNode(x: number, y: number, n: { kind: string; x: number; y: number }): boolean {
    if (n.kind === 'warp') {
      return x >= n.x && x <= n.x + 60 && y >= n.y && y <= n.y + 34;
    }
    if (n.kind === 'boss') {
      return x >= n.x - 36 && x <= n.x + 36 && y >= n.y - 38 && y <= n.y + 38;
    }
    return x >= n.x - 4 && x <= n.x + 40 && y >= n.y - 4 && y <= n.y + 40;
  }

  private hold(id: string | number, action: 'left' | 'right' | 'jump' | 'down', player: 0 | 1): void {
    this.held.set(id, { action, player });
    this.engine.setInputState(action, true, player);
    if (this.onlineSession && player === this.onlineSession.mySlot) {
      this.localInputs[action] = true;
      this.emitLocalOnlineState(true);
    }
  }

  private release(id: string | number): void {
    const binding = this.held.get(id);
    if (!binding) return;
    this.held.delete(id);
    const remaining = [...this.held.values()];
    const { action, player } = binding;
    if (!remaining.some((b) => b.action === action && b.player === player)) {
      this.engine.setInputState(action, false, player);
      if (this.onlineSession && player === this.onlineSession.mySlot) {
        this.localInputs[action] = false;
        this.emitLocalOnlineState(true);
      }
    }
  }

  clearInputs(): void {
    this.held.clear();
    this.localInputs = { left: false, right: false, jump: false, down: false };
    this.engine.clearAllInputs();
  }

  setTouchInput(
    pointerId: number,
    action: 'left' | 'right' | 'jump' | 'down',
    player: 0 | 1,
    pressed: boolean
  ): void {
    if (!pressed) {
      this.release(`touch:${pointerId}`);
      return;
    }
    if (this.blocked() || this.uiState.screen !== 'playing' || this.uiState.paused) return;
    const effectivePlayer: 0 | 1 = this.onlineSession
      ? this.onlineSession.mySlot
      : player && !this.uiState.twoPlayer
        ? 0
        : player;
    this.ld.sfx.ensureContext();
    if (!this.uiState.twoPlayer && this.engine.awaitingRetry) {
      this.clearInputs();
      this.engine.resetRun();
    }
    this.hold(`touch:${pointerId}`, action, effectivePlayer);
  }

  private onPointerMove = (e: PointerEvent) => {
    const point = this.getCanvasCoords(e);
    if (!point) return;
    const { x, y } = point;
    if (this.uiState.screen === 'start') {
      if (this.pointInRect(x, y, this.ld.UI_RECTS.start1P!)) this.uiState.selectedStartCard = 0;
      else if (this.pointInRect(x, y, this.ld.UI_RECTS.start2P!)) this.uiState.selectedStartCard = 1;
    } else if (this.uiState.screen === 'map') {
      const nodes = this.renderer.getChapterPortals(this.uiState.selectedChapter);
      for (const n of nodes) {
        if (this.hitTestPortalNode(x, y, n)) {
          if (this.isWorldUnlocked(n.worldObj as { portal: number; startIdx: number; stages: number })) {
            this.uiState.selectedWorldIdx = n.worldIdx;
          }
          break;
        }
      }
    }
  };

  private onPointerDown = (e: PointerEvent) => {
    const point = this.getCanvasCoords(e);
    if (!point || this.blocked()) return;
    this.canvas.focus({ preventScroll: true });
    this.ld.sfx.ensureContext();
    const { x, y } = point;
    const R = this.ld.UI_RECTS;

    if (this.uiState.screen === 'start') {
      if (this.pointInRect(x, y, R.start1P!)) {
        this.uiState.selectedStartCard = 0;
        this.uiState.twoPlayer = false;
        this.uiState.screen = 'map';
        this.ld.sfx.uiClick();
        this.ld.sfx.playMusic('theme');
        this.emitState(true);
      } else if (this.pointInRect(x, y, R.start2P!)) {
        this.uiState.selectedStartCard = 1;
        this.ld.sfx.transition();
        void this.startLocalVersus();
      }
      return;
    }

    if (this.uiState.screen === 'map') {
      if (this.pointInRect(x, y, R.mapUnlock!)) {
        this.save.unlockAll = true;
        this.persistSave();
        this.ld.sfx.key();
        return;
      }
      if (this.pointInRect(x, y, R.mapRandom!)) {
        const randIdx = Math.floor(Math.random() * this.totalLevels);
        this.ld.sfx.transition();
        void this.startLevel(randIdx, true);
        return;
      }
      if (this.pointInRect(x, y, R.mapMode!)) {
        this.ld.sfx.transition();
        void this.startLocalVersus();
        return;
      }
      if (this.pointInRect(x, y, R.mapSound!)) {
        this.toggleMute();
        this.ld.sfx.uiClick();
        return;
      }
      const { nextBtn, prevBtn } = this.renderer.getChapterButtons(this.uiState.selectedChapter);
      if (nextBtn && this.pointInRect(x, y, nextBtn)) {
        this.uiState.selectedChapter = nextBtn.target;
        void ensureChapterLoaded(this.ld, this.uiState.selectedChapter).catch(() => {});
        const firstW = this.ld.WORLDS.findIndex((w) => w.chapter === this.uiState.selectedChapter);
        if (firstW >= 0) this.uiState.selectedWorldIdx = firstW;
        this.ld.sfx.transition();
        return;
      }
      if (prevBtn && this.pointInRect(x, y, prevBtn)) {
        this.uiState.selectedChapter = prevBtn.target;
        void ensureChapterLoaded(this.ld, this.uiState.selectedChapter).catch(() => {});
        const firstW = this.ld.WORLDS.findIndex((w) => w.chapter === this.uiState.selectedChapter);
        if (firstW >= 0) this.uiState.selectedWorldIdx = firstW;
        this.ld.sfx.transition();
        return;
      }
      const nodes = this.renderer.getChapterPortals(this.uiState.selectedChapter);
      for (const n of nodes) {
        if (this.hitTestPortalNode(x, y, n)) {
          if (this.isWorldUnlocked(n.worldObj as { portal: number; startIdx: number; stages: number })) {
            this.uiState.selectedWorldIdx = n.worldIdx;
            this.ld.sfx.transition();
            this.startWorld(n.worldIdx);
          }
          return;
        }
      }
      return;
    }

    if (this.uiState.screen === 'playing') {
      if (this.onlineSession) return;
      if (this.uiState.paused) {
        if (this.pointInRect(x, y, R.pauseResume!)) {
          this.uiState.paused = false;
          this.engine.paused = false;
          this.ld.sfx.uiClick();
          this.emitState(true);
        } else if (this.pointInRect(x, y, R.pauseRestart!)) {
          this.uiState.paused = false;
          this.engine.paused = false;
          this.ld.sfx.uiClick();
          this.engine.resetRun();
          this.emitState(true);
        } else if (this.pointInRect(x, y, R.pauseSound!)) {
          this.toggleMute();
          this.ld.sfx.uiClick();
        } else if (this.pointInRect(x, y, R.pauseMap!)) {
          this.returnToMap();
        }
        return;
      }

      if (this.pointInRect(x, y, R.hudPause!)) {
        this.clearInputs();
        this.uiState.paused = true;
        this.engine.paused = true;
        this.ld.sfx.uiClick();
        this.emitState(true);
        return;
      }
      if (this.pointInRect(x, y, R.hudExit!)) {
        this.runCurtainTransition(() => this.returnToMap());
        return;
      }
      if (!this.uiState.twoPlayer && this.engine.awaitingRetry) {
        this.ld.sfx.uiClick();
        this.clearInputs();
        this.engine.resetRun();
      }
      return;
    }

    if (this.uiState.screen === 'victory') {
      if (this.pointInRect(x, y, R.victoryReplay!)) {
        this.ld.sfx.transition();
        void this.startLevel(0);
      } else if (this.pointInRect(x, y, R.victoryMap!)) {
        this.ld.sfx.uiClick();
        this.uiState.screen = 'map';
        this.emitState(true);
      }
      return;
    }

    if (this.uiState.screen === 'versus_victory') {
      if (this.pointInRect(x, y, R.victoryReplay!)) {
        this.ld.sfx.transition();
        void this.startLocalVersus();
      } else if (this.pointInRect(x, y, R.victoryMap!)) {
        this.ld.sfx.uiClick();
        this.returnToMap();
      }
    }
  };

  private onKeyDown = (e: KeyboardEvent) => {
    if (document.activeElement !== this.canvas || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (document.querySelector('[aria-modal="true"]')) return;
    const code = e.code;
    if (this.blocked() || e.repeat) return;

    if (this.uiState.screen === 'start') {
      if (code === 'ArrowLeft' || code === 'KeyA') {
        this.uiState.selectedStartCard = 0;
        this.ld.sfx.ensureContext();
        this.ld.sfx.uiClick();
        this.ld.sfx.playMusic('theme');
        e.preventDefault();
      } else if (code === 'ArrowRight' || code === 'KeyD') {
        this.uiState.selectedStartCard = 1;
        this.ld.sfx.ensureContext();
        this.ld.sfx.uiClick();
        this.ld.sfx.playMusic('theme');
        e.preventDefault();
      } else if (code === 'Space' || code === 'Enter') {
        this.ld.sfx.ensureContext();
        if (this.uiState.selectedStartCard === 1) {
          this.ld.sfx.transition();
          void this.startLocalVersus();
        } else {
          this.uiState.twoPlayer = false;
          this.uiState.screen = 'map';
          this.ld.sfx.uiClick();
          this.ld.sfx.playMusic('theme');
          this.emitState(true);
        }
        e.preventDefault();
      }
      return;
    }

    if (this.uiState.screen === 'versus_victory') {
      if (code === 'Escape') {
        this.ld.sfx.uiClick();
        this.returnToMap();
      } else if (code === 'Space' || code === 'Enter') {
        this.ld.sfx.transition();
        void this.startLocalVersus();
      } else return;
      e.preventDefault();
      return;
    }

    if (this.uiState.screen === 'map') {
      const left = code === 'ArrowLeft' || code === 'KeyA';
      const right = code === 'ArrowRight' || code === 'KeyD';
      if (left || right) {
        const step = left ? -1 : 1;
        for (let next = this.uiState.selectedWorldIdx + step; this.ld.WORLDS[next]; next += step) {
          if (!this.isWorldUnlocked(this.ld.WORLDS[next])) continue;
          this.uiState.selectedWorldIdx = next;
          this.uiState.selectedChapter = this.ld.WORLDS[next]!.chapter;
          void ensureChapterLoaded(this.ld, this.uiState.selectedChapter).catch(() => {});
          this.ld.sfx.uiClick();
          break;
        }
        e.preventDefault();
      } else if (code === 'Space' || code === 'Enter') {
        this.ld.sfx.ensureContext();
        this.ld.sfx.transition();
        this.startWorld(this.uiState.selectedWorldIdx);
        e.preventDefault();
      } else if (code === 'KeyM') {
        this.toggleMute();
      }
      return;
    }

    if (this.uiState.screen === 'victory') {
      if (code === 'Space' || code === 'Enter') {
        this.uiState.screen = 'map';
        this.emitState(true);
        e.preventDefault();
      }
      return;
    }

    // Playing screen
    if (!this.onlineSession && (code === 'Escape' || code === 'KeyP')) {
      this.clearInputs();
      this.uiState.paused = !this.uiState.paused;
      this.engine.paused = this.uiState.paused;
      this.ld.sfx.uiClick();
      this.emitState(true);
      e.preventDefault();
      return;
    }
    if (code === 'Tab') return;
    if (!this.uiState.paused && !this.uiState.twoPlayer && this.engine.awaitingRetry) {
      this.ld.sfx.uiClick();
      this.clearInputs();
      this.engine.resetRun();
      e.preventDefault();
      return;
    }
    if (!this.onlineSession && code === 'KeyR' && !this.uiState.paused) {
      this.clearInputs();
      this.engine.resetRun();
      e.preventDefault();
      return;
    }
    if (code === 'KeyM') {
      this.toggleMute();
      return;
    }

    if (this.uiState.paused) return;
    const action = KEY_MAP[code];
    if (!action) return;
    const player: 0 | 1 = this.onlineSession
      ? this.onlineSession.mySlot
      : this.uiState.twoPlayer && code.startsWith('Arrow')
        ? 1
        : 0;
    this.hold(code, action, player);
    e.preventDefault();
  };

  private onKeyUp = (e: KeyboardEvent) => {
    this.release(e.code);
  };

  private onBlur = () => {
    this.clearInputs();
  };

  private onPageHide = () => {
    this.persistSave();
  };

  private bindEvents(): void {
    this.canvas.addEventListener('pointermove', this.onPointerMove);
    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('keydown', this.onKeyDown);
    this.canvas.addEventListener('blur', this.onBlur);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    window.addEventListener('pagehide', this.onPageHide);
  }

  private frame = (now: number) => {
    if (this.destroyed) return;
    const rawDt = Math.min(0.05, Math.max(0, (now - this.lastTime) / 1000));
    this.lastTime = now;

    this.renderer.tick(rawDt);
    this.updateCurtain(rawDt);

    const FIXED_DT = 1 / 60;
    if (
      (this.uiState.screen === 'playing' || this.uiState.screen === 'versus_victory') &&
      !this.uiState.paused &&
      this.curtain.phase !== 'closing'
    ) {
      if (!this.uiState.twoPlayer && !this.uiState.quickPlay && !this.engine.awaitingRetry) {
        this.save.playSeconds += rawDt;
      }
      this.accumulator += rawDt;
      while (this.accumulator >= FIXED_DT) {
        this.engine.update(FIXED_DT);
        this.accumulator -= FIXED_DT;
      }
      if (this.onlineSession && this.uiState.screen === 'playing') {
        this.stepRemotePlayerSmoothing(rawDt);
        this.emitLocalOnlineState(false);
      }
    }

    if (this.uiState.screen === 'start') {
      this.renderer.renderStartScreen(this.uiState.selectedStartCard);
    } else if (this.uiState.screen === 'map') {
      this.renderer.renderMapScreen({
        twoPlayer: true,
        muted: this.save.muted,
        totalDeaths: this.save.totalDeaths,
        unlockAll: this.save.unlockAll,
        isWorldUnlocked: this.isWorldUnlocked,
        completed: this.save.completed,
        selectedChapter: this.uiState.selectedChapter,
        selectedWorldIdx: this.uiState.selectedWorldIdx,
      });
    } else if (this.uiState.screen === 'playing') {
      this.renderer.renderGame(this.engine, this.uiState.paused, this.save.muted, this.uiState.versusScore);
    } else if (this.uiState.screen === 'victory') {
      this.renderer.renderVictoryScreen(this.save.totalDeaths, formatTime(this.save.playSeconds));
    } else if (this.uiState.screen === 'versus_victory') {
      this.renderer.renderGame(this.engine, false, this.save.muted, this.uiState.versusScore);
    }

    if (this.curtain.ratio > 0.001) {
      this.renderer.renderCurtain(this.curtain.ratio);
    }

    this.rafId = window.requestAnimationFrame(this.frame);
  };

  destroy(): void {
    this.destroyed = true;
    if (this.rafId) window.cancelAnimationFrame(this.rafId);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('keydown', this.onKeyDown);
    this.canvas.removeEventListener('blur', this.onBlur);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
    window.removeEventListener('pagehide', this.onPageHide);
    this.clearInputs();
    this.persistSave();
    this.ld.sfx.stopAll?.();
  }
}
