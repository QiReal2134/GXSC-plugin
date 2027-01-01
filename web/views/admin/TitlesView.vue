<script setup lang="ts">
import AdminDialog from '@web/views/admin/AdminDialog.vue';
import ResponsiveTable from '@web/views/admin/ResponsiveTable.vue';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import {
  CUSTOM_TITLE_COLOR_PATTERN,
  CUSTOM_TITLE_COLOR_PRESETS,
  MAX_CUSTOM_TITLES_PER_USER,
} from '@shared/constants';
import { api, ApiError, type CustomTitleItem } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';
import { confirmAction } from '@web/composables/useConfirm';

const site = useSiteStore();

const titles = ref<CustomTitleItem[]>([]);
const loading = ref(false);
const loadError = ref('');

const newName = ref('');
const newColor = ref<string>(CUSTOM_TITLE_COLOR_PRESETS[0]!);
const creating = ref(false);

const editingId = ref('');
const editName = ref('');
const editColor = ref('');
const saving = ref(false);
const deletingId = ref('');

let loadSeq = 0;
let isUnmounted = false;

const columns = computed(() => [
  { colKey: 'name', title: '称号', minWidth: 180 },
  { colKey: 'color', title: '颜色', minWidth: 120 },
  { colKey: 'holderCount', title: '持有者', minWidth: 100 },
  { colKey: 'ops', title: '操作', width: 140 },
]);

async function loadTitles() {
  if (!site.isPluginEnabled('levels') || isUnmounted) return;
  const seq = ++loadSeq;
  loading.value = true;
  loadError.value = '';
  try {
    const res = await api.adminListTitles();
    if (isUnmounted || seq !== loadSeq) return;
    titles.value = res.items || [];
  } catch (err) {
    if (isUnmounted || seq !== loadSeq) return;
    const msg = err instanceof ApiError ? err.message : '加载称号库失败';
    loadError.value = msg;
    site.notify(msg, 'error');
  } finally {
    if (!isUnmounted && seq === loadSeq) {
      loading.value = false;
    }
  }
}

function normalizeHexColor(raw: string): string | null {
  const s = String(raw || '').trim();
  if (CUSTOM_TITLE_COLOR_PATTERN.test(s)) {
    return s.toUpperCase();
  }
  const rgbMatch = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i.exec(s);
  if (rgbMatch) {
    const channels = [rgbMatch[1], rgbMatch[2], rgbMatch[3]].map((v) =>
      Math.max(0, Math.min(255, Number(v)))
    );
    return `#${channels.map((c) => c.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  }
  return null;
}

async function createTitle() {
  if (!site.isPluginEnabled('levels')) return;
  const name = newName.value.trim();
  if (!name) {
    site.notify('请输入称号名称', 'warning');
    return;
  }
  const color = normalizeHexColor(newColor.value);
  if (!color) {
    site.notify('请选择有效的 #RRGGBB 颜色', 'warning');
    return;
  }
  creating.value = true;
  try {
    await api.adminCreateTitle({ name, color });
    newName.value = '';
    newColor.value = color;
    site.notify('已创建称号', 'success');
    await loadTitles();
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '创建失败', 'error');
  } finally {
    creating.value = false;
  }
}

function startEdit(row: CustomTitleItem) {
  editingId.value = row.id;
  editName.value = row.name;
  editColor.value = row.color;
}

function cancelEdit() {
  editingId.value = '';
}

async function saveEdit() {
  if (!site.isPluginEnabled('levels') || !editingId.value) return;
  const name = editName.value.trim();
  if (!name) {
    site.notify('请输入称号名称', 'warning');
    return;
  }
  const color = normalizeHexColor(editColor.value);
  if (!color) {
    site.notify('请选择有效的 #RRGGBB 颜色', 'warning');
    return;
  }
  saving.value = true;
  try {
    await api.adminUpdateTitle({
      id: editingId.value,
      name,
      color,
    });
    site.notify('已更新', 'success');
    editingId.value = '';
    await loadTitles();
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '更新失败', 'error');
  } finally {
    saving.value = false;
  }
}

async function removeTitle(row: CustomTitleItem) {
  if (deletingId.value) return;
  deletingId.value = row.id;
  try {
    const ok = await confirmAction({
      title: '删除称号',
      message: `确定删除称号「${row.name}」吗？已授予的 ${row.holderCount ?? 0} 位用户会同时失去该称号。`,
      confirmText: '删除',
      danger: true,
    });
    if (!ok || isUnmounted || !site.isPluginEnabled('levels')) return;

    await api.adminDeleteTitle(row.id);
    if (isUnmounted) return;
    site.notify('已删除', 'success');
    await loadTitles();
  } catch (err) {
    if (!isUnmounted) {
      site.notify(err instanceof ApiError ? err.message : '删除失败', 'error');
    }
  } finally {
    if (!isUnmounted && deletingId.value === row.id) {
      deletingId.value = '';
    }
  }
}

onMounted(loadTitles);

onUnmounted(() => {
  isUnmounted = true;
  loadSeq++;
});
</script>

<template>
  <div class="flex flex-col gap-4">
    <t-card :bordered="true">
      <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div class="flex min-w-0 flex-wrap items-center gap-2">
          <div class="flex w-full sm:w-auto items-center gap-2">
            <t-input
              v-model="newName"
              :maxlength="12"
              placeholder="称号名称"
              aria-label="称号名称"
              class="min-w-0 sm:!w-52"
              @enter="createTitle"
            />
            <t-color-picker
              v-model="newColor"
              format="HEX"
              :color-modes="['monochrome']"
              :swatch-colors="[...CUSTOM_TITLE_COLOR_PRESETS]"
            />
          </div>
          <t-button theme="primary" :loading="creating" @click="createTitle">新建称号</t-button>
          <span
            class="ds-badge custom-title-badge"
            :style="{ '--title-color': newColor }"
          >
            {{ newName.trim() || '预览' }}
          </span>
        </div>
        <div class="flex items-center justify-between gap-3 max-sm:w-full">
          <span class="text-[0.8125rem] text-[var(--ds-color-text-3)]">每人最多 {{ MAX_CUSTOM_TITLES_PER_USER }} 个称号</span>
          <t-button variant="text" theme="default" :loading="loading" @click="loadTitles">刷新</t-button>
        </div>
      </div>

      <Transition name="ds-expand">
        <t-alert v-if="loadError" theme="error" :message="loadError" class="mb-3">
          <template #operation>
            <t-button size="small" variant="outline" @click="loadTitles">重试</t-button>
          </template>
        </t-alert>
      </Transition>

      <div class="overflow-x-auto">
        <ResponsiveTable
          :data="titles"
          :columns="columns"
          :loading="loading"
          empty="暂未创建称号"
        >
          <template #name="{ row }">
            <span
              class="ds-badge custom-title-badge"
              :style="{ '--title-color': row.color }"
            >
              {{ row.name }}
            </span>
          </template>
          <template #color="{ row }">
            <span class="inline-flex items-center gap-2 text-[0.8125rem] font-mono">
              <span aria-hidden="true" class="size-3 rounded-sm border border-[var(--ds-color-border)]" :style="{ backgroundColor: row.color }" />
              {{ row.color }}
            </span>
          </template>
          <template #holderCount="{ row }">
            <span class="tabular-nums text-[0.8125rem]">{{ row.holderCount ?? 0 }} 人</span>
          </template>
          <template #ops="{ row }">
            <div class="flex items-center gap-2">
              <t-button size="small" variant="text" theme="primary" :disabled="Boolean(deletingId)" @click="startEdit(row)">编辑</t-button>
              <t-button size="small" variant="text" theme="danger" :disabled="Boolean(deletingId)" :loading="deletingId === row.id" @click="removeTitle(row)">删除</t-button>
            </div>
          </template>
        </ResponsiveTable>
      </div>
    </t-card>

    <AdminDialog
      :visible="Boolean(editingId)"
      header="编辑称号"
      width="min(420px, 92vw)"
      confirm-btn="保存"
      :confirm-loading="saving"
      @confirm="saveEdit"
      @close="cancelEdit"
    >
      <div class="flex flex-col gap-3">
        <div>
          <div class="text-sm font-medium mb-1.5 text-[var(--ds-color-text-2)]">名称</div>
          <t-input v-model="editName" :maxlength="12" aria-label="称号名称" />
        </div>
        <div>
          <div class="text-sm font-medium mb-1.5 text-[var(--ds-color-text-2)]">颜色</div>
          <t-color-picker
            v-model="editColor"
            format="HEX"
            :color-modes="['monochrome']"
            :swatch-colors="[...CUSTOM_TITLE_COLOR_PRESETS]"
          />
        </div>
      </div>
    </AdminDialog>
  </div>
</template>

<style scoped>
/* The picker's hidden sizing text and the editable hex value must match. */
:deep(.t-color-picker__trigger :is(.t-input__inner, .t-input__input-pre)) {
  font-family: var(--ds-mono);
  min-width: 7ch;
}
@media (max-width: 767px) {
  :deep(.t-color-picker__trigger .t-input__input-pre) { font-size: 1rem; }
}
</style>
