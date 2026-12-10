/**
 * Fills the playlist cache in the background shortly after Cider starts, so the
 * first time the manager is opened it doesn't have to read every playlist.
 *
 * It only runs when the Cider API is set up (the legacy path isn't touched at
 * startup), goes gently (a few playlists at a time, newest first), and pauses
 * while the manager is open so the two never compete for the same requests.
 */
import { selectBackend, nextBackend } from './backend';
import { isApiConfigured } from './apiConfig';
import { PlaylistCache, extractTrackIds, type FreshPlaylist } from './cache';
import { sleep } from './ciderApi';

const START_DELAY_MS = 20_000; // give Cider time to sign in to Apple Music
const RETRY_DELAY_MS = 60_000;
const WORKERS = 3;
const FLUSH_EVERY = 10; // saving rewrites the whole cache, so save in batches

let scheduled = false;

const managerIsOpen = () => !!document.querySelector('dialog[open] .playlist-manager-modal');

function enabled(): boolean {
  const settings = PlaylistCache.getSettings();
  return settings.enabled && settings.warmOnStartup && isApiConfigured();
}

async function warmOnce(): Promise<void> {
  let backend = selectBackend();
  let all: any[];
  try {
    all = await backend.listPlaylists();
  } catch (error) {
    // Direct reads give way to the API's. The legacy path isn't used at startup.
    const next = nextBackend(backend, error);
    if (next?.backend.kind !== 'api') throw error;
    backend = next.backend;
    all = await backend.listPlaylists();
  }

  const stale = all
    .filter((p: any) => p.attributes?.canEdit !== false && p.type === 'library-playlists')
    .filter((p: any) => !PlaylistCache.lookup(p.id, p.attributes?.lastModifiedDate))
    .sort(
      (a: any, b: any) =>
        new Date(b.attributes?.lastModifiedDate || 0).getTime() - new Date(a.attributes?.lastModifiedDate || 0).getTime()
    );
  if (stale.length === 0) return;

  console.log(`[PlaylistManager] Warming the cache for ${stale.length} playlists in the background`);
  const started = performance.now();

  const fresh: FreshPlaylist[] = [];
  const flush = () => {
    if (fresh.length > 0) PlaylistCache.updatePlaylists(fresh.splice(0));
  };

  let next = 0;
  const worker = async () => {
    while (next < stale.length) {
      if (!enabled()) return;
      while (managerIsOpen()) await sleep(1000);
      const playlist = stale[next++];
      try {
        const tracks = await backend.listTracks(playlist.id);
        fresh.push({
          id: playlist.id,
          name: playlist.attributes?.name || 'Untitled Playlist',
          tracks: tracks.flatMap(extractTrackIds),
          remoteModified: playlist.attributes?.lastModifiedDate,
        });
        if (fresh.length >= FLUSH_EVERY) flush();
      } catch (error) {
        // The manager will read this one itself when it is next opened
        console.warn(`[PlaylistManager] Cache warm-up skipped "${playlist.attributes?.name}":`, error);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(WORKERS, stale.length) }, worker));
  flush();
  console.log(`[PlaylistManager] Cache warm-up finished in ${Math.round(performance.now() - started)} ms`);
}

/** Starts the warm-up once, a little after startup. Safe to call more than once. */
export function scheduleCacheWarm(): void {
  if (scheduled) return;
  scheduled = true;

  const attempt = async (canRetry: boolean): Promise<void> => {
    if (!enabled()) return;
    try {
      await warmOnce();
    } catch (error) {
      console.warn('[PlaylistManager] Cache warm-up could not start:', error);
      if (canRetry) {
        await sleep(RETRY_DELAY_MS);
        await attempt(false);
      }
    }
  };

  setTimeout(() => void attempt(true), START_DELAY_MS);
}
