<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { CHAT_MAX_MESSAGE_LENGTH, DEFAULT_CHAT_ROOM_ID } from '@shared/constants';
import { PERM } from '@shared/permissions';
import { isPluginEnabled } from '@shared/plugins';
import { api, ApiError, type ChatMessageItem } from '@web/api/client';
import { mergeMessages, pageCursor, type MessageCursor } from '@web/utils/message-page';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { confirmAction } from '@web/composables/useConfirm';
import { formatShanghaiTime } from '@web/utils/format';
import AvatarBadge from '@web/components/AvatarBadge.vue';
import VerifiedBadges from '@web/components/VerifiedBadges.vue';
import IconSvg from '@web/components/IconSvg.vue';

const props = withDefaults(defineProps<{
  showBack?: boolean;
}>(), {
  showBack: false,
});

const emit = defineEmits<{
  back: [];
}>();

const ReportModal = defineAsyncComponent(() => import('@web/components/ReportModal.vue'));
const UserProfileModal = defineAsyncComponent(() => import('@web/components/UserProfileModal.vue'));

const PUBLIC_ROOM_ID = DEFAULT_CHAT_ROOM_ID;
const MAX_BUFFER_MESSAGES = 300;
const POLL_MIN_MS = 5000;
const POLL_MAX_MS = 20000;

const auth = useAuthStore();
const site = useSiteStore();

const messages = ref<ChatMessageItem[]>([]);
const loading = ref(false);
const loadingOlder = ref(false);
const hasMoreOlder = ref(false);
const browsingHistory = ref(false);
const loadingNewer = ref(false);
const sending = ref(false);

const draftText = ref('');
const replyTarget = ref<ChatMessageItem | null>(null);
const reportMsgId = ref<string | null>(null);
const reportMounted = ref(false);
const profileUserId = ref<string | null>(null);
const profileMounted = ref(false);

function openUserProfile(uid: string | null | undefined) {
  if (!uid) return;
  profileMounted.value = true;
  profileUserId.value = uid;
}
const streamEl = ref<HTMLElement | null>(null);
const chatInputEl = ref<HTMLInputElement | null>(null);
const showJumpBottom = ref(false);
const actionId = ref<string | null>(null);

function dismissOutside(event: Event) {
  if (actionId.value && !(event.target instanceof Element && event.target.closest('[data-chat-actions]'))) {
    actionId.value = null;
  }
}

function closeActions(event: KeyboardEvent) {
  actionId.value = null;
  (event.currentTarget as HTMLElement).querySelector('button')?.focus();
}

function setReplyTarget(msg: ChatMessageItem) {
  replyTarget.value = msg;
  nextTick(() => chatInputEl.value?.focus());
}

function openReport(msgId: string) {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  reportMounted.value = true;
  reportMsgId.value = msgId;
}

function onStreamScroll() {
  actionId.value = null;
  showJumpBottom.value = !isNearBottom();
}

const transportMode = ref<'realtime' | 'polling'>('polling');
let pollTimer: number | null = null;
let pollDelayMs = POLL_MIN_MS;
let pollingSeq: number | null = null;
const recalledIds = new Set<string>();
let loadSeq = 0;
let sessionSeq = 0;
let transportGen = 0;
let latestCursor: MessageCursor | null = null;
let isUnmounted = false;
type SupabaseClientType = import('@supabase/supabase-js').SupabaseClient;
type SupabaseChannelType = ReturnType<SupabaseClientType['channel']>;
let supabaseClient: SupabaseClientType | null = null;
let supabaseChannel: SupabaseChannelType | null = null;

const chatEnabled = computed(() => isPluginEnabled(site.config, 'chat'));
const isReadOnlyGuest = computed(() => !auth.isLoggedIn && site.config.loginWall === 'soft');

function canPollChat(): boolean {
  if (isUnmounted || !chatEnabled.value) return false;
  if (isReadOnlyGuest.value) return false;
  return true;
}

const canModerate = computed(() => auth.can(PERM.MODERATE_POST));

function scrollToBottom() {
  nextTick(() => {
    const el = streamEl.value;
    if (el) el.scrollTop = el.scrollHeight;
  });
}

function isNearBottom(): boolean {
  const el = streamEl.value;
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 96;
}

function mergeIncomingMessages(incoming: ChatMessageItem[]) {
  if (!incoming.length || browsingHistory.value) return;
  const shouldAutoScroll = isNearBottom();
  const merged = mergeMessages(messages.value, incoming.map(withRecall));
  if (merged.length > MAX_BUFFER_MESSAGES) hasMoreOlder.value = true;
  messages.value = merged.slice(-MAX_BUFFER_MESSAGES);
  if (shouldAutoScroll) scrollToBottom();
}

function withRecall(m: ChatMessageItem): ChatMessageItem {
  if (recalledIds.has(m.id)) return { ...m, isDeleted: true, content: '消息已撤回', replyPreview: null };
  if (m.replyPreview && recalledIds.has(m.replyPreview.id)) {
    return { ...m, replyPreview: { id: m.replyPreview.id, authorName: '已撤回', content: '原消息已撤回' } };
  }
  return m;
}

function applyRecalledIds(ids: string[]) {
  if (!ids.length) return;
  for (const id of ids) recalledIds.add(id);
  // Keep tombstones for delayed broadcasts and replies, without retaining the full room history.
  while (recalledIds.size > MAX_BUFFER_MESSAGES * 2) recalledIds.delete(recalledIds.values().next().value!);
  messages.value = messages.value.map(withRecall);
  if (replyTarget.value && recalledIds.has(replyTarget.value.id)) replyTarget.value = null;
}

const loadError = ref('');

async function loadInitialMessages() {
  if (!chatEnabled.value) return;
  const seq = ++loadSeq;
  loading.value = true;
  loadError.value = '';
  messages.value = [];
  latestCursor = null;
  hasMoreOlder.value = false;
  browsingHistory.value = false;
  loadingNewer.value = false;
  loadingOlder.value = false;
  replyTarget.value = null;
  try {
    const res = await api.getChatMessages({ room: PUBLIC_ROOM_ID, limit: 50 });
    if (isUnmounted || seq !== loadSeq) return;
    const list = res.items || res.messages || [];
    const sliced = list.slice(-MAX_BUFFER_MESSAGES);
    // A receipt or broadcast may have arrived while the initial request was pending.
    messages.value = mergeMessages(sliced.map(withRecall), messages.value).slice(-MAX_BUFFER_MESSAGES);
    applyRecalledIds(res.deletedIds ?? []);
    latestCursor = pageCursor(sliced);
    hasMoreOlder.value = Boolean(res.hasMore && list.length > 0);
    scrollToBottom();
  } catch (err) {
    if (isUnmounted || seq !== loadSeq) return;
    const msg = err instanceof ApiError ? err.message : '加载失败';
    loadError.value = msg;
    site.notify(msg, 'error');
  } finally {
    if (!isUnmounted && seq === loadSeq) {
      loading.value = false;
      // A manual reload can invalidate the in-flight poll responsible for scheduling the next one.
      schedulePoll();
    }
  }
}

async function loadOlderMessages() {
  if (loadingNewer.value || loadingOlder.value || !hasMoreOlder.value || !messages.value.length) return;
  if (isReadOnlyGuest.value) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  const first = messages.value[0];
  if (!first) return;
  loadingOlder.value = true;
  const seq = loadSeq;
  try {
    const res = await api.getChatMessages({
      room: PUBLIC_ROOM_ID,
      before: first.createdAt,
      beforeId: first.id,
      limit: 40,
    });
    if (isUnmounted || seq !== loadSeq) return;
    const list = res.items || res.messages || [];
    const el = streamEl.value;
    const anchor = el?.querySelector<HTMLElement>('[data-chat-row]');
    const oldTop = anchor?.offsetTop ?? 0;
    const merged = mergeMessages(list.map(withRecall), messages.value);
    if (merged.length > MAX_BUFFER_MESSAGES) browsingHistory.value = true;
    messages.value = merged.slice(0, MAX_BUFFER_MESSAGES);
    applyRecalledIds(res.deletedIds ?? []);
    hasMoreOlder.value = Boolean(res.hasMore && list.length);
    await nextTick();
    if (el && anchor && seq === loadSeq) el.scrollTop += anchor.offsetTop - oldTop;
  } catch (err) {
    if (isUnmounted || seq !== loadSeq) return;
    if (err instanceof ApiError && err.code === 'LOGIN_WALL_REQUIRED') {
      auth.openAuthModal('login', '请先登录');
    } else {
      site.notify(err instanceof ApiError ? err.message : '加载失败', 'error');
    }
  } finally {
    if (!isUnmounted && seq === loadSeq) loadingOlder.value = false;
  }
}

async function loadNewerMessages() {
  const last = pageCursor(messages.value);
  if (!last || !browsingHistory.value || loadingOlder.value || loadingNewer.value) return;
  const seq = loadSeq;
  loadingNewer.value = true;
  try {
    const res = await api.getChatMessages({
      room: PUBLIC_ROOM_ID, after: last.createdAt, afterId: last.id, limit: 40,
    });
    if (isUnmounted || seq !== loadSeq) return;
    const list = res.items || res.messages || [];
    const el = streamEl.value;
    const anchor = el?.querySelectorAll<HTMLElement>('[data-chat-row]');
    const tail = anchor?.[anchor.length - 1];
    const oldTop = tail?.offsetTop ?? 0;
    const merged = mergeMessages(messages.value, list.map(withRecall));
    if (merged.length > MAX_BUFFER_MESSAGES) hasMoreOlder.value = true;
    messages.value = merged.slice(-MAX_BUFFER_MESSAGES);
    applyRecalledIds(res.deletedIds ?? []);
    browsingHistory.value = Boolean(res.hasMore && list.length);
    if (!browsingHistory.value) latestCursor = pageCursor(list) ?? last;
    await nextTick();
    if (el && tail && seq === loadSeq) el.scrollTop += tail.offsetTop - oldTop;
  } catch {
    if (!isUnmounted && seq === loadSeq) site.notify('加载消息失败', 'error');
  } finally {
    if (!isUnmounted && seq === loadSeq) loadingNewer.value = false;
  }
}

async function pollDelta() {
  if (pollingSeq === loadSeq) return;
  if (!canPollChat()) {
    stopPolling();
    return;
  }
  if (typeof document !== 'undefined' && document.hidden) {
    stopPolling();
    return;
  }
  if (browsingHistory.value || loading.value || loadingOlder.value) {
    schedulePoll();
    return;
  }
  const seq = loadSeq;
  const latest = latestCursor;
  const oldest = messages.value[0];
  let hitUnauthorized = false;
  pollingSeq = seq;
  let catchUp = false;
  try {
    const res = await api.getChatMessages({
      room: PUBLIC_ROOM_ID,
      ...(latest ? { after: latest.createdAt, afterId: latest.id } : {}),
      ...(oldest ? { recallAfter: oldest.createdAt } : {}),
      limit: 50,
    });
    if (isUnmounted || seq !== loadSeq || browsingHistory.value || loadingOlder.value) return;
    const list = res.items || res.messages || [];
    if (list.length > 0) {
      latestCursor = pageCursor(list);
      catchUp = Boolean(latest && res.hasMore && latestCursor?.id !== latest.id);
      if (!latest && res.hasMore) hasMoreOlder.value = true;
      mergeIncomingMessages(list);
      pollDelayMs = POLL_MIN_MS;
    } else {
      pollDelayMs = Math.min(POLL_MAX_MS, Math.round(pollDelayMs * 1.45));
    }
    if (res.deletedIds?.length) {
      applyRecalledIds(res.deletedIds);
    }
  } catch (err) {
    if (isUnmounted || seq !== loadSeq) return;
    if (err instanceof ApiError && err.status === 401) {
      hitUnauthorized = true;
      stopPolling();
      return;
    }
    pollDelayMs = POLL_MAX_MS;
  } finally {
    if (pollingSeq === seq) pollingSeq = null;
    if (!hitUnauthorized && !isUnmounted && seq === loadSeq) {
      schedulePoll(catchUp);
    }
  }
}

function stopPolling() {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function schedulePoll(catchUp = false) {
  stopPolling();
  if (!canPollChat()) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  pollTimer = window.setTimeout(() => {
    void pollDelta();
  }, catchUp ? 250 : transportMode.value === 'realtime' ? 30_000 : pollDelayMs);
}

async function disconnectRealtime() {
  const client = supabaseClient;
  const channel = supabaseChannel;
  supabaseChannel = null;
  supabaseClient = null;
  if (client && channel) {
    try {
      await client.removeChannel(channel);
    } catch {
      // ignore
    }
  } else if (channel) {
    try {
      await channel.unsubscribe();
    } catch {
      // ignore
    }
  }
  if (client) {
    try {
      await client.realtime.disconnect();
    } catch {
      // ignore
    }
  }
}

async function startTransport() {
  const gen = ++transportGen;
  stopPolling();
  await disconnectRealtime();
  if (isUnmounted || gen !== transportGen) return;
  pollDelayMs = POLL_MIN_MS;

  if (!canPollChat()) {
    transportMode.value = 'polling';
    return;
  }

  const supaUrl = import.meta.env.VITE_SUPABASE_URL;
  const supaKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

  if (!supaUrl || !supaKey) {
    transportMode.value = 'polling';
    schedulePoll();
    return;
  }

  try {
    const { createClient } = await import('@supabase/supabase-js');
    if (isUnmounted || gen !== transportGen) return;
    const client = createClient(supaUrl, supaKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const channel = client.channel(`chat:${PUBLIC_ROOM_ID}`, {
      config: { broadcast: { self: false } },
    });

    if (isUnmounted || gen !== transportGen) {
      try {
        await client.removeChannel(channel);
        await client.realtime.disconnect();
      } catch {
        // ignore
      }
      return;
    }

    supabaseClient = client;
    supabaseChannel = channel;

    channel
      .on(
        'broadcast',
        { event: 'new_message' },
        (payload: { payload?: { message?: ChatMessageItem } }) => {
          if (isUnmounted || gen !== transportGen) return;
          const msg = payload?.payload?.message;
          if (msg?.id) {
            mergeIncomingMessages([msg]);
          }
        }
      )
      .on(
        'broadcast',
        { event: 'recall_message' },
        (payload: { payload?: { id?: string } }) => {
          if (isUnmounted || gen !== transportGen) return;
          if (payload?.payload?.id) {
            applyRecalledIds([payload.payload.id]);
          }
        }
      )
      .subscribe((status: string) => {
        if (isUnmounted || gen !== transportGen) return;
        if (status === 'SUBSCRIBED') {
          transportMode.value = 'realtime';
          stopPolling();
          void pollDelta();
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          transportMode.value = 'polling';
          schedulePoll();
        }
      });
  } catch {
    if (isUnmounted || gen !== transportGen) return;
    transportMode.value = 'polling';
    schedulePoll();
  }
}

async function sendMessage() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  const draft = draftText.value;
  const session = sessionSeq;
  const reply = replyTarget.value;
  const text = draft.trim();
  if (!text || sending.value) return;

  sending.value = true;
  try {
    const res = await api.sendChatMessage({
      room: PUBLIC_ROOM_ID,
      content: text,
      replyToId: replyTarget.value?.id || null,
    });
    if (isUnmounted || session !== sessionSeq) return;
    if (draftText.value === draft && replyTarget.value === reply) {
      draftText.value = '';
      replyTarget.value = null;
    }
    if (res.message) {
      if (browsingHistory.value) await loadInitialMessages();
      else {
        mergeIncomingMessages([res.message]);
        scrollToBottom();
      }
    }
  } catch (err) {
    if (isUnmounted || session !== sessionSeq) return;
    site.notify(err instanceof ApiError ? err.message : '发送失败', 'error');
  } finally {
    if (!isUnmounted && session === sessionSeq) sending.value = false;
  }
}

async function recallMessage(msg: ChatMessageItem) {
  const session = sessionSeq;
  const ok = await confirmAction({
    title: '撤回消息',
    message: '确定撤回这条消息吗？',
    confirmText: '撤回',
    danger: true,
  });
  if (!ok || isUnmounted || session !== sessionSeq) return;
  try {
    await api.recallChatMessage(msg.id);
    if (isUnmounted || session !== sessionSeq) return;
    applyRecalledIds([msg.id]);
  } catch (err) {
    if (isUnmounted || session !== sessionSeq) return;
    site.notify(err instanceof ApiError ? err.message : '撤回失败', 'error');
  }
}

function canRecall(msg: ChatMessageItem): boolean {
  if (msg.isDeleted || !auth.isLoggedIn) return false;
  return msg.authorId === auth.currentUid || canModerate.value;
}

function onVisibilityChange() {
  if (isUnmounted) return;
  if (document.hidden) {
    stopPolling();
  } else if (canPollChat()) {
    pollDelayMs = POLL_MIN_MS;
    void pollDelta();
  }
}

watch(
  [() => auth.currentUid, chatEnabled, isReadOnlyGuest, () => auth.isLoggedIn],
  ([uid, enabled], [previous]) => {
    if (isUnmounted) return;
    ++sessionSeq;
    if (previous && previous !== uid) draftText.value = '';
    sending.value = false;
    reportMsgId.value = null;
    profileUserId.value = null;
    actionId.value = null;
    ++transportGen;
    stopPolling();
    void disconnectRealtime();
    messages.value = [];
    replyTarget.value = null;
    latestCursor = null;
    if (!enabled) {
      ++loadSeq;
      return;
    }
    void initializeChat();
  }
);

async function initializeChat() {
  const init = loadInitialMessages();
  const seq = loadSeq;
  await init;
  if (isUnmounted || !chatEnabled.value || seq !== loadSeq) return;
  await startTransport();
}

onMounted(() => {
  document.addEventListener('visibilitychange', onVisibilityChange);
  document.addEventListener('pointerdown', dismissOutside, true);
  document.addEventListener('focusin', dismissOutside);
  if (!chatEnabled.value) return;
  void initializeChat();
});

onUnmounted(() => {
  isUnmounted = true;
  transportGen += 1;
  loadSeq += 1;
  document.removeEventListener('visibilitychange', onVisibilityChange);
  document.removeEventListener('pointerdown', dismissOutside, true);
  document.removeEventListener('focusin', dismissOutside);
  stopPolling();
  void disconnectRealtime();
});
</script>

<template>
  <div class="flex flex-col flex-1 min-h-0">
    <div class="h-14 shrink-0 px-4 md:px-5 border-b border-[var(--ds-color-border)] flex items-center gap-2.5">
      <button
        v-if="props.showBack"
        type="button"
        class="ds-btn ds-btn--ghost !size-11 !p-0 -ml-3 -mr-2 shrink-0"
        aria-label="返回会话列表"
        @click="emit('back')"
      >
        <IconSvg name="chevron-left" :size="23" />
      </button>
      <h2 class="text-base font-semibold truncate">{{ site.config.chatRoomName }}</h2>
      <span class="text-xs text-[var(--ds-color-text-3)] shrink-0 ml-auto" :class="{ 'sr-only': !isReadOnlyGuest }">
        {{ isReadOnlyGuest ? '只读' : transportMode === 'realtime' ? '实时连接' : '同步中' }}
      </span>
    </div>

    <div class="relative flex-1 min-h-0 flex flex-col">
      <div ref="streamEl" class="flex-1 overflow-y-auto overscroll-contain px-4 py-5 md:px-6 flex flex-col gap-4" @scroll.passive="onStreamScroll">
        <div v-if="hasMoreOlder" class="flex justify-center">
          <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" :disabled="loadingOlder || loadingNewer" @click="loadOlderMessages">
            {{ loadingOlder ? '加载中…' : '更早消息' }}
          </button>
        </div>

        <div v-if="loading" class="py-12 text-center text-sm text-[var(--ds-color-text-3)]">
          加载中…
        </div>
        <div v-else-if="loadError && !messages.length" class="py-12 text-center flex flex-col items-center gap-2.5">
          <span class="text-sm text-[var(--ds-color-danger)]">{{ loadError }}</span>
          <button type="button" class="ds-btn ds-btn--sm" @click="loadInitialMessages">重试</button>
        </div>
        <div v-else-if="!messages.length" class="py-12 text-center text-sm text-[var(--ds-color-text-3)]">
          暂无消息
        </div>

        <TransitionGroup v-else name="ds-list" tag="div" class="flex flex-col gap-5 relative">
          <div
            v-for="msg in messages"
            :key="msg.id"
            data-chat-row
            v-memo="[msg, canRecall(msg), actionId === msg.id]"
            class="group flex items-start gap-3"
          >
            <button
              v-if="msg.authorId"
              type="button"
              class="cursor-pointer shrink-0 inline-flex"
              :aria-label="`查看${msg.authorName || '用户'}的资料`"
              @click="openUserProfile(msg.authorId)"
            >
              <AvatarBadge :name="msg.authorName" :avatar-url="msg.authorAvatarUrl" size="xl" />
            </button>
            <AvatarBadge v-else :name="msg.authorName" :avatar-url="msg.authorAvatarUrl" size="xl" />

            <div class="flex-1 min-w-0">
              <div class="flex items-center gap-1.5 min-h-6">
                <button
                  v-if="msg.authorId"
                  type="button"
                  class="font-medium text-sm leading-6 text-[var(--ds-color-text-2)] truncate cursor-pointer hover:underline"
                  @click="openUserProfile(msg.authorId)"
                >
                  {{ msg.authorName || '用户' }}
                </button>
                <span v-else class="font-medium text-sm leading-6 text-[var(--ds-color-text-2)] truncate">{{ msg.authorName || '用户' }}</span>
                <VerifiedBadges :role="msg.authorRole" :is-verified="msg.authorIsVerified" size="xs" />
                <time :datetime="msg.createdAt" class="text-xs text-[var(--ds-color-text-3)] tabular-nums shrink-0">
                  {{ formatShanghaiTime(msg.createdAt) }}
                </time>
                <div
                  v-if="!msg.isDeleted"
                  data-chat-actions
                  class="relative shrink-0 ml-auto -my-2.5 -mr-2.5"
                  @keydown.esc="closeActions($event)"
                >
                  <button
                    type="button"
                    class="chat-more ds-btn ds-btn--ghost !size-11 !p-0"
                    :aria-expanded="actionId === msg.id"
                    aria-label="消息操作"
                    @click="actionId = actionId === msg.id ? null : msg.id"
                  >
                    <IconSvg name="more" :size="18" />
                  </button>
                  <div
                    v-if="actionId === msg.id"
                    class="ds-popover absolute z-10 top-0 right-full flex items-center gap-0.5 p-1 rounded-[var(--ds-radius-md)]"
                    role="group"
                    aria-label="消息操作"
                    @click="actionId = null"
                  >
                    <button type="button" class="chat-action" @click="setReplyTarget(msg)">引用</button>
                    <button v-if="canRecall(msg)" type="button" class="chat-action text-[var(--ds-color-danger)]" @click="recallMessage(msg)">撤回</button>
                    <button v-else type="button" class="chat-action text-[var(--ds-color-danger)]" @click="openReport(msg.id)">举报</button>
                  </div>
                </div>
              </div>

              <div
                v-if="msg.replyPreview && !msg.isDeleted"
                class="mt-1 mb-1.5 px-2.5 py-1.5 rounded-[var(--ds-radius-sm)] text-sm text-[var(--ds-color-text-3)] truncate bg-[var(--ds-color-surface-soft)]"
              >
                {{ msg.replyPreview.authorName || '用户' }}：{{ msg.replyPreview.content }}
              </div>

              <p
                class="gxsc-chat-message break-words whitespace-pre-wrap mt-0.5 leading-relaxed"
                :class="msg.isDeleted ? 'text-sm text-[var(--ds-color-text-3)]' : 'text-base'"
              >{{ msg.isDeleted ? '消息已撤回' : msg.content }}</p>
            </div>
          </div>
        </TransitionGroup>
        <div v-if="browsingHistory" class="flex justify-center gap-2 shrink-0">
          <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" :disabled="loadingOlder || loadingNewer" @click="loadNewerMessages">较新消息</button>
          <button type="button" class="ds-btn ds-btn--soft ds-btn--sm" @click="loadInitialMessages">回到最新</button>
        </div>
      </div>

      <Transition name="ds-pop">
        <button
          v-if="showJumpBottom && !browsingHistory"
          type="button"
          class="ds-popover absolute right-4 bottom-3 z-10 h-11 px-4 rounded-full text-sm font-medium cursor-pointer inline-flex items-center gap-1"
          style="color: var(--ds-color-text-2)"
          @click="scrollToBottom(); showJumpBottom = false"
        >
          回到底部
        </button>
      </Transition>
    </div>

    <div class="p-3 md:px-5 border-t border-[var(--ds-color-border)] flex flex-col gap-2">
      <Transition name="ds-expand">
        <div
          v-if="replyTarget"
          class="pl-3 rounded-[var(--ds-radius-sm)] flex items-center justify-between gap-2 text-sm"
          style="background: var(--ds-color-surface-soft)"
        >
          <span class="truncate text-[var(--ds-color-text-3)]">
            <strong class="text-[var(--ds-color-text)]">{{ replyTarget.authorName }}</strong>：{{ replyTarget.content }}
          </span>
          <button
            type="button"
            class="ds-btn ds-btn--ghost !size-11 !p-0 shrink-0"
            aria-label="取消引用"
            @click="replyTarget = null"
          >
            <IconSvg name="x" :size="16" />
          </button>
        </div>
      </Transition>

      <form class="flex items-center gap-2" @submit.prevent="sendMessage">
        <input
          ref="chatInputEl"
          v-model="draftText"
          type="text"
          :maxlength="CHAT_MAX_MESSAGE_LENGTH"
          class="ds-input flex-1 min-w-0 min-h-11"
          aria-label="聊天消息"
          :placeholder="auth.isLoggedIn ? '输入消息' : '登录后发言'"
          @keydown.esc="replyTarget = null"
        />
        <Transition name="ds-fade">
          <span
            v-if="draftText.length > CHAT_MAX_MESSAGE_LENGTH * 0.8"
            class="text-[0.75rem] tabular-nums shrink-0"
            :style="{ color: draftText.length >= CHAT_MAX_MESSAGE_LENGTH ? 'var(--ds-color-danger)' : 'var(--ds-color-text-3)' }"
          >
            {{ draftText.length }}/{{ CHAT_MAX_MESSAGE_LENGTH }}
          </span>
        </Transition>
        <button
          type="submit"
          class="ds-btn ds-btn--primary min-h-11 shrink-0"
          :disabled="sending || !draftText.trim()"
          aria-label="发送"
        >
          发送
        </button>
      </form>
    </div>

    <ReportModal
      v-if="reportMounted"
      :open="Boolean(reportMsgId)"
      target-type="chat_message"
      :target-id="reportMsgId || ''"
      @close="reportMsgId = null"
    />
    <UserProfileModal
      v-if="profileMounted"
      :open="Boolean(profileUserId)"
      :user-id="profileUserId"
      @close="profileUserId = null"
    />
  </div>
</template>

<style scoped>
.chat-action {
  min-height: 32px;
  padding: 0 12px;
  border-radius: var(--ds-radius-sm);
  font-size: var(--ds-text-sm);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}
.chat-action:hover,
.chat-more[aria-expanded="true"] {
  background: var(--ds-color-surface-soft);
}
@media (max-width: 767px) {
  .chat-action { min-height: 44px; }
}

@media (hover: hover) and (pointer: fine) {
  .chat-more {
    transition: opacity var(--dur-fast) var(--ds-ease);
  }
  [data-chat-row]:not(:hover):not(:focus-within) .chat-more[aria-expanded="false"] {
    opacity: 0;
  }
}
</style>
