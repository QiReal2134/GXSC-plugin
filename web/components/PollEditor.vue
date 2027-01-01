<script setup lang="ts">
import { ref } from 'vue';
import { MAX_POLL_OPTIONS, MIN_POLL_OPTIONS } from '@shared/constants';
import type { useFieldError } from '@web/composables/useFieldError';
import IconSvg from '@web/components/IconSvg.vue';

defineProps<{ field: ReturnType<typeof useFieldError>['field']; invalidId: string; submitError: string }>();
const pollOptions = defineModel<string[]>('options', { required: true });
const pollMultiple = defineModel<boolean>('multiple', { required: true });
const pollExpireHours = defineModel<string>('hours', { required: true });
let nextPollKey = 0;
const pollOptionKeys = ref(pollOptions.value.map(() => nextPollKey++));
function addPollOption() {
  if (pollOptions.value.length < MAX_POLL_OPTIONS) {
    pollOptions.value.push('');
    pollOptionKeys.value.push(++nextPollKey);
  }
}

function removePollOption(idx: number) {
  if (pollOptions.value.length > MIN_POLL_OPTIONS) {
    pollOptions.value.splice(idx, 1);
    pollOptionKeys.value.splice(idx, 1);
  }
}

</script>

<template>
  <div class="flex flex-col gap-2">
    <div class="flex items-center justify-between gap-2 flex-wrap px-2 py-1 rounded-[var(--ds-radius-md)] bg-[var(--ds-color-surface-soft)]">
      <label class="inline-flex items-center min-h-11 md:min-h-8 gap-2 px-1 text-sm font-medium text-[var(--ds-color-text-2)] cursor-pointer">
        <input v-model="pollMultiple" type="checkbox" class="accent-[var(--ds-color-brand)]" />
        多选
      </label>
      <select v-model="pollExpireHours" class="ds-select !w-auto !py-1 md:!h-8 md:!text-[0.8125rem]" aria-label="投票有效期">
        <option value="">不限期</option>
        <option value="24">24 小时</option>
        <option value="72">3 天</option>
        <option value="168">7 天</option>
        <option value="720">30 天</option>
      </select>
    </div>
    <div class="flex flex-col gap-2">
      <p v-if="invalidId.startsWith('compose-option-')" id="compose-error" role="alert" class="ds-field-error">{{ submitError }}</p>
      <TransitionGroup name="ds-list" tag="div" class="flex flex-col gap-2 relative">
        <div v-for="(_, idx) in pollOptions" :key="pollOptionKeys[idx] ?? idx" class="flex items-center gap-2">
          <input
            v-model="pollOptions[idx]" v-bind="field('compose-option-' + idx)"
            type="text"
            maxlength="60"
            class="ds-input min-w-0"
            :aria-label="`投票选项 ${idx + 1}`"
            :placeholder="`选项 ${idx + 1}`"
          />
          <Transition name="ds-pop">
            <button
              v-if="pollOptions.length > MIN_POLL_OPTIONS"
              type="button"
              class="ds-btn ds-btn--ghost ds-btn--sm shrink-0 !px-2"
              :aria-label="`删除选项 ${idx + 1}`"
              @click="removePollOption(idx)"
            >
              <IconSvg name="trash" :size="15" />
            </button>
          </Transition>
        </div>
      </TransitionGroup>

      <Transition name="ds-fade">
        <button
          v-if="pollOptions.length < MAX_POLL_OPTIONS"
          type="button"
          class="ds-btn ds-btn--soft ds-btn--sm self-start"
          @click="addPollOption"
        >
          <IconSvg name="plus" :size="14" /> 添加选项
        </button>
      </Transition>
    </div>
  </div>
</template>
