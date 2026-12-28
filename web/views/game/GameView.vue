<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { confirmAction } from '@web/composables/useConfirm';
import { api } from '@web/api/client';
import { isPluginEnabled } from '@shared/plugins';
import type { GameMatchState, GamePeerSession } from '@shared/schemas/game';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import AvatarBadge from '@web/components/AvatarBadge.vue';
import IconSvg from '@web/components/IconSvg.vue';
import { createGamePeer, type GamePeer, type GameTransport } from './gamePeer';
import {
  LevelDevilController,
  loadLevelDevilRuntime,
  type ControllerStateSnapshot,
  type LevelDevilSave,
  type PeerStatePacket,
} from './levelDevilController';

interface MatchPlayer {
  userId: string;
  name: string;
  avatarUrl: string | null;
  rating: number;
}

interface ActiveOnlineMatch {
  matchId: string;
  mySlot: 0 | 1;
  p1: MatchPlayer;
  p2: MatchPlayer;
  scores: { p1: number; p2: number };
  round: number;
  levelIdx: number;
  seed?: number;
  winScore: number;
}

interface MatchEndSummary {
  matchId: string;
  p1Score: number;
  p2Score: number;
  winnerSlot: 0 | 1;
  winnerUserId: string;
  finishReason: 'score' | 'forfeit' | 'disconnect';
  ratingDelta: { p1: number; p2: number };
  newRating: { p1: number; p2: number };
}

const auth = useAuthStore();
const site = useSiteStore();

const canvasRef = ref<HTMLCanvasElement | null>(null);
const stageWrapRef = ref<HTMLElement | null>(null);
const loadingRuntime = ref(true);
const runtimeError = ref('');

let controller: LevelDevilController | null = null;
let generation = 0;
const legacyAvailable = ref(false);
let eventSource: EventSource | null = null;
let gamePeer: GamePeer | null = null;
let pendingPeerSession: GamePeerSession | null = null;
const MAX_SYNC_IN_FLIGHT = 3;
let syncInFlightCount = 0;
let relaySeq = 0;
let pendingSyncPacket: GameMatchState | null = null;
const supportsP2P = typeof RTCPeerConnection !== 'undefined';
const p2pEnabled = ref(supportsP2P);
const transport = ref<GameTransport>('relay');
const p2pRttMs = ref<number | null>(null);
const transportLabel = { connecting: '直连中…', p2p: 'P2P 直连', relay: '服务器中继' };
const P2P_KEY = 'cardien.game.p2p';
try {
  if (localStorage.getItem(P2P_KEY) === 'off') p2pEnabled.value = false;
} catch {
  /* storage unavailable */
}

const gameState = ref<ControllerStateSnapshot>({
  screen: 'map',
  twoPlayer: false,
  onlineMode: false,
  paused: false,
  muted: false,
  gridMode: false,
  loadingLevel: false,
  versusScore: { p1: 0, p2: 0 },
  completedCount: 0,
  totalLevels: 254,
  keysCount: 0,
  totalDeaths: 0,
  playSeconds: 0,
});

// Online 2P state
const matchStatus = ref<'idle' | 'queued' | 'room_waiting' | 'playing'>('idle');
const waitingRoomCode = ref('');
const joinRoomCode = ref('');
const matchBusy = ref(false);
const activeMatch = ref<ActiveOnlineMatch | null>(null);
const lastMatchSummary = ref<{
  won: boolean;
  scoreText: string;
  opponentName: string;
  ratingDelta: number;
  finishReason: string;
} | null>(null);

// Leaderboard & Lobby
const boardTab = ref<'campaign' | 'versus' | 'recent'>('campaign');
const boardLoading = ref(false);
const boardItems = ref<
  Array<{
    rank: number;
    userId: string;
    name: string;
    avatarUrl: string | null;
    role: 'user' | 'moderator' | 'admin' | 'super_admin';
    level: number;
    nameColor: string;
    isVerified: boolean;
    completedCount: number;
    keysCount: number;
    totalDeaths: number;
    playSeconds: number;
    versusWins: number;
    versusLosses: number;
    versusRating: number;
  }>
>([]);
const myBoardStats = ref<{
  rank: number | null;
  completedCount: number;
  keysCount: number;
  totalDeaths: number;
  playSeconds: number;
  versusWins: number;
  versusLosses: number;
  versusRating: number;
} | null>(null);
const lobbyStats = ref({ queuedCount: 0, activeMatches: 0, waitingRooms: 0 });
const recentMatches = ref<
  Array<{
    id: string;
    p1UserId: string;
    p1Name: string;
    p2UserId: string;
    p2Name: string;
    p1Score: number;
    p2Score: number;
    winnerUserId: string | null;
    finishReason: string;
    createdAt: string;
  }>
>([]);

const isTouchDevice = ref(false);
const localDuo = computed(() => gameState.value.twoPlayer && !activeMatch.value);
const touchPlayers = computed(() => localDuo.value ? [0, 1] as const : [0] as const);
const touchActions = [
  { key: 'left', label: '左移', icon: '◀' },
  { key: 'right', label: '右移', icon: '▶' },
  { key: 'down', label: '下移', icon: '▼' },
  { key: 'jump', label: '跳跃', icon: '▲' },
] as const;
const showTouchControls = computed(
  () => isTouchDevice.value && gameState.value.screen === 'playing' && !gameState.value.paused
);

function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function winRate(wins: number, losses: number): string {
  const total = wins + losses;
  if (!total) return '0%';
  return `${Math.round((wins / total) * 100)}%`;
}

let boardSeq = 0;
async function loadLeaderboard() {
  const seq = ++boardSeq;
  boardLoading.value = true;
  try {
    if (boardTab.value === 'recent') {
      const lobby = await api.getGameLobby();
      if (seq !== boardSeq) return;
      lobbyStats.value = {
        queuedCount: lobby.queuedCount,
        activeMatches: lobby.activeMatches,
        waitingRooms: lobby.waitingRooms,
      };
      recentMatches.value = lobby.recentMatches;
    } else {
      const res = await api.getGameLeaderboard(boardTab.value, 30);
      if (seq !== boardSeq) return;
      boardItems.value = res.items;
      myBoardStats.value = res.myStats;
      lobbyStats.value = res.lobby;
    }
  } catch (err) {
    if (seq !== boardSeq) return;
    site.notify(err instanceof Error ? err.message : '加载排行榜失败', 'error');
  } finally {
    if (seq === boardSeq) boardLoading.value = false;
  }
}

async function syncProgressToServer(save: LevelDevilSave, seq: number) {
  if (!auth.isLoggedIn || seq !== generation) return;
  try {
    await api.syncGameProgress({
      completed: save.completed,
      keys: save.keys,
      totalDeaths: save.totalDeaths,
      playSeconds: Math.floor(save.playSeconds),
    });
    if (seq === generation && boardTab.value === 'campaign') {
      void loadLeaderboard();
    }
  } catch {
    /* ignore transient sync failure */
  }
}

async function syncCloudProgressOnMount() {
  if (!auth.isLoggedIn || !controller) return;
  try {
    const seq = generation;
    const cloud = await api.getGameProgress();
    if (!controller || seq !== generation) return;
    const merged = controller.mergeCloudSave(cloud);
    if (
      merged.completed.length > cloud.completed.length ||
      merged.keys.length > cloud.keys.length ||
      merged.totalDeaths > cloud.totalDeaths || Math.floor(merged.playSeconds) > cloud.playSeconds
    ) {
      await syncProgressToServer(merged, seq);
    }
  } catch {
    /* ignore */
  }
}

async function importLegacy() {
  const seq = generation;
  if (!auth.user || !controller) return;
  const confirmed = await confirmAction({
    title: '导入旧存档',
    message: `将本机未绑定的旧存档合入「${auth.user.name}」？`,
    confirmText: '导入',
  });
  if (!confirmed || seq !== generation || !controller) return;
  try {
    const merged = controller.importLegacySave();
    legacyAvailable.value = false;
    await syncProgressToServer(merged, seq);
  } catch (err) {
    site.notify(err instanceof Error ? err.message : '导入失败', 'error');
  }
}

function flushOnlineStateSync() {
  while (syncInFlightCount < MAX_SYNC_IN_FLIGHT && pendingSyncPacket) {
    const pkt = pendingSyncPacket;
    pendingSyncPacket = null;
    const seq = ++relaySeq;
    syncInFlightCount += 1;
    void fetch('/api/game/match/sync', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...pkt, seq }),
    })
      .catch(() => {
        /* ignore dropped sync frames */
      })
      .finally(() => {
        syncInFlightCount = Math.max(0, syncInFlightCount - 1);
        if (pendingSyncPacket) {
          flushOnlineStateSync();
        }
      });
  }
}

function handleOnlineStateEmit(payload: GameMatchState) {
  if (activeMatch.value?.matchId !== payload.matchId || activeMatch.value.round !== payload.round) return;
  if (gamePeer?.send(payload)) return;
  pendingSyncPacket = payload;
  flushOnlineStateSync();
}

function closeGamePeer() {
  gamePeer?.close();
  gamePeer = null;
  pendingPeerSession = null;
  pendingSyncPacket = null;
  p2pRttMs.value = null;
  controller?.setOnlineRelayMode(true);
}

function startPeerSession(session: GamePeerSession) {
  const match = activeMatch.value;
  if (!p2pEnabled.value || !match || match.matchId !== session.matchId) {
    pendingPeerSession = session;
    return;
  }
  pendingPeerSession = null;
  closeGamePeer();
  gamePeer = createGamePeer(session, match.mySlot, {
    signal: api.signalGameMatch,
    currentRound: () => activeMatch.value?.round,
    onState: (packet) => controller?.applyRemotePeerState(packet),
    onRtt: (rtt) => {
      p2pRttMs.value = rtt;
    },
    onTransport: (mode) => {
      transport.value = mode;
      controller?.setOnlineRelayMode(mode !== 'p2p');
      if (mode === 'p2p') {
        pendingSyncPacket = null;
        console.info('[game-p2p] connected', { matchId: session.matchId, sessionId: session.sessionId });
      } else {
        p2pRttMs.value = null;
      }
    },
    onFallback: (info) => {
      console.warn('[game-p2p] fallback to relay', { matchId: session.matchId, sessionId: session.sessionId, ...info });
    },
  });
}

async function handleOnlineRoundWin(matchId: string, round: number) {
  const seq = generation;
  const current = () => seq === generation && activeMatch.value?.matchId === matchId && activeMatch.value.round === round;
  // A win is emitted once. Reuse the same round so a lost response cannot score twice.
  for (const delay of [0, 500, 1100, 2000, 4000]) {
    if (delay) await new Promise(resolve => window.setTimeout(resolve, delay));
    if (!current()) return;
    try {
      if ((await api.claimGameRoundWin({ matchId, round })).accepted) return;
    } catch {
      // The SSE round_start or match_end event can also confirm this request.
    }
  }
  if (current()) site.notify('回合结算失败，请重新连接', 'error');
}

function enterOnlineMatch(match: ActiveOnlineMatch) {
  // The stream will replay the current match once the runtime is ready.
  if (!controller) return;
  if (
    activeMatch.value &&
    activeMatch.value.matchId === match.matchId &&
    activeMatch.value.round >= match.round
  ) {
    return;
  }
  if (activeMatch.value?.matchId !== match.matchId) closeGamePeer();
  activeMatch.value = match;
  matchStatus.value = 'playing';
  waitingRoomCode.value = '';
  lastMatchSummary.value = null;
  relaySeq = 0;
  controller.setOnlineRelayMode(transport.value !== 'p2p');
  void loadLeaderboard();
  canvasRef.value?.focus({ preventScroll: true });
  void controller.startOnlineMatch({
    matchId: match.matchId,
    mySlot: match.mySlot,
    round: match.round,
    levelIdx: match.levelIdx,
    seed: match.seed,
    scores: match.scores,
  });
  if (pendingPeerSession && pendingPeerSession.matchId === match.matchId) {
    startPeerSession(pendingPeerSession);
  }
}

function connectMatchStream() {
  if (!auth.isLoggedIn || !controller || eventSource) return;
  const es = new EventSource('/api/game/match/stream' + (p2pEnabled.value ? '?p2p=1' : ''));
  eventSource = es;

  es.addEventListener('connected', () => {
    if (es === eventSource && matchStatus.value === 'queued') matchStatus.value = 'idle';
  });
  es.addEventListener('match_found', (ev) => {
    if (es !== eventSource) return;
    try {
      const data = JSON.parse((ev as MessageEvent).data) as ActiveOnlineMatch;
      enterOnlineMatch(data);
      site.notify('已匹配对手，比赛开始！', 'success');
    } catch {
      /* ignore */
    }
  });

  es.addEventListener('peer_connect', (ev) => {
    try {
      const session = JSON.parse((ev as MessageEvent).data) as GamePeerSession;
      if (es !== eventSource || !p2pEnabled.value) return;
      startPeerSession(session);
    } catch {
      /* ignore malformed peer_connect event */
    }
  });

  es.addEventListener('peer_signal', (ev) => {
    try {
      if (es === eventSource) void gamePeer?.receiveSignal(JSON.parse((ev as MessageEvent).data));
    } catch {
      /* ignore malformed peer_signal event */
    }
  });

  es.addEventListener('peer_stop', (ev) => {
    try {
      if (es === eventSource && JSON.parse((ev as MessageEvent).data).matchId === activeMatch.value?.matchId) {
        closeGamePeer();
      }
    } catch {
      /* ignore malformed peer_stop event */
    }
  });

  es.addEventListener('peer_state', (ev) => {
    if (es !== eventSource) return;
    if (transport.value === 'p2p') return;
    try {
      const peer = JSON.parse((ev as MessageEvent).data) as PeerStatePacket;
      controller?.applyRemotePeerState(peer);
    } catch {
      /* ignore */
    }
  });

  es.addEventListener('round_start', (ev) => {
    if (es !== eventSource) return;
    try {
      const data = JSON.parse((ev as MessageEvent).data) as {
        matchId: string;
        round: number;
        levelIdx: number;
        seed?: number;
        scores: { p1: number; p2: number };
      };
      if (activeMatch.value?.matchId !== data.matchId || data.round <= activeMatch.value.round) return;
      pendingSyncPacket = null;
      relaySeq = 0;
      activeMatch.value = {
        ...activeMatch.value,
        round: data.round,
        levelIdx: data.levelIdx,
        seed: data.seed,
        scores: data.scores,
      };
      controller?.advanceOnlineRound(data.round, data.levelIdx, data.scores, data.seed);
    } catch {
      /* ignore */
    }
  });

  es.addEventListener('match_end', (ev) => {
    if (es !== eventSource) return;
    try {
      const summary = JSON.parse((ev as MessageEvent).data) as MatchEndSummary;
      const cur = activeMatch.value;
      if (cur && cur.matchId !== summary.matchId) return;
      closeGamePeer();
      const mySlot = cur?.mySlot ?? 0;
      const won = summary.winnerSlot === mySlot;
      const opponentName = cur ? (mySlot === 0 ? cur.p2.name : cur.p1.name) : '对手';
      const delta = mySlot === 0 ? summary.ratingDelta.p1 : summary.ratingDelta.p2;
      lastMatchSummary.value = {
        won,
        scoreText: `${summary.p1Score} : ${summary.p2Score}`,
        opponentName,
        ratingDelta: delta,
        finishReason: summary.finishReason,
      };
      activeMatch.value = null;
      matchStatus.value = 'idle';
      controller?.finishOnlineMatch(summary.winnerSlot, {
        p1: summary.p1Score,
        p2: summary.p2Score,
      });
      void loadLeaderboard();
    } catch {
      /* ignore */
    }
  });
}

function disconnectMatchStream() {
  closeGamePeer();
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
}

watch(p2pEnabled, (enabled) => {
  try {
    localStorage.setItem(P2P_KEY, enabled ? 'on' : 'off');
  } catch {
    /* storage unavailable */
  }
  disconnectMatchStream();
  connectMatchStream();
});

async function waitForStream() {
  connectMatchStream();
  const es = eventSource;
  if (!es) throw new Error('游戏未就绪');
  if (es.readyState === EventSource.OPEN) return;
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timeout);
      es.removeEventListener('open', finish);
      es.removeEventListener('error', finish);
      if (eventSource === es && es.readyState === EventSource.OPEN) resolve();
      else reject(new Error('连接失败，请重试'));
    };
    const timeout = window.setTimeout(finish, 8000);
    es.addEventListener('open', finish);
    es.addEventListener('error', finish);
  });
}

async function startQuickMatch() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  const seq = generation;
  matchBusy.value = true;
  try {
    await waitForStream();
    if (seq !== generation) return;
    const res = await api.joinGameQueue();
    if (seq !== generation) return;
    lobbyStats.value.queuedCount = res.queuedCount;
    if (res.status === 'matched' && res.match) {
      enterOnlineMatch(res.match);
    } else if (!activeMatch.value) {
      matchStatus.value = 'queued';
      waitingRoomCode.value = '';
    }
  } catch (err) {
    if (seq === generation) site.notify(err instanceof Error ? err.message : '加入匹配失败', 'error');
  } finally {
    if (seq === generation) matchBusy.value = false;
  }
}

async function cancelMatchmaking() {
  const seq = generation;
  matchBusy.value = true;
  try {
    await api.cancelGameQueue();
    if (seq !== generation || activeMatch.value) return;
    matchStatus.value = 'idle';
    waitingRoomCode.value = '';
    void loadLeaderboard();
  } catch (err) {
    if (seq === generation) site.notify(err instanceof Error ? err.message : '取消失败', 'error');
  } finally {
    if (seq === generation) matchBusy.value = false;
  }
}

async function createFriendRoom() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  const seq = generation;
  matchBusy.value = true;
  try {
    await waitForStream();
    if (seq !== generation) return;
    const res = await api.createGameRoom();
    if (seq !== generation) return;
    if (activeMatch.value) return;
    waitingRoomCode.value = res.code;
    matchStatus.value = 'room_waiting';
  } catch (err) {
    if (seq === generation) site.notify(err instanceof Error ? err.message : '创建房间失败', 'error');
  } finally {
    if (seq === generation) matchBusy.value = false;
  }
}

async function joinFriendRoom() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  const code = joinRoomCode.value.trim().toUpperCase();
  if (!code) return;
  const seq = generation;
  matchBusy.value = true;
  try {
    await waitForStream();
    if (seq !== generation) return;
    const res = await api.joinGameRoom(code);
    if (seq !== generation) return;
    joinRoomCode.value = '';
    enterOnlineMatch(res.match);
  } catch (err) {
    if (seq === generation) site.notify(err instanceof Error ? err.message : '加入房间失败', 'error');
  } finally {
    if (seq === generation) matchBusy.value = false;
  }
}

async function copyRoomCode() {
  if (!waitingRoomCode.value) return;
  try {
    await navigator.clipboard.writeText(waitingRoomCode.value);
    site.notify('房间码已复制', 'success');
  } catch {
    site.notify('复制失败', 'error');
  }
}

async function leaveOnlineMatch() {
  if (!activeMatch.value) return;
  const id = activeMatch.value.matchId;
  closeGamePeer();
  try {
    await api.leaveGameMatch(id);
  } catch {
    /* ignore */
  }
  if (activeMatch.value?.matchId !== id) return;
  activeMatch.value = null;
  matchStatus.value = 'idle';
  canvasRef.value?.focus({ preventScroll: true });
  controller?.returnToMap();
}

function startLocal2P() {
  if (matchStatus.value === 'queued' || matchStatus.value === 'room_waiting') {
    void cancelMatchmaking();
  }
  canvasRef.value?.focus({ preventScroll: true });
  controller?.startLocalVersus();
}

function returnToMap() {
  if (activeMatch.value) {
    void leaveOnlineMatch();
    return;
  }
  controller?.returnToMap();
}

function toggleMute() {
  controller?.toggleMute();
}

function toggleFullscreen() {
  const el = stageWrapRef.value;
  if (!el) return;
  if (document.fullscreenElement) {
    void document.exitFullscreen();
  } else {
    void el.requestFullscreen?.();
  }
}

function onTouchPress(e: PointerEvent, action: 'left' | 'right' | 'jump' | 'down', player: 0 | 1) {
  e.preventDefault();
  (e.currentTarget as HTMLElement)?.setPointerCapture?.(e.pointerId);
  controller?.setTouchInput(e.pointerId, action, player, true);
}

function onTouchRelease(e: PointerEvent, action: 'left' | 'right' | 'jump' | 'down', player: 0 | 1) {
  controller?.setTouchInput(e.pointerId, action, player, false);
}

watch(boardTab, () => {
  if (!isPluginEnabled(site.config, 'game')) return;
  void loadLeaderboard();
});

function resetPlayer() {
  ++generation;
  ++boardSeq;
  disconnectMatchStream();
  controller?.destroy();
  controller = null;
  activeMatch.value = null;
  matchStatus.value = 'idle';
  lastMatchSummary.value = null;
  waitingRoomCode.value = '';
  joinRoomCode.value = '';
  matchBusy.value = false;
  myBoardStats.value = null;
  legacyAvailable.value = false;
}

watch(() => auth.currentUid, () => {
  resetPlayer();
  void loadPlayer();
}, { flush: 'sync' });

async function loadPlayer() {
  const seq = generation;
  const uid = auth.currentUid;
  loadingRuntime.value = true;
  runtimeError.value = '';
  if (!isPluginEnabled(site.config, 'game')) {
    loadingRuntime.value = false;
    return;
  }
  isTouchDevice.value =
    typeof window !== 'undefined' &&
    (window.matchMedia?.('(pointer: coarse)').matches || 'ontouchstart' in window);
  void loadLeaderboard();

  try {
    const ld = await loadLevelDevilRuntime();
    if (!canvasRef.value || seq !== generation) return;
    controller = new LevelDevilController(ld, canvasRef.value, {
      onStateChange: (s) => {
        gameState.value = s;
      },
      onProgressMilestone: (save) => {
        void syncProgressToServer(save, seq);
      },
      onOnlineStateEmit: handleOnlineStateEmit,
      onOnlineRoundWin: handleOnlineRoundWin,
    }, uid);
    legacyAvailable.value = Boolean(uid && controller.hasLegacySave());
    loadingRuntime.value = false;
    if (auth.isLoggedIn) {
      connectMatchStream();
      void syncCloudProgressOnMount();
    }
  } catch (err) {
    if (seq !== generation) return;
    runtimeError.value = err instanceof Error ? err.message : '游戏加载失败';
    loadingRuntime.value = false;
  }
}

onMounted(loadPlayer);

onUnmounted(() => {
  if (matchStatus.value === 'queued' || matchStatus.value === 'room_waiting') {
    void api.cancelGameQueue().catch(() => {});
  }
  resetPlayer();
});
</script>

<template>
  <div class="mx-auto max-w-[var(--ds-workspace-width)] grid grid-cols-[minmax(0,1fr)] gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(418px,33%)] items-start">
    <!-- Concise Intro Header -->
    <section class="xl:col-span-2 px-1 flex flex-wrap items-center justify-between gap-3">
      <div class="min-w-0 flex flex-col gap-1.5">
        <div class="flex items-center gap-2.5 flex-wrap">
          <h1 class="text-[1.25rem] font-bold tracking-[-0.02em] flex items-center gap-2">
            <IconSvg name="gamepad" :size="20" class="text-[var(--ds-color-brand-text)]" />
            <span>LEVEL DEVIL</span>
          </h1>
          <span class="text-sm text-[var(--ds-color-text-3)]">254 关 · 53 世界</span>
          <span class="text-sm text-[var(--ds-color-text-3)]">双人 5 分竞速</span>
        </div>
        <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-[0.75rem] text-[var(--ds-color-text-3)]">
          <span>移动：WASD / 方向键</span>
          <span>跳跃：W / ↑ / 空格</span>
          <span>重开：R</span>
          <span>暂停：P / Esc</span>
        </div>
      </div>

      <div class="flex items-center gap-2 flex-wrap">
        <button type="button" class="ds-btn ds-btn--sm" @click="returnToMap">
          {{ activeMatch ? '退出对局' : '返回地图' }}
        </button>
        <button v-if="legacyAvailable" type="button" class="ds-btn ds-btn--sm" @click="importLegacy">导入旧存档</button>
        <button type="button" class="ds-btn ds-btn--sm" @click="toggleMute">
          {{ gameState.muted ? '取消静音' : '静音' }}
        </button>
        <button type="button" class="ds-btn ds-btn--sm" @click="toggleFullscreen">
          全屏
        </button>
      </div>
    </section>

    <!-- Main Stage + Online Matchmaking Bar -->
    <section class="ds-card overflow-hidden">
      <!-- Active Online Match Banner -->
      <div
        v-if="activeMatch"
        class="px-4 py-2.5 border-b border-[var(--ds-color-border)] flex flex-wrap items-center justify-between gap-3 text-[0.8125rem]"
        style="background: var(--ds-color-surface-soft)"
      >
        <div class="flex items-center gap-3 flex-wrap">
          <span class="font-semibold" style="color: #953e3c">
            P1 {{ activeMatch.p1.name }}{{ activeMatch.mySlot === 0 ? '（我）' : '' }}
          </span>
          <span class="px-2 py-0.5 rounded font-bold tabular-nums bg-[var(--ds-color-surface)] border border-[var(--ds-color-border)]">
            {{ activeMatch.scores.p1 }} : {{ activeMatch.scores.p2 }}
          </span>
          <span class="font-semibold" style="color: #563a2b">
            P2 {{ activeMatch.p2.name }}{{ activeMatch.mySlot === 1 ? '（我）' : '' }}
          </span>
          <span class="text-[var(--ds-color-text-3)]">第 {{ activeMatch.round }} 回合 · 先满 {{ activeMatch.winScore }} 分胜</span>
          <span class="game-pill">
            {{ transportLabel[transport] }}{{ transport === 'p2p' && p2pRttMs !== null ? ` · ${p2pRttMs}ms` : '' }}
          </span>
        </div>
        <button type="button" class="ds-btn ds-btn--sm" @click="leaveOnlineMatch">
          认输退出
        </button>
      </div>

      <!-- Last Match Result Banner -->
      <div
        v-else-if="lastMatchSummary"
        class="px-4 py-2.5 border-b border-[var(--ds-color-border)] flex flex-wrap items-center justify-between gap-2 text-[0.8125rem]"
        :style="{
          background: lastMatchSummary.won ? 'var(--ds-color-brand-soft)' : 'var(--ds-color-surface-soft)',
        }"
      >
        <div class="flex items-center gap-2 flex-wrap">
          <IconSvg name="trophy" :size="16" />
          <strong>{{ lastMatchSummary.won ? '对局胜利' : '对局结束' }}</strong>
          <span class="tabular-nums">{{ lastMatchSummary.scoreText }}</span>
          <span class="text-[var(--ds-color-text-3)]">对手：{{ lastMatchSummary.opponentName }}</span>
          <span class="font-semibold tabular-nums">
            积分 {{ lastMatchSummary.ratingDelta >= 0 ? `+${lastMatchSummary.ratingDelta}` : lastMatchSummary.ratingDelta }}
          </span>
        </div>
        <button type="button" class="ds-btn ds-btn--sm" @click="lastMatchSummary = null">关闭</button>
      </div>

      <!-- Canvas Stage -->
      <div ref="stageWrapRef" class="game-stage-wrap">
        <div v-if="loadingRuntime" class="game-overlay">游戏加载中…</div>
        <div v-else-if="runtimeError" class="game-overlay text-[var(--ds-color-danger)]">
          {{ runtimeError }}
        </div>
        <div v-else-if="gameState.loadingLevel" class="game-overlay">关卡加载中…</div>
        <canvas
          ref="canvasRef"
          width="854"
          height="480"
          class="game-canvas"
          tabindex="0"
          aria-label="Level Devil 游戏画布"
        />

        <!-- Touch Controls -->
        <div v-if="showTouchControls" class="game-touch-bar" :class="{ 'is-duo': localDuo }">
          <div v-for="player in touchPlayers" :key="player" class="game-controls">
            <span v-if="localDuo" class="player-label">P{{ player + 1 }}</span>
            <template v-for="action in touchActions" :key="action.key">
              <button
                v-if="action.key !== 'down' || gameState.gridMode"
                type="button"
                class="game-touch-btn"
                :class="{ 'game-touch-btn--jump': action.key === 'jump' }"
                :aria-label="(localDuo ? 'P' + (player + 1) + ' ' : '') + action.label"
                @pointerdown="onTouchPress($event, action.key, player)"
                @pointerup="onTouchRelease($event, action.key, player)"
                @pointercancel="onTouchRelease($event, action.key, player)"
              >{{ action.icon }}</button>
            </template>
          </div>
        </div>
      </div>

      <!-- Online 2P Matchmaking Controls -->
      <div class="px-4 py-3.5 sm:px-5 border-t border-[var(--ds-color-border)] flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-2 flex-wrap">
          <button
            v-if="matchStatus === 'idle'"
            type="button"
            class="ds-btn ds-btn--primary ds-btn--sm"
            :disabled="matchBusy"
            @click="startQuickMatch"
          >
            <IconSvg name="users" :size="15" />
            <span>在线匹配</span>
          </button>
          <button
            v-else-if="matchStatus === 'queued'"
            type="button"
            class="ds-btn ds-btn--sm"
            :disabled="matchBusy"
            @click="cancelMatchmaking"
          >
            匹配中… 取消
          </button>
          <div v-else-if="matchStatus === 'room_waiting'" class="flex items-center gap-2 flex-wrap">
            <span class="text-[0.8125rem] font-semibold tracking-widest px-2.5 py-1 rounded bg-[var(--ds-color-surface-soft)] border border-[var(--ds-color-border)]">
              {{ waitingRoomCode }}
            </span>
            <button type="button" class="ds-btn ds-btn--sm" @click="copyRoomCode">
              <IconSvg name="copy" :size="14" /> 复制
            </button>
            <button type="button" class="ds-btn ds-btn--sm" :disabled="matchBusy" @click="cancelMatchmaking">
              取消房间
            </button>
          </div>

          <button
            v-if="matchStatus === 'idle'"
            type="button"
            class="ds-btn ds-btn--sm"
            :disabled="matchBusy"
            @click="createFriendRoom"
          >
            创建房间
          </button>

          <button
            v-if="matchStatus !== 'playing'"
            type="button"
            class="ds-btn ds-btn--sm"
            @click="startLocal2P"
          >
            本地双人
          </button>
        </div>

        <div class="flex items-center gap-2 flex-wrap">
          <label v-if="supportsP2P && matchStatus === 'idle'" class="flex items-center gap-1 text-xs">
            <input v-model="p2pEnabled" type="checkbox" :disabled="matchBusy" />
            P2P 直连 · 对手可见 IP
          </label>
          <form
            v-if="matchStatus === 'idle'"
            class="flex items-center gap-1.5"
            @submit.prevent="joinFriendRoom"
          >
            <input
              v-model="joinRoomCode"
              type="text"
              maxlength="8"
              aria-label="房间码"
              placeholder="输入房间码"
              class="ds-input !h-8 !w-28 text-center uppercase tracking-wider text-[0.8125rem]"
            />
            <button
              type="submit"
              class="ds-btn ds-btn--sm"
              :disabled="matchBusy || !joinRoomCode.trim()"
            >
              加入
            </button>
          </form>
          <span class="text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums">
            排队 {{ lobbyStats.queuedCount }} · 对战中 {{ lobbyStats.activeMatches }}
          </span>
        </div>
      </div>
    </section>

    <!-- Leaderboard & Recent Matches -->
    <section class="ds-card min-w-0 px-4 py-4 lg:px-5 xl:max-h-[80dvh] xl:overflow-y-auto">
      <div class="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[var(--ds-color-border)]">
        <div class="flex items-center gap-2">
          <IconSvg name="trophy" :size="18" class="text-[var(--ds-color-brand-text)]" />
          <h2 class="text-[1.0625rem] font-semibold">排行榜</h2>
        </div>

        <div class="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            class="ds-btn ds-btn--sm"
            :class="boardTab === 'campaign' ? 'ds-btn--primary' : ''"
            @click="boardTab = 'campaign'"
          >
            单人闯关榜
          </button>
          <button
            type="button"
            class="ds-btn ds-btn--sm"
            :class="boardTab === 'versus' ? 'ds-btn--primary' : ''"
            @click="boardTab = 'versus'"
          >
            双人对战榜
          </button>
          <button
            type="button"
            class="ds-btn ds-btn--sm"
            :class="boardTab === 'recent' ? 'ds-btn--primary' : ''"
            @click="boardTab = 'recent'"
          >
            近期战绩
          </button>
          <button
            type="button"
            class="ds-btn ds-btn--ghost ds-btn--sm !px-2"
            title="刷新"
            aria-label="刷新排行榜"
            @click="loadLeaderboard"
          >
            <IconSvg name="refresh" :size="15" />
          </button>
        </div>
      </div>

      <!-- My Stats Strip -->
      <div
        v-if="auth.isLoggedIn && myBoardStats && boardTab !== 'recent'"
        class="mt-3 px-3.5 py-2.5 rounded-[var(--ds-radius-md)] flex flex-wrap items-center justify-between gap-3 text-[0.8125rem]"
        style="background: var(--ds-color-surface-soft)"
      >
        <span class="font-medium">
          我的成绩：{{ myBoardStats.rank ? `第 ${myBoardStats.rank} 名` : '未上榜' }}
        </span>
        <div v-if="boardTab === 'campaign'" class="flex items-center gap-4 tabular-nums text-[var(--ds-color-text-2)]">
          <span>通关 {{ myBoardStats.completedCount }}/{{ gameState.totalLevels }}</span>
          <span>钥匙 {{ myBoardStats.keysCount }}</span>
          <span>死亡 {{ myBoardStats.totalDeaths }}</span>
          <span>耗时 {{ formatDuration(myBoardStats.playSeconds) }}</span>
        </div>
        <div v-else class="flex items-center gap-4 tabular-nums text-[var(--ds-color-text-2)]">
          <span>积分 {{ myBoardStats.versusRating }}</span>
          <span>胜/负 {{ myBoardStats.versusWins }}/{{ myBoardStats.versusLosses }}</span>
          <span>胜率 {{ winRate(myBoardStats.versusWins, myBoardStats.versusLosses) }}</span>
        </div>
      </div>

      <p v-if="boardLoading" class="py-8 text-center text-[0.875rem] text-[var(--ds-color-text-3)]">
        加载中…
      </p>

      <!-- Recent Matches Table -->
      <div v-else-if="boardTab === 'recent'" class="mt-3">
        <p v-if="!recentMatches.length" class="py-8 text-center text-[0.875rem] text-[var(--ds-color-text-3)]">
          暂无在线对战记录
        </p>
        <div v-else class="divide-y divide-[var(--ds-color-border)]">
          <div
            v-for="m in recentMatches"
            :key="m.id"
            class="py-3 flex items-center justify-between gap-3 text-[0.875rem] flex-wrap"
          >
            <div class="flex items-center gap-2 min-w-0">
              <span :class="m.winnerUserId === m.p1UserId ? 'font-semibold text-[var(--ds-color-brand-text)]' : ''">
                {{ m.p1Name }}
              </span>
              <span class="px-2 py-0.5 rounded text-[0.75rem] font-semibold tabular-nums bg-[var(--ds-color-surface-soft)]">
                {{ m.p1Score }} : {{ m.p2Score }}
              </span>
              <span :class="m.winnerUserId === m.p2UserId ? 'font-semibold text-[var(--ds-color-brand-text)]' : ''">
                {{ m.p2Name }}
              </span>
            </div>
            <span class="text-[0.75rem] text-[var(--ds-color-text-3)]">
              {{ m.finishReason === 'forfeit' ? '认输' : m.finishReason === 'disconnect' ? '断线判负' : '完赛' }}
            </span>
          </div>
        </div>
      </div>

      <!-- Campaign / Versus Ranking Table -->
      <div v-else class="mt-3 overflow-x-auto">
        <p v-if="!boardItems.length" class="py-8 text-center text-[0.875rem] text-[var(--ds-color-text-3)]">
          暂无上榜记录
        </p>
        <table v-else class="w-full whitespace-nowrap text-left border-collapse text-[0.8125rem]">
          <thead>
            <tr class="border-b border-[var(--ds-color-border)] text-[0.75rem] text-[var(--ds-color-text-3)]">
              <th class="py-2 pr-3 font-medium w-14">排名</th>
              <th class="py-2 pr-3 font-medium">玩家</th>
              <template v-if="boardTab === 'campaign'">
                <th class="py-2 px-2 font-medium text-right">通关</th>
                <th class="py-2 px-2 font-medium text-right">钥匙</th>
                <th class="py-2 px-2 font-medium text-right">死亡</th>
                <th class="py-2 pl-2 font-medium text-right">用时</th>
              </template>
              <template v-else>
                <th class="py-2 px-2 font-medium text-right">积分</th>
                <th class="py-2 px-2 font-medium text-right">胜 / 负</th>
                <th class="py-2 pl-2 font-medium text-right">胜率</th>
              </template>
            </tr>
          </thead>
          <tbody class="divide-y divide-[var(--ds-color-border)]">
            <tr
              v-for="item in boardItems"
              :key="item.userId"
              :class="auth.user?.id === item.userId ? 'bg-[var(--ds-color-brand-soft)]/50' : ''"
            >
              <td class="py-2.5 pr-3 font-semibold tabular-nums">
                <span :class="item.rank <= 3 ? 'text-[var(--ds-color-brand-text)]' : 'text-[var(--ds-color-text-3)]'">
                  #{{ item.rank }}
                </span>
              </td>
              <td class="py-2.5 pr-3">
                <div class="flex items-center gap-2 min-w-0">
                  <AvatarBadge
                    :name="item.name"
                    :avatar-url="item.avatarUrl"
                    :role="item.role"
                    :level="item.level"
                    :name-color="item.nameColor"
                    size="sm"
                  />
                  <span class="truncate font-medium" :style="{ color: item.nameColor || undefined }">
                    {{ item.name }}
                  </span>
                </div>
              </td>
              <template v-if="boardTab === 'campaign'">
                <td class="py-2.5 px-2 text-right font-semibold tabular-nums">
                  {{ item.completedCount }}/{{ gameState.totalLevels }}
                </td>
                <td class="py-2.5 px-2 text-right tabular-nums text-[var(--ds-color-text-2)]">
                  {{ item.keysCount }}
                </td>
                <td class="py-2.5 px-2 text-right tabular-nums text-[var(--ds-color-text-2)]">
                  {{ item.totalDeaths }}
                </td>
                <td class="py-2.5 pl-2 text-right tabular-nums text-[var(--ds-color-text-3)]">
                  {{ formatDuration(item.playSeconds) }}
                </td>
              </template>
              <template v-else>
                <td class="py-2.5 px-2 text-right font-semibold tabular-nums text-[var(--ds-color-brand-text)]">
                  {{ item.versusRating }}
                </td>
                <td class="py-2.5 px-2 text-right tabular-nums text-[var(--ds-color-text-2)]">
                  {{ item.versusWins }} / {{ item.versusLosses }}
                </td>
                <td class="py-2.5 pl-2 text-right tabular-nums text-[var(--ds-color-text-3)]">
                  {{ winRate(item.versusWins, item.versusLosses) }}
                </td>
              </template>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>

<style scoped>
.game-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 0.75rem;
  font-weight: 500;
  color: var(--ds-color-brand-text);
  background: var(--ds-color-brand-soft);
}

.game-stage-wrap {
  position: relative;
  width: 100%;
  aspect-ratio: 854 / 480;
  background: #4e2214;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  user-select: none;
  touch-action: none;
}

.game-stage-wrap:fullscreen {
  width: 100vw;
  height: 100vh;
  aspect-ratio: auto;
}

.game-canvas {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
  image-rendering: pixelated;
  image-rendering: crisp-edges;
}
.game-canvas:focus-visible {
  outline: 3px solid #ffe68e;
  outline-offset: -4px;
}

.game-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(78, 34, 20, 0.86);
  color: #f4d685;
  font-size: 0.9375rem;
  font-weight: 600;
  z-index: 2;
}

.game-touch-bar {
  position: absolute;
  inset-inline: 12px;
  bottom: 12px;
  display: flex;
  justify-content: space-between;
  pointer-events: none;
  z-index: 3;
}

.game-controls {
  display: flex;
  flex: 1;
  gap: 6px;
  position: relative;
}
.game-controls .game-touch-btn--jump { margin-left: auto; }
.game-touch-bar.is-duo { inset-inline: 4px; bottom: 6px; gap: 12px; }
.is-duo .game-controls { flex: 0 1 auto; gap: 3px; flex-wrap: wrap; }
.is-duo .game-controls:last-child { justify-content: flex-end; }
.is-duo .game-touch-btn { width: 44px; height: 44px; margin-left: 0; }
.player-label {
  position: absolute;
  bottom: 100%;
  padding: 0 6px;
  font: bold 12px/20px sans-serif;
  background: #301708;
  color: white;
  border-radius: 4px;
}
.game-touch-btn {
  pointer-events: auto;
  width: 52px;
  height: 52px;
  border-radius: 12px;
  border: 2px solid rgba(255, 255, 255, 0.45);
  background: rgba(24, 12, 8, 0.55);
  color: #fff;
  font-size: 1.125rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.game-touch-btn:active {
  background: rgba(244, 214, 133, 0.45);
}

.game-touch-btn--jump {
  width: 60px;
}
</style>
