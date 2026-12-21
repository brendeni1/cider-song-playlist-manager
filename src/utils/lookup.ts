/**
 * Finds a song or album in the Apple Music catalog from what a page shows of it:
 * the title, the artist and the release.
 *
 * Some of Cider's views (the song rows on an artist page, an album's header) put
 * no IDs on the page, and the data behind them can't always be reached, so the
 * item is searched for instead. A search hit counts only when its name matches
 * and something more agrees with it (the release or artist for a song, the
 * artist or track count for an album), so a different song that happens to share
 * the title is never picked on the name alone.
 */
import { selectBackend, nextBackend, type PlaylistBackend } from './backend';

export interface CatalogSong {
  id: string;
  title: string;
  artist: string;
  album: string;
  artwork: string;
}

export interface CatalogAlbum {
  id: string;
  title: string;
  artist: string;
  artwork: string;
  trackCount: number;
}

/** Lowercase, accents and punctuation dropped, so "Don’t Stop" and "dont stop" compare equal. */
function norm(text: string | undefined): string {
  return (text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** A release's name without the " - Single" / " - EP" Apple tacks on, which pages often leave off. */
const releaseName = (text: string | undefined) => norm(String(text ?? '').replace(/\s+-\s+(single|ep)$/i, ''));

/** One artist name contains the other, so "Noah Kahan" matches "Noah Kahan & Post Malone". */
function sameArtist(found: string | undefined, wanted: string | undefined): boolean {
  const a = norm(found);
  const b = norm(wanted);
  return !!a && !!b && (a.includes(b) || b.includes(a));
}

const sized = (url: unknown): string =>
  typeof url === 'string' ? url.replace('{w}', '300').replace('{h}', '300').replace('{f}', 'jpg') : '';

const unique = (terms: string[]) => [...new Set(terms.map((term) => term.trim()).filter(Boolean))];

/** Runs a search, giving way to the other backends the way loading the playlists does. */
async function search(term: string, type: 'songs' | 'albums'): Promise<any[]> {
  let backend: PlaylistBackend = selectBackend();
  for (;;) {
    try {
      return await backend.searchCatalog(term, type);
    } catch (error) {
      const next = nextBackend(backend, error);
      if (!next) throw error;
      backend = next.backend;
    }
  }
}

function pickSong(results: any[], want: { title: string; artist?: string; album?: string }): CatalogSong | null {
  const title = norm(want.title);
  const album = releaseName(want.album);
  let best: { score: number; item: any } | null = null;

  for (const item of results) {
    const attrs = item?.attributes;
    if (!attrs || item.id == null || norm(attrs.name) !== title) continue;

    const albumMatch = !!album && releaseName(attrs.albumName) === album;
    const artistMatch = sameArtist(attrs.artistName, want.artist);
    // The same name alone proves nothing: plenty of songs share a title
    if (!albumMatch && !artistMatch) continue;

    // Results come in order of relevance, so on a tie the earlier one stays
    const score = (albumMatch ? 4 : 0) + (artistMatch ? 2 : 0);
    if (!best || score > best.score) best = { score, item };
  }

  if (!best) return null;
  const attrs = best.item.attributes;
  return {
    id: String(best.item.id),
    title: String(attrs.name ?? want.title),
    artist: String(attrs.artistName ?? ''),
    album: String(attrs.albumName ?? ''),
    artwork: sized(attrs.artwork?.url),
  };
}

/**
 * The catalog song a row stands for. The album does most of the work: the same
 * song is a different catalog entry on its single, its album and its deluxe
 * edition, and the row says which one it is.
 */
export async function findCatalogSong(want: {
  title: string;
  artist?: string;
  album?: string;
}): Promise<CatalogSong | null> {
  if (!norm(want.title)) return null;

  // Most specific first; later searches only run when an earlier one found nothing
  const terms = unique([
    `${want.title} ${want.artist || want.album || ''}`,
    `${want.title} ${want.album || ''}`,
    want.title,
  ]);
  for (const term of terms) {
    const song = pickSong(await search(term, 'songs'), want);
    if (song) return song;
  }
  return null;
}

function pickAlbum(results: any[], want: { title: string; artist?: string; trackCount?: number }): CatalogAlbum | null {
  const title = releaseName(want.title);
  let best: { score: number; item: any } | null = null;

  for (const item of results) {
    const attrs = item?.attributes;
    if (!attrs || item.id == null || releaseName(attrs.name) !== title) continue;

    const countMatch = !!want.trackCount && attrs.trackCount === want.trackCount;
    const artistMatch = sameArtist(attrs.artistName, want.artist);
    if (!countMatch && !artistMatch) continue;

    // The track count tells the standard edition from the deluxe one
    const score = (countMatch ? 3 : 0) + (artistMatch ? 2 : 0);
    if (!best || score > best.score) best = { score, item };
  }

  if (!best) return null;
  const attrs = best.item.attributes;
  return {
    id: String(best.item.id),
    title: String(attrs.name ?? want.title),
    artist: String(attrs.artistName ?? ''),
    artwork: sized(attrs.artwork?.url),
    trackCount: Number(attrs.trackCount ?? 0),
  };
}

/** The catalog album a page header stands for. */
export async function findCatalogAlbum(want: {
  title: string;
  artist?: string;
  trackCount?: number;
}): Promise<CatalogAlbum | null> {
  if (!norm(want.title)) return null;

  const terms = unique([`${want.title} ${want.artist ?? ''}`, want.title]);
  for (const term of terms) {
    const album = pickAlbum(await search(term, 'albums'), want);
    if (album) return album;
  }
  return null;
}
