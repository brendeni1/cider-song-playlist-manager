/**
 * Playlist content cache.
 *
 * Each entry remembers the `lastModifiedDate` Apple reported for the playlist
 * when it was read. On the next open, an entry is reused only while Apple's
 * date still matches, so edits made anywhere (phone, other devices) refresh
 * exactly the playlists that changed. The user's expiry setting is just the
 * fallback for entries with no remote date to compare, such as ones we patched
 * after our own edit.
 *
 * Everything lives in memory after the first read, so lookups never touch
 * localStorage; only writes do.
 */

export interface CachedPlaylist {
  id: string;
  name: string;
  tracks: string[]; // normalised, de-duplicated song IDs
  remoteModified?: string; // Apple's lastModifiedDate when this was read
  cachedAt: number; // epoch ms
  editedAt?: number; // when we last changed it, until Apple's new date is picked up
}

/** What callers hand in; the cache stamps `cachedAt` itself. */
export type FreshPlaylist = Omit<CachedPlaylist, 'cachedAt'>;

export interface CacheSettings {
  enabled: boolean;
  expirationMinutes: number;
  /** Fill the cache in the background shortly after Cider starts, so the first open is quick. */
  warmOnStartup: boolean;
}

const CACHE_KEY = 'playlist-manager-cache-v2';
const LEGACY_CACHE_KEY = 'playlist-manager-cache';
const SETTINGS_KEY = 'playlist-manager-settings';
const MODIFIED_PLAYLISTS_KEY = 'playlist-manager-modified';

// An entry whose remote date still matches is trusted this long, in case a
// playlist ever changes without its date moving
const VERIFIED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// How close Apple's modified date must be to our own edit to count as that edit
const OWN_EDIT_WINDOW_MS = 2 * 60 * 1000;

/** Strip the library prefix (i.) and normalise case, so every ID form compares equal. */
export function normalizeId(id: string): string {
  return id.replace(/^i\./, '').toLowerCase().trim();
}

/** Every ID a track can be matched by, so cached and live results agree. */
export function extractTrackIds(track: any): string[] {
  const p = track.attributes?.playParams;
  const ids = [track.id, p?.id, p?.catalogId, p?.reportingId, p?.globalId, track.attributes?.isrc];
  return [...new Set(ids.filter(Boolean).map(String))];
}

export class PlaylistCache {
  private static defaultSettings: CacheSettings = {
    enabled: true,
    expirationMinutes: 60,
    warmOnStartup: true,
  };

  private static settings: CacheSettings | null = null;
  private static entries: Map<string, CachedPlaylist> | null = null;
  private static sets = new Map<string, Set<string>>(); // lookup sets, built on demand
  private static modified: Set<string> | null = null;

  // ── Settings ───────────────────────────────────────────────────────────────

  static getSettings(): CacheSettings {
    if (!this.settings) {
      let stored: Partial<CacheSettings> = {};
      try {
        const raw = localStorage.getItem(SETTINGS_KEY);
        if (raw) stored = JSON.parse(raw);
      } catch (error) {
        console.error('Error reading cache settings:', error);
      }
      this.settings = { ...this.defaultSettings, ...stored };
    }
    return { ...this.settings };
  }

  static saveSettings(settings: Partial<CacheSettings>): void {
    try {
      this.settings = { ...this.getSettings(), ...settings };
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings));
    } catch (error) {
      console.error('Error saving cache settings:', error);
    }
  }

  // ── Lookups ────────────────────────────────────────────────────────────────

  /**
   * The song IDs of a playlist, if the cached copy can still be trusted.
   * `remoteModified` is the date Apple reports for the playlist right now.
   * Returns null when the playlist has to be fetched again.
   */
  static lookup(playlistId: string, remoteModified?: string): Set<string> | null {
    const settings = this.getSettings();
    if (!settings.enabled) return null;
    if (this.getModifiedSet().has(playlistId)) return null; // edited since it was cached

    const entry = this.load().get(playlistId);
    if (!entry) return null;

    // The first look after our own edit: if Apple's date is from that edit, the
    // patched copy matches it. A later date means it was changed somewhere else.
    if (entry.editedAt && remoteModified) {
      const sinceEdit = Date.parse(remoteModified) - entry.editedAt;
      if (sinceEdit > OWN_EDIT_WINDOW_MS) return null;
      if (sinceEdit >= -OWN_EDIT_WINDOW_MS) {
        entry.remoteModified = remoteModified;
        delete entry.editedAt;
        this.persist();
      }
    }
    if (!this.isFresh(entry, settings, remoteModified)) return null;

    let set = this.sets.get(playlistId);
    if (!set) {
      set = new Set(entry.tracks);
      this.sets.set(playlistId, set);
    }
    return set;
  }

  private static isFresh(
    entry: CachedPlaylist,
    settings: CacheSettings,
    remoteModified?: string
  ): boolean {
    const age = Date.now() - entry.cachedAt;
    if (entry.remoteModified && remoteModified) {
      return entry.remoteModified === remoteModified && age <= VERIFIED_MAX_AGE_MS;
    }
    return age <= settings.expirationMinutes * 60000;
  }

  // ── Writes ─────────────────────────────────────────────────────────────────

  /** Store freshly fetched playlists. */
  static updatePlaylists(playlists: FreshPlaylist[]): void {
    if (!this.getSettings().enabled) return;

    const entries = this.load();
    const now = Date.now();
    for (const playlist of playlists) {
      entries.set(playlist.id, {
        ...playlist,
        tracks: [...new Set(playlist.tracks.map(normalizeId))],
        cachedAt: now,
      });
      this.sets.delete(playlist.id);
    }

    // A full fresh read settles any doubt about these playlists
    const modified = this.getModifiedSet();
    let unmarked = false;
    for (const playlist of playlists) {
      if (modified.delete(playlist.id)) unmarked = true;
    }
    if (unmarked) this.saveModified();

    this.persist();
  }

  /**
   * Reflect our own add/remove in the cache, so the next open doesn't have to
   * refetch the playlist. Apple's modified date moves on after an edit, so the
   * stored one is dropped and the edit time kept, for `lookup` to match the new
   * date against.
   */
  static applyLocalChanges(
    changes: { id: string; add?: string[]; remove?: string[] }[]
  ): void {
    if (!this.getSettings().enabled) return;

    const entries = this.load();
    const now = Date.now();
    let touched = false;
    for (const change of changes) {
      const entry = entries.get(change.id);
      if (!entry) continue;
      const tracks = new Set(entry.tracks);
      change.add?.forEach((id) => tracks.add(normalizeId(id)));
      change.remove?.forEach((id) => tracks.delete(normalizeId(id)));
      entry.tracks = [...tracks];
      delete entry.remoteModified;
      entry.cachedAt = now; // the entry was current when the modal opened, and now includes our edit
      entry.editedAt = now;
      this.sets.delete(change.id);
      touched = true;
    }
    if (touched) this.persist();
  }

  static clearCache(): void {
    this.entries = new Map();
    this.sets.clear();
    this.modified = new Set();
    try {
      localStorage.removeItem(CACHE_KEY);
      localStorage.removeItem(LEGACY_CACHE_KEY);
      localStorage.removeItem(MODIFIED_PLAYLISTS_KEY);
    } catch (error) {
      console.error('Error clearing cache:', error);
    }
  }

  // ── Modified-playlist tracking (needs a refetch whatever the cache says) ───

  static markPlaylistsModified(playlistIds: string[]): void {
    const modified = this.getModifiedSet();
    playlistIds.forEach((id) => modified.add(id));
    this.saveModified();
  }

  static getModifiedPlaylists(): string[] {
    return [...this.getModifiedSet()];
  }

  static clearModifiedPlaylists(): void {
    this.getModifiedSet().clear();
    this.saveModified();
  }

  // ── Stats ──────────────────────────────────────────────────────────────────

  static getStats(): {
    totalPlaylists: number;
    expiredPlaylists: number;
    modifiedPlaylists: number;
    cacheSize: string;
    oldestCache: Date | null;
  } {
    const entries = [...this.load().values()];
    const now = Date.now();
    const ttl = this.getSettings().expirationMinutes * 60000;

    // "Expired" means it can't be reused without checking it again
    const expired = entries.filter(
      (e) => now - e.cachedAt > (e.remoteModified ? VERIFIED_MAX_AGE_MS : ttl)
    ).length;

    const oldest = entries.length
      ? new Date(entries.reduce((min, e) => Math.min(min, e.cachedAt), Infinity))
      : null;

    let sizeKB = 0;
    try {
      sizeKB = Math.round((localStorage.getItem(CACHE_KEY)?.length ?? 0) / 1024);
    } catch {
      // size is only informational
    }

    return {
      totalPlaylists: entries.length,
      expiredPlaylists: expired,
      modifiedPlaylists: this.getModifiedSet().size,
      cacheSize: `${sizeKB} KB`,
      oldestCache: oldest,
    };
  }

  // ── Storage ────────────────────────────────────────────────────────────────

  private static load(): Map<string, CachedPlaylist> {
    if (this.entries) return this.entries;
    const map = new Map<string, CachedPlaylist>();
    try {
      // The old format stored up to six raw IDs per track and is no longer read
      localStorage.removeItem(LEGACY_CACHE_KEY);
      const raw = localStorage.getItem(CACHE_KEY);
      if (raw) {
        for (const entry of JSON.parse(raw) as CachedPlaylist[]) {
          if (entry && typeof entry.id === 'string' && Array.isArray(entry.tracks)) {
            map.set(entry.id, entry);
          }
        }
      }
    } catch (error) {
      console.error('Error reading cache:', error);
    }
    this.entries = map;
    return map;
  }

  /** Write the cache out. If storage is full, the oldest entries make room. */
  private static persist(): void {
    const entries = this.load();
    for (;;) {
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify([...entries.values()]));
        return;
      } catch (error) {
        if (entries.size === 0) {
          console.error('Error saving cache:', error);
          return;
        }
        const oldest = [...entries.values()]
          .sort((a, b) => a.cachedAt - b.cachedAt)
          .slice(0, Math.max(1, Math.ceil(entries.size / 4)));
        for (const entry of oldest) {
          entries.delete(entry.id);
          this.sets.delete(entry.id);
        }
        console.warn(`[PlaylistManager] Cache storage is full, dropped ${oldest.length} oldest playlists`);
      }
    }
  }

  private static getModifiedSet(): Set<string> {
    if (!this.modified) {
      try {
        const raw = localStorage.getItem(MODIFIED_PLAYLISTS_KEY);
        this.modified = new Set<string>(raw ? JSON.parse(raw) : []);
      } catch (error) {
        console.error('Error reading modified playlists:', error);
        this.modified = new Set();
      }
    }
    return this.modified;
  }

  private static saveModified(): void {
    const modified = this.getModifiedSet();
    try {
      if (modified.size > 0) {
        localStorage.setItem(MODIFIED_PLAYLISTS_KEY, JSON.stringify([...modified]));
      } else {
        localStorage.removeItem(MODIFIED_PLAYLISTS_KEY);
      }
    } catch (error) {
      console.error('Error saving modified playlists:', error);
    }
  }
}
