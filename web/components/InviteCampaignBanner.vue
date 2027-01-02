<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import IconSvg from '@web/components/IconSvg.vue';

const InviteCampaignDialog = defineAsyncComponent(() => import('./InviteCampaignDialog.vue'));
const auth = useAuthStore();
const site = useSiteStore();
const open = ref(false);
const levels = computed(() => site.isPluginEnabled('levels'));
const polls = computed(() => site.isPluginEnabled('polls'));
const enabled = computed(() => site.isPluginEnabled('invites') && (levels.value || polls.value));
const heading = computed(() => [
  levels.value && '邀请好友领自定义称号',
  polls.value && '装扮共创投票',
].filter(Boolean).join(' · '));

watch([() => auth.currentUid, () => auth.isLoggedIn, enabled, levels, polls], () => {
  open.value = false;
});
</script>

<template>
  <div v-if="enabled" class="gx-invite-campaign">
    <button
      type="button" aria-haspopup="dialog" class="campaign-banner"
      @click="auth.isLoggedIn ? open = true : auth.openAuthModal('login')"
    >
      <svg class="letter" aria-hidden="true" focusable="false" viewBox="0 0 52 48" stroke="currentColor"
        stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
        <g transform="rotate(-9 26 24)">
          <path fill="var(--ds-color-surface)" d="M5 18 25 5l19 13v21H5Z" />
          <path fill="var(--ds-color-surface)" d="M11 23V10h27v15L25 34Z" />
          <path fill="none" d="M16 16h12m-12 4h16" opacity=".6" />
          <path fill="var(--ds-color-surface-soft)" d="M5 18l18 12h4l17-12v21H5Z" />
          <path fill="none" d="M5 39l15-11m24 11L30 28" />
          <circle cx="25" cy="30" r="4" fill="currentColor" />
        </g>
        <path d="M42 9l2-5m2 9 5-2M7 8l-3-3" />
      </svg>
      <span class="headline">{{ heading }}</span>
      <span class="summary">
        <template v-if="levels">满 10 人解锁称号，之后每 5 人可选头像框</template>
        <template v-else>给喜欢的头像框投票，或投稿自己的设计</template>
      </span>
      <span class="details"><span>查看详情</span><IconSvg name="arrow-right" :size="16" /></span>
    </button>
    <InviteCampaignDialog v-if="open && auth.isLoggedIn" @close="open = false" />
  </div>
</template>

<style scoped>
.gx-invite-campaign { container: invite-campaign / inline-size; width: 100%; }
.campaign-banner {
  display: grid;
  width: 100%;
  grid-template: 'letter title details' auto 'letter summary details' auto / auto minmax(0, 1fr) auto;
  gap: 3px 14px;
  align-items: center;
  padding: 12px 20px;
  color: var(--ds-color-brand-text);
  background: color-mix(in srgb, currentColor 4%, var(--ds-color-surface));
  border: 1px solid var(--ds-color-border);
  border-radius: 12px;
  cursor: pointer;
  text-align: left;
  line-height: 1.45;
}
.gxsc-ribbon + .gx-invite-campaign .campaign-banner { border-radius: 0 0 12px 12px; border-top: none; }
.campaign-banner:hover { background: color-mix(in srgb, currentColor 8%, var(--ds-color-surface)); }
.campaign-banner:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
.letter { grid-area: letter; width: 44px; }
.headline { grid-area: title; font-size: .975rem; font-weight: 650; color: var(--ds-color-text); }
.summary { grid-area: summary; color: var(--ds-color-text-2); font-size: .85rem; }
.details {
  display: flex;
  grid-area: details;
  align-items: center;
  gap: 6px;
  padding: 6px 0 6px 18px;
  border-left: 1px dashed var(--ds-color-border-hover);
  font-weight: 550;
  font-size: .875rem;
}
@container invite-campaign (width < 36rem) {
  .campaign-banner { padding: 10px 12px; gap: 3px 10px; }
  .letter { width: 34px; }
  .headline { font-size: .875rem; }
  .summary { font-size: .8125rem; }
  .details { border-left: none; padding: 0; }
  .details span { display: none; }
}
@container invite-campaign (width < 26rem) {
  .campaign-banner { grid-template-areas: 'letter title details' 'summary summary summary'; gap: 2px 6px; }
  .letter { width: 26px; }
  .headline { font-size: .84rem; text-wrap: balance; }
}
@container invite-campaign (width < 20rem) {
  .campaign-banner { grid-template: 'title details' auto 'summary summary' auto / 1fr auto; }
  .letter { display: none; }
  .headline { font-size: .8125rem; }
  .summary { font-size: .78rem; }
}
</style>
