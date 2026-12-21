/**
 * Playlist access through pluginkit's v3 helper and Cider's internals.
 *
 * This is how the plugin worked before Cider had an HTTP API, and it stays as
 * the fallback for when no API token has been set up or the API can't be reached.
 */
import { v3, useMusicKit } from '@ciderapp/pluginkit';
import type { PlaylistBackend, TrackRef } from './backend';
import { Limiter, timedRead } from './limiter';

// Captured from the first v3 GET call, reused for DELETE, which v3 doesn't support
let capturedAuthHeaders: Record<string, string> = {};
let fetchInterceptorInstalled = false;
let storefront = ''; // looked up once per session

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

function getMusicKit(): any {
  try {
    return useMusicKit();
  } catch {
    return (window as any).MusicKit?.getInstance?.() ?? null;
  }
}

function buildAuthHeaders(): Record<string, string> | null {
  const mk = getMusicKit();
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
  window.fetch = function (...args: Parameters<typeof fetch>) {
    const url = typeof args[0] === 'string' ? args[0] : (args[0] as Request)?.url ?? '';
    if (url.includes('amp-api.music.apple.com')) {
      const headers = args[1]?.headers;
      const auth = getHeader(headers, 'Authorization');
      if (auth && !capturedAuthHeaders['authorization']) {
        const allHeaders: Record<string, string> = {};
        if (typeof (headers as Headers).get === 'function') {
          (headers as Headers).forEach((value, key) => {
            allHeaders[key] = value;
          });
        } else if (Array.isArray(headers)) {
          headers.forEach(([k, v]: [string, string]) => {
            allHeaders[k] = v;
          });
        } else if (headers) {
          Object.assign(allHeaders, headers);
        }
        capturedAuthHeaders = { ...allHeaders };
      }
    }
    return origFetch(...args);
  };
}

// Empty playlists answer 404, which is a real result rather than a failure
function isNotFound(error: any): boolean {
  return (
    String(error?.status ?? error?.response?.status) === '404' ||
    /\b404\b|not found/i.test(String(error?.message ?? error?.title ?? error))
  );
}

const PAGE = 100; // Apple's cap for library pages

// Reads in flight at once, shared by every playlist and page, so Apple isn't flooded (it answers 429)
const directReads = new Limiter(12);

/** One page, retried twice. A 404 is thrown straight away so callers can treat it as empty. */
function fetchPage(path: string, offset: number): Promise<{ items: any[]; total: number }> {
  return directReads.run(() =>
    timedRead(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          const response = await v3<any>(path, { limit: PAGE, offset });
          const body = response.data as any; // pluginkit's types omit `errors`
          if (body?.errors?.length) throw body.errors[0];
          const items: any[] = Array.isArray(body) ? body : body?.data || [];
          const total = body?.meta?.total;
          return { items, total: typeof total === 'number' ? total : NaN };
        } catch (error) {
          if (isNotFound(error) || attempt === 2) throw error;
          await new Promise((r) => setTimeout(r, 500 * 3 ** attempt));
        }
      }
    })
  );
}

/**
 * Every item of a paged collection. The first page says how many there are, so
 * the rest are asked for together rather than one after another; if they don't
 * add up (or there is no total) they are read in order instead.
 */
async function fetchAll(
  path: string,
  options: { emptyOnNotFound?: boolean; shouldStop?: () => boolean } = {}
): Promise<any[]> {
  if (options.shouldStop?.()) return [];

  let first: { items: any[]; total: number };
  try {
    first = await fetchPage(path, 0);
  } catch (error) {
    if (options.emptyOnNotFound && isNotFound(error)) return [];
    throw error;
  }

  const all = [...first.items];
  if (first.items.length < PAGE) return all;

  if (Number.isFinite(first.total) && first.total > PAGE) {
    const offsets: number[] = [];
    for (let offset = PAGE; offset < first.total; offset += PAGE) offsets.push(offset);

    const pages: any[][] = await Promise.all(
      offsets.map(async (offset) => {
        if (options.shouldStop?.()) return [];
        try {
          return (await fetchPage(path, offset)).items;
        } catch (error) {
          if (options.emptyOnNotFound && isNotFound(error)) return [];
          throw error;
        }
      })
    );
    // Every page but the last must be full, or items would be missing in between
    const complete = pages.every((page, i) => i === pages.length - 1 || page.length === PAGE);
    if (complete || options.shouldStop?.()) return all.concat(...pages);
  }

  for (let offset = PAGE; !options.shouldStop?.(); offset += PAGE) {
    let page: { items: any[]; total: number };
    try {
      page = await fetchPage(path, offset);
    } catch (error) {
      if (options.emptyOnNotFound && isNotFound(error)) break;
      throw error;
    }
    all.push(...page.items);
    if (page.items.length < PAGE) break;
  }
  return all;
}

/** All tracks in a playlist. */
const fetchTracks = (playlistId: string) =>
  fetchAll(`/v1/me/library/playlists/${playlistId}/tracks`, { emptyOnNotFound: true });

/** All library playlists (handles libraries with 100+ playlists). */
const fetchAllPlaylists = (shouldStop?: () => boolean) =>
  fetchAll(`/v1/me/library/playlists`, { shouldStop });

async function findLibraryIdDirect(catalogId: string): Promise<string | null> {
  try {
    if (!storefront) {
      const me = (await v3<any>(`/v1/me/storefront`)).data as any;
      storefront = (Array.isArray(me) ? me : me?.data)?.[0]?.id || '';
      if (!storefront) return null;
    }
    const body = (await v3<any>(`/v1/catalog/${storefront}/songs/${catalogId}`, { include: 'library' })).data as any;
    const song = (Array.isArray(body) ? body : body?.data)?.[0];
    return song?.relationships?.library?.data?.[0]?.id ?? null;
  } catch (error) {
    console.warn('[PlaylistManager] Library lookup failed:', error);
    return null;
  }
}

/** All songs of an album: a library album (id starting "l.") or a catalog one. */
async function fetchAlbumTracks(albumId: string): Promise<any[]> {
  if (/^l\./i.test(albumId)) {
    return fetchAll(`/v1/me/library/albums/${albumId}/tracks`, { emptyOnNotFound: true });
  }
  if (!storefront) {
    const me = (await v3<any>(`/v1/me/storefront`)).data as any;
    storefront = (Array.isArray(me) ? me : me?.data)?.[0]?.id || '';
    if (!storefront) throw new Error("Couldn't work out your Apple Music storefront.");
  }
  return fetchAll(`/v1/catalog/${storefront}/albums/${albumId}/tracks`);
}

/**
 * Songs or albums in the catalog matching a search, best match first. Used to
 * find the ID of something Cider's page shows by name but gives no ID for.
 */
async function searchCatalogDirect(term: string, type: 'songs' | 'albums', limit = 25): Promise<any[]> {
  if (!storefront) {
    const me = (await v3<any>(`/v1/me/storefront`)).data as any;
    storefront = (Array.isArray(me) ? me : me?.data)?.[0]?.id || '';
    if (!storefront) throw new Error("Couldn't work out your Apple Music storefront.");
  }
  const body = (await v3<any>(`/v1/catalog/${storefront}/search`, { term, types: type, limit })).data as any;
  if (body?.errors?.length) throw body.errors[0];
  return (body?.results ?? body?.data?.results)?.[type]?.data ?? [];
}

/**
 * Reads straight from Apple Music through this window. Unlike the full legacy
 * backend it wraps nothing in Cider, so it can be paired with API edits.
 */
export const legacyReads: Pick<
  PlaylistBackend,
  'findLibraryId' | 'listPlaylists' | 'listTracks' | 'listAlbumTracks' | 'searchCatalog'
> = {
  findLibraryId: findLibraryIdDirect,
  listPlaylists: fetchAllPlaylists,
  listTracks: fetchTracks,
  listAlbumTracks: fetchAlbumTracks,
  searchCatalog: searchCatalogDirect,
};

let instance: PlaylistBackend | null = null;

/** Created on first use, so Cider's fetch is only wrapped when this path is actually taken. */
export function getLegacyBackend(): PlaylistBackend {
  if (instance) return instance;
  installFetchInterceptor();

  instance = {
    kind: 'legacy',
    readsVia: 'direct',

    findLibraryId: findLibraryIdDirect,

    listPlaylists: fetchAllPlaylists,
    listTracks: fetchTracks,
    listAlbumTracks: fetchAlbumTracks,
    searchCatalog: searchCatalogDirect,

    async addTracks(playlistId: string, tracks: TrackRef[]) {
      const store = (window as any).CiderApp?.musicKitStore;
      if (!store?.addToPlaylist) {
        throw new Error('musicKitStore.addToPlaylist not available');
      }
      for (let start = 0; start < tracks.length; start += PAGE) {
        const chunk = tracks.slice(start, start + PAGE);
        await store.addToPlaylist(playlistId, chunk.map((track) => ({ id: track.id, type: track.type })));
      }
      console.log(`[PlaylistManager] Added ${tracks.length} songs to ${playlistId}`);
    },

    async addTrack(playlistId: string, track: TrackRef) {
      const store = (window as any).CiderApp?.musicKitStore;
      if (!store?.addToPlaylist) {
        throw new Error('musicKitStore.addToPlaylist not available');
      }
      await store.addToPlaylist(playlistId, [{ id: track.id, type: track.type }]);
      console.log(`[PlaylistManager] Added ${track.id} (${track.type}) to ${playlistId}`);
    },

    async removeTracks(playlistId: string, trackIds: string[]) {
      // v3 can't send a DELETE, so this goes straight to Apple's API with the
      // auth headers taken from MusicKit or captured off Cider's own requests
      const authHeaders =
        buildAuthHeaders() ?? (Object.keys(capturedAuthHeaders).length > 0 ? capturedAuthHeaders : null);
      if (!authHeaders) throw new Error('Could not obtain auth headers for DELETE request');

      for (const id of trackIds) {
        const deleteUrl = `https://amp-api.music.apple.com/v1/me/library/playlists/${playlistId}/tracks?ids[library-songs]=${encodeURIComponent(id)}&mode=all`;
        const response = await fetch(deleteUrl, { method: 'DELETE', headers: { ...authHeaders } });

        if (!response.ok && response.status !== 204) {
          const body = await response.text().catch(() => '');
          throw new Error(`DELETE /tracks failed: HTTP ${response.status} — ${body}`);
        }
        console.log(`[PlaylistManager] Removed ${id} from ${playlistId}`);
      }
    },
  };

  return instance;
}
