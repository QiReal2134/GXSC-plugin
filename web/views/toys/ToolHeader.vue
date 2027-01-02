<script setup lang="ts">
import { RouterLink } from 'vue-router';
import IconSvg from '@web/components/IconSvg.vue';

withDefaults(defineProps<{ title: string; backTo?: string; backLabel?: string }>(), {
  backTo: '/toys',
  backLabel: '小工具',
});
</script>

<template>
  <header class="stream-heading tool-header">
    <div class="flex items-center gap-1 md:gap-3">
      <RouterLink :to="backTo" class="ds-btn ds-btn--ghost ds-btn--sm">
        <IconSvg name="back" :size="16" />
        <span class="max-[380px]:sr-only">{{ backLabel }}</span>
      </RouterLink>
      <h1>{{ title }}</h1>
    </div>
    <slot />
  </header>
</template>

<style scoped>
.tool-header {
  grid-column: 1 / -1;
  flex-wrap: wrap;
  gap: 4px 8px;
  padding-block: 6px;
}
.tool-header .ds-btn { margin-inline-start: -10px; }
@media (width < 48rem) {
  .tool-header { margin-inline: 4px; margin-bottom: 16px; }
}
</style>
