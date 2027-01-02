import { computed, createApp, ref, watchEffect } from 'vue';
import { festivalDay, festivals, parseChoice, type SkinChoice } from './calendar';

const key = 'gxsc.festival.v1';
export const choice = ref<SkinChoice>('auto');
const today = ref(festivalDay(Date.now()));
export const isChristmas = computed(() => today.value.active === 'winter');
export const activeSkin = computed(() => choice.value === 'off' ? null :
  choice.value === 'auto' ? today.value.active : choice.value);
export const skinEdition = computed(() => activeSkin.value
  ? today.value.year + ' ' + festivals[activeSkin.value].label + '限定' : '');
export const skinTitle = computed(() => activeSkin.value ? festivals[activeSkin.value].title + ' · ' + skinEdition.value : '');

export function selectSkin(value: SkinChoice) {
  choice.value = value;
  try { localStorage.setItem(key, value); } catch { /* Session-only preference. */ }
}

export function startSkins() {
  let timer: number;
  function refresh() {
    clearTimeout(timer);
    const now = Date.now();
    today.value = festivalDay(now);
    timer = window.setTimeout(refresh, today.value.next - now + 10);
  }
  function sync(event: StorageEvent) {
    if (event.key === key || event.key === null) choice.value = parseChoice(event.newValue);
  }
  try { choice.value = parseChoice(localStorage.getItem(key)); } catch { /* Default to auto. */ }
  refresh();
  window.addEventListener('storage', sync);
  document.addEventListener('visibilitychange', refresh);
  const stop = watchEffect(() => {
    const root = document.documentElement;
    if (activeSkin.value) root.dataset.gxscFestival = activeSkin.value;
    else delete root.dataset.gxscFestival;
  });
  return () => {
    stop();
    clearTimeout(timer);
    window.removeEventListener('storage', sync);
    document.removeEventListener('visibilitychange', refresh);
    delete document.documentElement.dataset.gxscFestival;
  };
}

let open = false;
export async function openSkins() {
  if (open) return;
  open = true;
  try {
    const { default: Dialog } = await import('./FestivalDialog.vue');
    const host = document.createElement('div');
    const app = createApp(Dialog, { onClose() { app.unmount(); host.remove(); open = false; } });
    app.mount(document.body.appendChild(host));
  } catch (err) {
    open = false;
    throw err;
  }
}
