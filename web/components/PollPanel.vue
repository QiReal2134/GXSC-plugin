<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { api, ApiError } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { formatShanghaiFull } from '@web/utils/format';
import IconSvg from '@web/components/IconSvg.vue';

type PostDetailResponse = Awaited<ReturnType<typeof api.getPost>>;
const props = defineProps<{ detail: PostDetailResponse }>();
const poll = ref(props.detail.post.poll);
const auth = useAuthStore();
const site = useSiteStore();
const votingIdx = ref<number | null>(null);
const hasVoted = ref(false);
const votedOptionIdx = ref<number | null>(null);
const votedOptionIndices = ref<number[]>([]);
const multiPollSelection = ref<number[]>([]);
function syncDetail(detail: PostDetailResponse) {
  poll.value = detail.post.poll;
  hasVoted.value = Boolean(detail.hasVoted ?? detail.post.hasVoted ?? poll.value?.hasVoted);
  votedOptionIdx.value = detail.votedIndex ?? detail.post.votedIndex ?? poll.value?.votedIndex ?? null;
  votedOptionIndices.value = detail.votedIndices ?? detail.post.votedIndices ?? poll.value?.votedIndices ?? [];
  multiPollSelection.value = [];
}
watch(() => props.detail, syncDetail, { immediate: true });

const pollTotal = computed(() => {
  const p = poll.value;
  if (!p) return 0;
  if (typeof p.totalVotes === 'number') return p.totalVotes;
  return (p.options || []).reduce((acc, o) => acc + Number(o.votes ?? o.count ?? 0), 0);
});

const myPollVote = computed(
  () => votedOptionIdx.value ?? poll.value?.userVote ?? poll.value?.myVote ?? null
);

const myPollVotes = computed<number[]>(() => {
  if (votedOptionIndices.value.length > 0) return votedOptionIndices.value;
  if (poll.value?.votedIndices?.length) return poll.value.votedIndices;
  return myPollVote.value !== null ? [myPollVote.value] : [];
});

const isPollExpired = ref(false);
watch(
  () => [poll.value?.expiresAt, poll.value?.expired] as const,
  ([expiresAt, expired], _, onCleanup) => {
    const deadline = expiresAt ? Date.parse(expiresAt) : NaN;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function update() {
      if (timer !== undefined) clearTimeout(timer);
      const remaining = deadline - Date.now();
      isPollExpired.value = Boolean(expired) || remaining <= 0;
      if (!isPollExpired.value && Number.isFinite(remaining)) {
        timer = setTimeout(update, Math.min(remaining, 2_147_483_647));
      }
    }
    update();
    if (Number.isFinite(deadline)) document.addEventListener('visibilitychange', update);
    onCleanup(() => {
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
    });
  },
  { immediate: true }
);

const pollShowResults = computed(
  () => hasVoted.value || myPollVotes.value.length > 0 || isPollExpired.value
);

function isOptionSelected(idx: number): boolean {
  if (pollShowResults.value) {
    return myPollVotes.value.includes(idx);
  }
  return multiPollSelection.value.includes(idx);
}

function toggleMultiOption(idx: number) {
  if (pollShowResults.value || votingIdx.value !== null) return;
  const cur = multiPollSelection.value;
  if (cur.includes(idx)) {
    multiPollSelection.value = cur.filter((i) => i !== idx);
  } else {
    multiPollSelection.value = [...cur, idx];
  }
}

function onVote(idx: number) {
  if (poll.value?.multiple) toggleMultiOption(idx);
  else void submitVote(idx);
}

async function submitVote(idx?: number) {
  if (!site.isPluginEnabled('polls') || !poll.value || votingIdx.value !== null || pollShowResults.value) return;
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  const indices = idx === undefined ? [...multiPollSelection.value].sort((a, b) => a - b) : [idx];
  if (!indices.length) return;
  const detail = props.detail;
  const postId = detail.post.id;
  votingIdx.value = idx ?? -1;
  try {
    const res = await api.castVote(idx === undefined
      ? { postId, optionIndices: indices }
      : { postId, optionIndex: idx });
    if (props.detail !== detail) return;
    poll.value = res.poll;
    hasVoted.value = true;
    votedOptionIdx.value = res.votedIndex ?? indices[0]!;
    votedOptionIndices.value = res.votedIndices ?? indices;
    site.notify('投票成功', 'success', 2000);
  } catch (err) {
    if (props.detail !== detail) return;
    if (site.isPluginEnabled('polls') && err instanceof ApiError && (err.status === 409 || err.code === 'ALREADY_VOTED')) {
      hasVoted.value = true;
      multiPollSelection.value = [];
      try {
        const fresh = await api.getPost(postId, { fresh: true });
        if (props.detail === detail) syncDetail(fresh);
      } catch {
        // The duplicate was confirmed even if the latest totals are unavailable.
      }
      site.notify('你已经投过票', 'info');
    } else {
      site.notify(err instanceof ApiError ? err.message : '投票失败', 'error');
    }
  } finally {
    votingIdx.value = null;
  }
}

function optionPct(votes: number): number {
  if (pollTotal.value <= 0) return 0;
  return Math.round((votes / pollTotal.value) * 100);
}

</script>

<template>
  <div
    v-if="poll && poll.options?.length"
    class="flex flex-col gap-2.5"
  >
    <div class="flex items-center justify-between text-[0.8125rem] text-[var(--ds-color-text-3)] tabular-nums flex-wrap gap-2">
      <span class="text-base font-semibold text-[var(--ds-color-text)] inline-flex items-center gap-1.5 [overflow-wrap:anywhere]">
        <IconSvg name="poll" :size="15" /> {{ poll.question || poll.title || '帖子投票' }}
        <span v-if="poll.multiple" class="ds-badge !h-[18px] !text-[0.6875rem]">多选</span>
      </span>
      <span class="inline-flex items-center gap-2">
        <span v-if="isPollExpired" class="text-[var(--ds-color-danger)]">已截止</span>
        <span v-else-if="poll.expiresAt">截止 {{ formatShanghaiFull(poll.expiresAt) }}</span>
        <span>{{ pollTotal }} 票</span>
      </span>
    </div>
    <button
      v-for="(opt, idx) in poll.options"
      :key="idx"
      type="button"
      class="relative w-full min-h-[44px] px-3.5 py-2 rounded-[var(--ds-radius-md)] border text-left flex items-center justify-between gap-2 overflow-hidden cursor-pointer disabled:cursor-default transition-colors duration-200 enabled:hover:border-[var(--ds-color-brand)]"
      :class="isOptionSelected(idx)
        ? 'border-[var(--ds-color-brand)] font-medium'
        : 'border-transparent'"
      :style="{ background: !pollShowResults && isOptionSelected(idx) ? 'var(--ds-color-brand-soft)' : 'var(--ds-color-surface-soft)' }"
      :aria-pressed="poll.multiple ? isOptionSelected(idx) : undefined"
      :disabled="votingIdx !== null || pollShowResults"
      @click="onVote(idx)"
    >
      <span
        class="absolute inset-0 origin-left pointer-events-none transition-transform duration-300 ease-[var(--ds-ease)]"
        :style="{
          transform: `scaleX(${pollShowResults ? optionPct(Number(opt.votes ?? opt.count ?? 0)) / 100 : 0})`,
          background: isOptionSelected(idx) ? 'var(--ds-color-brand-soft)' : 'var(--ds-color-surface-sink)',
        }"
      />
      <span class="relative z-10 text-[0.875rem] min-w-0 [overflow-wrap:anywhere] text-left flex items-center gap-2">
        <IconSvg v-if="poll.multiple && !pollShowResults && isOptionSelected(idx)" name="check" :size="14" class="text-[var(--ds-color-brand)]" />
        {{ opt.text || opt.label }}
      </span>
      <Transition name="ds-fade">
        <span
          v-if="pollShowResults"
          class="relative z-10 text-[0.8125rem] font-medium tabular-nums shrink-0"
        >
          {{ Number(opt.votes ?? opt.count ?? 0) }} 票 ({{ optionPct(Number(opt.votes ?? opt.count ?? 0)) }}%)
        </span>
      </Transition>
    </button>
    <div v-if="poll.multiple && !pollShowResults" class="flex justify-end pt-1">
      <button
        type="button"
        class="ds-btn ds-btn--primary ds-btn--sm"
        :disabled="votingIdx !== null || !multiPollSelection.length"
        @click="submitVote()"
      >
        {{ votingIdx !== null ? '提交中…' : '投票' }}
      </button>
    </div>
  </div>
</template>
