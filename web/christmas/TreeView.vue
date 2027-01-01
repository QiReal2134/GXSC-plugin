<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { apiRequest } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import Sticker from './Sticker.vue';

type Wish = { avatar: string | null; id: string; name: string; icon: number; body: string | null; mine: boolean };
type Season = { year: number; code: string };
type Tree = Season & {
  name: string; avatar: string | null; owner: boolean; unlock: number; now: number;
  decor: Decor | null; archived: boolean; wishes: Wish[];
};
const api = '/api/toys/christmas';
const slots = [[43,40.7],[57,40.7],[36,49.9],[50,50.3],[64,49.9],[27,59.2],[42.4,59.6],[57.7,59.6],[73,59.2],[21,68.5],[35.6,68.5],[50,68.5],[64.4,68.5],[79,68.5]];
const labels = ['小猫','姜饼人','棒棒糖','苹果','驯鹿','雪花','小花','圣诞老人','糖果圈'];
const auth = useAuthStore();
const route = useRoute();
const router = useRouter();
const code = computed(() => String(route.params.code || ''));
const tree = ref<Tree>();
const history = ref<Season[]>([]);
const page = ref(0);
const busy = ref(false);
const loading = ref(false);
const error = ref('');
const draft = ref('');
const icon = ref(3);
const dialog = ref<HTMLDialogElement>();
const mode = ref<'write'|'read'|'remove'|'share'>('read');
const selected = ref<Wish>();
const link = ref('');
const copied = ref(false);
const opened = computed(() => !!tree.value && tree.value.now >= tree.value.unlock);
const wishes = computed(() => tree.value?.wishes ?? []);
const ownWish = computed(() => wishes.value.find(w => w.mine));
const pages = computed(() => Math.max(1, Math.ceil(wishes.value.length / 13)));
const visible = computed(() => wishes.value.slice(page.value * 13, page.value * 13 + 13));
const label = computed(() => {
  if (!tree.value) return '点亮我的圣诞树';
  if (tree.value.archived) return '往年祝福';
  if (tree.value.owner) return '邀请好友挂祝福';
  return ownWish.value ? '我的祝福已挂上' : '给 TA 挂个祝福';
});
const path = (value: string) => '/toys/christmas/' + value;
const message = (e: unknown) => e instanceof Error ? e.message : '操作失败，请重试';
type Decor = { color: string; topper: string; snow: boolean; lights: boolean };
const defaults: Decor = { color: 'pink', topper: 'bow', snow: false, lights: true };
const palette = { pink: '莓果粉', mint: '薄荷绿', ice: '冰川蓝', violet: '丁香紫' };
const toppers = { bow: '🎀', star: '⭐', angel: '👼', bell: '🔔' };
const editing = ref(false);
const styles = ref<Decor>({ ...defaults });
const nickname = ref('');
const avatar = ref('');
const uploading = ref(false);
const upload = ref<HTMLInputElement>();

async function saveDecor() {
  if (busy.value || !tree.value?.owner) return;
  const version = generation;
  busy.value = true;
  error.value = '';
  try {
    const result = await apiRequest<{ decor: Decor }>(api + '/decor', {
      method: 'POST', body: { code: code.value, ...styles.value },
    });
    if (version === generation && tree.value) {
      tree.value.decor = result.decor;
      editing.value = false;
    }
  } catch (e) { if (version === generation) error.value = message(e); }
  finally { if (version === generation) busy.value = false; }
}

async function choosePhoto(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  error.value = '';
  if (!['image/png','image/jpeg','image/webp'].includes(file.type) || file.size > 8 * 1024 * 1024) {
    error.value = '请选择 8 MB 以内的 JPG、PNG 或 WebP';
    return;
  }
  const version = generation;
  uploading.value = true;
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const side = Math.min(image.naturalWidth, image.naturalHeight);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 96;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, 96, 96);
    ctx.drawImage(image, (image.naturalWidth-side)/2, (image.naturalHeight-side)/2, side, side, 0, 0, 96, 96);
    if (version === generation) avatar.value = canvas.toDataURL('image/jpeg', 0.82);
  } catch { if (version === generation) error.value = '头像读取失败'; }
  finally { URL.revokeObjectURL(url); if (version === generation) uploading.value = false; }
}

let generation = 0;
let timer: number | undefined;
function refreshSeason() {
  if (busy.value || loading.value || editing.value || dialog.value?.open) {
    timer = window.setTimeout(refreshSeason, 1500);
    return;
  }
  void load();
}
async function load() {
  const version = ++generation;
  clearTimeout(timer);
  loading.value = true;
  error.value = '';
  try {
    if (!auth.isLoggedIn) return;
    if (!code.value) {
      const data = await apiRequest<{ year: number; trees: Season[] }>(api + '/mine', { fresh: true });
      if (version !== generation) return;
      history.value = data.trees;
      const current = data.trees.find(t => t.year === data.year);
      if (current) await router.replace(path(current.code));
      return;
    }
    const data = await apiRequest<Tree>(api, { query: { code: code.value }, fresh: true });
    if (version !== generation) return;
    tree.value = data;
    styles.value = { ...(data.decor ?? defaults) };
    page.value = Math.min(page.value, pages.value - 1);
    if (data.owner && auth.isLoggedIn) {
      const result = await apiRequest<{ trees: Season[] }>(api + '/mine', { fresh: true });
      if (version !== generation) return;
      history.value = result.trees;
    }
    if (data.now < data.unlock) {
      timer = window.setTimeout(refreshSeason, Math.min(86400000, data.unlock - data.now + 250));
    }
  } catch (e) {
    if (version === generation) error.value = message(e);
  } finally {
    if (version === generation) loading.value = false;
  }
}
watch([code, () => auth.isLoggedIn && auth.user?.id], () => {
  dialog.value?.close();
  tree.value = undefined;
  selected.value = undefined;
  link.value = '';
  history.value = [];
  nickname.value = '';
  avatar.value = '';
  editing.value = false;
  styles.value = { ...defaults };
  page.value = 0;
  draft.value = '';
  busy.value = false;
  uploading.value = false;
  void load();
}, { immediate: true });
onBeforeUnmount(() => { generation++; clearTimeout(timer); });

function show(next: typeof mode.value, wish?: Wish) {
  error.value = '';
  selected.value = wish;
  mode.value = next;
  dialog.value?.showModal();
}
async function act() {
  if (busy.value || loading.value) return;
  if (!auth.isLoggedIn) return auth.openAuthModal('login');
  if (!tree.value) return save('create');
  if (tree.value.archived) return;
  if (tree.value.owner) {
    link.value = new URL(router.resolve(path(tree.value.code)).href, location.href).href;
    copied.value = false;
    show('share');
  } else if (ownWish.value) show('read', ownWish.value);
  else show('write');
}
async function copy() {
  try {
    await navigator.clipboard.writeText(link.value);
    copied.value = true;
  } catch { error.value = '请手动复制链接'; }
}
async function save(action: 'create'|'send'|'remove') {
  if (busy.value || loading.value) return;
  const version = generation;
  busy.value = true;
  error.value = '';
  try {
    if (action === 'create') {
      const result = await apiRequest<{ code: string }>(api, { method: 'POST', body: {} });
      if (version === generation) await router.replace(path(result.code));
      return;
    }
    const result = action === 'send'
      ? await apiRequest<{ id: string }>(api + '/wish', { method: 'POST', body: { code: code.value, icon: icon.value, body: draft.value.trim(), nickname: nickname.value.trim() || undefined, avatar: avatar.value || undefined } })
      : await apiRequest<{ deleted: boolean }>(api + '/wish', { method: 'DELETE', body: {}, query: { id: selected.value?.id } });
    if (version !== generation) return;
    dialog.value?.close();
    draft.value = '';
    nickname.value = '';
    avatar.value = '';
    busy.value = false;
    await load();
    if ('id' in result && version + 1 === generation) {
      page.value = Math.max(0, Math.floor(wishes.value.findIndex(w => w.id === result.id) / 13));
    }
  } catch (e) {
    if (version === generation) error.value = message(e);
  } finally {
    if (version === generation) busy.value = false;
  }
}
</script>

<template>
  <div v-if="!auth.isLoggedIn" class="tree-view">
    <div class="scene">
      <header><h1>圣诞树留言箱</h1></header>
      <button id="card" @click="auth.openAuthModal('login')">
        <Sticker :icon="9"/><span>登录后查看圣诞树</span>
      </button>
    </div>
  </div>
  <div v-else class="tree-view">
    <nav>
      <RouterLink to="/toys">‹ 小工具</RouterLink>
      <select v-if="history.length && (history.length > 1 || !tree || tree.archived)" aria-label="选择年份"
        :value="code" @change="router.push('/toys/christmas/' + ($event.target as HTMLSelectElement).value)">
        <option value="">今年</option>
        <option v-for="item in history" :key="item.code" :value="item.code">{{ item.year }} 年</option>
      </select>
      <RouterLink v-if="code && !tree?.owner" to="/toys/christmas">我的圣诞树</RouterLink>
      <button v-if="tree?.owner && !tree.archived" :disabled="busy || loading" @click="editing = true">装扮圣诞树</button>
      <button :disabled="loading || busy || editing" @click="load">{{ loading ? '加载中…' : '刷新' }}</button>
    </nav>
    <p v-if="error && !dialog?.open" role="alert">{{ error }}</p>
    <div v-if="editing" class="wardrobe">
      <div class="swatches" aria-label="树色">
        <button v-for="(name, color) in palette" :key="color" :aria-pressed="styles.color === color"
          @click="styles.color = color"><i :class="color"/>{{ name }}</button>
      </div>
      <div class="swatches">
        <button v-for="(symbol, key) in toppers" :key="key" :aria-pressed="styles.topper === key"
          @click="styles.topper = key">{{ symbol }}</button>
        <label><input v-model="styles.snow" type="checkbox">飘雪</label>
        <label><input v-model="styles.lights" type="checkbox">星光</label>
      </div>
      <div class="actions">
        <button :disabled="busy" @click="styles = { ...defaults }">恢复默认</button>
        <button :disabled="busy" @click="styles = { ...(tree?.decor ?? defaults) }; editing = false">取消</button>
        <button :disabled="busy" @click="saveDecor">保存装扮</button>
      </div>
    </div>
    <div v-if="tree || !code" class="scene">
      <div class="decor" aria-hidden="true">
        <div v-if="styles.color !== 'pink'" class="foliage" :class="styles.color"/>
        <span v-if="styles.topper !== 'bow'" class="topper">{{ toppers[styles.topper as keyof typeof toppers] }}</span>
        <template v-if="styles.lights">
          <i v-for="(point,i) in [[43,43],[53,44],[60,43],[36,51],[50,52],[64,51],[29,59],[47,60],[71,59],[23,67],[46,67],[77,67],[18,74],[52,75],[82,74]]"
            :key="i" class="spark" :style="{left: point[0]+'%',top:point[1]+'%',animationDelay: -i*.47+'s'}">✦</i>
        </template>
        <template v-if="styles.snow">
          <i v-for="n in 28" :key="n" class="flake" :style="{ left: n*37%100+'%', animationDelay: -n*1.73+'s', animationDuration: 7+n%6+'s' }">❄</i>
        </template>
      </div>
      <header>
        <div class="owner">
          <img v-if="tree?.avatar" :src="tree.avatar" alt="">
          <span v-else class="initial" aria-hidden="true">{{ Array.from(tree?.name || auth.user?.name || '🎄')[0] }}</span>
          <span class="name">{{ tree?.name || auth.user?.name || '圣诞树留言箱' }}</span>
        </div>
        <h1>来给{{ tree && !tree.owner ? 'TA' : '我' }}的圣诞树<strong>挂个<em>祝福</em>吧</strong></h1>
        <div id="time">
          <svg v-if="!opened" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="4" y="10" width="16" height="12" rx="3"/><path d="M7 10V7a5 5 0 0 1 10 0v3"/></svg>
          {{ opened ? tree?.year + ' · 祝福已开启' : '平安夜 20:00 一起拆开' }}
        </div>
      </header>
      <section aria-label="树上的祝福">
        <button v-for="(wish,i) in visible" :key="wish.id" class="charm"
          :style="{ left: slots[i][0]+'%', top: slots[i][1]+'%' }" @click="show('read', wish)">
          <Sticker :icon="wish.icon"/><img v-if="wish.avatar" class="badge" :src="wish.avatar" alt="" referrerpolicy="no-referrer"><span class="tag">{{ wish.name }}</span>
        </button>
        <button v-if="!editing && !tree?.archived && !ownWish" class="add" :aria-label="label"
          :style="{ left: slots[visible.length][0]+'%', top: (slots[visible.length][1]+2)+'%' }" @click="act"/>
      </section>
      <div v-if="pages > 1" class="pager">
        <button :disabled="!page" aria-label="上一页" @click="page--">‹</button>
        {{ page + 1 }} / {{ pages }}
        <button :disabled="page >= pages-1" aria-label="下一页" @click="page++">›</button>
      </div>
      <button id="card" :disabled="busy || loading || editing || tree?.archived" @click="act">
        <Sticker :icon="9"/>
        <span>{{ label }}<small>{{ wishes.length }} 条祝福 · {{ opened ? '仅树主可读' : '12 月 24 日 20:00 开启' }}</small></span>
      </button>
    </div>
    <dialog ref="dialog" @close="error = ''" @cancel="busy && $event.preventDefault()">
      <button id="close" :disabled="busy" aria-label="关闭" @click="dialog?.close()">×</button>
      <form v-if="mode === 'write'" @submit.prevent="save('send')">
        <h2>给{{ tree?.name }}挂个祝福</h2>
        <div class="identity">
          <button type="button" class="photo" :disabled="uploading || busy" aria-label="上传头像" @click="upload?.click()">
            <img v-if="avatar || auth.user?.avatarUrl" :src="avatar || auth.user?.avatarUrl || ''" alt="" referrerpolicy="no-referrer">
            <span v-else>＋头像</span>
          </button>
          <input ref="upload" hidden type="file" accept="image/jpeg,image/png,image/webp" @change="choosePhoto">
          <input v-model="nickname" :disabled="busy" :placeholder="auth.user?.name || '昵称'" aria-label="昵称" maxlength="16">
        </div>
        <div class="profile-actions">
          <button v-if="avatar" type="button" @click="avatar = ''">移除头像</button>
        </div>
        <div id="choices" role="group" aria-label="选择挂件">
          <button v-for="(name,i) in labels" :key="name" type="button" :aria-label="name" :aria-pressed="icon === i" @click="icon = i"><Sticker :icon="i"/></button>
        </div>
        <textarea v-model="draft" required maxlength="160" rows="4" placeholder="写下你的祝福" aria-label="祝福"/>
        <button id="submit" :disabled="busy || uploading || !draft.trim()">挂上祝福</button>
      </form>
      <template v-else-if="mode === 'share'">
        <h2>邀请好友挂祝福</h2>
        <input readonly :value="link" aria-label="分享链接" @focus="($event.target as HTMLInputElement).select()">
        <button id="submit" @click="copy">{{ copied ? '已复制' : '复制链接' }}</button>
      </template>
      <template v-else-if="mode === 'remove'">
        <h2>{{ tree?.owner ? '移除' : '撤回' }}这条祝福？</h2>
        <button id="submit" :disabled="busy" @click="save('remove')">确认</button>
      </template>
      <template v-else-if="selected">
        <img v-if="selected.avatar" class="portrait" :src="selected.avatar" alt="" referrerpolicy="no-referrer">
        <h2>{{ selected.name }}</h2>
        <p>{{ selected.body ?? (opened ? '仅树主可读' : '祝福已封存 · 平安夜 20:00 开启') }}</p>
        <button v-if="tree?.owner || (selected.mine && !opened)" class="remove" @click="mode = 'remove'">
          {{ tree?.owner ? '移除祝福' : '撤回祝福' }}
        </button>
      </template>
      <p v-if="error" role="alert">{{ error }}</p>
    </dialog>
  </div>
</template>

<style scoped src="./tree.css"></style>
