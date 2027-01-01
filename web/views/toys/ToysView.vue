<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { api } from '@web/api/client';
import { isPluginEnabled } from '@shared/plugins';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import IconSvg from '@web/components/IconSvg.vue';

const router = useRouter();
const auth = useAuthStore();
const site = useSiteStore();

const quickCode = ref('');
const quizInviteCode = ref('');
const recentQuizzes = ref<
  Array<{ id: string; code: string; title: string; authorName: string; attemptCount: number }>
>([]);
const recentChallenges = ref<
  Array<{ id: string; code: string; theme: string; authorName: string; answeredCount: number; questionCount: number }>
>([]);
const previewLoading = ref(false);
const previewError = ref('');

function goQuickLookup() {
  const code = quickCode.value.trim();
  if (!/^\d{6}$/.test(code)) return;
  router.push(`/toys/transfer/${code}`);
}

function goQuizInvite() {
  const code = quizInviteCode.value.trim();
  if (!code) return;
  router.push(`/toys/quiz/${encodeURIComponent(code)}`);
}

function goQuizCreate() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  router.push('/toys/quiz?create=1');
}

function goChallengeCreate() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  router.push('/toys/ama?create=1');
}

let previewSeq = 0;
let isUnmounted = false;

async function loadPreview() {
  if (!isPluginEnabled(site.config, 'toys')) return;
  const seq = ++previewSeq;
  previewLoading.value = true;
  previewError.value = '';
  try {
    const [quizRes, amaRes] = await Promise.all([api.listQuizzes(6), api.listChallenges(6)]);
    if (isUnmounted || seq !== previewSeq) return;
    recentQuizzes.value = quizRes.quizzes ?? [];
    recentChallenges.value = amaRes.items ?? [];
  } catch (err) {
    if (isUnmounted || seq !== previewSeq) return;
    previewError.value = err instanceof Error ? err.message : '加载失败';
  } finally {
    if (!isUnmounted && seq === previewSeq) {
      previewLoading.value = false;
    }
  }
}

watch(
  () => auth.currentUid,
  () => {
    ++previewSeq;
    recentQuizzes.value = [];
    previewError.value = '';
    previewLoading.value = false;
    if (isPluginEnabled(site.config, 'toys')) {
      void loadPreview();
    }
  },
  { flush: 'sync' }
);

onMounted(() => {
  void loadPreview();
});

onUnmounted(() => {
  isUnmounted = true;
  previewSeq++;
});
</script>

<template>
  <div class="mx-auto max-w-[var(--ds-workspace-width)]">
    <h1 class="sr-only">小工具</h1>
    <RouterLink to="/toys/christmas" class="ds-card ds-mobile-flat mb-3 flex flex-wrap items-center justify-between gap-x-3 px-4 py-2 md:px-6 md:py-3">
      <strong class="text-[1.0625rem] font-semibold">🎄 圣诞树留言箱</strong><span class="toy-link">我的圣诞树 <IconSvg name="chevron-right" :size="14" /></span>
    </RouterLink>
    <section class="ds-card ds-mobile-flat flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 pb-4 pt-2 md:px-6 md:py-4">
      <div class="flex items-center justify-between gap-4 w-full sm:w-auto">
        <h2 class="flex items-center gap-2 text-[1.0625rem] font-semibold">
          <IconSvg name="upload" :size="19" class="text-[var(--ds-color-brand-text)]" /> 极速快传
        </h2>
        <RouterLink to="/toys/transfer" class="toy-link">发送 <IconSvg name="chevron-right" :size="14" /></RouterLink>
      </div>
      <form class="flex items-center gap-2 w-full sm:w-auto" @submit.prevent="goQuickLookup">
        <input
          v-model="quickCode"
          type="text"
          inputmode="numeric"
          maxlength="6"
          aria-label="6 位数字取件码"
          placeholder="6 位取件码"
          class="ds-input min-w-0 tracking-wider tabular-nums text-center sm:!w-48"
        />
        <button type="submit" class="ds-btn ds-btn--primary" :disabled="!/^\d{6}$/.test(quickCode.trim())">
          取件
        </button>
      </form>
    </section>

    <div class="ds-card ds-mobile-flat md:mt-4 md:grid md:grid-cols-2">
      <section class="min-w-0 px-4 pb-2 md:px-6 md:py-3">
        <header class="toy-heading">
          <h2>
            <RouterLink to="/toys/ama" class="toy-title">
              <IconSvg name="comment" :size="19" class="text-[var(--ds-color-brand-text)]" /> 真心话挑战
              <IconSvg name="chevron-right" :size="14" />
            </RouterLink>
          </h2>
          <button type="button" class="toy-link" @click="goChallengeCreate">
            <IconSvg name="plus" :size="15" /> 发起挑战
          </button>
        </header>
        <p v-if="previewLoading" class="toy-empty">加载中…</p>
        <template v-else-if="!previewError">
          <p v-if="!recentChallenges.length" class="toy-empty">暂无挑战</p>
          <RouterLink v-for="c in recentChallenges" :key="c.id" :to="`/toys/ama/${c.code}`" class="toy-row">
            <span class="min-w-0">
              <span class="block truncate">{{ c.theme }}</span>
              <span class="block text-[var(--ds-color-text-3)] text-[0.8125rem] mt-0.5 truncate">{{ c.authorName }}</span>
            </span>
            <span class="toy-count">已答 {{ c.answeredCount }}/{{ c.questionCount }}</span>
          </RouterLink>
        </template>
        <RouterLink v-if="recentChallenges.length" to="/toys/ama" class="toy-link mt-1">全部挑战 <IconSvg name="chevron-right" :size="14" /></RouterLink>
      </section>

      <section class="min-w-0 px-4 py-3 md:px-6 md:border-l md:border-[var(--ds-color-border)]">
        <header class="toy-heading">
          <h2>
            <RouterLink to="/toys/quiz" class="toy-title">
              <IconSvg name="users" :size="19" class="text-[var(--ds-color-brand-text)]" /> 默契考验
              <IconSvg name="chevron-right" :size="14" />
            </RouterLink>
          </h2>
          <button type="button" class="toy-link" @click="goQuizCreate">
            <IconSvg name="plus" :size="15" /> 出题
          </button>
        </header>
        <form class="flex items-center gap-2 py-3 border-b border-[var(--ds-color-border)]" @submit.prevent="goQuizInvite">
          <input
            v-model="quizInviteCode"
            type="text"
            maxlength="32"
            aria-label="默契考验邀请码"
            placeholder="邀请码"
            class="ds-input min-w-0"
          />
          <button type="submit" class="ds-btn ds-btn--soft" :disabled="!quizInviteCode.trim()">进入</button>
        </form>
        <p v-if="previewLoading" class="toy-empty">加载中…</p>
        <template v-else-if="!previewError">
          <p v-if="!recentQuizzes.length" class="toy-empty">还没出过题</p>
          <RouterLink v-for="q in recentQuizzes" :key="q.id" :to="`/toys/quiz/${q.code}`" class="toy-row">
            <span class="truncate">{{ q.title }}</span>
            <span class="toy-count">{{ q.attemptCount }} 人作答</span>
          </RouterLink>
        </template>
        <RouterLink to="/toys/quiz" class="toy-link mt-1">我的考验与排行榜 <IconSvg name="chevron-right" :size="14" /></RouterLink>
      </section>
    </div>

    <div v-if="previewError" class="flex items-center justify-center gap-3 py-6 text-sm text-[var(--ds-color-text-3)]" role="alert">
      <span>{{ previewError }}</span>
      <button type="button" class="ds-btn ds-btn--sm" @click="loadPreview">重试</button>
    </div>
  </div>
</template>

<style scoped>
.toy-heading,
.toy-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border-bottom: 1px solid var(--ds-color-border);
}
.toy-heading {
  flex-wrap: wrap;
  row-gap: 0;
  padding-bottom: 6px;
  font-size: var(--ds-text-lg);
  font-weight: 600;
}
.toy-row {
  padding: 12px 0;
  font-weight: 500;
}
.toy-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
}
.toy-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 44px;
  font-size: var(--ds-text-sm);
  font-weight: 500;
  color: var(--ds-color-brand-text);
  cursor: pointer;
}
.toy-link:hover {
  text-decoration: underline;
}
.toy-row:hover,
.toy-title:hover {
  color: var(--ds-color-brand-text);
}
.toy-count,
.toy-empty {
  color: var(--ds-color-text-3);
  font-size: var(--ds-text-xs);
  font-weight: 400;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}
.toy-empty {
  padding: 16px 0;
}
@media (max-width: 767px) {
  .toy-heading {
    border-block: 1px solid var(--ds-color-border);
    padding-block: 4px;
  }
}
</style>
