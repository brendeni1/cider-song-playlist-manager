<script setup lang="ts">
import { ref, computed, onMounted } from "vue";
import { PlaylistCache } from "../utils/cache";
import PluginConfig from "../plugin.config";
import {
  DEFAULT_BASE_URL,
  getApiSettings,
  saveApiSettings,
  normalizeBaseUrl,
  resolveBaseUrl,
  type ApiSettings,
} from "../utils/apiConfig";
import { describeApiError, requestToken, testConnection } from "../utils/ciderApi";

const props = defineProps<{ onClose?: () => void; standalone?: boolean }>();
const emits = defineEmits(["dialogClose", "close"]);

// Cider's embedded settings page passes no props
const isStandalone = computed(() => props.standalone === true && !!props.onClose);

// ── Caching ──────────────────────────────────────────────────────────────────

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

// ── Cider API ────────────────────────────────────────────────────────────────

type Tone = "ok" | "warn" | "error" | "idle";
interface Status {
  tone: Tone;
  text: string;
  detail?: string;
}

const api = ref<ApiSettings>(getApiSettings());
const status = ref<Status>(savedStatus());
const urlDraft = ref(api.value.baseUrl);
const urlError = ref("");
const tokenDraft = ref("");
const connecting = ref(false);
const testing = ref(false);
const confirmingDisconnect = ref(false);

const connected = computed(() => api.value.token.length > 0);
const tokenHint = computed(() => (api.value.token ? api.value.token.slice(-4) : ""));

function persist(patch: Partial<ApiSettings>) {
  saveApiSettings(patch);
  api.value = getApiSettings();
}

function scopeText(scopes: string[] | null): string {
  if (scopes === null) return "not checked yet";
  return scopes.length ? scopes.join(", ") : "none";
}

function savedStatus(): Status {
  const saved = getApiSettings();
  if (!saved.token) return { tone: "idle", text: "Not connected" };
  return {
    tone: "idle",
    text: saved.enabled ? "Token saved" : "Turned off",
    detail: `Permissions: ${scopeText(saved.scopes)}`,
  };
}

/** What a set of granted permissions means for the plugin. */
function scopeStatus(scopes: string[], text: string): Status {
  if (!scopes.includes("library")) {
    return {
      tone: "warn",
      text: "Connected, but Library access wasn't granted",
      detail: "Playlist edits need it, so the plugin keeps using the built-in method. Reconnect and leave Library ticked.",
    };
  }
  if (!scopes.includes("queue")) {
    return {
      tone: "ok",
      text,
      detail: "Queue access wasn't granted, so the now-playing button uses Cider's internals. Reconnect to add it.",
    };
  }
  return { tone: "ok", text, detail: `Permissions: ${scopes.join(", ")}` };
}

/** Asks Cider for a token. Cider shows an approval dialog and this waits for the answer. */
async function connect() {
  if (connecting.value) return;
  connecting.value = true;
  status.value = {
    tone: "idle",
    text: "Waiting for your approval in Cider…",
    detail: "Approve the request in the dialog Cider is showing. It times out after 2 minutes.",
  };
  try {
    const grant = await requestToken(resolveBaseUrl(api.value));
    persist({ token: grant.token, scopes: grant.scopes, enabled: true });
    confirmingDisconnect.value = false;
    status.value = scopeStatus(grant.scopes, "Connected");
  } catch (error) {
    status.value = { tone: "error", text: describeApiError(error) };
  } finally {
    connecting.value = false;
  }
}

/** Checks the address and token, and works out which permissions the token has. */
async function test() {
  if (testing.value || !api.value.token) return;
  testing.value = true;
  const base = resolveBaseUrl(api.value);
  try {
    const report = await testConnection(base, api.value.token);

    if (!report.reachable) {
      status.value = {
        tone: "error",
        text: report.error ? describeApiError(report.error) : `Couldn't reach Cider at ${base}.`,
      };
    } else if (report.error) {
      status.value = { tone: "error", text: describeApiError(report.error) };
    } else if (!report.tokenValid) {
      status.value = {
        tone: "error",
        text: "Cider rejected the saved token.",
        detail: "Reconnect, or paste a new token under Overrides.",
      };
    } else {
      const scopes = (["library", "queue"] as const).filter((scope) => report.scopes[scope]);
      persist({ scopes });
      const version = report.info?.version ? ` to Cider ${report.info.version}` : "";
      if (report.libraryError && scopes.includes("library")) {
        status.value = {
          tone: "warn",
          text: `Connected${version}, but Apple Music didn't answer`,
          detail: describeApiError(report.libraryError),
        };
      } else {
        status.value = scopeStatus(scopes, `Connected${version}`);
      }
    }
  } catch (error) {
    status.value = { tone: "error", text: describeApiError(error) };
  } finally {
    testing.value = false;
  }
}

function onToggleEnabled(event: Event) {
  persist({ enabled: (event.target as HTMLInputElement).checked });
  if (api.value.enabled) void test();
  else status.value = savedStatus();
}

function onToggleDirectReads(event: Event) {
  persist({ directReads: (event.target as HTMLInputElement).checked });
}

/** Forgets the token here. Cider keeps listing it until it is deleted in Cider's own settings. */
function disconnect() {
  if (!confirmingDisconnect.value) {
    confirmingDisconnect.value = true;
    return;
  }
  persist({ token: "", scopes: null });
  confirmingDisconnect.value = false;
  status.value = savedStatus();
}

function commitUrl() {
  const normalized = normalizeBaseUrl(urlDraft.value);
  if (normalized === null) {
    urlError.value = `Enter a full address, like ${DEFAULT_BASE_URL}`;
    return;
  }
  urlError.value = "";
  urlDraft.value = normalized;
  persist({ baseUrl: normalized });
  if (connected.value) void test();
}

function resetUrl() {
  urlDraft.value = "";
  urlError.value = "";
  persist({ baseUrl: "" });
  if (connected.value) void test();
}

/** A token pasted in by hand, e.g. one made under Cider's Settings → Connectivity → API Tokens. */
function saveToken() {
  const token = tokenDraft.value.trim();
  if (!token) return;
  persist({ token, scopes: null, enabled: true });
  tokenDraft.value = "";
  confirmingDisconnect.value = false;
  void test();
}

onMounted(() => {
  // Shows whether the saved token still works, and fills in what it can do
  if (api.value.token && api.value.enabled) void test();
});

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
      <h3>Cider API</h3>
      <div class="group">
        <div class="row">
          <span>
            <span class="status" role="status" aria-live="polite"><i class="dot" :class="status.tone"></i>{{ status.text }}</span>
            <small v-if="status.detail">{{ status.detail }}</small>
            <small v-else-if="!connected">Connect once for faster, safer playlist edits that Cider snapshots so they can be undone. Until then the plugin uses Cider's built-in method.</small>
          </span>
          <span class="controls">
            <button class="btn primary" :disabled="connecting" @click="connect">
              {{ connecting ? "Waiting…" : connected ? "Reconnect" : "Connect to Cider" }}
            </button>
            <button v-if="connected" class="btn" :disabled="testing || connecting" @click="test">
              {{ testing ? "Testing…" : "Test" }}
            </button>
          </span>
        </div>
        <label v-if="connected" class="row">
          <span>Use the Cider API<small>Turn off to always use the built-in method. It is also used automatically whenever the API can't be reached.</small></span>
          <input type="checkbox" class="switch" :checked="api.enabled" @change="onToggleEnabled" />
        </label>
        <label v-if="connected && api.enabled" class="row">
          <span>Fast reads<small>Reads playlists straight from Apple Music, falling back to the API if that fails. Edits always go through the API.</small></span>
          <input type="checkbox" class="switch" :checked="api.directReads" @change="onToggleDirectReads" />
        </label>
        <div v-if="connected" class="row">
          <span>Disconnect<small>Forgets the token here. Cider keeps listing it under Settings → Connectivity until you delete it there.</small></span>
          <button class="btn danger" @click="disconnect" @blur="confirmingDisconnect = false">
            {{ confirmingDisconnect ? "Confirm" : "Disconnect" }}
          </button>
        </div>
      </div>

      <h3>Overrides</h3>
      <div class="group">
        <div class="row stack">
          <span>Server address<small>Where Cider's API listens. Leave empty for {{ DEFAULT_BASE_URL }}.</small></span>
          <span class="field">
            <input
              type="text"
              v-model="urlDraft"
              :placeholder="DEFAULT_BASE_URL"
              spellcheck="false"
              autocomplete="off"
              aria-label="Server address"
              @change="commitUrl"
              @keydown.enter="commitUrl"
            />
            <button v-if="api.baseUrl" class="btn small" @click="resetUrl">Reset</button>
          </span>
          <small v-if="urlError" class="error">{{ urlError }}</small>
        </div>
        <div class="row stack">
          <span>API token<small>Paste a token made under Cider's Settings → Connectivity → API Tokens (tick Library, and Queue for the now-playing button). It replaces the connected token.<template v-if="connected"> Current token ends in {{ tokenHint }}.</template></small></span>
          <span class="field">
            <input
              type="password"
              v-model="tokenDraft"
              placeholder="Paste a token"
              spellcheck="false"
              autocomplete="off"
              aria-label="API token"
              @keydown.enter="saveToken"
            />
            <button class="btn small" :disabled="!tokenDraft.trim()" @click="saveToken">Save</button>
          </span>
        </div>
      </div>

      <h3>Caching</h3>
      <div class="group">
        <label class="row">
          <span>Cache playlist contents<small>Opens the playlist manager faster by reusing recent results.</small></span>
          <input type="checkbox" class="switch" v-model="settings.enabled" @change="save" />
        </label>
        <label class="row" v-if="settings.enabled">
          <span>Prepare in the background<small>Shortly after Cider starts, quietly reads your playlists so the first open is quick. Needs the Cider API connection, and pauses while the playlist manager is open.</small></span>
          <input type="checkbox" class="switch" v-model="settings.warmOnStartup" @change="save" />
        </label>
        <div class="row" v-if="settings.enabled">
          <span>Keep results for<small>Playlists Apple reports as unchanged are reused for up to a week regardless. This time applies when no change date is available. Use Refresh in the playlist manager to force a full recheck.</small></span>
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
  grid-template-rows: auto minmax(0, 1fr) auto;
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
.row.stack { flex-direction: column; align-items: stretch; gap: 8px; }
small { display: block; margin-top: 3px; font-size: 12px; line-height: 1.4; opacity: 0.6; }
small.error { margin-top: 0; color: #ff453a; opacity: 1; }
b { font-weight: 500; opacity: 0.75; white-space: nowrap; }
.status { display: flex; align-items: center; gap: 8px; font-weight: 500; }
.dot { flex-shrink: 0; width: 8px; height: 8px; border-radius: 50%; background: color-mix(in srgb, currentColor 40%, transparent); }
.dot.ok { background: #30d158; }
.dot.warn { background: #ffd60a; }
.dot.error { background: #ff453a; }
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
.field { display: flex; align-items: center; gap: 8px; }
.field input { flex: 1; min-width: 0; }
select, input[type="number"], input[type="text"], input[type="password"] { background: var(--fill); color: inherit; border: 1px solid var(--line); border-radius: 12px; padding: 7px 10px; font-size: 13px; }
input[type="number"] { width: 80px; }
option { color: #000; background: #fff; }
.btn { flex-shrink: 0; padding: 8px 22px; border-radius: 999px; border: 1px solid var(--line); background: var(--fill); color: inherit; font-size: 14px; font-weight: 500; cursor: pointer; }
.btn:hover:not(:disabled) { filter: brightness(1.15); }
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.btn.small { padding: 7px 16px; font-size: 13px; }
.btn.primary { background: var(--accent); color: #fff; font-weight: 600; }
.btn.danger { color: var(--accent); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.about { margin: 16px 0 0; font-size: 12px; opacity: 0.5; }
.footer { display: flex; justify-content: flex-end; padding: 14px 20px 16px; border-top: 1px solid var(--line); }
</style>
