<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, ref, shallowRef, watchEffect } from 'vue';
import type { CustomTitleBadge } from '@shared/levels';
import { equippedFrame } from '../frames';

const props = withDefaults(
  defineProps<{
    titles?: CustomTitleBadge[] | null;
    size?: 'sm' | 'md';
  }>(),
  { titles: () => [], size: 'md' }
);
const CampusProfile = defineAsyncComponent(() => import('./CampusProfile.vue'));
const anchor = ref<HTMLElement>();
const summary = shallowRef<HTMLElement | null>(null);
const badges = computed(() => props.titles?.filter(t => !t.id.startsWith('gxsc-frame:')));
const frame = computed(() => equippedFrame(props.titles));

// Cardien exposes a badge slot in both profiles. Keep the original summary intact
// until the campus card has loaded, and leave admin rows alone.
onMounted(() => {
  if (props.size === 'md') summary.value = anchor.value?.closest('.profile-summary') ?? null;
});
watchEffect(cleanup => {
  const avatar = anchor.value?.closest('.ds-modal')?.querySelector('.av--xl')?.parentElement;
  if (avatar && frame.value) {
    avatar.dataset.gxscFrame = frame.value;
    cleanup(() => { delete avatar.dataset.gxscFrame; });
  }
});
</script>

<template>
  <span v-if="size === 'md' || frame" ref="anchor" hidden aria-hidden="true" />
  <span
    v-for="t in badges"
    :key="t.id"
    class="ds-badge custom-title-badge shrink-0"
    :class="size === 'sm' ? '!h-[18px] !text-[0.6875rem]' : ''"
    :style="{ '--title-color': t.color }"
  >
    {{ t.name }}
  </span>
  <Teleport v-if="summary" :to="summary">
    <CampusProfile />
  </Teleport>
</template>
