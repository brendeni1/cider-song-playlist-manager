<script setup lang="ts">
import { ref, onMounted, computed } from "vue";
import {
  showDuplicatesDialog,
  showOtherReleaseDialog,
  showError,
  type DialogTheme,
  type DuplicateEntry,
} from "../utils/dialogs";
import { PlaylistCache, normalizeId, extractTrackIds, type FreshPlaylist } from "../utils/cache";
import {
  selectBackend,
  nextBackend,
  describeWriteFailure,
  type PlaylistBackend,
  type TrackRef,
} from "../utils/backend";
import { isAmbiguousWrite, sleep } from "../utils/ciderApi";
import { takeReadStats } from "../utils/limiter";

interface PlaylistCheckState {
  id: string;
  name: string;
  isInPlaylist: boolean;
  originalState: boolean;
  lastModified?: Date;
  artworkUrl?: string;
  pulse?: boolean; // true briefly after a toggle, drives the click animation
  failed?: boolean; // check failed, so membership is unknown
  remoteModified?: string; // Apple's modified date when the row was read, kept with the cache
  partial?: number; // album mode: how many of the album's songs the playlist already has
  locked?: boolean; // album mode: has every song already, so there is nothing to add
}

const props = defineProps<{
  songId: string;
  songTitle: string;
  songArtist: string;
  songAlbum?: string;
  songArtwork?: string;
  /** Set to add a whole album instead of one song; the song props then describe the album. */
  albumId?: string;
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
const searchInput = ref<HTMLInputElement | null>(null);
const fallbackNotice = ref(""); // why the Cider API wasn't used, when it was set up but couldn't be
let backend: PlaylistBackend = selectBackend();

const progress = ref({ done: 0, total: 0 });
let songSearchIds: string[] = []; // catalog ID plus library ID, if any

// ── Album mode ───────────────────────────────────────────────────────────────
// Opened on an album, the manager adds all of its songs (it never removes any).
const isAlbum = !!props.albumId;

interface AlbumSong {
  keys: string[]; // every ID the song can be matched by
  title: string;
  artist: string;
  album: string;
  ref: TrackRef;
}
let albumSongs: AlbumSong[] = [];
const albumTotal = ref(0);
// Filled from the album's songs when whatever opened the manager couldn't say
const albumInfo = ref({ title: "", artist: "", artwork: "" });

const shownTitle = computed(() => props.songTitle || albumInfo.value.title);
const shownArtist = computed(() => props.songArtist || albumInfo.value.artist);
const shownArtwork = computed(() => props.songArtwork || albumInfo.value.artwork);
const shownSubtitle = computed(() => {
  if (!isAlbum) return props.songAlbum ?? "";
  return albumTotal.value ? `${albumTotal.value} song${albumTotal.value === 1 ? "" : "s"}` : "";
});

function toAlbumSongs(tracks: any[]): AlbumSong[] {
  const songs: AlbumSong[] = [];
  for (const track of tracks) {
    if (track?.id == null) continue;
    const id = String(track.id);
    const type = track.type ?? (id.startsWith("i.") ? "library-songs" : "songs");
    if (type !== "songs" && type !== "library-songs") continue; // music videos and the like
    const params = track.attributes?.playParams;
    songs.push({
      keys: [...new Set([id, params?.id, params?.catalogId].filter(Boolean).map(String))],
      title: String(track.attributes?.name ?? ""),
      artist: String(track.attributes?.artistName ?? ""),
      album: String(track.attributes?.albumName ?? ""),
      ref: { id, type },
    });
  }
  return songs;
}

/** How many of the wanted songs a playlist (given as its set of normalised IDs) already has. */
function countPresent(ids: Set<string>): number {
  if (isAlbum) return albumSongs.filter((song) => song.keys.some((key) => ids.has(normalizeId(key)))).length;
  return songSearchIds.some((id) => ids.has(normalizeId(id))) ? 1 : 0;
}

function applyPresence(row: PlaylistCheckState, present: number) {
  const full = present >= (isAlbum ? albumSongs.length : 1);
  row.isInPlaylist = row.originalState = full;
  row.partial = isAlbum && present > 0 && !full ? present : undefined;
  row.locked = isAlbum && full;
}

const filteredPlaylists = computed(() => {
  let filtered = playlists.value;
  
  if (searchQuery.value) {
    const query = searchQuery.value.toLowerCase();
    filtered = playlists.value.filter((p) => p.name.toLowerCase().includes(query));
  }
  
  // Order is fixed at load time, so ticking a box never moves a row
  return filtered;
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

// Carries the artwork colours into dialogs, which are drawn outside this modal
const dialogTheme = computed<DialogTheme | undefined>(() =>
  palette.value
    ? { accent: palette.value.accent, tint: palette.value.tint, onAccent: palette.value.onAccent }
    : undefined
);

async function applyPalette() {
  const artwork = shownArtwork.value;
  if (!artwork) return;
  const result = await extractPalette(artwork);
  if (result && !closing.value) palette.value = result;
}
// ─────────────────────────────────────────────────────────────────────────────

onMounted(async () => {
  aborted.value = false;
  // Kick off colour extraction in parallel — doesn't block playlist loading
  applyPalette();
  // The dialog focuses its first control when it opens; move focus to search once that has happened
  setTimeout(() => searchInput.value?.focus(), 60);
  await loadPlaylists();
});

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
    const startedAt = performance.now();
    takeReadStats(); // start counting requests from zero
    playlists.value = [];
    progress.value = { done: 0, total: 0 };
    // Picked again on every load, so Refresh retries the API after a fallback
    backend = selectBackend();
    fallbackNotice.value = "";
    const settings = PlaylistCache.getSettings();
    
    // Both requests are independent, so run them together
    const fetchBoth = (b: PlaylistBackend) =>
      Promise.all([
        isAlbum || props.songId.startsWith('i.') ? null : b.findLibraryId(props.songId),
        isAlbum ? b.listAlbumTracks(props.albumId!) : null,
        b.listPlaylists(() => aborted.value),
      ]);
    let loaded: [string | null, any[] | null, any[]];
    for (;;) {
      try {
        loaded = await fetchBoth(backend);
        break;
      } catch (error) {
        // Direct reads give way to API reads, which give way to the built-in method
        const next = nextBackend(backend, error);
        if (!next) throw error;
        console.warn('[PlaylistManager] Reading playlists failed, trying another way:', error);
        fallbackNotice.value = next.notice;
        backend = next.backend;
      }
    }
    const [libraryId, albumTracks, userPlaylists] = loaded;
    const listedAt = performance.now();
    const searchIds = isAlbum ? [] : libraryId ? [props.songId, libraryId] : [props.songId];
    songSearchIds = searchIds;

    if (isAlbum) {
      albumSongs = toAlbumSongs(albumTracks ?? []);
      if (albumSongs.length === 0) throw new Error("This album has no songs to add.");
      albumTotal.value = albumSongs.length;
      const first = albumTracks?.[0]?.attributes;
      albumInfo.value = {
        title: String(first?.albumName ?? ""),
        artist: String(first?.artistName ?? ""),
        artwork: String(first?.artwork?.url ?? "")
          .replace("{w}", "300")
          .replace("{h}", "300")
          .replace("{f}", "jpg"),
      };
      if (!palette.value) void applyPalette();
    }
    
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

    // Playlists we edited are skipped by the cache lookup itself

    let cacheHits = 0;

    // The list is shown once, after every row is known, so nothing shifts
    const unchecked: PlaylistCheckState[] = [];
    const rows: PlaylistCheckState[] = sortedPlaylists.map((playlist: any) => {
      const remoteModified: string | undefined = playlist.attributes?.lastModifiedDate;
      let present: number | null = null;
      if (settings.enabled) {
        // Reused only while Apple's modified date still matches the stored one
        const known = PlaylistCache.lookup(playlist.id, remoteModified);
        if (known) present = countPresent(known);
      }
      if (present !== null) cacheHits++;
      const row: PlaylistCheckState = {
        id: playlist.id,
        name: playlist.attributes?.name || "Untitled Playlist",
        isInPlaylist: false,
        originalState: false,
        remoteModified,
        lastModified: new Date(playlist.attributes?.lastModifiedDate),
        artworkUrl: playlist.attributes?.artwork?.url
          ?.replace("{w}", "60")
          ?.replace("{h}", "60")
          ?.replace("{f}", "jpg"),
      };
      if (present === null) unchecked.push(row);
      else applyPresence(row, present);
      return row;
    });
    cacheUsed.value = cacheHits > 0;
    progress.value.total = unchecked.length;

    const fresh: FreshPlaylist[] = [];
    const failedIds: string[] = [];

    // Matches the read limiters, which cap the requests actually in flight
    await withConcurrency(unchecked, 12, async (row) => {
      const result = await checkSongInPlaylistWithCache(row.id, row.name, row.remoteModified, searchIds);
      if (result) {
        fresh.push(result.cached);
        applyPresence(row, countPresent(new Set(result.cached.tracks.map(normalizeId))));
      } else {
        row.failed = true;
        failedIds.push(row.id);
      }
      progress.value.done++;
    });
    // Playlists with every song first, then partial ones; rows are already in date order
    const rank = (row: PlaylistCheckState) => (row.isInPlaylist ? 2 : row.partial ? 1 : 0);
    playlists.value = rows.sort((a, b) => rank(b) - rank(a));

    if (fresh.length > 0 && settings.enabled) PlaylistCache.updatePlaylists(fresh);

    // If closed mid-load, keep the list so stale entries still get refreshed
    if (!aborted.value) {
      PlaylistCache.clearModifiedPlaylists();
      if (failedIds.length > 0) PlaylistCache.markPlaylistsModified(failedIds);
    }
    
    if (!aborted.value) {
      const done = performance.now();
      const reads = takeReadStats();
      const wall = done - listedAt;
      console.log(
        `[PlaylistManager] Checked ${playlists.value.length} playlists (${cacheHits} cached, ${failedIds.length} failed) via ${backend.kind}, ${backend.readsVia} reads: ` +
          `playlist list ${Math.round(listedAt - startedAt)} ms, track checks ${Math.round(wall)} ms`
      );
      if (backend.kind === 'api' && reads.requests > 0) {
        console.log(
          `[PlaylistManager] ${reads.requests} requests, ${Math.round(reads.ms / reads.requests)} ms each on average, ` +
            `about ${(reads.ms / Math.max(1, done - startedAt)).toFixed(1)} running at once`
        );
      }
    }
  } catch (error) {
    console.error("Error loading playlists:", error);
    void showError(
      isAlbum ? "Couldn't load this album" : "Couldn't load your playlists",
      isAlbum
        ? "Couldn't read the album's songs or your playlists. Make sure you're signed in to Apple Music, then press Refresh."
        : "Make sure you're signed in to Apple Music, then press Refresh.",
      undefined,
      dialogTheme.value
    );
  } finally {
    loading.value = false;
  }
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

  return searchIds.some(
    searchId => !!searchId && trackIds.includes(normalizeId(searchId))
  );
}

async function checkSongInPlaylistWithCache(
  playlistId: string,
  playlistName: string,
  remoteModified: string | undefined,
  searchIds: string[]
): Promise<{ found: boolean; cached: FreshPlaylist } | null> {
  try {
    const tracks = await backend.listTracks(playlistId);
    return {
      found: tracks.some((track) => trackMatchesSearchIds(track, searchIds)),
      cached: {
        id: playlistId,
        name: playlistName,
        tracks: tracks.flatMap(extractTrackIds),
        remoteModified,
      },
    };
  } catch (error) {
    console.error(`Error checking playlist ${playlistId}:`, error);
    return null; // never cache a failed check
  }
}

function togglePlaylist(playlist: PlaylistCheckState) {
  if (playlist.locked) return;
  playlist.isInPlaylist = !playlist.isInPlaylist;
  // Drives the pop / ripple animation on the row and checkbox
  playlist.pulse = true;
  setTimeout(() => {
    playlist.pulse = false;
  }, 450);
}

// Row clicks go through the real checkbox so a native `change` event fires,
// which is what Cider's UI sounds listen for (switch-on / switch-off)
function onRowClick(event: MouseEvent, playlist: PlaylistCheckState) {
  if (playlist.locked) return;
  const input = (event.currentTarget as HTMLElement | null)?.querySelector<HTMLInputElement>(
    'input[type="checkbox"]'
  );
  if (input) input.click(); // its own click handler calls togglePlaylist
  else togglePlaylist(playlist);
}

/** Lowercase, accents and punctuation dropped, so "Don’t Stop" and "dont stop" compare equal. */
function normalizeText(text: string | undefined): string {
  return (text ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** The songs this manager is adding: every song of the album, or just the one song. */
function wantedSongs(): AlbumSong[] {
  if (isAlbum) return albumSongs;
  const libraryId = songSearchIds.find((id) => id !== props.songId);
  return [
    {
      keys: [...new Set([props.songId, ...songSearchIds])],
      title: props.songTitle,
      artist: props.songArtist,
      album: props.songAlbum ?? "",
      ref: { id: libraryId ?? props.songId, type: libraryId || props.songId.startsWith("i.") ? "library-songs" : "songs" },
    },
  ];
}

/** What a playlist held when Done was pressed, set against the songs about to go into it. */
interface PlaylistScan {
  trackCount: number;
  /** Wanted songs the playlist already has: the same ID, or the same title, artist and album. */
  exact: AlbumSong[];
  /** Wanted songs it has as another release (the single instead of the album, say). */
  other: { song: AlbumSong; album: string }[];
}

/** The songs one playlist is about to receive. */
interface AddPlan {
  playlist: PlaylistCheckState;
  songs: AlbumSong[];
}

const nameKey = (title: string | undefined, artist: string | undefined) =>
  `${normalizeText(title)}|${normalizeText(artist)}`;

/**
 * Reads each target playlist as it is right now and finds the songs it already
 * has. Same ID means an exact copy. Same title and artist under another ID means
 * another release, which isn't ticked (the IDs differ), so adding would quietly
 * put the song in twice. A playlist that can't be read is left out, so a failed
 * check never stands in the way of the add.
 */
async function scanTargets(targets: PlaylistCheckState[], wanted: AlbumSong[]): Promise<Map<string, PlaylistScan>> {
  const scans = new Map<string, PlaylistScan>();
  // Without a real title and artist there is nothing reliable to compare by name
  const byName = new Map<string, AlbumSong>();
  for (const song of wanted) {
    if (!normalizeText(song.title) || !normalizeText(song.artist)) continue;
    if (song.title === "Unknown Song" || song.artist === "Unknown Artist") continue;
    byName.set(nameKey(song.title, song.artist), song);
  }

  await withConcurrency(targets, 6, async (playlist) => {
    try {
      const tracks = await backend.listTracks(playlist.id);
      const ids = new Set(tracks.flatMap(extractTrackIds).map(normalizeId));
      const exact = new Set(wanted.filter((song) => song.keys.some((key) => ids.has(normalizeId(key)))));
      const other = new Map<AlbumSong, string>();

      for (const track of tracks) {
        const song = byName.get(nameKey(track.attributes?.name, track.attributes?.artistName));
        if (!song || exact.has(song) || other.has(song)) continue;
        const album = String(track.attributes?.albumName ?? "");
        // Same album as well: it is the same release, only listed under another ID
        if (song.album && normalizeText(album) === normalizeText(song.album)) exact.add(song);
        else other.set(song, album);
      }
      for (const song of exact) other.delete(song);

      scans.set(playlist.id, {
        trackCount: tracks.length,
        exact: [...exact],
        other: [...other].map(([song, album]) => ({ song, album })),
      });
    } catch (error) {
      console.warn(`[PlaylistManager] Couldn't check "${playlist.name}" for duplicates:`, error);
    }
  });
  return scans;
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

    // Album mode only ever adds: a playlist that has every song can't be unticked
    const removes = isAlbum ? [] : changes.filter((p) => !p.isInPlaylist);

    const wanted = wantedSongs();
    // What each playlist is about to receive. Choices in the dialogs below trim this.
    let plans: AddPlan[] = changes
      .filter((p) => p.isInPlaylist)
      .map((playlist) => ({ playlist, songs: [...wanted] }));
    const scans = new Map<string, PlaylistScan>();

    // The target playlists are read as they are now, because they may already
    // hold what is being added. Each kind of duplicate gets its own dialog,
    // and cancelling at either leaves everything as it was.
    if (plans.length > 0) {
      const found = await scanTargets(plans.map((plan) => plan.playlist), wanted);
      if (aborted.value) return;
      for (const [id, scan] of found) scans.set(id, scan);

      const subject = isAlbum ? shownTitle.value || "this album" : props.songTitle;
      const kind = isAlbum ? "album" : "song";
      const plural = (count: number) => `${count} song${count === 1 ? "" : "s"}`;
      // What the dialogs show about the song or album being added
      const subjectCard = {
        subjectDetail: [shownArtist.value, shownSubtitle.value].filter(Boolean).join(" \u00b7 "),
        subjectArtwork: shownArtwork.value,
      };

      // 1. The same songs, already there: Cancel, Add anyway, or Skip duplicates
      const exactPlans = plans.filter((plan) => scans.get(plan.playlist.id)?.exact.length);
      if (exactPlans.length > 0) {
        const entries: DuplicateEntry[] = exactPlans.map((plan) => ({
          playlist: plan.playlist.name,
          detail: isAlbum ? `${scans.get(plan.playlist.id)!.exact.length} of ${plural(wanted.length)}` : undefined,
          artwork: plan.playlist.artworkUrl,
        }));
        const choice = await showDuplicatesDialog({ subject, kind, ...subjectCard, entries, theme: dialogTheme.value });
        if (aborted.value) return;
        if (choice === "cancel") {
          processing.value = false;
          return;
        }
        if (choice === "skip") {
          for (const plan of exactPlans) {
            const copies = new Set(scans.get(plan.playlist.id)!.exact);
            plan.songs = plan.songs.filter((song) => !copies.has(song));
          }
        }
      }

      // 2. The same songs as another release: same three choices
      const otherPlans = plans.filter((plan) =>
        scans.get(plan.playlist.id)?.other.some((entry) => plan.songs.includes(entry.song))
      );
      if (otherPlans.length > 0) {
        const entries: DuplicateEntry[] = otherPlans.map((plan) => {
          const others = scans.get(plan.playlist.id)!.other.filter((entry) => plan.songs.includes(entry.song));
          return {
            playlist: plan.playlist.name,
            detail: isAlbum
              ? `${plural(others.length)} as another release`
              : others[0].album
                ? `On \u201c${others[0].album}\u201d`
                : undefined,
            artwork: plan.playlist.artworkUrl,
          };
        });
        const choice = await showOtherReleaseDialog({ subject, kind, ...subjectCard, entries, theme: dialogTheme.value });
        if (aborted.value) return;
        if (choice === "cancel") {
          processing.value = false;
          return;
        }
        if (choice === "skip") {
          for (const plan of otherPlans) {
            const copies = new Set(scans.get(plan.playlist.id)!.other.map((entry) => entry.song));
            plan.songs = plan.songs.filter((song) => !copies.has(song));
          }
        }
      }

      // A playlist with nothing left to add goes back to how it was, so nothing looks pending
      for (const plan of plans) {
        if (plan.songs.length === 0) plan.playlist.isInPlaylist = plan.playlist.originalState;
      }
      plans = plans.filter((plan) => plan.songs.length > 0);
      if (plans.length === 0 && removes.length === 0) {
        closeModal();
        return;
      }
    }
    const failed: PlaylistCheckState[] = [];
    const failureReasons = new Map<string, string>();

    // Settles one playlist on its own, so one failure can't hide what the others did
    const attempt = async (playlist: PlaylistCheckState, work: () => Promise<void>) => {
      try {
        await work();
        playlist.originalState = playlist.isInPlaylist;
      } catch (error) {
        console.error(`[PlaylistManager] Failed to update "${playlist.name}":`, error);
        failed.push(playlist);
        const reason = describeWriteFailure(error);
        if (reason) failureReasons.set(playlist.id, reason);
      }
    };

    // Adds are not safe to repeat blindly: if Cider timed out, the write may
    // still have landed, and adding again would put the songs in twice. So after
    // a timeout, look at the playlist before deciding it failed.
    const addSongs = async (playlist: PlaylistCheckState, songs: AlbumSong[]) => {
      const refs = songs.map(refOf);
      try {
        if (refs.length === 1) await backend.addTrack(playlist.id, refs[0]);
        else await backend.addTracks(playlist.id, refs);
      } catch (error) {
        if (!isAmbiguousWrite(error)) throw error;
        await sleep(4000);
        const tracks = await backend.listTracks(playlist.id);
        const before = scans.get(playlist.id)?.trackCount;
        // With the count from before the add, new entries prove it landed (a song may
        // have been there already, on purpose). Without it, look for the songs themselves.
        const landed =
          before !== undefined
            ? tracks.length >= before + refs.length
            : songs.every((song) =>
                tracks.some((track) => trackMatchesSearchIds(track, [...song.keys, ...refs.map((ref) => ref.id)]))
              );
        if (!landed) throw error;
        console.warn(`[PlaylistManager] Add to "${playlist.name}" timed out but the songs are there, counting it as saved`);
      }
    };

    // ── Resolve the library ID of every song before any concurrent work ──────────────
    // A song that isn't in the library yet gets imported by whichever playlist it
    // is added to first. If playlists did that at the same time, each would
    // import its own copy and the library would end up with duplicates. So the
    // library IDs are looked up first, and playlists that still need an import
    // go one at a time, each followed by a fresh look-up, until none are left.
    const libraryIds = new Map<AlbumSong, string>();
    for (const song of wanted) if (song.ref.type === "library-songs") libraryIds.set(song, song.ref.id);

    const refOf = (song: AlbumSong): TrackRef =>
      libraryIds.has(song)
        ? { id: libraryIds.get(song)!, type: "library-songs" }
        : { id: song.ref.id, type: "songs" };
    const needsImport = (plan: AddPlan) => plan.songs.some((song) => !libraryIds.has(song));

    const lookUpLibraryIds = async (songs: AlbumSong[]) => {
      const missing = [...new Set(songs)].filter((song) => !libraryIds.has(song));
      await withConcurrency(missing, 6, async (song) => {
        const libraryId = await backend.findLibraryId(song.ref.id);
        if (libraryId) libraryIds.set(song, libraryId);
      });
    };

    const addPlan = (plan: AddPlan) =>
      attempt(plan.playlist, async () => {
        await addSongs(plan.playlist, plan.songs);
        if (isAlbum) {
          // It has the album now, so it is done, like a playlist that had it all along
          plan.playlist.locked = true;
          plan.playlist.partial = undefined;
        }
      });
    const removeOne = (p: PlaylistCheckState) =>
      attempt(p, () => removeSongFromPlaylist(p.id));

    const runAdds = async () => {
      if (plans.length === 0) return;
      await lookUpLibraryIds(plans.flatMap((plan) => plan.songs));

      let queue = [...plans];
      while (queue.length > 0) {
        const importing = queue.filter(needsImport);
        // One playlist importing is safe alongside the rest, which only use IDs that exist
        const batch = importing.length > 1 ? [importing[0], ...queue.filter((plan) => !needsImport(plan))] : queue;
        queue = queue.filter((plan) => !batch.includes(plan));
        if (importing.length > 1) {
          console.log(`[PlaylistManager] Songs not yet in the library; importing through "${importing[0].playlist.name}" first to avoid duplicate imports`);
        }
        await Promise.all(batch.map(addPlan));

        if (queue.length > 0 && batch.some(needsImport)) {
          // Give Apple Music a moment to register the import, then look the IDs up again
          await sleep(600);
          await lookUpLibraryIds(queue.flatMap((plan) => plan.songs));
        }
      }
    };

    // Adds and removes run side by side
    await Promise.all([runAdds(), Promise.all(removes.map(removeOne))]);

    // What each saved playlist now holds is known exactly, so patch the cache
    // instead of making the next open fetch those playlists again
    PlaylistCache.applyLocalChanges([
      ...plans
        .filter((plan) => !failed.includes(plan.playlist))
        .map((plan) => ({
          id: plan.playlist.id,
          add: plan.songs.flatMap((song) => [...song.keys, libraryIds.get(song) ?? ""]).filter(Boolean),
        })),
      ...removes.filter((p) => !failed.includes(p)).map((p) => ({ id: p.id, remove: songSearchIds })),
    ]);

    if (failed.length > 0) {
      // A failed call may have half-applied, so check these again next time
      PlaylistCache.markPlaylistsModified(failed.map((p) => p.id));
      processing.value = false;
      const items = failed
        .slice(0, 8)
        .map((p) => (failureReasons.has(p.id) ? `${p.name} (${failureReasons.get(p.id)})` : p.name));
      const more = failed.length - items.length;
      if (more > 0) items.push(`…and ${more} more`);
      void showError(
        `Couldn't update ${failed.length} playlist${failed.length === 1 ? "" : "s"}`,
        "Everything else was saved. Press Done to try again.",
        items,
        dialogTheme.value
      );
      return;
    }

    closeModal();
  } catch (error) {
    console.error("Error applying changes:", error);
    void showError(
      "Couldn't update your playlists",
      "Something went wrong while saving. Please try again.",
      undefined,
      dialogTheme.value
    );
    processing.value = false;
  }
}

function applyShortcut() {
  if (hasChanges.value && !processing.value) applyChanges();
}

// Removes every copy of the song from a playlist. The playlist is read first because
// removal is by library id, and the same song can sit in a playlist under more than one.
async function removeSongFromPlaylist(playlistId: string) {
  try {
    const allTracks = await backend.listTracks(playlistId);

    // Every track matching the song (exact IDs only)
    const ids = [
      ...new Set(
        allTracks
          .filter((track: any) => trackMatchesSearchIds(track, songSearchIds))
          .map((track: any) => String(track.id || track.attributes?.playParams?.id || ""))
          .filter(Boolean)
      ),
    ];

    if (ids.length === 0) {
      console.warn(`[PlaylistManager] Track not found in ${playlistId}`);
      return;
    }

    await backend.removeTracks(playlistId, ids);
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
    @keydown.ctrl.enter.prevent="applyShortcut"
    @keydown.meta.enter.prevent="applyShortcut"
  >
    <!-- Liquid-glass layers: blur → artwork tint → specular sheen -->
    <div class="modal-bg-blur" aria-hidden="true" />
    <div class="modal-bg-gradient" aria-hidden="true" />
    <div class="modal-bg-sheen" aria-hidden="true" />

    <cider-modal-title-bar
      :title="isAlbum ? 'Add Album to Playlists' : 'Manage Playlists'"
      :back-btn="false"
      @close-pressed="closeModal"
    />

    <div class="modal-body">
      <div class="song-info">
        <div class="song-artwork" v-if="shownArtwork">
          <img :src="shownArtwork" :alt="shownTitle" />
        </div>
        <div class="song-details">
          <div class="song-title">{{ shownTitle }}</div>
          <div class="song-artist">{{ shownArtist }}</div>
          <div class="song-album" v-if="shownSubtitle">{{ shownSubtitle }}</div>
        </div>
      </div>

      <div class="search-container">
        <input
          ref="searchInput"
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

      <div v-if="fallbackNotice" class="api-notice" :title="fallbackNotice">
        Cider API unavailable, using the built-in method. {{ fallbackNotice }}
      </div>

      <div v-if="loading" class="loading-container">
        <div class="loading-spinner"></div>
        <div v-if="progress.total">Checking {{ progress.done }} of {{ progress.total }} playlists</div>
        <div v-else>Loading playlists...</div>
      </div>

      <TransitionGroup v-else name="plist" tag="div" appear class="playlists-list">
        <div
          v-for="(playlist, index) in filteredPlaylists"
          :key="playlist.id"
          class="playlist-item"
          :class="{
            changed: playlist.isInPlaylist !== playlist.originalState,
            'in-playlist': playlist.isInPlaylist,
            locked: playlist.locked,
            pulse: playlist.pulse,
          }"
          :style="{ '--i': Math.min(index, 16) }"
          @click="onRowClick($event, playlist)"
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
            <div v-if="playlist.failed" class="failed-note">Couldn't check</div>
            <div v-else-if="playlist.locked" class="row-note">Has every song</div>
            <div v-else-if="playlist.partial" class="row-note">
              Has {{ playlist.partial }} of {{ albumTotal }} songs
            </div>
          </div>

          <span v-if="playlist.locked" class="complete-badge" role="img" aria-label="Has every song">
            <svg viewBox="0 0 18 18" aria-hidden="true"><path d="M4.5 9.5l3 3 6-6.5" /></svg>
          </span>

          <label v-else class="checkbox-container">
            <input
              type="checkbox"
              role="switch"
              :checked="playlist.isInPlaylist"
              :aria-checked="playlist.isInPlaylist"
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

/* The real input is invisible, so show keyboard focus on the box instead */
.checkbox-container input:focus-visible ~ .checkmark {
  outline: 2px solid color-mix(in srgb, var(--pm-accent) 80%, white 20%);
  outline-offset: 2px;
}

.playlist-item.pulse .checkmark {
  animation: checkPop 0.42s var(--pm-spring);
}

/* ─── Failed check / album progress notes ─── */
.failed-note,
.row-note {
  font-size: 11px;
  opacity: 0.6;
}

/* Album mode: the playlist already has every song, so there is nothing to add */
.playlist-item.locked,
.playlist-item.locked:hover {
  cursor: default;
  transform: none;
}

/* Has every song: a finished state, not a control, so it's a round badge rather than a dimmed checkbox */
.playlist-item.locked:hover {
  background: color-mix(in srgb, var(--pm-accent) 10%, rgb(255 255 255 / 4%));
}

.complete-badge {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  color: var(--pm-accent);
  background: color-mix(in srgb, var(--pm-accent) 16%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--pm-accent) 38%, transparent);
}

.complete-badge svg {
  width: 12px;
  height: 12px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}

/* ─── Cider API fallback notice ─── */
.api-notice {
  flex-shrink: 0;
  margin: 0 0 8px;
  padding: 6px 10px;
  border-radius: 10px;
  font-size: 11.5px;
  line-height: 1.4;
  background: rgb(255 214 10 / 12%);
  box-shadow: inset 0 0 0 1px rgb(255 214 10 / 25%);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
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
