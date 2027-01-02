<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { apiRequest, ApiError, type SessionUser } from '@web/api/client';
import AvatarBadge from '@web/components/AvatarBadge.vue';
import IconSvg from '@web/components/IconSvg.vue';
import { confirmAction } from '@web/composables/useConfirm';
import { useModalA11y } from '@web/composables/useModalA11y';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { FRAME_IDS, INVITE_FRAMES, type InviteCampaign, type InviteFrameId, type InviteIdea } from '../../shared/invite-campaign';

const emit = defineEmits<{ close: [] }>();
const auth = useAuthStore();
const site = useSiteStore();
const owner = auth.currentUid;
const dialog = ref<HTMLElement | null>(null);
useModalA11y(ref(true), dialog, { onClose: () => emit('close') });

const endpoint = '/api/auth/invites/campaign';
const campaign = ref<InviteCampaign>();
const tab = ref<'rewards' | 'ideas'>('rewards');
const busy = ref(false);
const error = ref('');
const title = ref('');
const composing = ref(false);
const ideaName = ref('');
const description = ref('');
const mine = computed(() => campaign.value?.ideas.filter(idea => idea.mine).length ?? 0);
const count = computed(() => campaign.value?.count ?? 0);
const earned = computed(() => Math.min(FRAME_IDS.length, Math.max(0, Math.floor((count.value - 10) / 5))));
const available = computed(() => earned.value - (campaign.value?.frames.length ?? 0));
const nextGoal = computed(() => count.value < 10 ? 10 : 10 + (earned.value + 1) * 5);
const frames = computed(() => FRAME_IDS.map(id => ({
  id, name: INVITE_FRAMES[id].name,
  action: campaign.value?.equippedFrame === id ? 'unequip' : campaign.value?.frames.includes(id) ? 'equip' : 'claim',
} as const)));

let mounted = true;
onBeforeUnmount(() => { mounted = false; });
const current = () => mounted && auth.currentUid === owner && auth.isLoggedIn;

async function run(task: () => Promise<void>) {
  if (!current() || busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await task();
  } catch (err) {
    if (current()) error.value = err instanceof ApiError ? err.message : '请求失败，请稍后重试';
  } finally {
    if (current()) busy.value = false;
  }
}

async function load(more = false) {
  const previous = campaign.value;
  const result = await apiRequest<InviteCampaign>(endpoint, {
    fresh: true,
    query: more ? { offset: previous?.ideas.length } : undefined,
  });
  if (!current()) return;
  if (more && previous) {
    result.ideas = [...new Map([...previous.ideas, ...result.ideas].map(idea => [idea.id, idea])).values()];
  }
  if (!previous || title.value === (previous.title ?? '')) title.value = result.title ?? '';
  campaign.value = result;
  if (!result.levelsEnabled) tab.value = 'ideas';
  else if (!result.pollsEnabled) tab.value = 'rewards';
}
onMounted(() => run(() => load()));

// A successful change must also reach the profile if the dialog closes while saving.
async function syncBadges() {
  if (!auth.isLoggedIn || owner !== auth.currentUid) return;
  try {
    const { user } = await apiRequest<{ user: SessionUser | null }>('/api/auth/get-session', {
      fresh: true, silentAuth: true,
    });
    if (user && user.id === owner && auth.isLoggedIn && auth.user?.id === owner) {
      auth.user.customTitles = user.customTitles ?? [];
    }
  } catch {
    if (current()) site.notify('装扮已保存，刷新后可见', 'info');
  }
}

function post(path: string, body: unknown) {
  return apiRequest(endpoint + '/' + path, { method: 'POST', body });
}

function saveTitle(value: string) {
  const name = value.trim();
  void run(async () => {
    if (!name && !await confirmAction({ title: '清除自定义称号', message: '清除后可以重新设置。', confirmText: '清除' })) return;
    if (!current()) return;
    await post('title', { title: name });
    void syncBadges();
    if (!current()) return;
    title.value = name;
    site.notify(name ? '称号已保存' : '称号已清除', 'success');
    await load();
  });
}

function changeFrame(frame: InviteFrameId, action: 'claim' | 'equip' | 'unequip') {
  void run(async () => {
    if (action === 'claim' && !await confirmAction({
      title: '领取「' + INVITE_FRAMES[frame].name + '」',
      message: '消耗 1 次自选机会，领取后不可更换。', confirmText: '领取并佩戴',
    })) return;
    if (!current()) return;
    await post('frame', { action, frame });
    void syncBadges();
    if (!current()) return;
    site.notify(action === 'unequip' ? '头像框已卸下' : '已佩戴「' + INVITE_FRAMES[frame].name + '」', 'success');
    await load();
  });
}

function submitIdea() {
  void run(async () => {
    await post('ideas', { name: ideaName.value.trim(), description: description.value.trim() });
    if (!current()) return;
    ideaName.value = description.value = '';
    composing.value = false;
    site.notify('投稿成功', 'success');
    await load();
  });
}

function vote(idea: InviteIdea) {
  void run(async () => {
    const voted = !idea.voted;
    await post('vote', { id: idea.id, voted });
    if (!current()) return;
    idea.voted = voted;
    idea.votes += voted ? 1 : -1;
  });
}

function removeIdea(idea: InviteIdea) {
  void run(async () => {
    const confirmed = await confirmAction({
      title: '删除投稿', message: '确认删除「' + idea.name + '」和所有投票？', confirmText: '删除', danger: true,
    });
    if (!confirmed || !current()) return;
    await post('remove', { id: idea.id });
    if (current() && campaign.value) campaign.value.ideas = campaign.value.ideas.filter(item => item.id !== idea.id);
  });
}
</script>

<template>
  <Teleport to="body">
    <div class="ds-modal-backdrop" @click.self="emit('close')">
      <section ref="dialog" role="dialog" aria-modal="true" aria-label="邀请好友与装扮共创"
        class="ds-modal campaign-dialog" tabindex="-1">
        <header class="row">
          <h2 class="font-semibold text-base">邀请好友与装扮共创</h2>
          <button type="button" aria-label="关闭" class="ds-btn ds-btn--ghost ds-btn--icon" @click="emit('close')">
            <IconSvg name="x" />
          </button>
        </header>
        <div v-if="campaign?.levelsEnabled && campaign.pollsEnabled" role="group" aria-label="活动内容" class="ds-segment">
          <button type="button" :aria-pressed="tab === 'rewards'" @click="tab = 'rewards'">
            <IconSvg name="award" :size="16" />邀请奖励
          </button>
          <button type="button" :aria-pressed="tab === 'ideas'" @click="tab = 'ideas'">
            <IconSvg name="poll" :size="16" />装扮共创
          </button>
        </div>
        <div v-if="error" role="alert" class="row ds-field-error">
          {{ error }}
          <button type="button" :disabled="busy" class="ds-btn ds-btn--sm" @click="run(() => load())">刷新</button>
        </div>
        <p v-if="!campaign && busy" role="status" class="hint">正在加载活动…</p>
        <div v-if="campaign" :key="tab" class="content" :aria-busy="busy">
          <template v-if="tab === 'rewards' && campaign.levelsEnabled">
            <div class="progress">
              <div class="row">
                <p>已成功邀请 <strong>{{ count }}</strong> 人</p>
                <RouterLink to="/invites" class="ds-btn ds-btn--primary ds-btn--sm" @click="emit('close')">
                  去邀请 <IconSvg name="arrow-right" :size="15" />
                </RouterLink>
              </div>
              <template v-if="earned < FRAME_IDS.length">
                <progress :value="count" :max="nextGoal" aria-label="下一项邀请奖励进度" />
                <p class="hint"><template v-if="available > 0">可领取 {{ available }} 个头像框，</template>再邀请 {{ nextGoal - count }} 人{{ count < 10 ? '解锁自定义称号' : '可自选一个头像框' }}</p>
              </template>
              <p v-else class="hint">已解锁全部邀请奖励</p>
            </div>
            <div>
              <h3>自定义称号</h3>
              <form v-if="count >= 10" class="row mt-2" @submit.prevent="saveTitle(title)">
                <input v-model="title" class="ds-input min-w-0" aria-label="自定义称号" placeholder="2–12 个中英文、数字或中点"
                  minlength="2" maxlength="12" required :disabled="busy" />
                <button v-if="campaign.title" type="button" class="ds-btn ds-btn--ghost" :disabled="busy"
                  @click="saveTitle('')">清除</button>
                <button type="submit" class="ds-btn ds-btn--primary"
                  :disabled="busy || title.trim().length < 2 || title.trim() === campaign.title">保存</button>
              </form>
              <p v-else class="hint">成功邀请 10 人后解锁</p>
            </div>
            <div>
              <div class="row">
                <h3>自选头像框</h3>
                <span class="hint">{{ campaign.frames.length === FRAME_IDS.length ? '已集齐' : '可领取 ' + available + ' 个' }}</span>
              </div>
              <p class="hint">满 10 人后，每多邀请 5 人可自选一个。</p>
              <div class="frames">
                <button v-for="frame in frames" :key="frame.id" type="button" class="frame"
                  :class="{ active: frame.action === 'unequip' }"
                  :disabled="busy || (frame.action === 'claim' && available < 1)"
                  @click="changeFrame(frame.id, frame.action)">
                  <AvatarBadge :name="auth.user?.name" :avatar-url="auth.user?.avatarUrl" size="lg" :data-gxsc-frame="frame.id" />
                  <strong>{{ frame.name }}</strong>
                  <span>{{ frame.action === 'unequip' ? '已佩戴 · 卸下' : frame.action === 'equip' ? '佩戴' : available > 0 ? '领取并佩戴' : '待领取' }}</span>
                </button>
              </div>
            </div>
          </template>
          <template v-else-if="campaign.pollsEnabled">
            <div>
              <div class="row">
                <h3>创意头像框</h3>
                <button v-if="mine < 3" type="button" class="ds-btn ds-btn--soft ds-btn--sm" :aria-expanded="composing"
                  :disabled="busy" @click="composing = !composing">
                  <IconSvg :name="composing ? 'x' : 'pen'" :size="15" />{{ composing ? '收起' : '我要投稿' }}
                </button>
              </div>
              <p class="hint">我的投稿 {{ mine }} / 3 · 每件他人作品可投 1 票</p>
            </div>
            <form v-if="composing && mine < 3" class="idea-form" @submit.prevent="submitIdea">
              <input v-model="ideaName" class="ds-input" aria-label="头像框名称" placeholder="头像框名称，2–20 字"
                minlength="2" maxlength="20" required :disabled="busy" />
              <textarea v-model="description" class="ds-textarea" aria-label="创意说明" placeholder="描述颜色、造型或灵感，最多 120 字"
                rows="3" maxlength="120" required :disabled="busy" />
              <button type="submit" class="ds-btn ds-btn--primary" :disabled="busy || ideaName.trim().length < 2 || !description.trim()">
                提交创意
              </button>
            </form>
            <p v-if="!campaign.ideas.length" class="hint">还没有创意投稿</p>
            <div v-else>
              <article v-for="idea in campaign.ideas" :key="idea.id" class="row idea">
                <div class="min-w-0">
                  <h3>{{ idea.name }} <small v-if="idea.mine" class="hint">我的投稿</small></h3>
                  <p class="hint">{{ idea.description }}</p>
                </div>
                <div class="idea-actions">
                  <span v-if="idea.mine" class="hint">{{ idea.votes }} 票</span>
                  <button v-else type="button" :aria-pressed="idea.voted" :disabled="busy"
                    class="ds-btn ds-btn--sm" :class="{ 'ds-btn--soft': idea.voted }"
                    :aria-label="(idea.voted ? '取消投票' : '投票') + ' · ' + idea.name + ' · ' + idea.votes + ' 票'"
                    @click="vote(idea)">
                    <IconSvg :name="idea.voted ? 'heart-filled' : 'heart'" :size="15" />{{ idea.votes }} 票
                  </button>
                  <button v-if="idea.canRemove" type="button" :disabled="busy" class="ds-btn ds-btn--sm ds-btn--ghost"
                    :aria-label="'删除投稿 · ' + idea.name" @click="removeIdea(idea)">删除</button>
                </div>
              </article>
              <button v-if="campaign.hasMore" type="button" class="ds-btn w-full" :disabled="busy"
                @click="run(() => load(true))">更多创意</button>
            </div>
          </template>
          <p v-else class="hint">活动暂未开放</p>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.campaign-dialog {
  --ds-modal-width: 520px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  overflow: hidden;
  outline: none;
  font-size: var(--ds-text-sm);
}
.content {
  display: grid;
  gap: 18px;
  overflow-y: auto;
  min-height: 0;
  margin: -4px;
  padding: 4px;
  overscroll-behavior: contain;
}
.ds-segment button { flex: 1; padding-inline: 4px; }
.row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.row > button { flex: none; }
h3 { font-size: var(--ds-text-base); font-weight: 600; }
.hint { font-size: var(--ds-text-xs); color: var(--ds-color-text-2); font-weight: 400; }
.progress { padding: 12px 16px; border-radius: var(--ds-radius-md); background: var(--ds-color-surface-soft); }
.progress strong { font-size: 1.25rem; font-variant-numeric: tabular-nums; }
progress {
  display: block;
  margin-block: 8px;
  width: 100%;
  height: 7px;
  border: none;
  border-radius: 8px;
  background: var(--ds-color-surface-sink);
  overflow: hidden;
  appearance: none;
}
progress::-webkit-progress-bar { background: var(--ds-color-surface-sink); }
progress::-webkit-progress-value { background: #8558e3; border-radius: 8px; }
progress::-moz-progress-bar { background: #8558e3; border-radius: 8px; }
.frames {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  margin-top: 12px;
}
.frame {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 16px 2px 10px;
  border: 1px solid var(--ds-color-border);
  border-radius: var(--ds-radius-md);
  font-size: var(--ds-text-xs);
  cursor: pointer;
}
.frame strong { margin: 12px 0 2px; font-weight: 600; }
.frame > span:last-child { color: var(--ds-color-brand-text); }
.frame.active, .frame:hover:enabled {
  border-color: var(--ds-color-brand);
  background: var(--ds-color-brand-soft);
}
.frame:disabled { cursor: not-allowed; }
.frame:disabled > span:last-child { color: var(--ds-color-text-2); }
.idea-form, .idea-actions { display: grid; gap: 8px; }
.idea-actions { flex: none; justify-items: center; }
.idea { padding-block: 12px; border-top: 1px solid var(--ds-color-border); overflow-wrap: anywhere; }
.idea p { white-space: pre-wrap; }
@media (width < 22rem) {
  .frames { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
