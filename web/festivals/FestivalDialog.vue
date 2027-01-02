<script setup lang="ts">
import { ref } from 'vue';
import { useModalA11y } from '@web/composables/useModalA11y';
import IconSvg from '@web/components/IconSvg.vue';
import FestivalScene from './FestivalScene.vue';
import { festivals } from './calendar';
import { choice, selectSkin } from './skin';

const emit = defineEmits<{ close: [] }>();
const dialog = ref<HTMLElement | null>(null);
useModalA11y(ref(true), dialog, { onClose: () => emit('close') });
</script>

<template>
  <div class="ds-modal-backdrop" @click.self="emit('close')">
    <section ref="dialog" role="dialog" aria-modal="true" aria-label="节日皮肤" tabindex="-1" class="ds-modal gxsc-skins">
      <header>
        <h2>节日皮肤</h2>
        <button class="ds-btn ds-btn--ghost ds-btn--icon" type="button" aria-label="关闭" @click="emit('close')">
          <IconSvg name="x" :size="18" />
        </button>
      </header>
      <p>按北京时间自动换肤，节后恢复原主题。手动选择仅在本机生效。</p>
      <div class="ds-segment">
        <button type="button" :aria-pressed="choice === 'auto'" @click="selectSkin('auto')">跟随节日</button>
        <button type="button" :aria-pressed="choice === 'off'" @click="selectSkin('off')">关闭皮肤</button>
      </div>
      <div class="samples">
        <button v-for="(skin, id) in festivals" :key="id" type="button" :data-gxsc-festival="id"
          :aria-pressed="choice === id" @click="selectSkin(id)">
          <span class="gxsc-ribbon">{{ skin.title }}<FestivalScene :skin="id" thumbnail /></span>
          <b>{{ skin.label }}<IconSvg v-if="choice === id" name="check" :size="16" /></b>
          <small>{{ skin.dates }}</small>
        </button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.gxsc-skins { --ds-modal-width: 510px; }
header { display: flex; align-items: center; justify-content: space-between; }
h2 { font-size: var(--ds-text-lg); font-weight: 650; }
p { color: var(--ds-color-text-2); font-size: var(--ds-text-sm); margin: 4px 0 14px; }
.samples { margin-top: 16px; display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 12px; }
.samples button {
  cursor: pointer;
  border-radius: 14px;
  background: var(--ds-color-surface-soft);
  border: 1px solid var(--ds-color-border);
  overflow: hidden;
  padding-bottom: 10px;
  text-align: start;
}
.samples button[aria-pressed=true] { outline: 2px solid var(--ds-color-brand-text); outline-offset: 2px; }
.samples button:hover { border-color: var(--ds-color-brand-text); }
.samples button:focus-visible { outline: 3px solid var(--ds-color-focus); outline-offset: 3px; }
.samples .gxsc-ribbon { font-size: .98rem; min-height: 52px; padding: 8px 12px; }
.samples .gxsc-scene { max-width: calc(100% - 5.5rem); }
.samples svg { margin-left: auto; flex-shrink: 0; }
b, small { display: block; padding: 0 12px; }
b { display: flex; align-items: center; margin-top: 8px; font-size: .9rem; }
small { color: var(--ds-color-text-2); font-size: .76rem; }
@media (max-width: 380px) {
  .samples { gap: 8px; }
  .samples .gxsc-ribbon { padding-inline: 8px; font-size: .875rem; min-height: 44px; }
  .samples .gxsc-scene { max-width: calc(100% - 4.4rem); }
}
</style>
