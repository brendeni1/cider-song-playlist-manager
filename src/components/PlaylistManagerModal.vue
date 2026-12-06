<script setup lang="ts">
import { ref, onMounted, computed } from "vue";
import { DialogAPI, v3, useMusicKit } from "@ciderapp/pluginkit";
import { PlaylistCache, type CachedPlaylist } from "../utils/cache";

interface PlaylistCheckState {
  id: string;
  name: string;
  isInPlaylist: boolean;
  originalState: boolean;
  lastModified?: Date;
  artworkUrl?: string;
  pulse?: boolean; // true briefly after a toggle, drives the click animation
}

const props = defineProps<{
  songId: string;
  songTitle: string;
  songArtist: string;
  songAlbum?: string;
  songArtwork?: string;
  onClose?: () => void;
}>();

const emits = defineEmits(["dialogClose", "dialogResolve"]);

const playlists = ref<PlaylistCheckState[]>([]);
const loading = ref(true);
const processing = ref(false);
const searchQuery = ref("");
const aborted = ref(false);
const cacheUsed = ref(false);
const closing = ref(false); // true while the exit animation plays
let musicKitInstance: MusicKit.MusicKitInstance | null = null;

// Captured from the first v3 GET call — reused for DELETE which v3 doesn't natively support
let capturedAuthHeaders: Record<string, string> = {};
let fetchInterceptorInstalled = false;

function getHeader(headers: HeadersInit | undefined, name: string): string {
  if (!headers) return '';
  // Headers instance (has .get method)
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name) ?? '';
  }
  // Array of [name, value] pairs
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === name.toLowerCase());
    return found ? found[1] : '';
  }
  // Plain object
  const obj = headers as Record<string, string>;
  return obj[name] ?? obj[name.toLowerCase()] ?? '';
}

function buildAuthHeaders(): Record<string, string> | null {
  const mk = musicKitInstance as any;
  if (mk) {
    const developerToken = mk.developerToken || mk._developerToken || mk.authorizationStatus?.developerToken;
    const userToken = mk.musicUserToken || mk._musicUserToken || mk.userToken || mk._userToken;
    if (developerToken && userToken) {
      return { Authorization: `Bearer ${developerToken}`, 'Music-User-Token': userToken };
    }
  }
  const globalMk = (window as any).MusicKit?.getInstance?.() as any;
  if (globalMk) {
    const dt = globalMk.developerToken || globalMk._developerToken;
    const ut = globalMk.musicUserToken || globalMk._musicUserToken || globalMk.userToken || globalMk._userToken;
    if (dt && ut) {
      return { Authorization: `Bearer ${dt}`, 'Music-User-Token': ut };
    }
  }
  return null;
}

function installFetchInterceptor() {
  if (fetchInterceptorInstalled) return;
  fetchInterceptorInstalled = true;
  const origFetch = window.fetch.bind(window);
  window.fetch = function(...args: Parameters<typeof fetch>) {
    const url = typeof args[0] === 'string' ? args[0] : (args[0] as Request)?.url ?? '';
    if (url.includes('amp-api.music.apple.com')) {
      const headers = args[1]?.headers;
      const auth = getHeader(headers, 'Authorization');
      if (auth && !capturedAuthHeaders['authorization']) {
        const allHeaders: Record<string, string> = {};
        if (typeof (headers as Headers).get === 'function') {
          (headers as Headers).forEach((value, key) => { allHeaders[key] = value; });
        } else if (Array.isArray(headers)) {
          headers.forEach(([k, v]: [string, string]) => { allHeaders[k] = v; });
        } else if (headers) {
          Object.assign(allHeaders, headers);
        }
        capturedAuthHeaders = { ...allHeaders };
      }
    }
    return origFetch(...args);
  };
}

const filteredPlaylists = computed(() => {
  let filtered = playlists.value;
  
  if (searchQuery.value) {
    const query = searchQuery.value.toLowerCase();
    filtered = playlists.value.filter((p) => p.name.toLowerCase().includes(query));
  }
  
  // Sort: playlists with the song first, then by last modified date
  return [...filtered].sort((a, b) => {
    // First, sort by whether the song is in the playlist
    if (a.isInPlaylist && !b.isInPlaylist) return -1;
    if (!a.isInPlaylist && b.isInPlaylist) return 1;
    
    // If both have the song or both don't, sort by last modified date
    const dateA = a.lastModified?.getTime() || 0;
    const dateB = b.lastModified?.getTime() || 0;
    return dateB - dateA;
  });
});

const hasChanges = computed(() => {
  return playlists.value.some((p) => p.isInPlaylist !== p.originalState);
});

const changesCount = computed(() => {
  return playlists.value.filter((p) => p.isInPlaylist !== p.originalState)
    .length;
});

// ── Artwork palette extraction ───────────────────────────────────────────────
// Pulls two colours from the artwork, the way Cider's own pages do:
//   tint   – the dominant hue by area, used for the glass background
//   accent – the most vivid hue, used for checkboxes / primary button / glows
// Both are picked from a hue histogram (instead of averaging every pixel, which
// blends everything into mud). Greyscale artwork gets a neutral grey/white
// palette, like Cider's grey Play button on black & white covers.
interface ArtworkPalette {
  tint: string;
  accent: string;
  onAccent: string; // readable text colour on top of the accent
}

const HUE_BINS = 24;

interface HueBin { w: number; x: number; y: number; s: number; l: number }

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return [h, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r1 = 0, g1 = 0, b1 = 0;
  if (hp < 1) { r1 = c; g1 = x; }
  else if (hp < 2) { r1 = x; g1 = c; }
  else if (hp < 3) { g1 = c; b1 = x; }
  else if (hp < 4) { g1 = x; b1 = c; }
  else if (hp < 5) { r1 = x; b1 = c; }
  else { r1 = c; b1 = x; }
  const m = l - c / 2;
  return [
    Math.round((r1 + m) * 255),
    Math.round((g1 + m) * 255),
    Math.round((b1 + m) * 255),
  ];
}

function newBins(): HueBin[] {
  return Array.from({ length: HUE_BINS }, () => ({ w: 0, x: 0, y: 0, s: 0, l: 0 }));
}

function addToBin(bins: HueBin[], h: number, s: number, l: number, w: number) {
  if (w <= 0) return;
  const bin = bins[Math.floor(h / (360 / HUE_BINS)) % HUE_BINS];
  const rad = (h * Math.PI) / 180;
  bin.w += w;
  bin.x += Math.cos(rad) * w;
  bin.y += Math.sin(rad) * w;
  bin.s += s * w;
  bin.l += l * w;
}

/** Winning hue bin (neighbours count too, so a hue split across a bin edge still wins). */
function dominantHue(bins: HueBin[]): { h: number; s: number; l: number } | null {
  let best = -1;
  let bestScore = 0;
  for (let i = 0; i < HUE_BINS; i++) {
    const score =
      bins[i].w +
      0.5 * (bins[(i + HUE_BINS - 1) % HUE_BINS].w + bins[(i + 1) % HUE_BINS].w);
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  if (best < 0 || bins[best].w <= 0) return null;
  const b = bins[best];
  return {
    h: ((Math.atan2(b.y, b.x) * 180) / Math.PI + 360) % 360,
    s: b.s / b.w,
    l: b.l / b.w,
  };
}

function relativeLuminance(r: number, g: number, b: number): number {
  const chan = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
}

function toRgbString(rgb: [number, number, number]): string {
  return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
}

function buildPalette(
  tint: [number, number, number],
  accent: [number, number, number]
): ArtworkPalette {
  const light = relativeLuminance(...accent) > 0.35;
  return {
    tint: toRgbString(tint),
    accent: toRgbString(accent),
    onAccent: light ? "rgb(24, 24, 28)" : "rgb(255, 255, 255)",
  };
}

function extractPalette(url: string): Promise<ArtworkPalette | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const size = 48; // sample small for speed
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
        ctx.drawImage(img, 0, 0, size, size);
        const data = ctx.getImageData(0, 0, size, size).data;

        const areaBins = newBins();
        const vividBins = newBins();
        let counted = 0;
        let areaTotal = 0;

        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 128) continue;
          counted++;
          const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
          if (l < 0.04 || l > 0.96) continue;

          // Area weight: how much of the artwork is this hue (ignores washed-out
          // and near-black pixels, where JPEG noise fakes saturation)
          const wa = s >= 0.12 && l > 0.08 ? s * (1 - Math.abs(l - 0.45)) : 0;
          // Vivid weight: strongly favours punchy mid-tone pixels
          const wv =
            s >= 0.3 && l > 0.15 && l < 0.9
              ? s * s * Math.max(0, 1 - Math.abs(l - 0.55) * 1.5)
              : 0;

          areaTotal += wa;
          addToBin(areaBins, h, s, l, wa);
          addToBin(vividBins, h, s, l, wv);
        }

        const dom = dominantHue(areaBins);
        const neutral = counted === 0 || !dom || areaTotal / counted < 0.05;

        if (neutral) {
          // Greyscale artwork — neutral glass with a light grey accent
          resolve(buildPalette(hslToRgb(0, 0, 0.28), [236, 236, 240]));
          return;
        }

        const vivid = dominantHue(vividBins) ?? dom!;
        const tint = hslToRgb(dom!.h, clamp(dom!.s * 0.85, 0.22, 0.65), 0.3);
        const accent = hslToRgb(
          vivid.h,
          clamp(vivid.s, 0.6, 0.95),
          clamp(vivid.l, 0.58, 0.68)
        );
        resolve(buildPalette(tint, accent));
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

const palette = ref<ArtworkPalette | null>(null);

// Until the palette arrives the CSS falls back to Cider's own --keyColor
const paletteStyle = computed(() =>
  palette.value
    ? {
        "--pm-tint": palette.value.tint,
        "--pm-accent": palette.value.accent,
        "--pm-on-accent": palette.value.onAccent,
      }
    : {}
);

async function applyPalette() {
  if (!props.songArtwork) return;
  const result = await extractPalette(props.songArtwork);
  if (result && !closing.value) palette.value = result;
}
// ─────────────────────────────────────────────────────────────────────────────

onMounted(async () => {
  installFetchInterceptor();
  try {
    musicKitInstance = useMusicKit();
  } catch {
    musicKitInstance = (window as any).MusicKit?.getInstance?.() ?? null;
  }
  aborted.value = false;
  // Kick off colour extraction in parallel — doesn't block playlist loading
  applyPalette();
  await loadPlaylists();
});

/**
 * Try to find the library ID for a catalog song.
 * Uses filter[id] bracket notation — passing a nested object produces
 * filter=[object Object] which the API rejects with 400.
 */
async function findLibraryId(catalogId: string): Promise<string | null> {
  try {
    const response = await v3<any>(`/v1/me/library/songs`, { 'filter[id]': catalogId, limit: 1 });
    const songs = Array.isArray(response.data) ? response.data : response.data?.data || [];
    if (songs.length > 0 && songs[0].id) return songs[0].id;
  } catch { /* not in library */ }
  return null;
}

/**
 * Fetch all pages of library playlists (handles libraries with 100+ playlists).
 */
async function fetchAllPlaylists(): Promise<any[]> {
  const all: any[] = [];
  let offset = 0;
  const limit = 100;

  while (true) {
    if (aborted.value) break;
    const response = await v3<any>(`/v1/me/library/playlists`, { limit, offset });
    const page = Array.isArray(response.data)
      ? response.data
      : response.data?.data || [];
    all.push(...page);
    if (page.length < limit) break;
    offset += limit;
  }

  return all;
}

/**
 * Run up to `concurrency` async tasks at a time.
 */
async function withConcurrency<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  let index = 0;
  async function worker() {
    while (index < items.length) {
      if (aborted.value) return;
      const item = items[index++];
      await fn(item);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, worker);
  await Promise.all(workers);
}

async function loadPlaylists() {
  try {
    loading.value = true;
    const settings = PlaylistCache.getSettings();
    
    let searchIds = [props.songId];
    if (!props.songId.startsWith('i.')) {
      const libraryId = await findLibraryId(props.songId);
      if (libraryId) searchIds.push(libraryId);
    }

    // Paginate through all playlists — handles libraries with 100+ playlists
    const userPlaylists = await fetchAllPlaylists();
    
    if (aborted.value) return;

    const editablePlaylists = userPlaylists.filter((playlist: any) =>
      playlist.attributes?.canEdit !== false && playlist.type === 'library-playlists'
    );

    // Sort by last modified date
    const sortedPlaylists = [...editablePlaylists].sort((a: any, b: any) => {
      const dateA = new Date(a.attributes?.lastModifiedDate || 0);
      const dateB = new Date(b.attributes?.lastModifiedDate || 0);
      return dateB.getTime() - dateA.getTime();
    });

    const modifiedPlaylistIds = PlaylistCache.getModifiedPlaylists();

    // Separate cache hits from playlists that need API fetches
    const playlistStates: PlaylistCheckState[] = [];
    const playlistsToFetch: any[] = [];
    let cacheHits = 0;
    
    for (const playlist of sortedPlaylists) {
      const playlistId = playlist.id;
      const playlistName = playlist.attributes?.name || "Untitled Playlist";
      
      const needsRefresh = modifiedPlaylistIds.includes(playlistId);
      let cachedResult = null;
      if (!needsRefresh) {
        for (const searchId of searchIds) {
          cachedResult = PlaylistCache.isSongInPlaylist(playlistId, searchId);
          if (cachedResult !== null) break;
        }
      }
      
      if (cachedResult !== null && settings.enabled) {
        cacheHits++;
        playlistStates.push({
          id: playlistId,
          name: playlistName,
          isInPlaylist: cachedResult,
          originalState: cachedResult,
          lastModified: new Date(playlist.attributes?.lastModifiedDate),
          artworkUrl: playlist.attributes?.artwork?.url
            ?.replace("{w}", "60")
            ?.replace("{h}", "60")
            ?.replace("{f}", "jpg")
            ?.replace(".{f}", ".jpg"),
        });
      } else {
        playlistsToFetch.push(playlist);
      }
    }

    cacheUsed.value = cacheHits > 0;

    if (playlistsToFetch.length > 0) {
      const playlistsToCache: CachedPlaylist[] = [];
      const fetchedStates: PlaylistCheckState[] = Array(playlistsToFetch.length);

      // Run up to 25 playlist checks concurrently — fast for large libraries
      // without overwhelming the Apple Music API
      await withConcurrency(playlistsToFetch, 25, async (playlist: any) => {
        if (aborted.value) return;
        const idx = playlistsToFetch.indexOf(playlist);
        const playlistId = playlist.id;
        const playlistName = playlist.attributes?.name || "Untitled Playlist";

        const result = await checkSongInPlaylistWithCache(playlistId, playlistName, searchIds);
        playlistsToCache.push(result.cached);

        fetchedStates[idx] = {
          id: playlistId,
          name: playlistName,
          isInPlaylist: result.found,
          originalState: result.found,
          lastModified: new Date(playlist.attributes?.lastModifiedDate),
          artworkUrl: playlist.attributes?.artwork?.url
            ?.replace("{w}", "60")
            ?.replace("{h}", "60")
            ?.replace("{f}", "jpg")
            ?.replace(".{f}", ".jpg"),
        };
      });

      playlistStates.push(...fetchedStates.filter(Boolean));

      if (playlistsToCache.length > 0 && settings.enabled) {
        PlaylistCache.updatePlaylists(playlistsToCache);
      }
    }

    if (modifiedPlaylistIds.length > 0) {
      PlaylistCache.clearModifiedPlaylists();
    }

    // Sort: playlists containing the song first, then by last modified date
    playlistStates.sort((a, b) => {
      if (a.isInPlaylist && !b.isInPlaylist) return -1;
      if (!a.isInPlaylist && b.isInPlaylist) return 1;
      const dateA = a.lastModified?.getTime() || 0;
      const dateB = b.lastModified?.getTime() || 0;
      return dateB - dateA;
    });

    playlists.value = playlistStates;
    
    if (!aborted.value) {
      const inCount = playlistStates.filter((p) => p.isInPlaylist).length;
      const src = cacheHits === playlistStates.length ? 'cache' : cacheHits > 0 ? `${cacheHits} cached` : 'live';
      console.log(`[PlaylistManager] "${props.songTitle}" — ${inCount}/${playlistStates.length} playlists [${src}]`);
    }
  } catch (error) {
    console.error("Error loading playlists:", error);
    DialogAPI.createAlert(
      "Error loading playlists. Please make sure you are signed in to Apple Music."
    );
  } finally {
    loading.value = false;
  }
}

function normalizeId(id: string): string {
  // Strip the library prefix (i.) and any trailing version/variant suffix
  // e.g. "i.abc123" -> "abc123", "1234567890" -> "1234567890"
  return id.replace(/^i\./, '').toLowerCase().trim();
}

function trackMatchesSearchIds(track: any, searchIds: string[]): boolean {
  // Collect every plausible ID from the track object
  const rawIds: string[] = [
    track.id,
    track.attributes?.playParams?.id,
    track.attributes?.playParams?.catalogId,
    track.attributes?.playParams?.reportingId,
    track.attributes?.playParams?.globalId,
    track.attributes?.isrc,
  ]
    .filter(Boolean)
    .map(String);

  const trackIds = rawIds.map(normalizeId).filter(Boolean);

  return searchIds.some(searchId => {
    if (!searchId) return false;
    const cleanSearch = normalizeId(searchId);

    // 1. Exact match (normalized)
    if (trackIds.some(tid => tid === cleanSearch)) return true;

    // 2. One contains the other (handles "1234567890" vs "i.1234567890" after stripping)
    if (trackIds.some(tid => tid.includes(cleanSearch) || cleanSearch.includes(tid))) return true;

    // 3. Raw (un-normalized) equality — last resort for unusual formats
    if (rawIds.some(tid => tid === searchId)) return true;

    return false;
  });
}

function extractTrackIds(track: any): string[] {
  const ids: string[] = [];
  const lib = String(track.id || track.attributes?.playParams?.id || "");
  const cat = String(track.attributes?.playParams?.catalogId || track.attributes?.playParams?.reportingId || "");
  if (lib) ids.push(lib);
  if (cat) ids.push(cat);
  return ids;
}

async function checkSongInPlaylistWithCache(
  playlistId: string,
  playlistName: string,
  searchIds: string[]
): Promise<{ found: boolean; cached: CachedPlaylist }> {
  try {
    let allIds: string[] = [];
    let offset = 0;
    const limit = 100;
    let found = false;

    // Paginate through tracks, but short-circuit as soon as we find the song
    while (true) {
      try {
        const response = await v3<any>(
          `/v1/me/library/playlists/${playlistId}/tracks`,
          { limit, offset }
        );

        const tracks = Array.isArray(response.data)
          ? response.data
          : response.data?.data || [];

        if (tracks.length === 0) break;

        for (const track of tracks) {
          const ids = extractTrackIds(track);
          allIds = allIds.concat(ids);
          if (!found && trackMatchesSearchIds(track, searchIds)) {
            found = true;
            // Don't break — keep collecting IDs for caching, but we know the answer
          }
        }

        if (tracks.length < limit) break;
        offset += limit;
      } catch {
        break;
      }
    }

    return {
      found,
      cached: {
        id: playlistId,
        name: playlistName,
        tracks: allIds,
        lastModified: new Date(),
        cachedAt: new Date(),
      },
    };
  } catch (error) {
    console.error(`Error checking playlist ${playlistId}:`, error);
    return {
      found: false,
      cached: {
        id: playlistId,
        name: playlistName,
        tracks: [],
        lastModified: new Date(),
        cachedAt: new Date(),
      },
    };
  }
}

function togglePlaylist(playlist: PlaylistCheckState) {
  playlist.isInPlaylist = !playlist.isInPlaylist;
  // Drives the pop / ripple animation on the row and checkbox
  playlist.pulse = true;
  setTimeout(() => {
    playlist.pulse = false;
  }, 450);
}

async function applyChanges() {
  if (!hasChanges.value) {
    closeModal();
    return;
  }

  processing.value = true;

  try {
    const changes = playlists.value.filter(
      (p) => p.isInPlaylist !== p.originalState
    );

    const adds = changes.filter((p) => p.isInPlaylist);
    const removes = changes.filter((p) => !p.isInPlaylist);

    // ── Resolve the canonical add-ID before any concurrent work ──────────────
    // If we let each concurrent addSongToPlaylist call its own findLibraryId,
    // they all race: the song isn't in the library yet, every call gets null,
    // every call uses type "songs", and Apple Music adds it to the library
    // once per playlist — causing duplicates.
    let resolvedAddId = String(props.songId);
    let resolvedAddType: string = "songs";

    if (adds.length > 0) {
      if (resolvedAddId.startsWith("i.")) {
        resolvedAddType = "library-songs";
      } else {
        const libraryId = await findLibraryId(resolvedAddId);
        if (libraryId) {
          resolvedAddId = libraryId;
          resolvedAddType = "library-songs";
          console.log(`[PlaylistManager] Song already in library as ${libraryId}, using library-songs type`);
        }
        // Song is not yet in the library. We MUST NOT add it concurrently as
        // type "songs" — each concurrent call would trigger its own library
        // import and create duplicate entries. Instead:
        //   1. Add to the first playlist sequentially (this imports it).
        //   2. Re-resolve the library ID now that it exists.
        //   3. Add to remaining playlists concurrently as "library-songs".
        else if (adds.length > 1) {
          console.log(`[PlaylistManager] Song not yet in library; adding to first playlist alone to avoid duplicate imports`);
          const [firstAdd, ...remainingAdds] = adds;
          await addSongToPlaylist(firstAdd.id, resolvedAddId, "songs");
          firstAdd.originalState = firstAdd.isInPlaylist;

          // Give Apple Music a moment to register the import, then re-resolve
          await new Promise(r => setTimeout(r, 600));
          const newLibraryId = await findLibraryId(resolvedAddId);
          if (newLibraryId) {
            resolvedAddId = newLibraryId;
            resolvedAddType = "library-songs";
            console.log(`[PlaylistManager] Song now in library as ${newLibraryId}, using library-songs for remaining adds`);
          } else {
            // Still not found — fall back to sequential catalog adds to be safe
            console.warn(`[PlaylistManager] Library ID still not found after initial add; adding remaining playlists sequentially`);
            for (const playlist of remainingAdds) {
              await addSongToPlaylist(playlist.id, resolvedAddId, "songs");
              playlist.originalState = playlist.isInPlaylist;
            }
            await Promise.all(removes.map(async (playlist) => {
              await removeSongFromPlaylist(playlist.id);
              playlist.originalState = playlist.isInPlaylist;
            }));
            PlaylistCache.markPlaylistsModified(changes.map((p) => p.id));
            closeModal();
            return;
          }

          // Run remaining adds concurrently now that we have a stable library ID
          await Promise.all([
            ...remainingAdds.map(async (playlist) => {
              await addSongToPlaylist(playlist.id, resolvedAddId, resolvedAddType);
              playlist.originalState = playlist.isInPlaylist;
            }),
            ...removes.map(async (playlist) => {
              await removeSongFromPlaylist(playlist.id);
              playlist.originalState = playlist.isInPlaylist;
            }),
          ]);
          PlaylistCache.markPlaylistsModified(changes.map((p) => p.id));
          closeModal();
          return;
        }
        // Only one add — no race possible, proceed normally below
      }
    }

    // Apply all adds and removes concurrently, sharing the pre-resolved ID.
    await Promise.all([
      ...adds.map(async (playlist) => {
        await addSongToPlaylist(playlist.id, resolvedAddId, resolvedAddType);
        playlist.originalState = playlist.isInPlaylist;
      }),
      ...removes.map(async (playlist) => {
        await removeSongFromPlaylist(playlist.id);
        playlist.originalState = playlist.isInPlaylist;
      }),
    ]);

    PlaylistCache.markPlaylistsModified(changes.map((p) => p.id));
    closeModal();
  } catch (error) {
    console.error("Error applying changes:", error);
    DialogAPI.createAlert("Failed to update playlists. Please try again.");
    processing.value = false;
  }
}

// resolvedId and resolvedType are pre-computed by applyChanges to avoid the
// race condition where concurrent calls each do their own findLibraryId lookup
// before the song has been added to the library, causing it to be added N times.
async function addSongToPlaylist(playlistId: string, resolvedId: string, resolvedType: string) {
  try {
    const store = (window as any).CiderApp?.musicKitStore;
    if (!store?.addToPlaylist) {
      throw new Error("musicKitStore.addToPlaylist not available");
    }

    await store.addToPlaylist(playlistId, [{ id: resolvedId, type: resolvedType }]);
    console.log(`[PlaylistManager] Added ${resolvedId} (${resolvedType}) to ${playlistId}`);
  } catch (error) {
    console.error(`Error adding song to playlist ${playlistId}:`, error);
    throw error;
  }
}

async function removeSongFromPlaylist(playlistId: string) {
  try {
    const songIdStr = String(props.songId);
    let allTracks: any[] = [];
    let offset = 0;
    const limit = 100;
    let hasMore = true;

    while (hasMore) {
      try {
        const response = await v3<any>(
          `/v1/me/library/playlists/${playlistId}/tracks`,
          { limit, offset }
        );
        const tracks = Array.isArray(response.data)
          ? response.data
          : response.data?.data || [];
        if (tracks.length === 0) { hasMore = false; break; }
        allTracks = allTracks.concat(tracks);
        hasMore = tracks.length === limit;
        offset += limit;
      } catch {
        hasMore = false;
        break;
      }
    }

    // Find and remove the matching track
    let foundIndex = -1;
    allTracks.forEach((track: any, index: number) => {
      const trackId = String(track.id || "");
      const catalogId = String(track.attributes?.playParams?.catalogId || "");
      const reportingId = String(track.attributes?.playParams?.reportingId || "");
      const playParamsId = String(track.attributes?.playParams?.id || "");

      const isMatch =
        trackId === songIdStr ||
        catalogId === songIdStr ||
        reportingId === songIdStr ||
        playParamsId === songIdStr ||
        trackId.includes(songIdStr) ||
        catalogId.includes(songIdStr) ||
        reportingId.includes(songIdStr);

      if (isMatch && foundIndex === -1) {
        foundIndex = index;
      }
    });

    if (foundIndex === -1) {
      console.warn(`[PlaylistManager] Track not found in ${playlistId}`);
      return;
    }

    const authHeaders = buildAuthHeaders()
      ?? (Object.keys(capturedAuthHeaders).length > 0 ? capturedAuthHeaders : null);

    if (!authHeaders) throw new Error('Could not obtain auth headers for DELETE request');

    const trackToRemove = allTracks[foundIndex];
    const libraryId = String(
      trackToRemove.id ||
      trackToRemove.attributes?.playParams?.id ||
      ""
    );

    if (!libraryId) {
      throw new Error(`Could not determine library ID for track at index ${foundIndex}`);
    }

    const deleteUrl = `https://amp-api.music.apple.com/v1/me/library/playlists/${playlistId}/tracks?ids[library-songs]=${encodeURIComponent(libraryId)}&mode=all`;

    const response = await fetch(deleteUrl, {
      method: "DELETE",
      headers: { ...authHeaders },
    });

    if (!response.ok && response.status !== 204) {
      const body = await response.text().catch(() => '');
      throw new Error(`DELETE /tracks failed: HTTP ${response.status} — ${body}`);
    }

    console.log(`[PlaylistManager] Removed ${libraryId} from ${playlistId}`);
  } catch (error) {
    console.error(`Error removing song from playlist ${playlistId}:`, error);
    throw error;
  }
}

function closeModal() {
  if (closing.value) return;
  aborted.value = true;
  closing.value = true;

  const finish = () => {
    if (props.onClose) {
      props.onClose();
    }
    emits("dialogClose");
  };

  // Let the exit animation play before the dialog is torn down
  const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  if (reduceMotion) {
    finish();
  } else {
    setTimeout(finish, 230);
  }
}

function refreshPlaylists() {
  // Clear cache for all playlists to force refresh
  PlaylistCache.clearCache();
  // Reload playlists
  loadPlaylists();
}
</script>

<template>
  <div class="modal-content plugin-base playlist-manager-modal"
    :style="paletteStyle"
    :class="{ closing }"
  >
    <!-- Liquid-glass layers: blur → artwork tint → specular sheen -->
    <div class="modal-bg-blur" aria-hidden="true" />
    <div class="modal-bg-gradient" aria-hidden="true" />
    <div class="modal-bg-sheen" aria-hidden="true" />

    <cider-modal-title-bar
      title="Manage Playlists"
      :back-btn="false"
      @close-pressed="closeModal"
    />

    <div class="modal-body">
      <div class="song-info">
        <div class="song-artwork" v-if="songArtwork">
          <img :src="songArtwork" :alt="songTitle" />
        </div>
        <div class="song-details">
          <div class="song-title">{{ songTitle }}</div>
          <div class="song-artist">{{ songArtist }}</div>
          <div class="song-album" v-if="songAlbum">{{ songAlbum }}</div>
        </div>
      </div>

      <div class="search-container">
        <input
          v-model="searchQuery"
          type="text"
          class="search-input"
          placeholder="Search playlists..."
        />
        <div class="search-icons">
          <button 
            v-if="!loading"
            class="icon-btn refresh-btn" 
            @click="refreshPlaylists"
            title="Refresh all playlists"
          >
            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18">
              <g fill="currentColor">
                <path d="M9,17c-4.411,0-8-3.589-8-8S4.589,1,9,1c3.164,0,6.037,1.87,7.318,4.764,.168,.379-.003,.822-.382,.989-.379,.168-.821-.003-.989-.382-1.042-2.352-3.376-3.872-5.947-3.872-3.584,0-6.5,2.916-6.5,6.5s2.916,6.5,6.5,6.5c2.155,0,4.167-1.066,5.38-2.851,.233-.344,.701-.431,1.042-.199,.343,.232,.432,.699,.199,1.042-1.493,2.197-3.967,3.508-6.62,3.508Z"></path>
                <path d="M15.713,7c-.034,0-.069-.002-.104-.007l-2.944-.407c-.411-.057-.697-.436-.641-.846,.057-.41,.437-.693,.846-.641l2.201,.305,.305-2.202c.056-.41,.428-.699,.846-.64,.41,.057,.697,.435,.64,.846l-.408,2.945c-.052,.375-.373,.647-.742,.647Z"></path>
              </g>
            </svg>
          </button>
          <div v-if="cacheUsed && !loading" class="cache-indicator" title="Using cached data">
            ⚡
          </div>
        </div>
      </div>

      <div v-if="loading" class="loading-container">
        <div class="loading-spinner"></div>
        <div>Loading playlists...</div>
      </div>

      <TransitionGroup v-else name="plist" tag="div" appear class="playlists-list">
        <div
          v-for="(playlist, index) in filteredPlaylists"
          :key="playlist.id"
          class="playlist-item"
          :class="{
            changed: playlist.isInPlaylist !== playlist.originalState,
            'in-playlist': playlist.isInPlaylist,
            pulse: playlist.pulse,
          }"
          :style="{ '--i': Math.min(index, 16) }"
          @click="togglePlaylist(playlist)"
        >
          <div class="playlist-artwork">
            <img
              v-if="playlist.artworkUrl"
              :src="playlist.artworkUrl"
              :alt="playlist.name"
            />
            <div v-else class="placeholder-artwork">
              <span>♪</span>
            </div>
          </div>

          <div class="playlist-info">
            <div class="playlist-name">{{ playlist.name }}</div>
          </div>

          <label class="checkbox-container">
            <input
              type="checkbox"
              :checked="playlist.isInPlaylist"
              @click.stop="togglePlaylist(playlist)"
            />
            <span class="checkmark">
              <svg viewBox="0 0 18 18" aria-hidden="true">
                <path class="check-path" d="M4.5 9.5l3 3 6-6.5" />
              </svg>
            </span>
          </label>
        </div>

        <div
          v-if="filteredPlaylists.length === 0"
          key="empty"
          class="no-playlists"
          :style="{ '--i': 0 }"
        >
          <div v-if="searchQuery">No playlists match your search</div>
          <div v-else>You don't have any playlists yet</div>
        </div>
      </TransitionGroup>
    </div>

    <div class="modal-footer">
      <div class="changes-info">
        <Transition name="pm-fade" mode="out-in">
          <span v-if="hasChanges" :key="changesCount"
            >{{ changesCount }} change{{ changesCount !== 1 ? "s" : "" }}</span
          >
        </Transition>
      </div>
      <div class="action-buttons">
        <button class="c-btn" @click="closeModal" :disabled="processing">
          Cancel
        </button>
        <button
          class="c-btn primary"
          @click="applyChanges"
          :disabled="processing || !hasChanges"
        >
          {{ processing ? "Saving..." : "Done" }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* ─── Registered colour properties ───
 * Typed with @property so the whole modal cross-fades to the artwork palette
 * when extraction finishes, instead of snapping.
 */
@property --pm-tint {
  syntax: "<color>";
  inherits: true;
  initial-value: rgb(40, 28, 30);
}
@property --pm-accent {
  syntax: "<color>";
  inherits: true;
  initial-value: rgb(255, 0, 51);
}
@property --pm-on-accent {
  syntax: "<color>";
  inherits: true;
  initial-value: rgb(255, 255, 255);
}

/* ─── Keyframes ─── */
/* Shell only animates transform. Opacity / filter on the shell would turn it
 * into a "backdrop root" and stop the glass layers from blurring the app
 * behind the modal, so the fades live on the layers + content instead. */
@keyframes modalPop {
  from { transform: translateY(16px) scale(0.94); }
  to   { transform: none; }
}

@keyframes modalOut {
  from { transform: none; }
  to   { transform: translateY(10px) scale(0.96); }
}

@keyframes glassIn {
  from { opacity: 0; }
  to   { opacity: 1; }
}

@keyframes glassOut {
  from { opacity: 1; }
  to   { opacity: 0; }
}

@keyframes contentOut {
  from { opacity: 1; }
  to   { opacity: 0; }
}

@keyframes modalEnter {
  from {
    opacity: 0;
    transform: translateY(10%);
    filter: blur(10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
    filter: blur(0);
  }
}

@keyframes itemIn {
  from {
    opacity: 0;
    transform: translateY(14px) scale(0.96);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

@keyframes checkPop {
  0%   { transform: scale(0.7); }
  55%  { transform: scale(1.2); }
  100% { transform: scale(1); }
}

@keyframes rowRipple {
  from { box-shadow: 0 0 0 0 color-mix(in srgb, var(--pm-accent) 50%, transparent); }
  to   { box-shadow: 0 0 0 7px transparent; }
}

@keyframes fadeIn {
  from { opacity: 0; }
  to   { opacity: 0.6; }
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

/* ─── Shell ─── */
.playlist-manager-modal {
  --pm-tint: rgb(40, 28, 30);
  --pm-accent: var(--keyColor, #ff0033);
  --pm-on-accent: #fff;
  --pm-spring: var(--ease_appleSpring, cubic-bezier(0.34, 1.45, 0.64, 1));

  height: 600px;
  width: 450px;
  display: grid;
  grid-template-rows: auto 1fr auto;
  border-radius: 24px;
  position: relative;
  isolation: isolate;
  background: transparent !important;
  box-shadow:
    0 32px 80px rgb(0 0 0 / 50%),
    0 8px 24px rgb(0 0 0 / 30%);

  /* Colours cross-fade to the artwork palette once it's been extracted */
  transition:
    --pm-tint 0.7s ease,
    --pm-accent 0.7s ease,
    --pm-on-accent 0.7s ease;

  animation: modalPop 0.55s var(--pm-spring) both;

  /* Glass rim: bright specular edge top-left, accent-coloured glint bottom-right */
  &::after {
    content: "";
    position: absolute;
    inset: 0;
    border: 1px solid transparent;
    border-radius: inherit;
    background: linear-gradient(
        135deg,
        rgb(255 255 255 / 55%),
        rgb(255 255 255 / 8%) 30%,
        rgb(255 255 255 / 2%) 60%,
        color-mix(in srgb, var(--pm-accent) 55%, white 10%) 100%
      )
      border-box;
    -webkit-mask:
      linear-gradient(#fff 0 0) content-box,
      linear-gradient(#fff 0 0);
    -webkit-mask-composite: xor;
    mask-composite: exclude;
    pointer-events: none;
    opacity: 0.75;
    z-index: 10;
  }
}

.playlist-manager-modal.closing {
  animation: modalOut 0.22s ease-in both;
  pointer-events: none;
}

/* Fade everything except the glass layers, which get their own fade below */
.playlist-manager-modal.closing > :not([aria-hidden="true"]) {
  animation: contentOut 0.16s ease-in both !important;
}

/* ─── Glass layers ─── */
.modal-bg-blur,
.modal-bg-gradient,
.modal-bg-sheen {
  position: absolute;
  inset: 0;
  border-radius: inherit;
  pointer-events: none;
  animation: glassIn 0.4s ease-out both;
}

.playlist-manager-modal.closing .modal-bg-blur,
.playlist-manager-modal.closing .modal-bg-gradient,
.playlist-manager-modal.closing .modal-bg-sheen {
  animation: glassOut 0.22s ease-in both;
}

/* Frosted base — blurs whatever is behind the dialog */
.modal-bg-blur {
  z-index: -3;
  background: rgb(10 10 12 / 45%);
  backdrop-filter: blur(48px) saturate(220%) brightness(75%);

  body.body--light & {
    background: rgb(255 255 255 / 35%);
    backdrop-filter: blur(48px) saturate(200%) brightness(105%);
  }
}

/* Artwork tint — translucent so the frosted layer shows through */
.modal-bg-gradient {
  z-index: -2;
  background: linear-gradient(
    165deg,
    color-mix(in srgb, var(--pm-tint) 78%, transparent) 0%,
    color-mix(in srgb, var(--pm-tint) 42%, transparent) 50%,
    color-mix(in srgb, var(--pm-tint) 18%, rgb(0 0 0 / 55%)) 100%
  );

  body.body--light & {
    background: linear-gradient(
      165deg,
      color-mix(in srgb, var(--pm-tint) 35%, rgb(255 255 255 / 65%)) 0%,
      rgb(255 255 255 / 55%) 100%
    );
  }
}

/* Specular highlight (top-left) + accent bloom (bottom-right) */
.modal-bg-sheen {
  z-index: -1;
  background:
    radial-gradient(120% 70% at 0% 0%, rgb(255 255 255 / 15%), transparent 55%),
    radial-gradient(90% 60% at 100% 100%, color-mix(in srgb, var(--pm-accent) 22%, transparent), transparent 65%);
}

/* ─── Body ─── */
.modal-body {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 0 20px;
}

/* ─── Song info strip ─── */
.song-info {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 12px 0 16px;
  border-bottom: 1px solid rgb(255 255 255 / 10%);
  animation: modalEnter 0.4s var(--pm-spring) both;
  animation-delay: 60ms;
}

.song-artwork {
  width: 72px;
  height: 72px;
  border-radius: 12px;
  overflow: hidden;
  flex-shrink: 0;
  box-shadow:
    0 8px 28px color-mix(in srgb, var(--pm-accent) 32%, rgb(0 0 0 / 40%)),
    0 0 0 1px rgb(255 255 255 / 10%);
}

.song-artwork img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.song-details {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 5px;
}

.song-title {
  font-weight: 700;
  font-size: 17px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  letter-spacing: -0.01em;
  line-height: 1.2;
}

.song-artist {
  font-size: 14.5px;
  font-weight: 600;
  opacity: 0.75;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  line-height: 1.3;
}

.song-album {
  font-size: 13px;
  font-weight: 400;
  opacity: 0.5;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  line-height: 1.3;
}

/* ─── Search row ─── */
.search-container {
  padding: 14px 0;
  margin: 0 -20px;
  padding-left: 20px;
  padding-right: 20px;
  width: calc(100% + 40px);
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  animation: modalEnter 0.4s var(--pm-spring) both;
  animation-delay: 110ms;
}

.search-icons {
  display: flex;
  align-items: center;
  gap: 8px;
}

.icon-btn {
  background: none;
  border: none;
  padding: 6px;
  cursor: pointer;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: inherit;
  opacity: 0.6;
  transition: opacity 0.2s, background 0.2s, transform 0.3s var(--pm-spring);
}

.icon-btn:hover {
  opacity: 1;
  background: rgb(255 255 255 / 10%);
}

.icon-btn:active {
  transform: scale(0.88);
}

.refresh-btn svg {
  width: 16px;
  height: 16px;
  transition: transform 0.5s var(--pm-spring);
}

.refresh-btn:hover svg {
  transform: rotate(180deg);
}

.search-input {
  flex: 1;
  padding: 9px 14px;
  border: 1px solid rgb(255 255 255 / 12%);
  border-radius: 12px;
  background: rgb(255 255 255 / 7%);
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
  color: inherit;
  font-size: 14px;
  outline: none;
  transition: border-color 0.25s, background 0.25s, box-shadow 0.25s;
}

.search-input:focus {
  border-color: color-mix(in srgb, var(--pm-accent) 70%, white 20%);
  background: rgb(255 255 255 / 11%);
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 8%),
    0 0 0 3px color-mix(in srgb, var(--pm-accent) 24%, transparent);
}

.cache-indicator {
  font-size: 18px;
  opacity: 0.6;
  animation: fadeIn 0.3s ease-in;
  display: flex;
  align-items: center;
}

/* ─── Loading ─── */
.loading-container {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 16px;
  padding: 40px;
  opacity: 0.7;
}

.loading-spinner {
  width: 32px;
  height: 32px;
  border: 3px solid rgb(255 255 255 / 10%);
  border-top-color: var(--pm-accent);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

/* ─── Playlist list ─── */
.playlists-list {
  flex: 1;
  overflow-y: auto;
  margin: 0 -20px;
  padding: 6px 20px 24px;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
  align-content: start;

  /* Soft fade where rows slide under the footer */
  -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 28px), transparent);
  mask-image: linear-gradient(to bottom, #000 calc(100% - 28px), transparent);
}

.playlists-list::-webkit-scrollbar {
  width: 10px;
}

.playlists-list::-webkit-scrollbar-track {
  background: transparent;
}

.playlists-list::-webkit-scrollbar-thumb {
  background: rgb(255 255 255 / 18%);
  border-radius: 10px;
  border: 3px solid transparent;
  background-clip: padding-box;
}

.playlists-list::-webkit-scrollbar-thumb:hover {
  background: rgb(255 255 255 / 30%);
  background-clip: padding-box;
}

.no-playlists {
  grid-column: 1 / -1;
}

.playlist-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 12px;
  cursor: pointer;
  min-width: 0;
  background: rgb(255 255 255 / 4%);
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 7%),
    inset 0 0 0 1px rgb(255 255 255 / 4%);
  transition:
    background 0.25s ease,
    box-shadow 0.25s ease,
    transform 0.35s var(--pm-spring);
}

.playlist-item:hover {
  background: rgb(255 255 255 / 9%);
  transform: translateY(-1px);
}

.playlist-item:active {
  transform: scale(0.965);
  transition-duration: 0.12s;
}

/* Already contains the song */
.playlist-item.in-playlist {
  background: color-mix(in srgb, var(--pm-accent) 10%, rgb(255 255 255 / 4%));
}

.playlist-item.in-playlist:hover {
  background: color-mix(in srgb, var(--pm-accent) 16%, rgb(255 255 255 / 6%));
}

/* Pending change (will be added / removed on Done) */
.playlist-item.changed {
  background: color-mix(in srgb, var(--pm-accent) 22%, transparent);
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 10%),
    inset 0 0 0 1px color-mix(in srgb, var(--pm-accent) 45%, transparent);
}

.playlist-item.changed:hover {
  background: color-mix(in srgb, var(--pm-accent) 30%, transparent);
}

/* Click ripple ring */
.playlist-item.pulse {
  animation: rowRipple 0.5s ease-out;
}

/* Rows stagger in when the list first appears */
.plist-enter-active {
  animation: itemIn 0.5s var(--pm-spring) both;
  animation-delay: calc(var(--i, 0) * 22ms);
}

/* Rows glide to their new spot when the sort order changes (toggle / search) */
.plist-move {
  transition: transform 0.5s var(--pm-spring);
}

.playlist-artwork {
  width: 30px;
  height: 30px;
  border-radius: 6px;
  overflow: hidden;
  flex-shrink: 0;
  box-shadow: 0 2px 8px rgb(0 0 0 / 30%);
}

.playlist-artwork img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.placeholder-artwork {
  width: 100%;
  height: 100%;
  background: rgb(255 255 255 / 10%);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 19px;
  opacity: 0.5;
}

.playlist-info {
  flex: 1;
  min-width: 0;
  overflow: hidden;
}

.playlist-name {
  font-weight: 500;
  font-size: 13px;
  letter-spacing: 0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  display: block;
  max-width: 100%;
}

/* ─── Checkbox ─── */
.checkbox-container {
  position: relative;
  cursor: pointer;
  user-select: none;
  flex-shrink: 0;
  padding: 4px;
  margin: -4px;
}

.checkbox-container input {
  position: absolute;
  opacity: 0;
  cursor: pointer;
  height: 100%;
  width: 100%;
  top: 0;
  left: 0;
  z-index: 1;
}

.checkmark {
  display: grid;
  place-items: center;
  height: 20px;
  width: 20px;
  border: 1.5px solid rgb(255 255 255 / 28%);
  border-radius: 7px;
  background: rgb(255 255 255 / 5%);
  transition: background 0.25s, border-color 0.25s, box-shadow 0.25s;
  flex-shrink: 0;
}

.checkmark svg {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: var(--pm-on-accent);
  stroke-width: 2.4;
  stroke-linecap: round;
  stroke-linejoin: round;
}

/* The tick draws itself in */
.check-path {
  stroke-dasharray: 16;
  stroke-dashoffset: 16;
  transition: stroke-dashoffset 0.3s ease-out 0.06s;
}

.checkbox-container:hover .checkmark {
  border-color: rgb(255 255 255 / 55%);
}

.checkbox-container input:checked ~ .checkmark {
  background: var(--pm-accent);
  border-color: color-mix(in srgb, var(--pm-accent) 70%, white 30%);
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 35%),
    0 0 14px color-mix(in srgb, var(--pm-accent) 50%, transparent);
}

.checkbox-container input:checked ~ .checkmark .check-path {
  stroke-dashoffset: 0;
}

.playlist-item.pulse .checkmark {
  animation: checkPop 0.42s var(--pm-spring);
}

/* ─── Empty state ─── */
.no-playlists {
  text-align: center;
  padding: 40px 20px;
  opacity: 0.5;
  font-size: 14px;
  grid-column: 1 / -1;
}

/* ─── Footer ─── */
.modal-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 20px 16px;
  border-top: 1px solid rgb(255 255 255 / 8%);
  background: linear-gradient(to top, rgb(0 0 0 / 30%), rgb(0 0 0 / 8%));

  body.body--light & {
    background: linear-gradient(to top, rgb(255 255 255 / 40%), rgb(255 255 255 / 15%));
  }
}

.changes-info {
  font-size: 13px;
  opacity: 0.7;
  font-weight: 500;
}

.pm-fade-enter-active,
.pm-fade-leave-active {
  transition: opacity 0.15s ease, transform 0.25s var(--pm-spring);
}

.pm-fade-enter-from,
.pm-fade-leave-to {
  opacity: 0;
  transform: translateY(4px);
}

.action-buttons {
  display: flex;
  gap: 8px;
}

/* ─── Buttons (pill glass, like Cider's Play / Shuffle) ─── */
.c-btn {
  padding: 8px 22px;
  border-radius: 999px;
  border: 1px solid rgb(255 255 255 / 12%);
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
  background: rgb(255 255 255 / 9%);
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
  color: inherit;
  transition:
    background 0.25s,
    border-color 0.25s,
    box-shadow 0.25s,
    opacity 0.25s,
    transform 0.35s var(--pm-spring);
}

.c-btn:hover:not(:disabled) {
  background: rgb(255 255 255 / 15%);
  border-color: rgb(255 255 255 / 20%);
}

.c-btn:active:not(:disabled) {
  transform: scale(0.95);
  transition-duration: 0.12s;
}

.c-btn.primary {
  background: var(--pm-accent);
  border-color: color-mix(in srgb, var(--pm-accent) 65%, white 35%);
  color: var(--pm-on-accent);
  font-weight: 600;
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 35%),
    0 4px 16px color-mix(in srgb, var(--pm-accent) 35%, transparent);
}

.c-btn.primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--pm-accent) 88%, white 12%);
  transform: translateY(-1px);
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 40%),
    0 6px 24px color-mix(in srgb, var(--pm-accent) 55%, transparent);
}

.c-btn.primary:active:not(:disabled) {
  transform: scale(0.95);
}

.c-btn.primary:disabled {
  background: color-mix(in srgb, var(--pm-accent) 25%, transparent);
  border-color: color-mix(in srgb, var(--pm-accent) 35%, transparent);
  box-shadow: none;
  color: rgb(255 255 255 / 55%);
}

.c-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/* ─── Reduced motion ─── */
@media (prefers-reduced-motion: reduce) {
  .playlist-manager-modal,
  .playlist-manager-modal * {
    animation-duration: 0.01ms !important;
    animation-delay: 0ms !important;
    transition-duration: 0.01ms !important;
  }
}
</style>
