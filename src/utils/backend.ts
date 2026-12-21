/**
 * What the playlist manager needs from Cider, behind one interface.
 *
 * Two implementations exist:
 *  - apiBackend: Cider's local HTTP API (needs a token, set up in the plugin's settings)
 *  - legacyBackend: pluginkit's v3 helper and Cider's internals, as before
 *
 * The API is used whenever a token is saved and switched on; the legacy path
 * is the fallback, so the plugin keeps working before setup and on Cider
 * versions that predate the API.
 */
import { CiderApiError, describeApiError } from './ciderApi';
import { getApiSettings, isApiConfigured } from './apiConfig';
import { apiBackend } from './apiBackend';
import { getLegacyBackend, legacyReads } from './legacyBackend';

export interface TrackRef {
  id: string;
  /** `songs` is a catalog id, which Apple imports into the library when it is added. */
  type: 'songs' | 'library-songs';
}

export interface PlaylistBackend {
  readonly kind: 'api' | 'legacy';
  /** Where reads go: through Cider's API, or straight to Apple Music from this window. */
  readonly readsVia?: 'cider-api' | 'direct';
  /** Library id of a catalog song, or null if it isn't in the library. */
  findLibraryId(catalogId: string): Promise<string | null>;
  /** Every library playlist, in Apple's shape (attributes.name, canEdit, lastModifiedDate, ...). */
  listPlaylists(shouldStop?: () => boolean): Promise<any[]>;
  /** Every track of a playlist, in Apple's shape. Empty for an empty playlist. */
  listTracks(playlistId: string): Promise<any[]>;
  /** Every song of an album, in Apple's shape. Library albums have ids starting "l."; anything else is the catalog. */
  listAlbumTracks(albumId: string): Promise<any[]>;
  /** Catalog songs or albums matching a search, best match first, in Apple's shape. */
  searchCatalog(term: string, type: 'songs' | 'albums', limit?: number): Promise<any[]>;
  addTrack(playlistId: string, track: TrackRef): Promise<void>;
  /** Several songs at once, so an album is one write per playlist. */
  addTracks(playlistId: string, tracks: TrackRef[]): Promise<void>;
  /** Removes tracks by their library ids. */
  removeTracks(playlistId: string, trackIds: string[]): Promise<void>;
}

/**
 * The backend to start with: the API if it is set up, otherwise the legacy path.
 *
 * With the API, reads can still go straight to Apple Music from this window
 * (the default), which skips the trip through Cider's server and back into its
 * window that every API read makes. Edits always go through the API, which is
 * where its snapshots and safety checks matter.
 */
let hybrid: PlaylistBackend | null = null;
export function selectBackend(): PlaylistBackend {
  if (!isApiConfigured()) return getLegacyBackend();
  if (!getApiSettings().directReads) return apiBackend;
  hybrid ??= { ...apiBackend, ...legacyReads, readsVia: 'direct' };
  return hybrid;
}

/**
 * What to try after a failed load, or null when the failure should be shown.
 * Direct reads give way to the API's reads, which give way to the legacy path.
 */
export function nextBackend(
  failed: PlaylistBackend,
  error: unknown
): { backend: PlaylistBackend; notice: string } | null {
  if (failed.kind === 'api' && failed.readsVia === 'direct') return { backend: apiBackend, notice: '' };
  if (failed.kind === 'api' && shouldFallBack(error)) {
    return { backend: getLegacyBackend(), notice: describeApiError(error) };
  }
  return null;
}

export { getLegacyBackend };

/**
 * Whether an API failure means "the API isn't usable here" (as opposed to a
 * problem with one request), so the legacy path should take over.
 */
export function shouldFallBack(error: unknown): boolean {
  return (
    error instanceof CiderApiError &&
    ['NETWORK', 'UNAUTHORIZED_APP_TOKEN', 'INSUFFICIENT_SCOPE', 'HTTP_404', 'BAD_RESPONSE'].includes(error.code)
  );
}

/** A short reason for a failed playlist edit, or '' when there is nothing useful to add. */
export function describeWriteFailure(error: unknown): string {
  if (!(error instanceof CiderApiError)) return '';
  switch (error.code) {
    case 'PLAYLIST_IS_SMART':
      return 'smart playlist';
    case 'PLAYLIST_NOT_EDITABLE':
      return 'read-only';
    case 'PLAYLIST_NOT_FOUND':
      return 'not found';
    case 'PLAYLIST_WRITE_RATE_LIMITED':
      return 'too many edits too quickly';
    case 'PLAYLIST_CONFLICT':
      return 'changed while saving';
    case 'RPC_TIMEOUT':
    case 'TIMEOUT':
      return 'timed out';
    default:
      return '';
  }
}
