<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';
import { computeLevelInfo, getShanghaiDateKey } from '@shared/levels';
import { api, ApiError, apiRequest } from '@web/api/client';
import AvatarBadge from '@web/components/AvatarBadge.vue';
import IconSvg from '@web/components/IconSvg.vue';
import VerifiedBadges from '@web/components/VerifiedBadges.vue';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { campusFields, type CampusCard, type CampusProfileData } from '../../shared/campus-profile';
import { equippedFrame } from '../frames';

const auth = useAuthStore();
const site = useSiteStore();
const user = computed(() => auth.isLoggedIn ? auth.user : null);
const root = ref<HTMLElement>();
const data = ref<CampusProfileData>();
const profile = ref<Awaited<ReturnType<typeof api.getUserProfile>>>();
const loadFailed = ref(false);
const saving = ref(false);
const saveError = ref('');
const draft = ref<CampusCard>();
const editor = ref<'card' | 'motto'>('card');
const fields = computed(() => editor.value === 'motto'
  ? ['motto'] as const : ['grade', 'cohort', 'department'] as const);
const endpoint = '/api/gxsc/campus-profile';
const level = computed(() => computeLevelInfo(user.value?.exp, user.value?.level));
const rank = computed(() => ['新生', '勤学新秀', '博学骨干', '研习先锋', '学术达人', '校园学者'][level.value.level - 1]);
const titles = computed(() => user.value?.customTitles?.filter(t => !t.id.startsWith('gxsc-frame:')) ?? []);
const joined = computed(() => {
  const date = Date.parse(user.value?.createdAt || profile.value?.user.createdAt || '');
  return Number.isFinite(date) ? getShanghaiDateKey(date).replaceAll('-', '/') : '';
});
const classInfo = computed(() => {
  const card = data.value?.card;
  return [card?.grade, card?.cohort, card?.department].filter(Boolean).join(' · ');
});
const stats = computed(() => [
  { label: '校园动态', count: profile.value?.stats?.posts, icon: 'article', color: '#70839c' },
  { label: '累计获赞', count: profile.value?.stats?.likes, icon: 'heart', color: '#ec295a' },
  { label: '失物互动', count: data.value?.lost, icon: 'search', color: '#db8005' },
  { label: '收藏好帖', count: data.value?.saved, icon: 'bookmark', color: '#288ce7' },
] as const);

let generation = 0;
async function load() {
  const uid = user.value?.id;
  const seq = ++generation;
  data.value = undefined;
  profile.value = undefined;
  draft.value = undefined;
  saving.value = false;
  loadFailed.value = false;
  if (!uid) return;

  // Share the core profile request and its cache with the rest of the personal page.
  const [publicInfo, privateInfo] = await Promise.allSettled([
    api.getUserProfile(uid), apiRequest<CampusProfileData>(endpoint, { fresh: true }),
  ]);
  if (generation !== seq || user.value?.id !== uid) return;
  if (publicInfo.status === 'fulfilled') profile.value = publicInfo.value;
  if (privateInfo.status === 'fulfilled') data.value = privateInfo.value;
  loadFailed.value = !profile.value || !data.value;
}
watch(() => user.value?.id, load, { immediate: true });
onUnmounted(() => { ++generation; });

function edit(section: 'card' | 'motto') {
  if (!data.value || saving.value) return;
  editor.value = section;
  saveError.value = '';
  draft.value = { ...data.value.card };
  void nextTick(() => root.value?.querySelector<HTMLInputElement>('form input')?.focus());
}

function closeEditor() {
  if (saving.value) return;
  draft.value = undefined;
  void nextTick(() => root.value?.querySelector<HTMLButtonElement>('[data-edit="' + editor.value + '"]')?.focus());
}

async function save() {
  if (!draft.value || !data.value || saving.value) return;
  const seq = generation;
  const uid = user.value?.id;
  saving.value = true;
  saveError.value = '';
  try {
    const res = await apiRequest<{ card: CampusCard }>(endpoint, { method: 'POST', body: { ...draft.value } });
    if (generation !== seq || user.value?.id !== uid) return;
    data.value.card = res.card;
    saving.value = false;
    closeEditor();
    site.notify('校园卡已更新', 'success');
  } catch (err) {
    if (generation !== seq || user.value?.id !== uid) return;
    saving.value = false;
    saveError.value = err instanceof ApiError ? err.message : '保存失败，请重试';
  }
}

// The original avatar already opens Cardien's nickname, handle and photo settings.
function editAccount() {
  const space = root.value?.closest('.profile');
  space?.querySelector<HTMLButtonElement>('.profile-avatar')?.click();
  void nextTick(() => space?.querySelector<HTMLInputElement>('#me-profile-nickname')?.focus());
}
</script>

<template>
  <div v-if="user" ref="root" class="gxsc-campus">
    <figure class="campus-pass">
      <div class="pass-face">
        <div class="pass-head">
          <svg aria-hidden="true" width="32" height="32" viewBox="0 0 36 36">
            <circle cx="18" cy="18" r="17" fill="#fff8e5" />
            <circle cx="18" cy="18" r="15" fill="none" stroke="#a23438" stroke-dasharray="1 1" />
            <circle cx="18" cy="18" r="12.5" fill="#9e3534" />
            <path d="M10 15.5 18 12l8 3.5-8 4z M13 19v3l5 2 5-2v-3l-5 2z M25 16h1v5h-1z" fill="#fff8e5" />
          </svg>
          <div>
            <strong>{{ site.config.siteName }}</strong>
            <small>{{ site.config.siteIntro || '校园一卡通' }}</small>
          </div>
          <span class="chip" aria-hidden="true"></span>
        </div>
        <div class="pass-member">
          <button type="button" aria-label="修改头像与昵称" @click="editAccount">
            <AvatarBadge :name="user.name" :avatar-url="user.avatarUrl" size="xl" :data-gxsc-frame="equippedFrame(user.customTitles)" />
          </button>
          <div>
            <div class="pass-name">
              <strong>{{ user.name }}</strong>
              <span class="pass-exp"><IconSvg name="award" :size="12" /> {{ level.exp }} 经验</span>
            </div>
            <span>{{ classInfo || (user.username ? '@' + user.username : '校园成员') }}</span>
            <small :title="user.id">UID · {{ user.id }}</small>
          </div>
        </div>
        <div class="pass-foot">
          <div>
            <small>当前称号</small>
            <strong><IconSvg name="award" :size="15" /> {{ titles[0]?.name || rank }}</strong>
          </div>
          <div class="barcode" aria-hidden="true">校园一卡通</div>
        </div>
      </div>
      <figcaption>
        <IconSvg :name="user.isVerified ? 'verified' : 'user'" :size="15" />
        {{ user.isVerified ? '已通过站内身份认证' : '账号暂未认证' }}
      </figcaption>
    </figure>

    <div class="campus-info">
      <div class="identity">
        <h1>{{ user.name }}</h1>
        <VerifiedBadges :role="user.role" :is-verified="user.isVerified" size="md" />
        <span class="uid" :title="'UID #' + user.id">UID #{{ user.id }}</span>
        <span v-if="classInfo" class="class-info">{{ classInfo }}</span>
        <span v-for="title in titles" :key="title.id" class="ds-badge custom-title-badge" :style="{ '--title-color': title.color }">
          {{ title.name }}
        </span>
        <button type="button" class="ds-btn ds-btn--primary ds-btn--sm" data-edit="card" :disabled="!data || !!draft" @click="edit('card')">
          <IconSvg name="pen" :size="15" /> 编辑个人资料
        </button>
      </div>
      <div class="meta">
        <span v-if="user.username">@{{ user.username }}</span>
        <span>关注 {{ profile?.followingCount ?? '—' }}</span>
        <span>粉丝 {{ profile?.followerCount ?? '—' }}</span>
        <span v-if="site.isPluginEnabled('checkin')">连续签到 {{ user.checkinStreak ?? 0 }} 天</span>
        <span v-if="joined"><IconSvg name="calendar" :size="14" /> 加入于 {{ joined }}</span>
      </div>

      <div v-if="!draft" class="motto">
        <div class="motto-head">
          <span>座右铭 / 青春宣言</span>
          <button type="button" data-edit="motto" :disabled="!data" @click="edit('motto')">
            <IconSvg name="pen" :size="14" /> {{ data?.card.motto ? '修改座右铭' : '写座右铭' }}
          </button>
        </div>
        <p v-if="data?.card.motto">“{{ data.card.motto }}”</p>
      </div>
      <form v-else @submit.prevent="save" @keydown.esc.prevent="closeEditor">
        <div class="fields">
          <label v-for="field in fields" :key="field">
            {{ campusFields[field].label }}
            <input v-model="draft[field]" type="text" :name="field" class="ds-input" :maxlength="campusFields[field].max"
              :placeholder="campusFields[field].placeholder" :disabled="saving" autocomplete="off" />
          </label>
        </div>
        <div class="form-controls">
          <span>仅自己可见</span>
          <button v-if="editor === 'card'" type="button" class="ds-btn ds-btn--ghost ds-btn--sm" :disabled="saving" @click="editAccount">头像与昵称</button>
          <button type="button" class="ds-btn ds-btn--soft ds-btn--sm" :disabled="saving" @click="closeEditor">取消</button>
          <button type="submit" class="ds-btn ds-btn--primary ds-btn--sm" :disabled="saving">{{ saving ? '保存中…' : '保存' }}</button>
        </div>
        <p v-if="saveError" role="alert">{{ saveError }}</p>
      </form>
      <div v-if="loadFailed && !draft" class="load-error" role="alert">
        部分资料加载失败
        <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" @click="load">重试</button>
      </div>
      <dl class="campus-stats">
        <div v-for="stat in stats" :key="stat.label" :style="{ '--stat-color': stat.color }">
          <dt><IconSvg :name="stat.icon" :size="14" /> {{ stat.label }}</dt>
          <dd>{{ stat.count ?? '—' }}</dd>
        </div>
      </dl>
    </div>

    <section class="campus-level" aria-label="学力进度">
      <div class="level-badge">Lv.{{ level.level }}</div>
      <div class="level-text">
        <h2>学力段位 · {{ rank }}</h2>
        <span>{{ site.isPluginEnabled('checkin') ? '发帖、评论和签到积累经验' : '发帖和评论积累经验' }}</span>
      </div>
      <div class="level-count">
        <strong>{{ level.exp }}</strong> {{ level.isMax ? '已满级' : '/ ' + level.nextLevelExp + ' 升级' }}
      </div>
      <div class="level-track" role="progressbar" aria-label="本级升级进度" :aria-valuenow="level.progressPct" aria-valuemin="0" aria-valuemax="100">
        <div :style="{ width: level.progressPct + '%' }" />
      </div>
    </section>
  </div>
</template>

<style scoped src="./campus-profile.css"></style>
