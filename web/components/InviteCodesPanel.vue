<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { api, apiRequest, ApiError } from '@web/api/client';
import { confirmAction } from '@web/composables/useConfirm';
import { useSiteStore } from '@web/stores/site';
import { formatUnicodeUrl } from '@web/utils/punycode';
import InviteCampaignBanner from './InviteCampaignBanner.vue';

interface InviteItem {
  id: string;
  code: string;
  maxUses: number;
  usedCount: number;
  note: string | null;
  isRevoked: boolean;
  expiresAt: string | null;
  createdAt: string;
}

const props = withDefaults(defineProps<{
  embedded?: boolean;
  makeLink?: (code: string) => string;
  qrSource?: (link: string) => string;
}>(), { embedded: true });
const site = useSiteStore();

const loading = ref(false);
const loaded = ref(false);
const creating = ref(false);
const revokingIds = ref<Set<string>>(new Set());
const quota = ref<number | null>(null);
const usedCount = ref(0);
const remaining = ref<number | null>(null);
const codes = ref<InviteItem[]>([]);
const maxUses = ref(1);
const note = ref('');
const errorMsg = ref('');
const qrId = ref('');
const manualCopy = ref<{ id: string; label: string; text: string } | null>(null);
const now = ref(Date.now());

const isUnlimited = computed(() => quota.value === null);
type InvitePage = Awaited<ReturnType<typeof api.listInvites>> & {
  historyCursor?: string | null;
  allocatable?: number | null;
  activeCount?: number;
};
const historyCursor = ref<string | null>(null);
const allocatable = ref<number | null>(null);
const activeCount = ref(0);
const busy = computed(() => loading.value || creating.value || revokingIds.value.size > 0);
const canCreate = computed(() => loaded.value && !busy.value && activeCount.value < 20
  && (isUnlimited.value || (allocatable.value ?? 0) > 0));
const maxAllowedInput = computed(() => (isUnlimited.value ? 100000 : Math.max(1, allocatable.value ?? 1)));

function syncMaxUsesInput() {
  if (!isUnlimited.value && allocatable.value !== null && maxUses.value > allocatable.value) {
    maxUses.value = Math.max(1, allocatable.value);
  }
}

let loadSeq = 0;
let isUnmounted = false;

function isActiveInvite(item: InviteItem, refNow = Math.max(now.value, Date.now())): boolean {
  if (item.isRevoked) return false;
  if (item.expiresAt && new Date(item.expiresAt).getTime() <= refNow) return false;
  if (item.usedCount >= item.maxUses) return false;
  return true;
}

async function loadInvites(append = false): Promise<boolean> {
  if (!site.isPluginEnabled('invites') || isUnmounted) return false;
  const seq = ++loadSeq;
  loading.value = true;
  errorMsg.value = '';
  try {
    const res: InvitePage = append
      ? await apiRequest<InvitePage>('/api/auth/invites', { query: { historyBefore: historyCursor.value }, fresh: true })
      : await api.listInvites();
    if (isUnmounted || seq !== loadSeq) return false;
    if (!Array.isArray(res?.codes)) throw new Error('Invalid invite list');
    const refNow = Math.max(now.value, Date.now());
    const activeItems = res.codes.filter(item => isActiveInvite(item, refNow));
    const derivedActiveCount = activeItems.length;
    const derivedAllocated = activeItems.reduce(
      (sum, item) => sum + Math.max(0, Number(item.maxUses) - Number(item.usedCount)),
      0,
    );
    const nextActiveCount = res.activeCount ?? derivedActiveCount;
    const nextAllocatable =
      res.allocatable !== undefined
        ? res.allocatable
        : res.remaining === null
          ? null
          : Math.max(0, res.remaining - derivedAllocated);
    loaded.value = true;
    quota.value = res.quota;
    usedCount.value = res.usedCount;
    remaining.value = res.remaining;
    allocatable.value = nextAllocatable;
    historyCursor.value = res.historyCursor ?? null;
    activeCount.value = nextActiveCount;
    if (append) {
      const older = codes.value.filter(item => !isActiveInvite(item));
      const rows = [...res.codes.slice(0, nextActiveCount), ...older, ...res.codes.slice(nextActiveCount)];
      codes.value = [...new Map(rows.map(item => [item.id, item])).values()];
    } else codes.value = res.codes;
    syncMaxUsesInput();
    return true;
  } catch (err) {
    if (isUnmounted || seq !== loadSeq) return false;
    errorMsg.value = err instanceof ApiError ? err.message : '加载邀请码失败';
    return false;
  } finally {
    if (!isUnmounted && seq === loadSeq) {
      loading.value = false;
    }
  }
}

async function handleCreate() {
  if (!site.isPluginEnabled('invites') || creating.value || !canCreate.value) return;
  errorMsg.value = '';
  const count = Math.floor(Number(maxUses.value) || 1);
  if (count < 1) {
    errorMsg.value = '有效人数至少为 1';
    return;
  }
  if (!isUnlimited.value && allocatable.value !== null && count > allocatable.value) {
    errorMsg.value =
      allocatable.value > 0
        ? `当前可分配名额为 ${allocatable.value} 人`
        : '当前无可分配名额';
    return;
  }
  creating.value = true;
  try {
    const res = await api.createInvite({
      maxUses: count,
      note: note.value.trim() || undefined,
    });
    if (isUnmounted) return;
    const quotaChanged = quota.value !== res.quota || usedCount.value !== res.usedCount;
    codes.value = [res.invite, ...codes.value];
    if (allocatable.value !== null) allocatable.value = Math.max(0, allocatable.value - count);
    activeCount.value++;
    quota.value = res.quota;
    usedCount.value = res.usedCount;
    remaining.value = res.remaining;
    syncMaxUsesInput();
    note.value = '';
    site.notify('已生成邀请码', 'success');
    if (quotaChanged) await loadInvites();
  } catch (err) {
    if (!isUnmounted) {
      errorMsg.value = err instanceof ApiError ? err.message : '生成邀请码失败';
    }
  } finally {
    if (!isUnmounted) creating.value = false;
  }
}

async function handleRevoke(item: InviteItem) {
  if (revokingIds.value.has(item.id)) return;
  const ok = await confirmAction({
    title: '作废邀请码',
    message: `确认作废邀请码 ${item.code}？`,
    confirmText: '作废',
    danger: true,
  });
  if (!ok || isUnmounted || !site.isPluginEnabled('invites')) return;
  const next = new Set(revokingIds.value);
  next.add(item.id);
  revokingIds.value = next;
  try {
    await api.revokeInvite(item.id);
    if (isUnmounted) return;
    item.isRevoked = true;
    const refreshed = await loadInvites();
    if (isUnmounted || !refreshed) return;
    syncMaxUsesInput();
    site.notify('邀请码已作废', 'info');
  } catch (err) {
    if (!isUnmounted) {
      site.notify(err instanceof ApiError ? err.message : '操作失败', 'error');
    }
  } finally {
    if (!isUnmounted) {
      const cleaned = new Set(revokingIds.value);
      cleaned.delete(item.id);
      revokingIds.value = cleaned;
    }
  }
}

function buildInviteLink(code: string): string {
  if (props.makeLink) return props.makeLink(code);
  // Older hosts only accept invitations in the query string.
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return formatUnicodeUrl(`${origin}/?invite=${encodeURIComponent(code)}`);
}

const qrImage = computed(() => {
  const item = codes.value.find(row => row.id === qrId.value);
  if (!item || !props.qrSource || statusLabel(item).tone !== 'ok') return '';
  try {
    return props.qrSource(buildInviteLink(item.code));
  } catch {
    return '';
  }
});

async function copyInvite(item: InviteItem, link: boolean) {
  if (statusLabel(item).tone !== 'ok') return;
  const text = link ? buildInviteLink(item.code) : item.code;
  const label = link ? '邀请链接' : '邀请码';
  manualCopy.value = null;
  try {
    await navigator.clipboard.writeText(text);
    site.notify(`已复制${label}`, 'success');
  } catch {
    manualCopy.value = { id: item.id, label, text };
    site.notify('请手动复制', 'info');
  }
}

function statusLabel(item: InviteItem): { text: string; tone: 'ok' | 'muted' | 'danger' } {
  if (item.isRevoked) return { text: '已作废', tone: 'danger' };
  if (item.expiresAt && new Date(item.expiresAt).getTime() <= Math.max(now.value, Date.now())) {
    return { text: '已过期', tone: 'muted' };
  }
  if (item.usedCount >= item.maxUses) return { text: '已用完', tone: 'muted' };
  if (remaining.value === 0) return { text: '名额已用完', tone: 'muted' };
  return { text: '可用', tone: 'ok' };
}

// The server may have consumed seats since the last refresh. Recheck the quota
// on expiry, after any in-flight creation, revocation or list request finishes.
const refreshDue = ref(false);
watch([refreshDue, busy], ([due, pending]) => {
  if (!due || pending) return;
  refreshDue.value = false;
  void loadInvites();
});

watch(codes, (rows, _, onCleanup) => {
  const expiries = rows.filter(item => !item.isRevoked && item.usedCount < item.maxUses)
    .map(item => Date.parse(item.expiresAt ?? ''));
  let timer: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    now.value = Date.now();
    const next = Math.min(...expiries.filter(t => t > now.value));
    if (Number.isFinite(next)) {
      timer = setTimeout(() => {
        schedule();
        if (now.value >= next) refreshDue.value = true;
      }, Math.min(next - now.value, 2_147_483_647));
    }
  }
  schedule();
  onCleanup(() => clearTimeout(timer));
});

onMounted(() => {
  void loadInvites();
});

onUnmounted(() => {
  isUnmounted = true;
  loadSeq++;
});
</script>

<template>
  <section class="ds-card p-4 sm:p-5 flex flex-col gap-4">
    <div class="grid grid-cols-[1fr_auto] items-center gap-x-3">
      <component :is="embedded ? 'h2' : 'h1'" class="font-semibold" :class="embedded ? 'text-base' : 'text-lg md:text-xl'">
        {{ embedded ? '我的邀请码' : '邀请同学' }}
      </component>
      <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" :disabled="busy" @click="loadInvites()">
        {{ loading ? '刷新中…' : '刷新' }}
      </button>
      <p v-if="loaded" role="status" class="col-span-2 text-[0.8125rem] text-[var(--ds-color-text-2)] tabular-nums">
        已成功邀请 {{ usedCount }} 人 · {{ isUnlimited ? '名额不限' : `剩余 ${remaining} / ${quota} 个名额` }}
        <span v-if="!isUnlimited && remaining !== allocatable"> · 可分配 {{ allocatable }} 个</span>
      </p>
    </div>

    <InviteCampaignBanner />

    <form class="grid grid-cols-1 sm:grid-cols-[130px_1fr_auto] gap-2.5 items-end" @submit.prevent="handleCreate">
      <div class="flex flex-col gap-1">
        <label class="text-sm font-medium text-[var(--ds-color-text-2)]" for="inv-max-uses">
          有效人数
        </label>
        <input
          id="inv-max-uses"
          v-model.number="maxUses"
          type="number"
          min="1"
          :max="maxAllowedInput"
          class="ds-input tabular-nums"
          :disabled="!canCreate"
          required
        />
      </div>

      <div class="flex flex-col gap-1">
        <label class="text-sm font-medium text-[var(--ds-color-text-2)]" for="inv-note">
          备注
        </label>
        <input
          id="inv-note"
          v-model="note"
          type="text"
          maxlength="64"
          class="ds-input"
          placeholder="备注"
          :disabled="!canCreate"
        />
      </div>

      <button type="submit" class="ds-btn ds-btn--primary" :disabled="!canCreate">
        {{ creating ? '生成中…' : '生成邀请码' }}
      </button>
    </form>
    <p v-if="activeCount >= 20" class="text-sm text-[var(--ds-color-text-2)]">有效邀请码已达 20 个上限</p>

    <Transition name="ds-expand">
      <p
        v-if="errorMsg"
        role="alert"
        class="px-3 py-2 rounded-[var(--ds-radius-sm)] text-[0.8125rem]"
        style="background: var(--ds-color-danger-soft); color: var(--ds-color-danger)"
      >
        {{ errorMsg }}
      </p>
    </Transition>

    <Transition name="ds-fade" mode="out-in">
      <div v-if="loaded && codes.length === 0 && !loading && !errorMsg" key="inv-empty" class="text-[0.8125rem] text-[var(--ds-color-text-3)] py-2">
        暂未生成邀请码
      </div>

      <TransitionGroup v-else key="inv-list" name="ds-list" tag="div" class="flex flex-col divide-y border-t border-[var(--ds-color-border)] divide-[var(--ds-color-border)] relative">
        <div
          v-for="item in codes"
          :key="item.id"
          class="py-3 flex items-center justify-between gap-2 flex-wrap"
        >
          <div class="flex items-center gap-2.5 flex-wrap min-w-0">
            <code class="text-[0.9375rem] font-mono font-semibold tracking-wider [overflow-wrap:anywhere]">
              {{ item.code }}
            </code>
            <span class="text-[0.8125rem] text-[var(--ds-color-text-3)] tabular-nums">
              {{ item.usedCount }} / {{ item.maxUses }} 人
            </span>
            <span
              class="ds-badge text-[0.6875rem] transition-colors duration-200"
              :class="
                statusLabel(item).tone === 'ok'
                  ? 'ds-badge--brand'
                  : statusLabel(item).tone === 'danger'
                    ? 'ds-badge--danger'
                    : ''
              "
            >
              {{ statusLabel(item).text }}
            </span>
            <span v-if="item.note" class="text-[0.8125rem] text-[var(--ds-color-text-2)] truncate max-w-[200px]">
              {{ item.note }}
            </span>
          </div>

          <div v-if="isActiveInvite(item)" role="group" :aria-label="`邀请码 ${item.code}`" class="invite-actions">
            <button
              v-if="remaining !== 0"
              type="button"
              class="ds-btn ds-btn--ghost ds-btn--sm"
              :disabled="revokingIds.has(item.id)"
              @click="copyInvite(item, false)"
            >
              复制码
            </button>
            <button
              v-if="remaining !== 0"
              type="button"
              class="ds-btn ds-btn--ghost ds-btn--sm"
              :disabled="revokingIds.has(item.id)"
              @click="copyInvite(item, true)"
            >
              复制链接
            </button>
            <button
              v-if="qrSource && remaining !== 0"
              type="button"
              class="ds-btn ds-btn--ghost ds-btn--sm"
              :aria-expanded="qrId === item.id"
              :disabled="revokingIds.has(item.id)"
              @click="qrId = qrId === item.id ? '' : item.id"
            >二维码</button>
            <button
              type="button"
              class="ds-btn ds-btn--ghost ds-btn--sm revoke-invite"
              :disabled="busy"
              @click="handleRevoke(item)"
            >
              {{ revokingIds.has(item.id) ? '处理中…' : '作废' }}
            </button>
          </div>
          <template v-if="statusLabel(item).tone === 'ok'">
            <input
              v-if="manualCopy?.id === item.id"
              class="ds-input w-full"
              readonly
              :aria-label="manualCopy.label"
              :value="manualCopy.text"
              @focus="($event.target as HTMLInputElement).select()"
            />
            <figure v-if="qrId === item.id" class="w-full flex flex-col items-center gap-1.5 text-sm">
              <img v-if="qrImage" :src="qrImage" class="max-w-full h-auto" alt="邀请注册二维码" />
              <p v-else role="alert">二维码生成失败</p>
              <figcaption v-if="qrImage">扫码加入 · 还可邀请 {{ Math.min(item.maxUses - item.usedCount, remaining ?? item.maxUses) }} 人</figcaption>
            </figure>
          </template>
        </div>
      </TransitionGroup>
    </Transition>
    <button v-if="historyCursor" type="button" class="ds-btn ds-btn--ghost ds-btn--sm self-center" :disabled="busy" @click="loadInvites(true)">
      更多历史
    </button>
  </section>
</template>

<style scoped>
.invite-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: var(--ds-radius-md);
  background: var(--ds-color-surface-soft);
}
.invite-actions .ds-btn {
  flex: auto;
  padding-inline: 7px;
  color: var(--ds-color-text-2);
}
.invite-actions .ds-btn:hover:not(:disabled),
.invite-actions [aria-expanded="true"] {
  background: var(--ds-color-surface);
  color: var(--ds-color-brand-text);
}
.invite-actions [aria-expanded="true"] { box-shadow: inset 0 0 0 1px var(--ds-color-border); }
.invite-actions .revoke-invite {
  position: relative;
  margin-inline-start: 6px;
  color: var(--ds-color-danger);
}
.revoke-invite::before {
  content: '';
  position: absolute;
  left: -5px;
  height: 16px;
  border-left: 1px solid var(--ds-color-border-hover);
}
.invite-actions .revoke-invite:hover:not(:disabled) {
  color: var(--ds-color-danger);
  background: var(--ds-color-danger-soft);
}
@media (max-width: 767px) {
  .invite-actions { width: 100%; }
}
</style>
