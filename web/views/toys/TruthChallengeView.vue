<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { api } from '@web/api/client';
import { confirmAction } from '@web/composables/useConfirm';
import { isPluginEnabled } from '@shared/plugins';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { formatUnicodeUrl } from '@web/utils/punycode';
import { formatRelativeTime } from '@web/utils/format';
import IconSvg from '@web/components/IconSvg.vue';

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const site = useSiteStore();

// Hub 列表
const hubLoading = ref(false);
const hubError = ref('');
const challenges = ref<
  Array<{
    id: string;
    code: string;
    theme: string;
    description: string;
    questionCount: number;
    answeredCount: number;
    authorName: string;
  }>
>([]);

// 设立专页
const createTheme = ref('');
const createDesc = ref('');
const creating = ref(false);
const createError = ref('');

// 专页详情
const pageLoading = ref(false);
const pageError = ref('');
const challenge = ref<{
  id: string;
  code: string;
  theme: string;
  description: string;
  questionCount: number;
  answeredCount: number;
  authorId: string;
  authorName: string;
} | null>(null);
const isOwner = ref(false);
const answeredQuestions = ref<
  Array<{
    id: string;
    content: string;
    answer: string | null;
    answeredAt: string | null;
    createdAt: string;
  }>
>([]);
const pendingQuestions = ref<Array<{ id: string; content: string; createdAt: string }>>([]);

// 匿名提问
const askText = ref('');
const asking = ref(false);
const askError = ref('');

// 发起人回答
const replyDrafts = ref<Record<string, string>>({});
const replyingId = ref<string | null>(null);
const manualCopyUrl = ref('');

const routeCode = computed(() => (typeof route.params.code === 'string' ? route.params.code.trim() : ''));
const isCreateMode = computed(() => !routeCode.value && route.query.create === '1');

function startCreate() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  router.push('/toys/ama?create=1');
}

async function submitCreate() {
  if (creating.value) return;
  createError.value = '';
  const theme = createTheme.value.trim();
  if (!theme) {
    createError.value = '请填写挑战主题';
    return;
  }
  const seq = challengeLoadSeq;
  creating.value = true;
  try {
    const created = await api.createChallenge({
      theme,
      description: createDesc.value.trim(),
    });
    if (isUnmounted || seq !== challengeLoadSeq || !isCreateMode.value) return;
    createTheme.value = '';
    createDesc.value = '';
    site.notify('挑战已发起', 'success');
    await router.push(`/toys/ama/${created.code}`);
  } catch (err) {
    if (!isUnmounted && seq === challengeLoadSeq) {
      createError.value = err instanceof Error ? err.message : '创建失败';
    }
  } finally {
    if (!isUnmounted && seq === challengeLoadSeq) creating.value = false;
  }
}

let hubSeq = 0;
let challengeLoadSeq = 0;
let askSeq = 0;
let isUnmounted = false;

async function loadHub() {
  const seq = ++hubSeq;
  hubLoading.value = true;
  hubError.value = '';
  try {
    const res = await api.listChallenges(24);
    if (isUnmounted || seq !== hubSeq) return;
    challenges.value = res.items ?? [];
  } catch (err) {
    if (isUnmounted || seq !== hubSeq) return;
    hubError.value = err instanceof Error ? err.message : '加载失败';
  } finally {
    if (!isUnmounted && seq === hubSeq) {
      hubLoading.value = false;
    }
  }
}

async function loadChallenge(code: string) {
  const seq = ++challengeLoadSeq;
  pageLoading.value = true;
  pageError.value = '';
  manualCopyUrl.value = '';
  try {
    const res = await api.getChallenge(code);
    if (isUnmounted || seq !== challengeLoadSeq) return;
    challenge.value = res.challenge;
    isOwner.value = res.isOwner;
    answeredQuestions.value = res.answeredQuestions;
    pendingQuestions.value = res.pendingQuestions;
  } catch (err) {
    if (isUnmounted || seq !== challengeLoadSeq) return;
    challenge.value = null;
    isOwner.value = false;
    pendingQuestions.value = [];
    pageError.value = err instanceof Error ? err.message : '挑战不存在';
  } finally {
    if (!isUnmounted && seq === challengeLoadSeq) {
      pageLoading.value = false;
    }
  }
}

async function submitAsk() {
  if (!challenge.value || asking.value) return;
  askError.value = '';
  const draft = askText.value;
  const content = draft.trim();
  if (!content) {
    askError.value = '请输入匿名提问内容';
    return;
  }
  const code = challenge.value.code;
  const seq = challengeLoadSeq;
  const curAskSeq = ++askSeq;
  asking.value = true;
  try {
    await api.askChallengeQuestion({ code, content });
    if (isUnmounted || seq !== challengeLoadSeq || challenge.value?.code !== code) return;
    if (askText.value === draft) askText.value = '';
    site.notify('已提问', 'success');
    await loadChallenge(code);
  } catch (err) {
    if (!isUnmounted && seq === challengeLoadSeq && challenge.value?.code === code) {
      askError.value = err instanceof Error ? err.message : '发送失败';
    }
  } finally {
    if (!isUnmounted && curAskSeq === askSeq) {
      asking.value = false;
    }
  }
}

async function submitAnswer(questionId: string) {
  if (!challenge.value || replyingId.value || deletingId.value === questionId) return;
  const answer = (replyDrafts.value[questionId] || '').trim();
  if (!answer) return;
  const code = challenge.value.code;
  const seq = challengeLoadSeq;
  replyingId.value = questionId;
  try {
    await api.answerChallengeQuestion({ questionId, answer });
    if (isUnmounted || seq !== challengeLoadSeq || challenge.value?.code !== code) return;
    replyDrafts.value[questionId] = '';
    site.notify('回答已发布', 'success');
    await loadChallenge(code);
  } catch (err) {
    if (!isUnmounted && seq === challengeLoadSeq && challenge.value?.code === code) {
      site.notify(err instanceof Error ? err.message : '发布失败', 'error');
    }
  } finally {
    if (!isUnmounted && replyingId.value === questionId) {
      replyingId.value = null;
    }
  }
}

const deletingId = ref<string | null>(null);

async function removeQuestion(questionId: string, content: string) {
  if (!challenge.value || deletingId.value || replyingId.value === questionId) return;
  const code = challenge.value.code;
  const seq = challengeLoadSeq;
  deletingId.value = questionId;
  try {
    const ok = await confirmAction({
      title: '删除提问',
      message: `确认删除「${content.slice(0, 40)}${content.length > 40 ? '…' : ''}」？`,
      confirmText: '删除',
      danger: true,
    });
    if (!ok || isUnmounted || seq !== challengeLoadSeq || challenge.value?.code !== code) return;
    await api.deleteChallengeQuestion(questionId);
    if (isUnmounted || seq !== challengeLoadSeq || challenge.value?.code !== code) return;
    site.notify('已删除', 'success');
    await loadChallenge(code);
  } catch (err) {
    if (!isUnmounted && seq === challengeLoadSeq && challenge.value?.code === code) {
      site.notify(err instanceof Error ? err.message : '删除失败', 'error');
    }
  } finally {
    if (!isUnmounted && deletingId.value === questionId) {
      deletingId.value = null;
    }
  }
}

async function copyShareLink() {
  if (!challenge.value) return;
  const url = formatUnicodeUrl(`${window.location.origin}/toys/ama/${challenge.value.code}`);
  manualCopyUrl.value = '';
  try {
    await navigator.clipboard.writeText(url);
    site.notify('链接已复制', 'success');
  } catch {
    manualCopyUrl.value = url;
    site.notify('请手动复制', 'info');
  }
}

function resetPrivateAndPendingState() {
  ++challengeLoadSeq;
  ++hubSeq;
  ++askSeq;
  isOwner.value = false;
  pendingQuestions.value = [];
  replyDrafts.value = {};
  replyingId.value = null;
  deletingId.value = null;
  asking.value = false;
  askError.value = '';
  manualCopyUrl.value = '';
}

watch(
  () => auth.currentUid,
  (_, previous) => {
    resetPrivateAndPendingState();
    creating.value = false;
    createError.value = '';
    if (previous) {
      createTheme.value = '';
      createDesc.value = '';
      askText.value = '';
    }
    if (!isPluginEnabled(site.config, 'toys')) return;
    if (routeCode.value) {
      void loadChallenge(routeCode.value);
    } else if (!isCreateMode.value) {
      void loadHub();
    }
  },
  { flush: 'sync' }
);

watch(
  [routeCode, isCreateMode],
  ([code], [previous]) => {
    ++challengeLoadSeq;
    ++hubSeq;
    ++askSeq;
    creating.value = false;
    createError.value = '';
    if (code !== previous) askText.value = '';
    asking.value = false;
    replyingId.value = null;
    deletingId.value = null;
    replyDrafts.value = {};
    askError.value = '';
    manualCopyUrl.value = '';
    if (!isPluginEnabled(site.config, 'toys')) return;
    if (routeCode.value) {
      void loadChallenge(routeCode.value);
    } else if (!isCreateMode.value) {
      void loadHub();
    }
  }
);

onMounted(() => {
  if (!isPluginEnabled(site.config, 'toys')) return;
  if (routeCode.value) {
    void loadChallenge(routeCode.value);
  } else if (!isCreateMode.value) {
    void loadHub();
  }
});

onUnmounted(() => {
  isUnmounted = true;
  hubSeq++;
  challengeLoadSeq++;
  askSeq++;
});
</script>

<template>
  <div class="mx-auto max-w-[var(--ds-workspace-width)] [overflow-wrap:anywhere] md:space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2 py-2 md:py-0">
      <div class="flex items-center gap-1 md:gap-3">
        <RouterLink :to="routeCode || isCreateMode ? '/toys/ama' : '/toys'" class="ds-btn ds-btn--ghost ds-btn--sm">
          <IconSvg name="back" :size="16" />
          <span class="max-[380px]:sr-only">{{ routeCode || isCreateMode ? '全部挑战' : '小工具' }}</span>
        </RouterLink>
        <h1 class="text-lg md:text-xl font-semibold text-[var(--ds-color-text)] m-0">
          真心话挑战
        </h1>
      </div>
      <button v-if="!isCreateMode" type="button" class="ds-btn ds-btn--sm" :class="routeCode ? 'ds-btn--soft' : 'ds-btn--primary'" @click="startCreate">
        <IconSvg name="plus" :size="15" />
        <span>发起挑战</span>
      </button>
    </div>

    <!-- 模式 1：发起挑战 -->
    <form v-if="isCreateMode" class="ds-card ds-mobile-flat px-4 pb-5 md:p-6 grid items-start gap-4 lg:grid-cols-[2fr_3fr] lg:gap-6" @submit.prevent="submitCreate">
      <div class="space-y-1.5">
        <label for="ama-theme" class="block text-[0.875rem] font-medium text-[var(--ds-color-text-2)]">挑战主题</label>
        <input
          id="ama-theme"
          v-model="createTheme"
          type="text"
          maxlength="80"
          placeholder="输入挑战主题"
          class="ds-input w-full"
        />
      </div>
      <div class="space-y-1.5">
        <label for="ama-desc" class="flex justify-between text-[0.875rem] font-medium text-[var(--ds-color-text-2)]">
          简介
          <span class="font-normal tabular-nums text-[var(--ds-color-text-3)]">{{ createDesc.length }}/300</span>
        </label>
        <textarea
          id="ama-desc"
          v-model="createDesc"
          rows="3"
          maxlength="300"
          class="ds-textarea w-full"
        />
      </div>
      <p v-if="createError" role="alert" class="lg:col-span-2 text-[0.875rem] text-[var(--ds-color-danger)] m-0">
        {{ createError }}
      </p>
      <div class="flex justify-end gap-2 lg:col-span-2">
        <RouterLink to="/toys/ama" class="ds-btn ds-btn--ghost">取消</RouterLink>
        <button type="submit" class="ds-btn ds-btn--primary" :disabled="creating">
          {{ creating ? '创建中…' : '发起挑战' }}
        </button>
      </div>
    </form>

    <!-- 模式 2：专属挑战专页 -->
    <template v-else-if="routeCode">
      <div v-if="pageLoading" class="ds-card ds-mobile-flat p-10 text-center text-[var(--ds-color-text-3)]">
        加载中…
      </div>
      <div v-else-if="pageError" role="alert" class="ds-card ds-mobile-flat p-10 text-center space-y-3">
        <div class="text-[var(--ds-color-danger)]">{{ pageError }}</div>
        <button type="button" class="ds-btn ds-btn--sm" @click="loadChallenge(routeCode)">重试</button>
      </div>
      <div v-else-if="challenge" class="grid items-start grid-cols-1 lg:grid-cols-[minmax(300px,1fr)_minmax(0,2fr)] md:gap-4">
        <section class="ds-card ds-mobile-flat min-w-0 px-4 pb-4 md:p-6">
          <!-- 专页头部 -->
          <div class="space-y-3 pb-4 border-b border-[var(--ds-color-border)]">
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div class="space-y-1">
                <h2 class="text-[1.25rem] font-semibold text-[var(--ds-color-text)] m-0">
                  {{ challenge.theme }}
                </h2>
                <div class="text-[0.8125rem] text-[var(--ds-color-text-3)]">
                  {{ challenge.authorName }} · 已答 {{ challenge.answeredCount }}/{{ challenge.questionCount }}
                </div>
              </div>
              <button type="button" class="ds-btn ds-btn--soft ds-btn--sm" @click="copyShareLink">
                <IconSvg name="share" :size="14" />
                <span>复制链接</span>
              </button>
            </div>
            <input
              v-if="manualCopyUrl"
              class="ds-input w-full font-mono text-[0.8125rem]"
              readonly
              aria-label="分享链接"
              :value="manualCopyUrl"
              @focus="($event.target as HTMLInputElement).select()"
            />
            <p v-if="challenge.description" class="text-[0.9375rem] text-[var(--ds-color-text-2)] m-0">
              {{ challenge.description }}
            </p>
          </div>

          <!-- 匿名发问框 -->
          <form class="pt-4 space-y-3" @submit.prevent="submitAsk">
            <label for="ama-ask" class="sr-only">匿名提问</label>
            <textarea
              id="ama-ask"
              v-model="askText"
              rows="3"
              maxlength="500"
              placeholder="想问什么？"
              class="ds-textarea w-full"
            />
            <div class="flex items-center justify-between gap-3">
              <p v-if="askError" role="alert" class="text-[0.8125rem] text-[var(--ds-color-danger)] m-0">
                {{ askError }}
              </p>
              <span v-else class="text-xs tabular-nums text-[var(--ds-color-text-3)]">{{ askText.length }}/500</span>
              <button type="submit" class="ds-btn ds-btn--primary ds-btn--sm" :disabled="asking">
                {{ asking ? '发送中…' : '匿名提问' }}
              </button>
            </div>
          </form>
        </section>

        <section class="ds-card ds-mobile-flat min-w-0 px-4 md:px-6 md:py-1">
          <!-- 发起人待回答队列 -->
          <div v-if="isOwner" class="border-t md:border-t-0 border-[var(--ds-color-border)] pt-4">
            <h3 class="text-[1rem] font-semibold text-[var(--ds-color-text)] m-0">
              待回答（{{ pendingQuestions.length }}）
            </h3>
            <div v-if="pendingQuestions.length === 0" class="py-4 text-center text-[0.875rem] text-[var(--ds-color-text-3)]">
              暂无待回答提问
            </div>
            <div v-else class="divide-y divide-[var(--ds-color-border)]">
              <div
                v-for="pq in pendingQuestions"
                :key="pq.id"
                class="py-4 space-y-2.5"
              >
                <div class="flex items-center justify-between gap-2">
                  <div class="text-[0.9375rem] font-medium text-[var(--ds-color-text)]">
                    {{ pq.content }}
                  </div>
                  <button
                    type="button"
                    class="ds-btn ds-btn--ghost ds-btn--sm hover:!text-[var(--ds-color-danger)] shrink-0"
                    :disabled="!!deletingId || replyingId === pq.id"
                    @click="removeQuestion(pq.id, pq.content)"
                  >
                    删除
                  </button>
                </div>
                <div class="flex items-center gap-2">
                  <input
                    v-model="replyDrafts[pq.id]"
                    type="text"
                    maxlength="1000"
                    :aria-label="`回答：${pq.content}`"
                    placeholder="写下回答"
                    class="ds-input flex-1 min-w-0"
                    @keydown.enter.prevent="submitAnswer(pq.id)"
                  />
                  <button
                    type="button"
                    class="ds-btn ds-btn--soft shrink-0"
                    :disabled="deletingId === pq.id || !!replyingId || !(replyDrafts[pq.id] || '').trim()"
                    @click="submitAnswer(pq.id)"
                  >
                    {{ replyingId === pq.id ? '发布中…' : '发布回答' }}
                  </button>
                </div>
              </div>
            </div>
          </div>

          <!-- 已回答公开墙 -->
          <div class="pt-4 border-t border-[var(--ds-color-border)] md:first:border-t-0">
            <h3 class="text-[1rem] font-semibold text-[var(--ds-color-text)] m-0">
              已回答（{{ answeredQuestions.length }}）
            </h3>
            <div v-if="answeredQuestions.length === 0" class="py-6 text-center text-[0.875rem] text-[var(--ds-color-text-3)]">
              暂无公开回答
            </div>
            <div v-else class="divide-y divide-[var(--ds-color-border)]">
              <div
                v-for="aq in answeredQuestions"
                :key="aq.id"
                class="py-4 space-y-2"
              >
                <div class="flex items-center justify-between gap-2">
                  <div class="text-[0.9375rem] font-medium text-[var(--ds-color-text)]">
                    {{ aq.content }}
                  </div>
                  <button
                    v-if="isOwner"
                    type="button"
                    class="ds-btn ds-btn--ghost ds-btn--sm hover:!text-[var(--ds-color-danger)] shrink-0"
                    :disabled="!!deletingId"
                    @click="removeQuestion(aq.id, aq.content)"
                  >
                    删除
                  </button>
                </div>
                <div class="text-[0.9375rem] leading-relaxed text-[var(--ds-color-text-2)] px-3 py-2 rounded-[var(--ds-radius-sm)] bg-[var(--ds-color-surface-soft)]">
                  {{ aq.answer }}
                </div>
                <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">
                  {{ formatRelativeTime(aq.answeredAt || aq.createdAt) }}
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>
    </template>

    <!-- 模式 3：挑战专页广场 -->
    <div v-else class="ds-card ds-mobile-flat px-4 pb-2 md:px-6 md:pt-5 space-y-3">
      <h2 class="text-[1rem] font-semibold text-[var(--ds-color-text)] m-0">全部挑战</h2>
      <div v-if="hubLoading" class="py-8 text-center text-[var(--ds-color-text-3)]">加载中…</div>
      <div v-else-if="hubError" class="py-8 text-center space-y-2">
        <div class="text-[var(--ds-color-danger)]">{{ hubError }}</div>
        <button type="button" class="ds-btn ds-btn--sm" @click="loadHub">重试</button>
      </div>
      <div v-else-if="challenges.length === 0" class="py-8 text-center text-[var(--ds-color-text-3)]">
        暂无挑战
      </div>
      <div v-else class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-x-8">
        <RouterLink
          v-for="item in challenges"
          :key="item.id"
          :to="`/toys/ama/${item.code}`"
          class="group flex flex-col gap-1 min-w-0 border-t border-[var(--ds-color-border)] py-4"
        >
          <div class="text-[0.9375rem] font-semibold group-hover:text-[var(--ds-color-brand-text)] truncate">
            {{ item.theme }}
          </div>
          <div v-if="item.description" class="text-[0.8125rem] text-[var(--ds-color-text-3)] line-clamp-2">
            {{ item.description }}
          </div>
          <div class="text-[0.8125rem] text-[var(--ds-color-text-3)] mt-auto pt-1 flex gap-2 items-center justify-between">
            <span class="truncate">{{ item.authorName }}</span>
            <span class="shrink-0 tabular-nums">已答 {{ item.answeredCount }}/{{ item.questionCount }}</span>
          </div>
        </RouterLink>
      </div>
    </div>
  </div>
</template>
