<script setup lang="ts">
import type { CustomTitleBadge } from '@shared/levels';

withDefaults(
  defineProps<{
    titles?: CustomTitleBadge[] | null;
    size?: 'sm' | 'md';
  }>(),
  { titles: () => [], size: 'md' }
);
</script>

<template>
  <template v-if="titles && titles.length">
    <span
      v-for="t in titles"
      :key="t.id"
      class="ds-badge custom-title-badge shrink-0"
      :class="size === 'sm' ? '!h-[18px] !text-[0.6875rem]' : ''"
      :style="{ '--title-color': t.color }"
    >
      {{ t.name }}
    </span>
  </template>
</template>
