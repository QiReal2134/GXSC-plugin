<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { api } from '@web/api/client';
import { isPluginEnabled } from '@shared/plugins';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import IconSvg from '@web/components/IconSvg.vue';
import { isChristmas } from '../../festivals/skin';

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
  <div class="stream-surface ds-mobile-flat">
    <header class="stream-heading">
      <h1>小工具</h1>
      <RouterLink v-if="isChristmas" to="/toys/christmas" class="toy-link" title="我的圣诞树">
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none"
          stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="m12 3-6 7h3l-5 8h16l-5-8h3zM12 18v3" />
        </svg>
        圣诞树留言箱 <IconSvg name="chevron-right" :size="14" />
      </RouterLink>
    </header>

    <section class="tool">
      <header class="tool-heading">
        <h2 class="tool-title">
          <IconSvg name="upload" :size="19" /> 极速快传
        </h2>
        <RouterLink to="/toys/transfer" class="toy-link">
          发送 <IconSvg name="chevron-right" :size="14" />
        </RouterLink>
        <form class="code-entry" @submit.prevent="goQuickLookup">
          <input
            v-model="quickCode"
            type="text"
            inputmode="numeric"
            maxlength="6"
            aria-label="6 位数字取件码"
            placeholder="6 位取件码"
            class="ds-input min-w-0 tabular-nums"
          />
          <button type="submit" class="ds-btn ds-btn--primary" :disabled="!/^\d{6}$/.test(quickCode.trim())">
            取件
          </button>
        </form>
      </header>
    </section>

    <section class="tool">
      <header class="tool-heading">
        <h2>
          <RouterLink to="/toys/ama" class="tool-title">
            <IconSvg name="comment" :size="19" /> 真心话挑战
            <IconSvg name="chevron-right" :size="14" />
          </RouterLink>
        </h2>
        <button type="button" class="toy-link" @click="goChallengeCreate">
          <IconSvg name="plus" :size="15" /> 发起挑战
        </button>
      </header>
      <p v-if="previewLoading" class="toy-empty" role="status">加载中…</p>
      <template v-else-if="!previewError">
        <p v-if="!recentChallenges.length" class="toy-empty">暂无挑战</p>
        <RouterLink v-for="c in recentChallenges" :key="c.id" :to="`/toys/ama/${c.code}`" class="toy-row">
          <span class="min-w-0">
            <span class="block truncate">{{ c.theme }}</span>
            <span class="toy-author block truncate">{{ c.authorName }}</span>
          </span>
          <span class="toy-count">已答 {{ c.answeredCount }}/{{ c.questionCount }}</span>
        </RouterLink>
        <RouterLink v-if="recentChallenges.length" to="/toys/ama" class="toy-link">
          全部挑战 <IconSvg name="chevron-right" :size="14" />
        </RouterLink>
      </template>
    </section>

    <section class="tool">
      <header class="tool-heading">
        <h2>
          <RouterLink to="/toys/quiz" class="tool-title">
            <IconSvg name="users" :size="19" /> 默契考验
            <IconSvg name="chevron-right" :size="14" />
          </RouterLink>
        </h2>
        <button type="button" class="toy-link" @click="goQuizCreate">
          <IconSvg name="plus" :size="15" /> 出题
        </button>
        <form class="code-entry" @submit.prevent="goQuizInvite">
          <input
            v-model="quizInviteCode"
            type="text"
            maxlength="32"
            aria-label="默契考验邀请码"
            placeholder="邀请码"
            class="ds-input min-w-0"
          />
          <button type="submit" class="ds-btn ds-btn--primary" :disabled="!quizInviteCode.trim()">进入</button>
        </form>
      </header>
      <p v-if="previewLoading" class="toy-empty" role="status">加载中…</p>
      <template v-else-if="!previewError">
        <p v-if="!recentQuizzes.length" class="toy-empty">还没出过题</p>
        <RouterLink v-for="q in recentQuizzes" :key="q.id" :to="`/toys/quiz/${q.code}`" class="toy-row">
          <span class="min-w-0">
            <span class="block truncate">{{ q.title }}</span>
            <span v-if="q.authorName" class="toy-author block truncate">{{ q.authorName }}</span>
          </span>
          <span class="toy-count">{{ q.attemptCount }} 人作答</span>
        </RouterLink>
      </template>
      <RouterLink to="/toys/quiz" class="toy-link">
        我的考验与排行榜 <IconSvg name="chevron-right" :size="14" />
      </RouterLink>
    </section>

    <div v-if="previewError" class="flex items-center justify-center gap-3 py-6 text-sm text-[var(--ds-color-text-3)]" role="alert">
      <span>{{ previewError }}</span>
      <button type="button" class="ds-btn ds-btn--sm" @click="loadPreview">重试</button>
    </div>
  </div>
</template>

<style scoped>
.tool {
  margin-inline: var(--stream-gutter);
  padding-block: 12px;
  border-bottom: 1px solid var(--ds-color-border);
}
.tool-heading,
.toy-row {
  display: flex;
  align-items: center;
  gap: 4px 20px;
}
.tool-heading { flex-wrap: wrap; }
.tool-title,
.toy-link {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  gap: 8px;
}
.tool-title {
  font-size: var(--ds-text-md);
  font-weight: var(--td-font-weight-semibold);
}
.tool-title > svg:first-child { color: var(--ds-color-brand-text); }
.tool-title > svg:last-child:not(:first-child) { color: var(--ds-color-muted); margin-left: -4px; }
.toy-link {
  gap: 4px;
  color: var(--ds-color-brand-text);
  font-size: var(--ds-text-sm);
  font-weight: var(--td-font-weight-medium);
  cursor: pointer;
}
.toy-link:hover { text-decoration: underline; }
.code-entry {
  display: flex;
  gap: 8px;
  margin-inline-start: auto;
  width: min(100%, 17rem);
}
.toy-row {
  justify-content: space-between;
  padding-block: 10px;
  font-weight: var(--td-font-weight-medium);
}
.toy-row + .toy-row { border-top: 1px solid var(--ds-color-border); }
.toy-row:hover,
a.tool-title:hover { color: var(--ds-color-brand-text); }
.toy-count,
.toy-author,
.toy-empty {
  color: var(--ds-color-text-3);
  font-size: var(--ds-text-xs);
  font-weight: var(--td-font-weight-regular);
}
.toy-count { flex: none; font-variant-numeric: tabular-nums; }
.toy-author { margin-top: 2px; }
.toy-empty { padding-block: 10px; }
@media (width < 40rem) {
  .tool { padding-block: 8px; }
  .tool-heading { justify-content: space-between; column-gap: 8px; }
  .code-entry { width: 100%; margin-bottom: 8px; }
  .toy-link { min-width: 44px; justify-content: center; }
}
</style>
