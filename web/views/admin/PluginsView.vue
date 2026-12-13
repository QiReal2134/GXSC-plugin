<script setup lang="ts">
import { computed, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { PLUGIN_DEFINITIONS, type PluginId } from '@shared/plugins';
import { api, ApiError } from '@web/api/client';
import { useSiteStore, type PartialSiteConfigInput } from '@web/stores/site';
import AdminSwitch from '@web/views/admin/AdminSwitch.vue';

const site = useSiteStore();
const savingId = ref<PluginId | null>(null);
const saving = computed(() => savingId.value !== null);
const invitesLocked = computed(() => site.isPluginEnabled('invites') && site.config.requireInviteCode);

const enabledCount = computed(
  () => PLUGIN_DEFINITIONS.filter((plugin) => site.isPluginEnabled(plugin.id)).length
);

const sections = [
  { name: '社区互动', ids: ['chat', 'checkin', 'polls'] },
  { name: '用户与内容', ids: ['levels', 'invites', 'recommend'] },
  { name: '游戏与工具', ids: ['game', 'toys'] },
].map(({ name, ids }) => ({ name, plugins: PLUGIN_DEFINITIONS.filter(plugin => ids.includes(plugin.id)) }));

async function togglePlugin(id: PluginId, next: boolean) {
  if (saving.value || (id === 'invites' && !next && invitesLocked.value)) return;
  savingId.value = id;
  try {
    const res = await api.adminUpdateConfig({ plugins: { [id]: next } });
    if (!res?.config) {
      throw new Error('保存失败');
    }
    site.applyConfig(res.config as PartialSiteConfigInput);
    site.notify(next ? '已启用' : '已停用', 'success');
  } catch (err) {
    site.notify(
      err instanceof ApiError ? err.message : err instanceof Error ? err.message : '保存失败',
      'error'
    );
  } finally {
    savingId.value = null;
  }
}
</script>

<template>
  <div class="plugins-page">
    <section class="plugins-card">
      <header class="plugins-header">
        <h2>GXSC 扩展</h2>
        <span class="plugins-count tabular-nums">
          已启用 {{ enabledCount }}/{{ PLUGIN_DEFINITIONS.length }}
        </span>
      </header>

      <section v-for="group in sections" :key="group.name" :aria-label="group.name">
        <h3 class="plugins-group">{{ group.name }}</h3>
        <ul class="plugins-list">
          <li v-for="plugin in group.plugins" :key="plugin.id" class="plugin-row">
            <span class="plugin-name">{{ plugin.label }}</span>
            <div class="plugin-control">
              <RouterLink v-if="plugin.id === 'invites' && invitesLocked" to="/admin/config" class="plugin-status">
                注册需邀请码
              </RouterLink>
              <span
                v-else
                class="plugin-status"
                :class="{ 'is-enabled': site.isPluginEnabled(plugin.id) }"
              >
                {{ savingId === plugin.id ? '保存中…' : site.isPluginEnabled(plugin.id) ? '已启用' : '已停用' }}
              </span>
              <AdminSwitch
                :model-value="site.isPluginEnabled(plugin.id)"
                :disabled="saving || (plugin.id === 'invites' && invitesLocked)"
                :aria-label="plugin.label"
                @update:model-value="togglePlugin(plugin.id, $event)"
              />
            </div>
          </li>
        </ul>
      </section>
    </section>
  </div>
</template>

<style scoped>
.plugins-page {
  container-type: inline-size;
}
.plugins-card {
  background: var(--ds-color-surface);
  border: 1px solid var(--ds-color-border);
  border-radius: var(--ds-radius-md);
  overflow: hidden;
}
.plugins-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 20px;
  border-bottom: 1px solid var(--ds-color-border);
}
.plugins-header h2 {
  margin: 0;
  font-size: 1rem;
  font-weight: 600;
  color: var(--ds-color-text);
}
.plugins-group {
  padding: 9px 20px;
  background: var(--ds-color-surface-soft);
  color: var(--ds-color-text-2);
  font-size: 0.8125rem;
  font-weight: 600;
}
.plugins-count {
  font-size: 0.75rem;
  font-weight: 500;
  padding: 2px 8px;
  border-radius: var(--ds-radius-sm);
  background: var(--ds-color-surface-soft);
  color: var(--ds-color-text-2);
}
.plugins-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.plugin-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 20px;
  border-bottom: 1px solid var(--ds-color-border);
}
.plugin-row:nth-child(odd) {
  border-right: 1px solid var(--ds-color-border);
}
.plugin-row:nth-last-child(-n + 2) {
  border-bottom: 0;
}
.plugin-name {
  font-size: 0.875rem;
  font-weight: 500;
  color: var(--ds-color-text);
  min-width: 0;
}
.plugin-control {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}
.plugin-status {
  font-size: 0.75rem;
  color: var(--ds-color-text-3);
}
.plugin-status.is-enabled {
  color: var(--td-success-color, var(--ds-color-brand-text));
}
@container (max-width: 640px) {
  .plugins-header {
    padding: 14px 16px;
  }
  .plugins-list {
    grid-template-columns: minmax(0, 1fr);
  }
  .plugin-row {
    padding: 12px 16px;
    border-right: 0;
  }
  .plugin-row:nth-child(odd) {
    border-right: 0;
  }
  .plugin-row:nth-last-child(-n + 2) {
    border-bottom: 1px solid var(--ds-color-border);
  }
  .plugin-row:last-child {
    border-bottom: 0;
  }
}
</style>
