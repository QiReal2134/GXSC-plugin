<script setup lang="ts">
import { getVisiblePlayLinks } from '@web/installed';
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { useSiteStore } from '@web/stores/site';
import IconSvg from '@web/components/IconSvg.vue';

const site = useSiteStore();
const visibleLinks = computed(() => getVisiblePlayLinks(site.config));
const navLabel = computed(() => {
  if (visibleLinks.value.length > 1) return '游戏与小工具';
  return visibleLinks.value[0]?.label ?? '';
});
</script>

<template>
  <nav
    v-if="visibleLinks.length"
    :aria-label="navLabel"
    class="flex md:hidden items-center gap-1 -mr-2 text-sm text-[var(--ds-color-muted)]"
  >
    <RouterLink
      v-for="link in visibleLinks"
      :key="link.id"
      :to="link.to"
      class="inline-flex min-h-11 items-center gap-1 px-2 whitespace-nowrap hover:text-[var(--ds-color-brand-text)] active:text-[var(--ds-color-brand-text)]"
    >
      <IconSvg :name="link.icon" :size="17" />
      {{ link.label }}
    </RouterLink>
  </nav>
</template>
