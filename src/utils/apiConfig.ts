/**
 * Connection settings for Cider's local HTTP API (v2).
 *
 * The token is requested once from the settings page (POST /api/v2/auth/request),
 * or pasted in by hand, and is stored here. Nothing else in the plugin reads
 * localStorage for these values, so the rest of the code can just call
 * `getApiSettings()`.
 */

export const DEFAULT_BASE_URL = 'http://127.0.0.1:10767';

/** Shown in Cider's approval dialog. Must be 1-64 characters. */
export const APP_NAME = 'Song Playlist Manager';

/** Shown next to the name in the dialog. Cider falls back to a lock icon if it can't load it. */
export const APP_IMAGE =
  'https://raw.githubusercontent.com/brendeni1/cider-song-playlist-manager/main/images/icon.png';

/** Needed for every playlist read and edit. */
export const REQUIRED_SCOPES = ['library'];

/**
 * Lets the now-playing button read the current queue item. Without it the
 * button still works, through Cider's internals.
 */
export const OPTIONAL_SCOPES = ['queue'];

export const REQUESTED_SCOPES = [...REQUIRED_SCOPES, ...OPTIONAL_SCOPES];

export interface ApiSettings {
  /** Master switch. Off means the plugin always uses Cider's built-in methods. */
  enabled: boolean;
  /** Override for the server address. Empty means DEFAULT_BASE_URL. */
  baseUrl: string;
  token: string;
  /** Scopes the token is known to carry, or null when unknown (a token pasted by hand). */
  scopes: string[] | null;
  /** Read playlists straight from Apple Music (faster). Edits still go through the API. */
  directReads: boolean;
}

const STORAGE_KEY = 'playlist-manager-api';

const defaults: ApiSettings = {
  enabled: true,
  baseUrl: '',
  token: '',
  scopes: null,
  directReads: true,
};

let cached: ApiSettings | null = null;

function sanitize(stored: Partial<ApiSettings>): ApiSettings {
  return {
    enabled: typeof stored.enabled === 'boolean' ? stored.enabled : defaults.enabled,
    baseUrl: typeof stored.baseUrl === 'string' ? stored.baseUrl : defaults.baseUrl,
    token: typeof stored.token === 'string' ? stored.token : defaults.token,
    scopes: Array.isArray(stored.scopes) ? stored.scopes.map(String) : defaults.scopes,
    directReads: typeof stored.directReads === 'boolean' ? stored.directReads : defaults.directReads,
  };
}

export function getApiSettings(): ApiSettings {
  if (!cached) {
    let stored: Partial<ApiSettings> = {};
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) stored = JSON.parse(raw);
    } catch (error) {
      console.error('[PlaylistManager] Error reading API settings:', error);
    }
    cached = sanitize(stored);
  }
  return { ...cached, scopes: cached.scopes ? [...cached.scopes] : null };
}

export function saveApiSettings(patch: Partial<ApiSettings>): void {
  cached = sanitize({ ...getApiSettings(), ...patch });
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cached));
  } catch (error) {
    console.error('[PlaylistManager] Error saving API settings:', error);
  }
}

/** The address requests go to: the override if there is one, else the default. */
export function resolveBaseUrl(settings: ApiSettings = getApiSettings()): string {
  return settings.baseUrl || DEFAULT_BASE_URL;
}

/**
 * Cleans up a server address typed by the user.
 * Returns '' for "use the default", the cleaned address, or null if it isn't a usable address.
 */
export function normalizeBaseUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return '';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const path = url.pathname.replace(/\/+$/, '');
    const normalized = `${url.origin}${path}`;
    return normalized === DEFAULT_BASE_URL ? '' : normalized;
  } catch {
    return null;
  }
}

/** True if the token carries the scope, or if we can't tell (so the call itself decides). */
export function hasScope(settings: ApiSettings, scope: string): boolean {
  return settings.scopes === null || settings.scopes.includes(scope);
}

/** Whether the plugin should try the API at all. */
export function isApiConfigured(settings: ApiSettings = getApiSettings()): boolean {
  return settings.enabled && settings.token.length > 0;
}
