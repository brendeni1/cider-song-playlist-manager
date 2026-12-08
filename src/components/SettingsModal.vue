<script setup lang="ts">
import { ref, computed } from "vue";
import { PlaylistCache } from "../utils/cache";
import PluginConfig from "../plugin.config";

const props = defineProps<{ onClose?: () => void; standalone?: boolean }>();
const emits = defineEmits(["dialogClose", "close"]);

// Cider's embedded settings page passes no props
const isStandalone = computed(() => props.standalone === true && !!props.onClose);

const presets = [1, 5, 15, 30, 60];
const settings = ref({ ...PlaylistCache.getSettings() });
const stats = ref(PlaylistCache.getStats());
const preset = ref(presets.includes(settings.value.expirationMinutes) ? settings.value.expirationMinutes : -1);
const confirmingClear = ref(false);

// Changes apply immediately
function save() {
  PlaylistCache.saveSettings(settings.value);
  stats.value = PlaylistCache.getStats();
}

function onPreset() {
  if (preset.value === -1) return;
  settings.value.expirationMinutes = preset.value;
  save();
}

function onCustom(event: Event) {
  const input = event.target as HTMLInputElement;
  const minutes = Math.min(1440, Math.max(1, Math.round(Number(input.value)) || 1));
  input.value = String(minutes);
  settings.value.expirationMinutes = minutes;
  save();
}

function clearCache() {
  if (!confirmingClear.value) {
    confirmingClear.value = true;
    return;
  }
  PlaylistCache.clearCache();
  confirmingClear.value = false;
  stats.value = PlaylistCache.getStats();
}

function age(date: Date | null): string {
  if (!date) return "Nothing cached";
  const m = Math.floor((Date.now() - date.getTime()) / 60000);
  if (m < 1) return "Just now";
  if (m < 60) return `${m} min ago`;
  if (m < 1440) return `${Math.floor(m / 60)} hr ago`;
  return `${Math.floor(m / 1440)} d ago`;
}

function closeModal() {
  props.onClose?.();
  emits("dialogClose");
  emits("close");
}
</script>

<template>
  <div class="settings-modal" :class="isStandalone ? 'modal-content plugin-base standalone' : 'embedded'">
    <cider-modal-title-bar v-if="isStandalone" title="Playlist Manager Settings" :back-btn="false" @close-pressed="closeModal" />
    <h2 v-else>Playlist Manager</h2>

    <div class="body">
      <h3>Caching</h3>
      <div class="group">
        <label class="row">
          <span>Cache playlist contents<small>Opens the playlist manager faster by reusing recent results.</small></span>
          <input type="checkbox" class="switch" v-model="settings.enabled" @change="save" />
        </label>
        <div class="row" v-if="settings.enabled">
          <span>Keep results for<small>Playlists Apple reports as unchanged are reused for up to a week regardless. This time applies when no change date is available, such as right after you edit a playlist here. Use Refresh in the playlist manager to force a full recheck.</small></span>
          <span class="controls">
            <select v-model.number="preset" @change="onPreset" aria-label="Cache duration">
              <option v-for="p in presets" :key="p" :value="p">{{ p === 60 ? "1 hour" : p === 1 ? "1 minute" : `${p} minutes` }}</option>
              <option :value="-1">Custom</option>
            </select>
            <span v-if="preset === -1">
              <input type="number" min="1" max="1440" :value="settings.expirationMinutes" @change="onCustom" aria-label="Minutes" /> min
            </span>
          </span>
        </div>
      </div>

      <template v-if="settings.enabled">
        <h3>Stored data</h3>
        <div class="group">
          <div class="row"><span>Cached playlists</span><b>{{ stats.totalPlaylists }}</b></div>
          <div class="row"><span>Expired</span><b>{{ stats.expiredPlaylists }}</b></div>
          <div class="row"><span>Waiting to refresh after your edits</span><b>{{ stats.modifiedPlaylists }}</b></div>
          <div class="row"><span>Approximate size</span><b>{{ stats.cacheSize }}</b></div>
          <div class="row"><span>Oldest result</span><b>{{ age(stats.oldestCache) }}</b></div>
          <div class="row">
            <span>Clear cache<small>The next open checks every playlist again.</small></span>
            <button class="btn danger" @click="clearCache" @blur="confirmingClear = false">
              {{ confirmingClear ? "Confirm clear" : "Clear" }}
            </button>
          </div>
        </div>
      </template>

      <p class="about">Version {{ PluginConfig.version }} by {{ PluginConfig.author }}</p>
    </div>

    <div class="footer" v-if="isStandalone">
      <button class="btn primary" @click="closeModal">Done</button>
    </div>
  </div>
</template>

<style scoped>
.settings-modal {
  --accent: var(--keyColor, #ff0033);
  --line: color-mix(in srgb, currentColor 10%, transparent);
  --fill: color-mix(in srgb, currentColor 6%, transparent);
}
.standalone {
  width: 450px;
  height: 600px;
  display: grid;
  grid-template-rows: auto 1fr auto;
  overflow: hidden;
  border-radius: 24px;
  border: 1px solid var(--line);
  background: rgb(20 20 24 / 65%) !important;
  backdrop-filter: blur(48px) saturate(220%);
  box-shadow: 0 32px 80px rgb(0 0 0 / 50%);
}
:global(body.body--light .settings-modal.standalone) { background: rgb(255 255 255 / 70%) !important; }
.embedded { width: 100%; max-width: 800px; margin: 0 auto; }
h2 { font-size: 24px; font-weight: 700; margin: 16px 0 0; }
h3 { font-size: 15px; font-weight: 600; margin: 20px 0 8px; }
.body { overflow-y: auto; padding: 0 20px 20px; }
.embedded .body { padding: 0 0 20px; }
.group { background: var(--fill); border: 1px solid var(--line); border-radius: 12px; }
.row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 14px; font-size: 14px; }
.row + .row { border-top: 1px solid var(--line); }
small { display: block; margin-top: 3px; font-size: 12px; line-height: 1.4; opacity: 0.6; }
b { font-weight: 500; opacity: 0.75; white-space: nowrap; }
.switch {
  appearance: none;
  flex-shrink: 0;
  width: 42px;
  height: 24px;
  border-radius: 999px;
  background: color-mix(in srgb, currentColor 22%, transparent);
  position: relative;
  cursor: pointer;
  transition: background 0.2s;
}
.switch::after {
  content: "";
  position: absolute;
  top: 3px;
  left: 3px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: #fff;
  transition: transform 0.2s;
}
.switch:checked { background: var(--accent); }
.switch:checked::after { transform: translateX(18px); }
.controls { display: flex; flex-direction: column; align-items: flex-end; gap: 8px; flex-shrink: 0; }
select, input[type="number"] { background: var(--fill); color: inherit; border: 1px solid var(--line); border-radius: 12px; padding: 7px 10px; font-size: 13px; }
input[type="number"] { width: 80px; }
option { color: #000; background: #fff; }
.btn { flex-shrink: 0; padding: 8px 22px; border-radius: 999px; border: 1px solid var(--line); background: var(--fill); color: inherit; font-size: 14px; font-weight: 500; cursor: pointer; }
.btn:hover { filter: brightness(1.15); }
.btn.primary { background: var(--accent); color: #fff; font-weight: 600; }
.btn.danger { color: var(--accent); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.about { margin: 16px 0 0; font-size: 12px; opacity: 0.5; }
.footer { display: flex; justify-content: flex-end; padding: 14px 20px 16px; border-top: 1px solid var(--line); }
</style>
