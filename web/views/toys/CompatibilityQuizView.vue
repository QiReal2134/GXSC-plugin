<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { confirmAction } from '@web/composables/useConfirm';
import { useFieldError } from '@web/composables/useFieldError';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { api } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { TOY_QUIZ_QUESTION_COUNT } from '@shared/schemas/toys';
import { isPluginEnabled } from '@shared/plugins';
import { formatUnicodeUrl } from '@web/utils/punycode';
import IconSvg from '@web/components/IconSvg.vue';

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const site = useSiteStore();

interface DraftQuestion {
  prompt: string;
  options: string[];
  correctIndex: number;
}

const SAMPLE_QUESTIONS: DraftQuestion[] = [
  { prompt: '我平时最常喝的饮品是？', options: ['冰美式', '珍珠奶茶', '柠檬水', '纯牛奶'], correctIndex: 1 },
  { prompt: '周末我更喜欢怎么度过？', options: ['宅在家里打游戏', '出门逛街看电影', '泡图书馆自习', '约朋友打球'], correctIndex: 0 },
  { prompt: '我吃火锅必点的菜是？', options: ['肥牛卷', '毛肚', '虾滑', '土豆片'], correctIndex: 2 },
  { prompt: '遇到难解的题我通常会？', options: ['死磕到底', '立刻问朋友', '先放一放再看', '上网搜思路'], correctIndex: 0 },
  { prompt: '我最喜欢的季节是？', options: ['春天', '夏天', '秋天', '冬天'], correctIndex: 2 },
  { prompt: '我的手机电量低于多少会开始焦虑？', options: ['50%', '30%', '20%', '10%'], correctIndex: 2 },
  { prompt: '如果突然多出一天假期，我会选择？', options: ['睡到自然醒', '短途旅行', '看一部电影', '学个新技能'], correctIndex: 0 },
  { prompt: '我更喜欢哪种类型的音乐？', options: ['华语流行', '欧美摇滚', '纯音乐/轻音乐', '说唱 Hip-Hop'], correctIndex: 0 },
  { prompt: '和朋友聚餐时，我通常是？', options: ['点菜担当', '气氛组', '安静干饭人', '买单记账员'], correctIndex: 2 },
  { prompt: '我觉得自己最大的特点是？', options: ['慢热但真诚', '社牛自来熟', '理性冷静派', '天马行空派'], correctIndex: 0 },
];

function createEmptyQuestions(): DraftQuestion[] {
  return Array.from({ length: TOY_QUIZ_QUESTION_COUNT }, () => ({
    prompt: '',
    options: ['', '', '', ''],
    correctIndex: 0,
  }));
}

// Hub 列表状态
const hubLoading = ref(false);
const hubError = ref('');
const quizzes = ref<
  Array<{
    id: string;
    code: string;
    title: string;
    attemptCount: number;
    createdAt: string;
    authorName: string;
  }>
>([]);
const schoolLeaderboard = ref<
  Array<{
    id: string;
    takerName: string;
    score: number;
    correctCount: number;
    quizTitle: string;
    authorName: string;
  }>
>([]);
const inviteCodeInput = ref('');

// 编制状态
const createTitle = ref('');
const draftQuestions = ref<DraftQuestion[]>(createEmptyQuestions());
const creating = ref(false);
const { error: createError, invalidId, field, fail, clearError } = useFieldError('quiz-error');

// 答题状态
const quizLoading = ref(false);
const quizError = ref('');
const currentQuiz = ref<{
  id: string;
  code: string;
  title: string;
  authorId: string;
  authorName: string;
  attemptCount: number;
  questions: Array<{ prompt: string; options: string[] }>;
} | null>(null);
const isQuizOwner = ref(false);
const editingTitle = ref(false);
const titleDraft = ref('');
const savingTitle = ref(false);
const titleError = ref('');
const manualCopyUrl = ref('');
const quizLeaderboard = ref<
  Array<{ id: string; takerName: string; score: number; correctCount: number; createdAt: string }>
>([]);
const takerName = ref('');
const chosenAnswers = ref<number[]>(Array(TOY_QUIZ_QUESTION_COUNT).fill(-1));
const submitting = ref(false);
const submitError = ref('');
const submitResult = ref<{
  score: number;
  correctCount: number;
  total: number;
  takerName: string;
    results: Array<{
    prompt: string;
    options: string[];
    chosenIndex: number;
    correctIndex?: number;
    isCorrect: boolean;
  }>;
} | null>(null);

const routeCode = computed(() => (typeof route.params.code === 'string' ? route.params.code.trim() : ''));
const isCreateMode = computed(() => !routeCode.value && route.query.create === '1');

const filledCount = computed(
  () =>
    draftQuestions.value.filter(
      (q) => q.prompt.trim() && q.options.filter((o) => o.trim()).length >= 2
    ).length
);

function startCreate() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  if (!createTitle.value.trim()) {
    createTitle.value = `${auth.user?.name || '我'}的默契考验`;
  }
  router.push('/toys/quiz?create=1');
}

async function fillSampleQuestions() {
  if (draftQuestions.value.some(q => q.prompt.trim() || q.options.some(o => o.trim()) || q.correctIndex !== 0)) {
    if (!await confirmAction({
      title: '替换全部题目？', message: '已填写的题目和答案将被覆盖。', confirmText: '替换', danger: true,
    })) return;
  }
  clearError();
  if (!createTitle.value.trim()) {
    createTitle.value = `${auth.user?.name || '我'}的默契考验`;
  }
  draftQuestions.value = SAMPLE_QUESTIONS.map((q) => ({
    prompt: q.prompt,
    options: [...q.options],
    correctIndex: q.correctIndex,
  }));
}

async function submitCreate() {
  if (creating.value) return;
  clearError();
  const title = createTitle.value.trim();
  if (!title) {
    fail('quiz-title', '请填写考验标题');
    return;
  }

  const normalized: DraftQuestion[] = [];
  for (let i = 0; i < TOY_QUIZ_QUESTION_COUNT; i += 1) {
    const q = draftQuestions.value[i]!;
    const prompt = q.prompt.trim();
    if (!prompt) {
      fail('quiz-q-' + i, '请填写第 ' + (i + 1) + ' 题的题目内容');
      return;
    }
    const rawOpts = q.options.map((o) => o.trim());
    const validPairs = rawOpts
      .map((text, idx) => ({ text, idx }))
      .filter((item) => item.text.length > 0);
    if (validPairs.length < 2) {
      fail('quiz-opt-' + i + '-' + rawOpts.findIndex(o => !o), '第 ' + (i + 1) + ' 题至少需要填写 2 个选项');
      return;
    }
    const mappedCorrect = validPairs.findIndex((item) => item.idx === q.correctIndex);
    if (mappedCorrect === -1) {
      fail('quiz-opt-' + i + '-' + q.correctIndex, '第 ' + (i + 1) + ' 题的正确选项不能为空');
      return;
    }
    normalized.push({
      prompt,
      options: validPairs.map((item) => item.text),
      correctIndex: mappedCorrect,
    });
  }

  const seq = quizLoadSeq;
  creating.value = true;
  try {
    const created = await api.createQuiz({ title, questions: normalized });
    if (isUnmounted || seq !== quizLoadSeq || !isCreateMode.value) return;
    site.notify('默契考验已发布', 'success');
    draftQuestions.value = createEmptyQuestions();
    await router.push(`/toys/quiz/${created.code}`);
  } catch (err) {
    if (!isUnmounted && seq === quizLoadSeq) {
      createError.value = err instanceof Error ? err.message : '发布失败';
    }
  } finally {
    if (!isUnmounted && seq === quizLoadSeq) creating.value = false;
  }
}

let hubSeq = 0;
let quizLoadSeq = 0;
let saveTitleSeq = 0;
let submitSeq = 0;
let isUnmounted = false;

async function loadHub() {
  const seq = ++hubSeq;
  hubLoading.value = true;
  hubError.value = '';
  try {
    const res = await api.listQuizzes(24);
    if (isUnmounted || seq !== hubSeq) return;
    quizzes.value = res.quizzes ?? [];
    schoolLeaderboard.value = res.leaderboard;
  } catch (err) {
    if (isUnmounted || seq !== hubSeq) return;
    hubError.value = err instanceof Error ? err.message : '加载失败';
  } finally {
    if (!isUnmounted && seq === hubSeq) {
      hubLoading.value = false;
    }
  }
}

async function loadQuiz(code: string) {
  const seq = ++quizLoadSeq;
  quizLoading.value = true;
  quizError.value = '';
  submitResult.value = null;
  submitError.value = '';
  editingTitle.value = false;
  titleError.value = '';
  manualCopyUrl.value = '';
  chosenAnswers.value = Array(TOY_QUIZ_QUESTION_COUNT).fill(-1);
  try {
    const res = await api.getQuiz(code);
    if (isUnmounted || seq !== quizLoadSeq) return;
    currentQuiz.value = res.quiz;
    isQuizOwner.value = Boolean(res.isOwner ?? (auth.isLoggedIn && res.quiz.authorId === auth.currentUid));
    quizLeaderboard.value = res.leaderboard;
  } catch (err) {
    if (isUnmounted || seq !== quizLoadSeq) return;
    currentQuiz.value = null;
    isQuizOwner.value = false;
    quizError.value = err instanceof Error ? err.message : '默契考验不存在';
  } finally {
    if (!isUnmounted && seq === quizLoadSeq) {
      quizLoading.value = false;
    }
  }
}

function startEditTitle() {
  if (!currentQuiz.value || !isQuizOwner.value) return;
  titleDraft.value = currentQuiz.value.title;
  titleError.value = '';
  editingTitle.value = true;
}

async function saveTitle() {
  if (!currentQuiz.value || !isQuizOwner.value || savingTitle.value) return;
  const nextTitle = titleDraft.value.trim();
  if (!nextTitle) {
    titleError.value = '请输入标题';
    return;
  }
  const quizId = currentQuiz.value.id;
  const code = currentQuiz.value.code;
  const seq = quizLoadSeq;
  const curSaveSeq = ++saveTitleSeq;
  savingTitle.value = true;
  titleError.value = '';
  try {
    const updated = await api.updateQuizTitle(quizId, nextTitle);
    if (isUnmounted || seq !== quizLoadSeq || currentQuiz.value?.id !== quizId || currentQuiz.value?.code !== code) return;
    currentQuiz.value = { ...currentQuiz.value, title: updated.title };
    editingTitle.value = false;
    site.notify('标题已更新', 'success');
  } catch (err) {
    if (!isUnmounted && seq === quizLoadSeq && currentQuiz.value?.id === quizId) {
      titleError.value = err instanceof Error ? err.message : '修改失败';
    }
  } finally {
    if (!isUnmounted && curSaveSeq === saveTitleSeq) {
      savingTitle.value = false;
    }
  }
}

function goByInviteCode() {
  const code = inviteCodeInput.value.trim();
  if (!code) return;
  void router.push(`/toys/quiz/${encodeURIComponent(code)}`);
}

async function submitAnswers() {
  if (!currentQuiz.value || submitting.value) return;
  submitError.value = '';
  if (!auth.isLoggedIn && !takerName.value.trim()) {
    submitError.value = '请填写你的昵称';
    return;
  }
  const missingIdx = chosenAnswers.value.findIndex((v) => v < 0);
  if (missingIdx !== -1) {
    submitError.value = `请完成第 ${missingIdx + 1} 题`;
    return;
  }

  const code = currentQuiz.value.code;
  const seq = quizLoadSeq;
  const curSubmitSeq = ++submitSeq;
  submitting.value = true;
  try {
    const result = await api.submitQuiz({
      code,
      takerName: auth.isLoggedIn ? undefined : takerName.value.trim(),
      answers: chosenAnswers.value,
    });
    if (isUnmounted || seq !== quizLoadSeq || currentQuiz.value?.code !== code) return;
    submitResult.value = result;
    site.notify(`得分 ${result.score} 分`, 'success');
    // 刷新排行榜
    const refreshed = await api.getQuiz(code);
    if (isUnmounted || seq !== quizLoadSeq || currentQuiz.value?.code !== code) return;
    currentQuiz.value = refreshed.quiz;
    isQuizOwner.value = Boolean(refreshed.isOwner ?? (auth.isLoggedIn && refreshed.quiz.authorId === auth.currentUid));
    quizLeaderboard.value = refreshed.leaderboard;
  } catch (err) {
    if (!isUnmounted && seq === quizLoadSeq && currentQuiz.value?.code === code) {
      submitError.value = err instanceof Error ? err.message : '提交失败';
    }
  } finally {
    if (!isUnmounted && curSubmitSeq === submitSeq) {
      submitting.value = false;
    }
  }
}

async function copyShareLink() {
  if (!currentQuiz.value) return;
  const url = formatUnicodeUrl(`${window.location.origin}/toys/quiz/${currentQuiz.value.code}`);
  manualCopyUrl.value = '';
  try {
    await navigator.clipboard.writeText(url);
    site.notify('链接已复制', 'success');
  } catch {
    manualCopyUrl.value = url;
    site.notify('请手动复制', 'info');
  }
}

function resetOwnerAndAsyncState() {
  ++quizLoadSeq;
  ++hubSeq;
  ++saveTitleSeq;
  ++submitSeq;
  quizzes.value = [];
  isQuizOwner.value = false;
  editingTitle.value = false;
  titleDraft.value = '';
  titleError.value = '';
  savingTitle.value = false;
  submitting.value = false;
  submitError.value = '';
  manualCopyUrl.value = '';
}

watch(
  () => auth.currentUid,
  (_, previous) => {
    resetOwnerAndAsyncState();
    creating.value = false;
    clearError();
    if (previous) {
      createTitle.value = '';
      draftQuestions.value = createEmptyQuestions();
      inviteCodeInput.value = '';
    }
    if (!isPluginEnabled(site.config, 'toys')) return;
    if (routeCode.value) {
      void loadQuiz(routeCode.value);
    } else if (!isCreateMode.value) {
      void loadHub();
    }
  },
  { flush: 'sync' }
);

watch(
  [routeCode, isCreateMode],
  () => {
    ++quizLoadSeq;
    ++hubSeq;
    ++saveTitleSeq;
    ++submitSeq;
    creating.value = false;
    clearError();
    savingTitle.value = false;
    submitting.value = false;
    submitError.value = '';
    manualCopyUrl.value = '';
    if (!isPluginEnabled(site.config, 'toys')) return;
    if (routeCode.value) {
      void loadQuiz(routeCode.value);
    } else if (isCreateMode.value) {
      if (!createTitle.value.trim() && auth.user?.name) {
        createTitle.value = `${auth.user.name}的默契考验`;
      }
    } else {
      void loadHub();
    }
  }
);

onMounted(() => {
  if (!isPluginEnabled(site.config, 'toys')) return;
  if (routeCode.value) {
    void loadQuiz(routeCode.value);
  } else if (isCreateMode.value) {
    if (!createTitle.value.trim() && auth.user?.name) {
      createTitle.value = `${auth.user.name}的默契考验`;
    }
  } else {
    void loadHub();
  }
});

onUnmounted(() => {
  isUnmounted = true;
  hubSeq++;
  quizLoadSeq++;
  saveTitleSeq++;
  submitSeq++;
});
</script>

<template>
  <div class="max-w-[var(--ds-workspace-width)] mx-auto [overflow-wrap:anywhere] md:space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2 py-2 md:py-0">
      <div class="flex items-center gap-1 md:gap-3">
        <RouterLink :to="routeCode || isCreateMode ? '/toys/quiz' : '/toys'" class="ds-btn ds-btn--ghost ds-btn--sm">
          <IconSvg name="back" :size="16" />
          <span class="max-[380px]:sr-only">{{ routeCode || isCreateMode ? '全部考验' : '小工具' }}</span>
        </RouterLink>
        <h1 class="text-lg md:text-xl font-semibold text-[var(--ds-color-text)] m-0">
          默契考验
        </h1>
      </div>
      <button v-if="!isCreateMode" type="button" class="ds-btn ds-btn--sm" :class="routeCode ? 'ds-btn--soft' : 'ds-btn--primary'" @click="startCreate">
        <IconSvg name="plus" :size="15" />
        <span>出题</span>
      </button>
    </div>

    <!-- 模式 1：编制 10 题 -->
    <div v-if="isCreateMode" class="ds-card ds-mobile-flat px-4 pb-5 md:p-6 space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-3 text-sm tabular-nums text-[var(--ds-color-text-2)]">
          已完成 {{ filledCount }} / {{ TOY_QUIZ_QUESTION_COUNT }} 题
          <progress
            class="hidden sm:block h-1.5 w-32 accent-[var(--ds-color-brand)]"
            aria-label="出题进度"
            :value="filledCount"
            :max="TOY_QUIZ_QUESTION_COUNT"
          />
        </div>
        <button type="button" class="ds-btn ds-btn--soft ds-btn--sm" @click="fillSampleQuestions">
          填入示例题库
        </button>
      </div>

      <div class="space-y-1.5">
        <label for="quiz-title" class="block text-[0.875rem] font-medium text-[var(--ds-color-text-2)]">考验标题</label>
        <input v-bind="field('quiz-title')" v-model="createTitle" type="text" maxlength="60" placeholder="考验标题" class="ds-input w-full" />
        <p v-if="invalidId === 'quiz-title'" id="quiz-error" class="ds-field-error" role="alert">{{ createError }}</p>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-x-8">
        <div
          v-for="(q, idx) in draftQuestions"
          :key="idx"
          class="min-w-0 py-4 border-t border-[var(--ds-color-border)] space-y-3"
        >
          <div class="flex items-center justify-between gap-2">
            <span class="text-[0.875rem] font-semibold text-[var(--ds-color-text)]">
              第 {{ idx + 1 }} 题
            </span>
          </div>
          <input
            v-bind="field('quiz-q-' + idx)" v-model="q.prompt"
            type="text"
            maxlength="120"
            :aria-label="`第 ${idx + 1} 题问题`"
            placeholder="题目"
            class="ds-input w-full"
          />
          <p v-if="invalidId === 'quiz-q-' + idx || invalidId.startsWith('quiz-opt-' + idx + '-')"
            id="quiz-error" class="ds-field-error" role="alert">{{ createError }}</p>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div
              v-for="(_, oIdx) in q.options"
              :key="oIdx"
              class="flex items-center gap-2 px-3 min-h-11 rounded-[var(--ds-radius-sm)] border border-transparent focus-within:border-[var(--ds-color-focus)]"
              :class="q.correctIndex === oIdx ? 'bg-[var(--ds-color-brand-soft)]' : 'bg-[var(--ds-color-surface-soft)]'"
            >
              <input
                v-model="q.correctIndex" @change="clearError"
                type="radio"
                :name="`correct-${idx}`"
                :value="oIdx"
                :aria-label="`设为第 ${idx + 1} 题正确答案：选项 ${String.fromCharCode(65 + oIdx)}`"
                class="accent-[var(--ds-color-brand)] cursor-pointer"
              />
              <input
                v-bind="field('quiz-opt-' + idx + '-' + oIdx)" v-model="q.options[oIdx]"
                type="text"
                maxlength="60"
                :aria-label="`第 ${idx + 1} 题选项 ${String.fromCharCode(65 + oIdx)}`"
                :placeholder="`选项 ${String.fromCharCode(65 + oIdx)}`"
                class="min-w-0 w-full py-2 bg-transparent outline-none text-base md:text-sm text-[var(--ds-color-text)]"
              />
            </div>
          </div>
        </div>
      </div>

      <p v-if="createError && !invalidId" role="alert" class="text-[0.875rem] text-[var(--ds-color-danger)] m-0">
        {{ createError }}
      </p>

      <div class="flex justify-end gap-2">
        <RouterLink to="/toys/quiz" class="ds-btn ds-btn--ghost">取消</RouterLink>
        <button type="button" class="ds-btn ds-btn--primary" :disabled="creating" @click="submitCreate">
          {{ creating ? '发布中…' : '发布考验' }}
        </button>
      </div>
    </div>

    <!-- 模式 2：专属答题页 & 单题排行榜 -->
    <template v-else-if="routeCode">
      <div v-if="quizLoading" class="ds-card ds-mobile-flat p-10 text-center text-[var(--ds-color-text-3)]">
        加载中…
      </div>
      <div v-else-if="quizError" role="alert" class="ds-card ds-mobile-flat p-10 text-center space-y-3">
        <div class="text-[var(--ds-color-danger)]">{{ quizError }}</div>
        <button type="button" class="ds-btn ds-btn--sm" @click="loadQuiz(routeCode)">重试</button>
      </div>
      <div v-else-if="currentQuiz" class="grid grid-cols-1 lg:grid-cols-3 md:gap-4">
        <!-- 左侧答题区 -->
        <div class="lg:col-span-2 min-w-0 ds-card ds-mobile-flat px-4 pb-5 md:p-6 space-y-5">
          <div class="flex flex-wrap items-start justify-between gap-3 pb-4 border-b border-[var(--ds-color-border)]">
            <div class="min-w-0 flex-[1_1_160px]">
              <form v-if="editingTitle" class="flex flex-wrap items-center gap-2" @submit.prevent="saveTitle">
                <input
                  v-model="titleDraft"
                  type="text"
                  maxlength="60"
                  aria-label="考验标题"
                  placeholder="考验标题"
                  class="ds-input flex-1 min-w-[180px]"
                  :disabled="savingTitle"
                />
                <button type="submit" class="ds-btn ds-btn--primary" :disabled="savingTitle">
                  {{ savingTitle ? '保存中…' : '保存' }}
                </button>
                <button
                  type="button"
                  class="ds-btn ds-btn--ghost"
                  :disabled="savingTitle"
                  @click="editingTitle = false"
                >
                  取消
                </button>
              </form>
              <h2 v-else class="text-[1.25rem] font-semibold text-[var(--ds-color-text)] m-0 break-words">
                {{ currentQuiz.title }}
              </h2>
              <p v-if="titleError" class="text-[0.75rem] text-[var(--ds-color-danger)] mt-1 mb-0">
                {{ titleError }}
              </p>
              <div class="text-[0.8125rem] text-[var(--ds-color-text-3)] mt-1">
                出题人：{{ currentQuiz.authorName }} · {{ currentQuiz.attemptCount }} 人作答
              </div>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <button
                v-if="isQuizOwner && !editingTitle"
                type="button"
                class="ds-btn ds-btn--ghost ds-btn--sm"
                @click="startEditTitle"
              >
                编辑标题
              </button>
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
          </div>

          <!-- 提交结果 -->
          <div v-if="submitResult" class="space-y-4">
            <div class="py-3 text-center space-y-1">
              <div class="text-[0.875rem] text-[var(--ds-color-text-3)]">{{ submitResult.takerName }} 的默契得分</div>
              <div class="text-[2.5rem] font-semibold tabular-nums text-[var(--ds-color-brand-text)]">{{ submitResult.score }} 分</div>
              <div class="text-[0.875rem] text-[var(--ds-color-text-2)]">
                答对 {{ submitResult.correctCount }} / {{ submitResult.total }} 题
              </div>
            </div>

            <div class="divide-y divide-[var(--ds-color-border)]">
              <div
                v-for="(item, idx) in submitResult.results"
                :key="idx"
                class="py-4"
              >
                <div class="flex items-start gap-3 text-[0.9375rem] font-medium text-[var(--ds-color-text)]">
                  <span class="grow">{{ idx + 1 }}. {{ item.prompt }}</span>
                  <span class="shrink-0 text-sm" :class="item.isCorrect ? 'text-[var(--ds-color-success)]' : 'text-[var(--ds-color-danger)]'">
                    {{ item.isCorrect ? '答对' : '答错' }}
                  </span>
                </div>
                <div class="text-[0.8125rem] mt-1 text-[var(--ds-color-text-2)]">
                  你的选择：{{ item.options[item.chosenIndex] || '-' }}
                  <span v-if="!item.isCorrect && item.correctIndex !== undefined" class="block mt-1 text-[var(--ds-color-success)]">
                    正确答案：{{ item.options[item.correctIndex] }}
                  </span>
                </div>
              </div>
            </div>

            <button type="button" class="ds-btn ds-btn--soft w-full" @click="loadQuiz(currentQuiz.code)">
              再测一次
            </button>
          </div>

          <!-- 答题表单 -->
          <form v-else class="space-y-5" @submit.prevent="submitAnswers">
            <div v-if="!auth.isLoggedIn" class="space-y-1.5">
              <label for="quiz-taker-name" class="block text-[0.875rem] font-medium text-[var(--ds-color-text-2)]">你的昵称</label>
              <input id="quiz-taker-name" v-model="takerName" type="text" maxlength="30" placeholder="输入昵称" class="ds-input w-full sm:w-64" />
            </div>

            <div
              v-for="(q, idx) in currentQuiz.questions"
              :key="idx"
              class="space-y-3"
            >
              <div class="text-base font-semibold text-[var(--ds-color-text)]">
                {{ idx + 1 }}. {{ q.prompt }}
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <label
                  v-for="(opt, oIdx) in q.options"
                  :key="oIdx"
                  class="flex items-center gap-2.5 px-3 py-2 min-h-11 rounded-[var(--ds-radius-sm)] border cursor-pointer transition-colors hover:border-[var(--ds-color-brand)]"
                  :class="
                    chosenAnswers[idx] === oIdx
                      ? 'border-[var(--ds-color-brand)] bg-[var(--ds-color-brand-soft)] text-[var(--ds-color-text)]'
                      : 'border-transparent bg-[var(--ds-color-surface-soft)] text-[var(--ds-color-text-2)]'
                  "
                >
                  <input
                    v-model="chosenAnswers[idx]"
                    type="radio"
                    :name="`answer-${idx}`"
                    :value="oIdx"
                    class="shrink-0 accent-[var(--ds-color-brand)]"
                  />
                  <span class="text-[0.875rem]">{{ opt }}</span>
                </label>
              </div>
            </div>

            <p v-if="submitError" class="text-[0.875rem] text-[var(--ds-color-danger)] m-0">
              {{ submitError }}
            </p>

            <button type="submit" class="ds-btn ds-btn--primary w-full" :disabled="submitting">
              {{ submitting ? '批改中…' : '提交答卷' }}
            </button>
          </form>
        </div>

        <!-- 右侧本题排行榜 -->
        <div class="ds-card ds-mobile-flat px-4 pb-5 md:p-6 space-y-3 h-fit min-w-0">
          <h3 class="text-[1rem] font-semibold text-[var(--ds-color-text)] m-0 flex items-center gap-2">
            <IconSvg name="trophy" :size="17" class="text-[var(--ds-color-accent-text)]" />
            <span>本题排行榜</span>
          </h3>
          <div v-if="quizLeaderboard.length === 0" class="py-6 text-center text-[0.875rem] text-[var(--ds-color-text-3)]">
            暂无作答记录
          </div>
          <div v-else class="divide-y divide-[var(--ds-color-border)]">
            <div
              v-for="(row, rIdx) in quizLeaderboard"
              :key="row.id"
              class="flex items-center justify-between gap-2 py-3"
            >
              <div class="flex items-center gap-2.5 min-w-0">
                <span class="w-5 text-center text-sm tabular-nums shrink-0" :class="rIdx < 3 ? 'font-semibold text-[var(--ds-color-brand-text)]' : 'text-[var(--ds-color-text-3)]'">
                  {{ rIdx + 1 }}
                </span>
                <span class="text-[0.875rem] font-medium text-[var(--ds-color-text)] truncate">
                  {{ row.takerName }}
                </span>
              </div>
              <span class="text-[0.875rem] font-semibold tabular-nums shrink-0">
                {{ row.score }} 分
              </span>
            </div>
          </div>
        </div>
      </div>
    </template>

    <!-- 模式 3：邀请码入口、我的默契考验 & 排行榜 -->
    <div v-else class="grid grid-cols-1 lg:grid-cols-3 md:gap-4">
      <div class="lg:col-span-2 min-w-0 md:space-y-4">
        <div class="ds-card ds-mobile-flat px-4 pb-5 md:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <span class="text-[0.9375rem] font-semibold text-[var(--ds-color-text)]">凭邀请码进入</span>
          <form class="flex items-center gap-2 w-full sm:w-auto" @submit.prevent="goByInviteCode">
            <input
              v-model="inviteCodeInput"
              type="text"
              maxlength="32"
              aria-label="默契考验邀请码"
              placeholder="邀请码"
              class="ds-input min-w-0 w-full sm:!w-48 font-mono"
            />
            <button type="submit" class="ds-btn ds-btn--soft shrink-0" :disabled="!inviteCodeInput.trim()">
              进入
            </button>
          </form>
        </div>

        <div class="ds-card ds-mobile-flat px-4 pb-4 md:p-6 space-y-3">
          <h2 class="text-[1rem] font-semibold text-[var(--ds-color-text)] m-0">我的考验</h2>
          <div v-if="hubLoading" class="py-8 text-center text-[var(--ds-color-text-3)]">加载中…</div>
          <div v-else-if="hubError" class="py-8 text-center space-y-2">
            <div class="text-[var(--ds-color-danger)]">{{ hubError }}</div>
            <button type="button" class="ds-btn ds-btn--sm" @click="loadHub">重试</button>
          </div>
          <div v-else-if="quizzes.length === 0" class="py-8 text-center text-[var(--ds-color-text-3)]">
            还没出过题
          </div>
          <div v-else class="divide-y divide-[var(--ds-color-border)]">
            <RouterLink
              v-for="q in quizzes"
              :key="q.id"
              :to="`/toys/quiz/${q.code}`"
              class="flex items-center justify-between gap-3 py-3 hover:text-[var(--ds-color-brand-text)]"
            >
              <span class="truncate font-medium">{{ q.title }}</span>
              <span class="text-[0.8125rem] text-[var(--ds-color-text-3)] shrink-0">
                {{ q.attemptCount }} 人作答
              </span>
            </RouterLink>
          </div>
        </div>
      </div>

      <div class="ds-card ds-mobile-flat min-w-0 px-4 pb-5 md:p-6 space-y-3 h-fit">
        <h2 class="text-[1rem] font-semibold text-[var(--ds-color-text)] m-0 flex items-center gap-2">
          <IconSvg name="trophy" :size="17" class="text-[var(--ds-color-accent-text)]" />
          <span>答题排行榜</span>
        </h2>
        <div v-if="schoolLeaderboard.length === 0" class="py-8 text-center text-[var(--ds-color-text-3)]">
          暂无排行记录
        </div>
        <div v-else class="divide-y divide-[var(--ds-color-border)]">
          <div
            v-for="(item, idx) in schoolLeaderboard"
            :key="item.id"
            class="flex items-center justify-between gap-2 py-3"
          >
            <div class="min-w-0">
              <div class="text-[0.875rem] font-medium text-[var(--ds-color-text)] truncate">
                {{ idx + 1 }}. {{ item.takerName }}
              </div>
              <div class="text-[0.75rem] text-[var(--ds-color-text-3)] truncate">
                {{ item.quizTitle }}
              </div>
            </div>
            <span class="text-[0.875rem] font-semibold tabular-nums shrink-0">
              {{ item.score }} 分
            </span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
