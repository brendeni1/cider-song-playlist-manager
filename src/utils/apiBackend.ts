/**
 * Playlist access through Cider's local HTTP API (v2).
 *
 *  - Reads go through the Apple Music proxy (/amapi), which hands back Apple's
 *    own response shape with the user's storefront and tokens filled in by
 *    Cider, so this plugin never touches a credential.
 *  - Writes use the playlist endpoints, which snapshot the playlist first
 *    ("Playlist Time Machine") and are rate limited, so they are queued and
 *    retried the way the API documents.
 */
import type { PlaylistBackend, TrackRef } from './backend';
import { callApi, isNotFound, isTransientRead, withRetry } from './ciderApi';
import { Limiter, timedRead } from './limiter';

const PAGE_SIZE = 100; // Apple's cap for library pages
const REMOVE_CHUNK = 500; // most ids DELETE /tracks takes at once
const ADD_CHUNK = 100; // songs sent in one add, so a long album is a few writes rather than one huge one
const WRITE_CONCURRENCY = 2; // writes are rate limited, so don't pile them up
const READ_CONCURRENCY = 12; // reads in flight at once, across every playlist, page and open modal
const WRITE_TIMEOUT_MS = 135_000; // Cider gives a write 120 s before it answers 504

const enc = encodeURIComponent;

// Shared by every open modal, so the rate limit is respected across all of them
const writes = new Limiter(WRITE_CONCURRENCY);
// Pages of one playlist are fetched side by side, so reads are capped overall to
// keep Cider's window (which every request is relayed through) from being flooded
const reads = new Limiter(READ_CONCURRENCY);

/** GET with retries for timeouts, Apple's 429s and server errors. */
function read<T>(path: string, query?: Record<string, string | number>) {
  const attempt = () => reads.run(() => timedRead(() => callApi<T>(path, { query })));
  return withRetry(attempt, { attempts: 3, retryOn: isTransientRead });
}

/**
 * The pages after the first, fetched side by side. Returns null when they
 * don't add up (a page that isn't the last came back short, so items would be
 * missing in between), and the caller then reads them in order instead.
 */
async function readRemainingPages(
  path: string,
  total: number,
  options: { shouldStop?: () => boolean; emptyOnNotFound?: boolean }
): Promise<any[] | null> {
  const offsets: number[] = [];
  for (let offset = PAGE_SIZE; offset < total; offset += PAGE_SIZE) offsets.push(offset);

  const pages: any[][] = await Promise.all(
    offsets.map(async (offset) => {
      if (options.shouldStop?.()) return [];
      try {
        const body = (await read<any>(path, { limit: PAGE_SIZE, offset })).data;
        return (Array.isArray(body) ? body : body?.data ?? []) as any[];
      } catch (error) {
        if (options.emptyOnNotFound && isNotFound(error)) return [];
        throw error;
      }
    })
  );

  const joined = ([] as any[]).concat(...pages);
  if (options.shouldStop?.()) return joined; // being abandoned anyway
  const complete = pages.every((page, i) => i === pages.length - 1 || page.length === PAGE_SIZE);
  return complete ? joined : null;
}

/**
 * Every item of a paged Apple Music collection.
 *
 * The first page reports `meta.total`, so a long collection's remaining pages
 * are requested together instead of one round trip after another. Without a
 * total (or if the pages don't add up) it follows Apple's `next` link in order,
 * and stops if a page repeats, so a query string that went unforwarded can't
 * cause a truncated result or an endless loop.
 */
async function readPages(
  path: string,
  options: { shouldStop?: () => boolean; emptyOnNotFound?: boolean } = {}
): Promise<any[]> {
  const all: any[] = [];
  let previous = '';
  let offset = 0;

  while (!options.shouldStop?.()) {
    let body: any;
    try {
      body = (await read<any>(path, { limit: PAGE_SIZE, offset })).data;
    } catch (error) {
      if (options.emptyOnNotFound && isNotFound(error)) break;
      throw error;
    }

    const page: any[] = Array.isArray(body) ? body : body?.data ?? [];
    const signature = page.map((item) => item?.id).join(',');
    if (page.length === 0 || signature === previous) break;
    previous = signature;

    all.push(...page);
    if (!body?.next && page.length < PAGE_SIZE) break;
    offset += page.length;

    // After a full first page, Apple's total says how many more there are
    const total = Number(body?.meta?.total);
    if (offset === PAGE_SIZE && page.length === PAGE_SIZE && Number.isFinite(total) && total > PAGE_SIZE) {
      const rest = await readRemainingPages(path, total, options);
      if (rest) {
        all.push(...rest);
        break;
      }
      // Didn't add up: carry on reading in order from where the first page ended
    }
  }

  return all;
}

const RETRY_ANY_WRITE = ['PLAYLIST_WRITE_RATE_LIMITED', 'SNAPSHOT_FAILED', 'PLAYLIST_CONFLICT'];
// Safe only when repeating the call can't change the result (removing by id)
const RETRY_IDEMPOTENT_WRITE = [...RETRY_ANY_WRITE, 'RPC_TIMEOUT', 'TIMEOUT'];

/**
 * Queues a write and retries it as the API documents:
 *  - 429 waits out Retry-After
 *  - 503 SNAPSHOT_FAILED means nothing changed, so a retry is safe
 *  - 409 PLAYLIST_CONFLICT means someone edited meanwhile, and a retry re-reads
 *  - a timeout may still have written, so only calls that are idempotent retry it
 */
function write<T>(task: () => Promise<T>, idempotent: boolean): Promise<T> {
  const retryable = idempotent ? RETRY_IDEMPOTENT_WRITE : RETRY_ANY_WRITE;
  return writes.run(() => withRetry(task, { attempts: 4, retryOn: (error) => retryable.includes(error.code) }));
}

let storefront = ''; // looked up once per session

async function getStorefront(): Promise<string> {
  if (!storefront) {
    const body = (await read<any>('/amapi/raw/v1/me/storefront')).data;
    storefront = (Array.isArray(body) ? body : body?.data)?.[0]?.id || '';
    if (!storefront) throw new Error("Couldn't work out your Apple Music storefront.");
  }
  return storefront;
}

export const apiBackend: PlaylistBackend = {
  kind: 'api',
  readsVia: 'cider-api',

  async listAlbumTracks(albumId) {
    if (/^l\./i.test(albumId)) {
      return readPages(`/amapi/raw/v1/me/library/albums/${enc(albumId)}/tracks`, { emptyOnNotFound: true });
    }
    return readPages(`/amapi/raw/v1/catalog/${enc(await getStorefront())}/albums/${enc(albumId)}/tracks`);
  },

  async searchCatalog(term, type, limit = 25) {
    const store = await getStorefront();
    const body = (await read<any>(`/amapi/raw/v1/catalog/${enc(store)}/search`, { term, types: type, limit })).data;
    return (body?.results ?? body?.data?.results)?.[type]?.data ?? [];
  },

  async findLibraryId(catalogId) {
    try {
      // The catalog song's `library` relationship holds its library id, if it has one
      const body = (await read<any>(`/amapi/catalog/songs/${enc(catalogId)}`, { include: 'library' })).data;
      const song = (Array.isArray(body) ? body : body?.data)?.[0];
      return song?.relationships?.library?.data?.[0]?.id ?? null;
    } catch (error) {
      console.warn('[PlaylistManager] Library lookup failed:', error);
      return null;
    }
  },

  listPlaylists(shouldStop) {
    // The raw proxy keeps lastModifiedDate, which the cache uses to spot edits
    // made elsewhere. The curated /library/playlists list leaves it out.
    return readPages('/amapi/raw/v1/me/library/playlists', { shouldStop });
  },

  listTracks(playlistId) {
    return readPages(`/amapi/raw/v1/me/library/playlists/${enc(playlistId)}/tracks`, { emptyOnNotFound: true });
  },

  async addTrack(playlistId: string, track: TrackRef) {
    const { data } = await write(
      () =>
        callApi<{ added: number; trackCount: number; snapshotAt: string }>(`/playlists/${enc(playlistId)}/tracks`, {
          method: 'POST',
          body: {
            tracks: [{ id: track.id, type: track.type }],
            // Required by the API for catalog songs, which Apple imports into the library
            ...(track.type === 'songs' ? { allowLibraryImport: true } : {}),
          },
          timeoutMs: WRITE_TIMEOUT_MS,
        }),
      false
    );
    console.log(`[PlaylistManager] Added ${track.id} (${track.type}) to ${playlistId}; restore point ${data?.snapshotAt}`);
  },

  async addTracks(playlistId: string, tracks: TrackRef[]) {
    for (let start = 0; start < tracks.length; start += ADD_CHUNK) {
      const chunk = tracks.slice(start, start + ADD_CHUNK);
      const { data } = await write(
        () =>
          callApi<{ added: number; trackCount: number; snapshotAt: string }>(`/playlists/${enc(playlistId)}/tracks`, {
            method: 'POST',
            body: {
              tracks: chunk.map((track) => ({ id: track.id, type: track.type })),
              // Required by the API for catalog songs, which Apple imports into the library
              ...(chunk.some((track) => track.type === 'songs') ? { allowLibraryImport: true } : {}),
            },
            timeoutMs: WRITE_TIMEOUT_MS,
          }),
        false
      );
      console.log(`[PlaylistManager] Added ${chunk.length} songs to ${playlistId}; restore point ${data?.snapshotAt}`);
    }
  },

  async removeTracks(playlistId: string, trackIds: string[]) {
    for (let start = 0; start < trackIds.length; start += REMOVE_CHUNK) {
      const ids = trackIds.slice(start, start + REMOVE_CHUNK);
      const { data } = await write(
        () =>
          callApi<{ removed: number; trackCount: number; snapshotAt: string }>(`/playlists/${enc(playlistId)}/tracks`, {
            method: 'DELETE',
            body: { ids },
            timeoutMs: WRITE_TIMEOUT_MS,
          }),
        true
      );
      // Zero removed means it was already gone, which is the state the user asked for
      console.log(`[PlaylistManager] Removed ${data?.removed} from ${playlistId}; restore point ${data?.snapshotAt}`);
    }
  },
};
