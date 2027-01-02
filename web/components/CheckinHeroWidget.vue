<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { api, ApiError, type CheckinStatusData } from '@web/api/client';
import { getLuckTier, getShanghaiDateKey } from '@shared/levels';
import { isPluginEnabled } from '@shared/plugins';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import IconSvg from '@web/components/IconSvg.vue';

const auth = useAuthStore();
const site = useSiteStore();
const checkinEnabled = computed(() => isPluginEnabled(site.config, 'checkin'));

const status = ref<CheckinStatusData | null>(null);
const submitting = ref(false);

const CN_WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

const nowMs = ref(Date.now());
let lastDateKey = getShanghaiDateKey(nowMs.value);
let midnightTimer: number | null = null;

function scheduleMidnightRollover() {
  if (typeof window === 'undefined' || !checkinEnabled.value) return;
  if (midnightTimer !== null) {
    window.clearTimeout(midnightTimer);
    midnightTimer = null;
  }
  const shanghaiNowMs = Date.now() + 8 * 3600_000;
  const msInDay = 86_400_000;
  const msUntilNextMidnight = msInDay - (shanghaiNowMs % msInDay) + 1500;
  midnightTimer = window.setTimeout(() => {
    refreshDateRollover();
    scheduleMidnightRollover();
  }, msUntilNextMidnight);
}

function refreshDateRollover() {
  if (!checkinEnabled.value) return false;
  const cur = Date.now();
  nowMs.value = cur;
  const nextKey = getShanghaiDateKey(cur);
  if (nextKey !== lastDateKey) {
    lastDateKey = nextKey;
    status.value = null;
    if (auth.isLoggedIn) {
      auth.updateLocalExpLevel({
        checkedInToday: false,
        todayLuck: null,
        todayLuckTier: '',
        dailyQuote: null,
      });
      void loadStatus(true);
      return true;
    }
  }
  return false;
}

function onVisibilityChange() {
  if (!document.hidden) {
    refreshDateRollover();
    scheduleMidnightRollover();
  }
}

const shanghaiDate = computed(() => {
  const now = new Date(nowMs.value + 8 * 3600_000);
  return `${now.getUTCMonth() + 1}月${now.getUTCDate()}日 ${CN_WEEKDAYS[now.getUTCDay()]}`;
});

const streakCount = computed(() => status.value?.streak ?? auth.user?.checkinStreak ?? 0);
const checkedInToday = computed(() =>
  status.value !== null ? Boolean(status.value.checkedInToday) : Boolean(auth.user?.checkedInToday)
);
const luckTierLabel = computed(() => {
  const rec = status.value?.todayRecord;
  if (rec) return rec.luckTier || getLuckTier(rec.luckValue);
  if (auth.user?.todayLuckTier) return auth.user.todayLuckTier;
  if (auth.user?.todayLuck !== null && auth.user?.todayLuck !== undefined) {
    return getLuckTier(auth.user.todayLuck);
  }
  return '';
});
const todayQuote = computed(() => {
  const quote = (status.value?.todayRecord?.dailyQuote ?? auth.user?.dailyQuote ?? '').trim();
  const split = quote.lastIndexOf(' —— ');
  return split > 0
    ? { text: quote.slice(0, split).trimEnd(), source: quote.slice(split + 1) }
    : { text: quote, source: '' };
});

let statusSeq = 0;
async function loadStatus(force = false) {
  const seq = ++statusSeq;
  const uid = auth.currentUid;
  if (!checkinEnabled.value || !auth.isLoggedIn || !auth.user) {
    status.value = null;
    return;
  }
  /* 优先复用 /api/bootstrap 下发的签到状态，避免首页重复请求 /api/checkin/status */
  // The widget may have been unmounted while the local day changed.
  if (!force && auth.user.checkedInToday && auth.user.lastCheckinDate && auth.user.lastCheckinDate < lastDateKey) {
    auth.updateLocalExpLevel({ checkedInToday: false, todayLuck: null, todayLuckTier: '', dailyQuote: null });
    force = true;
  }
  if (!force && typeof auth.user.checkedInToday === 'boolean') {
    status.value = {
      checkedInToday: auth.user.checkedInToday,
      streak: auth.user.checkinStreak ?? 0,
      totalCheckins: auth.user.totalCheckins ?? 0,
      todayRecord: auth.user.checkedInToday
        ? {
            checkinDate: auth.user.lastCheckinDate || '',
            luckValue: auth.user.todayLuck ?? undefined,
            luckTier: auth.user.todayLuckTier || undefined,
            dailyQuote: auth.user.dailyQuote || undefined,
          }
        : null,
    };
    return;
  }
  try {
    const fresh = await api.getCheckinStatus({ fresh: force });
    if (seq !== statusSeq || uid !== auth.currentUid || !auth.isLoggedIn || !checkinEnabled.value) return;
    status.value = fresh;
    const record = fresh.checkedInToday ? fresh.todayRecord : null;
    auth.updateLocalExpLevel({
      checkedInToday: fresh.checkedInToday,
      lastCheckinDate: fresh.lastCheckinDate ?? record?.checkinDate ?? (fresh.checkedInToday ? lastDateKey : null),
      checkinStreak: fresh.streak,
      totalCheckins: fresh.totalCheckins,
      todayLuck: record?.luckValue ?? null,
      todayLuckTier: record ? record.luckTier || getLuckTier(record.luckValue) : '',
      dailyQuote: record?.dailyQuote ?? null,
    });
  } catch {
    // ignore transient fetch errors
  }
}

async function handleCheckin() {
  if (!checkinEnabled.value) return;
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  if (submitting.value || checkedInToday.value) return;
  const uid = auth.currentUid;
  const submittedDate = getShanghaiDateKey();
  submitting.value = true;
  try {
    const res = await api.doCheckin();
    if (uid !== auth.currentUid || !auth.isLoggedIn || !checkinEnabled.value) return;
    // The request may have committed on either side of midnight. Read today's status again.
    if (submittedDate !== getShanghaiDateKey()) {
      if (site.isPluginEnabled('levels')) auth.updateLocalExpLevel({ exp: res.exp, level: res.level });
      if (!refreshDateRollover()) await loadStatus(true);
      return;
    }
    ++statusSeq;
    const resolvedLuckTier = res.luckTier || getLuckTier(res.luckValue);
    auth.updateLocalExpLevel({
      ...(site.isPluginEnabled('levels') ? { exp: res.exp, level: res.level } : {}),
      checkedInToday: true,
      lastCheckinDate: res.lastCheckinDate ?? getShanghaiDateKey(),
      checkinStreak: res.streak,
      totalCheckins: res.totalCheckins,
      todayLuck: res.luckValue,
      todayLuckTier: resolvedLuckTier,
      dailyQuote: res.dailyQuote,
    });
    status.value = {
      checkedInToday: true,
      streak: res.streak,
      totalCheckins: res.totalCheckins,
      todayRecord: {
        checkinDate: res.lastCheckinDate ?? getShanghaiDateKey(),
        expAwarded: res.expAwarded,
        luckValue: res.luckValue,
        luckTier: resolvedLuckTier,
        dailyQuote: res.dailyQuote,
      },
    };
    site.notify(site.isPluginEnabled('levels') && res.expAwarded > 0 ? `+${res.expAwarded} EXP ${resolvedLuckTier}` : `打卡成功 ${resolvedLuckTier}`, 'success');
  } catch (err) {
    if (uid !== auth.currentUid || !auth.isLoggedIn || !checkinEnabled.value) return;
    if (err instanceof ApiError && (err.status === 409 || err.code === 'ALREADY_CHECKED_IN')) {
      void loadStatus(true);
      site.notify(err.message || '今日已打卡', 'info');
    } else {
      site.notify(err instanceof ApiError ? err.message : '打卡失败', 'error');
    }
  } finally {
    submitting.value = false;
  }
}

watch(
  () => [auth.isLoggedIn ? auth.currentUid : null, checkinEnabled.value] as const,
  ([, enabled]) => {
    ++statusSeq;
    status.value = null;
    if (!enabled) {
      if (midnightTimer !== null) {
        window.clearTimeout(midnightTimer);
        midnightTimer = null;
      }
      return;
    }
    if (!refreshDateRollover()) void loadStatus();
    scheduleMidnightRollover();
  }
);

onMounted(() => {
  if (checkinEnabled.value) {
    void loadStatus();
    scheduleMidnightRollover();
  }
  document.addEventListener('visibilitychange', onVisibilityChange);
});

onUnmounted(() => {
  ++statusSeq;
  if (midnightTimer !== null) {
    window.clearTimeout(midnightTimer);
    midnightTimer = null;
  }
  document.removeEventListener('visibilitychange', onVisibilityChange);
});
</script>

<template>
  <section v-if="checkinEnabled" aria-label="每日打卡" class="border-y border-[var(--ds-color-border)] py-2 lg:px-1">
    <div class="flex items-center justify-between gap-2 min-h-11 text-sm tabular-nums">
      <div class="min-w-0">
        <div class="flex items-center gap-2 font-semibold">
          <IconSvg name="calendar" :size="16" class="text-[var(--ds-color-brand-text)]" /> {{ shanghaiDate }}
        </div>
        <p v-if="auth.isLoggedIn && streakCount" class="mt-0.5 pl-6 text-[length:var(--ds-text-xs)] text-[var(--ds-color-muted)]">
          连续打卡 {{ streakCount }} 天
        </p>
      </div>
      <div aria-live="polite" class="shrink-0">
        <span v-if="auth.isLoggedIn && checkedInToday" class="flex items-center gap-1 font-medium text-[var(--ds-color-success)]">
          <IconSvg name="check" :size="16" /> 已打卡
        </span>
        <button
          v-else
          type="button"
          class="ds-btn ds-btn--soft ds-btn--sm min-w-11"
          :disabled="submitting"
          @click="handleCheckin"
        >
          {{ submitting ? '打卡中…' : '打卡' }}
        </button>
      </div>
    </div>
    <p v-if="auth.isLoggedIn && checkedInToday && (luckTierLabel || todayQuote.text)" class="daily-quote">
      <span v-if="luckTierLabel" class="fortune">{{ luckTierLabel }}</span>
      {{ todayQuote.text }}
      <cite v-if="todayQuote.source">{{ todayQuote.source }}</cite>
    </p>
  </section>
</template>

<style scoped>
.daily-quote {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--ds-color-border);
  font-size: var(--ds-text-xs);
  color: var(--ds-color-text-2);
  overflow-wrap: anywhere;
  text-wrap: pretty;
}
.fortune {
  display: inline-block;
  margin-inline-end: 4px;
  padding-inline: 5px;
  background: var(--ds-color-accent-soft);
  color: var(--ds-color-post-pin);
  font-weight: var(--td-font-weight-semibold);
  border-radius: var(--ds-radius-sm);
}
.daily-quote cite {
  display: block;
  color: var(--ds-color-muted);
  text-align: end;
  font-style: normal;
}
</style>
