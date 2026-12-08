# Cider Playlist Manager - Cache System

## Overview

To know which playlists contain a song, the plugin has to read every playlist's tracks. The cache keeps those results so the manager opens quickly, and only re-reads a playlist when it has changed.

## How it works

### Validating with Apple's modified date

Every playlist Apple returns carries a `lastModifiedDate`. When a playlist is cached, that date is stored with it. On the next open:

1. The playlist list is fetched (one paginated call, needed anyway).
2. For each playlist, the stored date is compared with the current one.
3. **Same date**: the cached tracks are reused, for up to 7 days as a safety net.
4. **Different date**: the playlist was edited somewhere (another device, the phone, another app), so only that playlist is fetched again.

This means edits made outside Cider are picked up automatically, with no need to wait for a timer.

### The expiry setting

"Keep results for" is the fallback for entries with no date to compare. That is mainly a playlist you just edited through the plugin: its cached tracks are updated in place (so the next open is instant), but Apple's date has moved on, so the entry is trusted for the chosen time and re-read after that.

### After you press Done

- Playlists that saved successfully have their cached tracks updated to match, so they don't need refetching.
- Playlists that failed are left unchanged on screen and marked as "modified", so they are checked again next time. A message lists which ones failed, and pressing Done retries only those.

### Refresh

The refresh button in the playlist manager clears the cache and checks every playlist again. Use it if something looks out of sync.

## Settings

Open them from Cider's plugin settings page, or from the console:

```javascript
window.openPlaylistSettings()
```

- **Cache playlist contents**: turn caching off to always fetch fresh data.
- **Keep results for**: 1 minute, 5, 15, 30 minutes, 1 hour, or a custom value up to 1440 minutes (the default is 1 hour).
- **Clear cache**: removes everything; the next open checks all playlists again.

The stats list cached playlists, how many can't be reused without a recheck ("expired"), playlists waiting to refresh after a failed edit, the stored size, and the age of the oldest result.

## Technical details

### Storage

- Stored in `localStorage` under `playlist-manager-cache-v2`, and kept in memory after the first read so lookups never re-parse it.
- Track IDs are normalised (library prefix removed, lowercase) and de-duplicated per playlist.
- If storage fills up, the oldest quarter of the entries is dropped to make room instead of failing silently.
- The previous format (`playlist-manager-cache`) is deleted on first run, so the first open after upgrading checks every playlist once.

### Keys

- `playlist-manager-cache-v2`: playlist contents
- `playlist-manager-settings`: user settings
- `playlist-manager-modified`: playlists that must be fetched again

### Structure

```typescript
interface CachedPlaylist {
  id: string;
  name: string;
  tracks: string[];        // normalised, de-duplicated song IDs
  remoteModified?: string; // Apple's lastModifiedDate when this was read
  cachedAt: number;        // epoch ms
}
```

### Fetching

Playlists that need a fresh read are fetched 10 at a time, 100 tracks per page, with up to two retries (500 ms, then 1.5 s). A playlist that still fails is shown as "Couldn't check" and is never cached.

## Troubleshooting

**Wrong playlist contents?** Press Refresh in the manager, or Clear cache in settings.

**Not getting any speedup?** Check that caching is enabled. The first open after upgrading (or after Clear cache) is always the slow one.

**Persistent problems?** Turn caching off to rule it out.
